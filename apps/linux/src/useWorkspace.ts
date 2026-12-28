import { useCallback, useEffect, useRef, useState } from "react";
import { call } from "./bridge";
import {
  ReadOrder,
  applyObjectList,
  newerProject,
  noteDesignChanges,
  withDesignRevision,
  mcpUpdateNotices,
  mcpWaitClock,
  mcpPhase,
  MCP_UNHEARD,
  type McpPhase,
  type ObjectListReply,
  type ObjectListSnapshot,
} from "./domain";
import type { Project, PrinterCatalog, RawQuestion } from "./types";
export function useWorkspace(enabled: boolean) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [catalog, setCatalog] = useState<PrinterCatalog>({ destinations: [] });
  const [questionsReady, setQuestionsReady] = useState(false);
  const [jobsReady, setJobsReady] = useState(false);
  const [questions, setQuestions] = useState<RawQuestion[]>([]);
  const [error, setError] = useState("");
  const [connected, setConnected] = useState(false);
  // What the companion keeps (`status.get`), read with each refresh until it answers once.
  const [capabilities, setCapabilities] = useState<Record<string, unknown>>();
  const hasCapabilities = useRef(false);
  const [mcpReplies, setMcpReplies] = useState<Record<string, string>>({});
  const [mcpEvents, setMcpEvents] = useState<Record<string, string>>({});
  const [settingsVersion, setSettingsVersion] = useState(0);
  const mcpNotices = {...mcpReplies, ...mcpEvents};
  const eventNotice = Object.values(mcpEvents).join(" ");
  // A wait or an update under way that hears nothing more says so, in place of "waiting" forever.
  const waits = useRef(mcpWaitClock((id) => setMcpEvents(old => ({...old, [id]: MCP_UNHEARD}))));
  useEffect(() => () => waits.current.stop(), []);
  const recordMcpNotice = (id: string, words: string, begins = false, phase?: McpPhase) => {
    if (begins) setMcpEvents(old => {
      const next = {...old}; delete next[id]; return next;
    });
    setMcpReplies(old => ({...old, [id]: words}));
    waits.current.note(id, phase);
  };
  const [jobs, setJobs] = useState<
    {
      kind: "cleanup" | "print";
      id: string;
      projectName: string | null;
      status: "queued" | "running";
    }[]
  >([]);
  const order = useRef(new ReadOrder());
  // The catalog has its own order: a project's change never discards a printer read, nor the reverse.
  const printerOrder = useRef(new ReadOrder());
  const defaultWrites = useRef(0);
  const reading = useRef(false);
  const readAgain = useRef(false);
  const cursor = useRef(0);
  // Last accepted `objects.list` snapshot so incremental polls pass `since` (matching Mac Published.swift).
  const listSnapshot = useRef<ObjectListSnapshot | undefined>(undefined);
  // #691: per project, the events that said its design files changed in place; each read carries it to the stage.
  const designRevisions = useRef<Record<string, number>>({});
  const readObjects = useCallback(async () => {
    const prior = listSnapshot.current;
    let reply: ObjectListReply;
    if (prior?.snapshot) {
      try {
        reply = await call<ObjectListReply>("objects.list", { since: prior.snapshot });
      } catch {
        // Older companions reject `since` with a plain message (Tauri drops the wire error code).
        // Clear the cached cursor and retry a full list once; real connection errors still throw below.
        listSnapshot.current = undefined;
        reply = await call<ObjectListReply>("objects.list");
      }
    } else {
      reply = await call<ObjectListReply>("objects.list");
    }
    const merged = applyObjectList(reply, prior);
    if (merged) return merged;
    listSnapshot.current = undefined;
    const full = await call<ObjectListReply>("objects.list");
    return applyObjectList(full) ?? { snapshot: undefined, objects: full.objects };
  }, []);
  const read = useCallback(async () => {
    const ticket = order.current.begin();
    const printerTicket = printerOrder.current.begin();
    try {
      const [a, b] = await Promise.all([
        readObjects(),
        call<PrinterCatalog>("objects.printers"),
      ]);
      if (order.current.accept(ticket)) {
        listSnapshot.current = a;
        setProjects((old) =>
          a.objects.map((p) =>
            withDesignRevision(
              newerProject(
                old.find((x) => x.id === p.id),
                p,
              ),
              designRevisions.current,
            ),
          ),
        );
        setConnected(true);
        if (!hasCapabilities.current) {
          void call<{ capabilities?: Record<string, unknown> }>("status.get").then(
            (s) => {
              hasCapabilities.current = true;
              setCapabilities(s.capabilities ?? {});
            },
            () => {},
          );
        }
        setError("");
      }
      if (printerOrder.current.accept(printerTicket)) setCatalog(b);
    } catch (e) {
      setConnected(false);
      setError(String(e));
    }
  }, [readObjects]);
  const refresh = useCallback(async () => {
    // The read under way may have begun before the change this one is for (another device's default printer): read again.
    if (reading.current) {
      readAgain.current = true;
      return;
    }
    reading.current = true;
    try {
      do {
        readAgain.current = false;
        await read();
      } while (readAgain.current);
    } finally {
      reading.current = false;
    }
  }, [read]);
  /** #913: the companion keeps the choice and answers with the catalog that has it. */
  const setDefaultPrinter = useCallback(async (destinationId: string) => {
    const write = ++defaultWrites.current;
    try {
      const next = await call<PrinterCatalog>("printers.setDefault", { destinationId });
      if (!Array.isArray(next?.destinations)) throw new Error("The companion returned an invalid reply.");
      // Reads that began before this answer, and the answer to an earlier choice, are out of date.
      if (write === defaultWrites.current) {
        printerOrder.current.invalidate();
        setCatalog(next);
      }
      return next;
    } finally {
      // Another device may have chosen since: the read after the answer settles it.
      void refresh();
    }
  }, [refresh]);
  /** A read of the printers alone, which fails out loud, for a change nobody could confirm. */
  const reloadPrinters = useCallback(async () => {
    const ticket = printerOrder.current.begin();
    const next = await call<PrinterCatalog>("objects.printers");
    if (printerOrder.current.accept(ticket)) setCatalog(next);
    return next;
  }, []);
  const apply = useCallback((project: Project) => {
    order.current.invalidate();
    setProjects((all) =>
      [
        withDesignRevision(
          newerProject(
            all.find((p) => p.id === project.id),
            project,
          ),
          designRevisions.current,
        ),
        ...all.filter((p) => p.id !== project.id),
      ].sort((a, b) => b.createdAtMs - a.createdAtMs),
    );
  }, []);
  const mutate = useCallback(
    async (method: string, params: object = {}) => {
      order.current.invalidate();
      try {
        const result = await call<{ object?: Project }>(method, params);
        if (result.object) apply(result.object);
        return result;
      } finally {
        void refresh();
      }
    },
    [apply, refresh],
  );
  useEffect(() => {
    if (!enabled) {
      setQuestionsReady(false);
      setJobsReady(false);
      return;
    }
    let live = true;
    void refresh();
    const confirmations = async () => {
      try {
        const reply = await call<{ items: RawQuestion[] }>(
          "confirmations.list",
        );
        if (live) { setQuestions(reply.items); setQuestionsReady(true); }
      } catch {
        if (live) setQuestionsReady(false);
      }
    };
    void confirmations();
    let readingJobs = false;
    const jobsRead = async () => {
      if (readingJobs) return;
      readingJobs = true;
      try {
        const page = await call<{ items: typeof jobs }>("jobs.active");
        if (live) { setJobs(page.items); setJobsReady(true); }
      } catch {
        if (live) { setJobs([]); setJobsReady(false); }
      } finally {
        readingJobs = false;
      }
    };
    void jobsRead();
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let eventsConnected = true;
    const schedulePoll = () => {
      clearTimeout(pollTimer);
      if (!live) return;
      pollTimer = setTimeout(
        () => {
          if (!live) return;
          if (!document.hidden) {
            void refresh();
            void confirmations();
          }
          schedulePoll();
        },
        eventsConnected ? 30_000 : 5_000,
      );
    };
    schedulePoll();
    const jobsTimer = setInterval(() => {
      if (!document.hidden) void jobsRead();
    }, 15000);
    const events = async () => {
      while (live) {
        try {
          const page = await call<{
            next: number;
            events: { type: string; title: string; body: string; projectId?: string; data?: {mcpId?: string; keys?: string[]} }[];
            reset?: boolean;
            truncated?: boolean;
          }>("events.wait", {
            after: cursor.current,
            timeoutMs: 25000,
            limit: 100,
          });
          if (!live) return;
          if (!eventsConnected) {
            eventsConnected = true;
            schedulePoll();
          }
          cursor.current = page.next;
          designRevisions.current = noteDesignChanges(designRevisions.current, page.events);
          if (page.events.length || page.reset || page.truncated) {
            await refresh();
            await confirmations();
            setMcpEvents(old => mcpUpdateNotices(old, page.events));
            if (page.reset || page.truncated || page.events.some(event => event.type === "settings.changed")) {
              setSettingsVersion(v => v + 1);
            }
            for (const event of page.events) {
              if (event.type.startsWith("mcp.update.") && event.data?.mcpId) waits.current.note(event.data.mcpId, mcpPhase(event));
            }
          }
        } catch {
          if (live) {
            // The companion may come back as another version.
            hasCapabilities.current = false;
            if (eventsConnected) {
              eventsConnected = false;
              schedulePoll();
            }
            setConnected(false);
            await new Promise((resolve) => setTimeout(resolve, 3000));
            void refresh();
          }
        }
      }
    };
    void events();
    const foreground = () => {
      if (!document.hidden) {
        void refresh();
        void confirmations();
      }
    };
    document.addEventListener("visibilitychange", foreground);
    return () => {
      live = false;
      clearTimeout(pollTimer);
      clearInterval(jobsTimer);
      document.removeEventListener("visibilitychange", foreground);
    };
  }, [enabled, refresh]);
  return {
    projects,
    printers: catalog.destinations,
    defaultDestinationId: catalog.defaultDestinationId,
    questions,
    activityReady: questionsReady && jobsReady,
    error,
    connected,
    capabilities,
    eventNotice,
    mcpNotices,
    settingsVersion,
    recordMcpNotice,
    jobs,
    refresh,
    setDefaultPrinter,
    reloadPrinters,
    apply,
    mutate,
  };
}

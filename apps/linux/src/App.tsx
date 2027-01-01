import { useCallback, useEffect, useRef, useState } from "react";
import {
  call,
  host,
  importFiles,
  previewFile,
  pickInputs,
  importSelected,
  releaseInputs,
  type PickedInput,
} from "./bridge";
import { ModelStage, Picture } from "./Stage";
import { PlatePlanner, topLevelPlan, type PlatePlan } from "./PlatePlanner";
import { PrintSheet } from "./PrintSheet";
import { Library } from "./FilamentLibrary";
import { WhatsNew, useReleaseNotes } from "./WhatsNew";
import { ProjectView } from "./ProjectView";
import { Settings, Pairing, Printers } from "./Settings";
import { Question } from "./Question";
import { Action, Modal } from "./ui";
import {
  printerSummary,
  projectGroups,
  projectThumbnail,
  searchProject,
  searchSnippet,
  startersShown,
  words,
  rowWords,
  COPY_CHOICE,
  FIT_CHOICE,
  USE_EXISTING_SCAN,
  scannedLine,
  scansToReuse,
  FIT_SIZE_SOURCES,
  fitSizeDetail,
  fitMissing,
  makeFromScanParams,
  newProjectParams,
  type NewProjectKind,
  newFitChoice,
  type FitChoice,
} from "./domain";
import { useWorkspace } from "./useWorkspace";
import { useChangeQueue } from "./useChangeQueue";
import type { HostStatus, Printer, Project } from "./types";
import catalog from "../shared/catalog.json";
const vernierImage = new URL("../shared/vernier.png", import.meta.url).href;
export function App() {
  const [status, setStatus] = useState<HostStatus>();
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(true);
  const [preview, setPreview] = useState<Uint8Array>();
  const [selected, setSelected] = useState<string>();
  const [destination, setDestination] = useState<"projects" | "printers" | "materials">("projects");
  const [plan,setPlan] = useState<PlatePlan>();
  const [plate,setPlate] = useState<Project>();
  const [settingsTab, setSettingsTab] = useState<string>();
  const [creating, setCreating] = useState(false);
  /** New, holding a project's scan (design §3.3). */
  const [seed, setSeed] = useState<Project>();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [invitation, setInvitation] = useState<{
    qrPayload: string;
    expiresAt: number;
    code: string;
  }>();
  const workspace = useWorkspace(!!status?.running);
  const changes = useChangeQueue(
    workspace.projects,
    workspace.connected,
    workspace.mutate,
  );
  const current = workspace.projects.find((p) => p.id === selected);
  const closePairing = useCallback(() => setInvitation(undefined), []);
  const pair = async () => setInvitation(await call("pairing.create"));
  const readHost = async () => {
    setChecking(true);
    try {
      setStatus(await host("status"));
      setError("");
    } catch (e) {
      setError(String(e));
    } finally {
      setChecking(false);
    }
  };
  useEffect(() => {
    void readHost();
  }, []);
  useEffect(() => {
    const keyboard = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "n") {
        e.preventDefault();
        if (status?.running) setCreating(true);
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "f") {
        e.preventDefault();
        setDestination("projects");
        setSelected(undefined);
        setTimeout(() => document.getElementById("project-search")?.focus(), 0);
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "1") {
        e.preventDefault();
        setDestination("projects");
        setPreview(undefined);
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "2") {
        e.preventDefault();
        setDestination("printers");
        setSelected(undefined);
        setPreview(undefined);
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "3") {
        e.preventDefault();
        setDestination("materials");
        setSelected(undefined);
        setPreview(undefined);
      }
      if ((e.ctrlKey || e.metaKey) && e.key === ",") {
        e.preventDefault();
        setSettingsTab("General");
      }
    };
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, [status?.running]);
  const open = (p: Project) => {
    workspace.apply(p);
    setDestination("projects");
    setSelected(p.id);
  };
  const eligible = workspace.projects.filter(
    (p) =>
      (filter === "archived" ? p.archived : !p.archived) &&
      (filter !== "working" || ["touching-up", "printing"].includes(p.state)),
  );
  const printerStatus = printerSummary(workspace.printers, workspace.projects);
  const together = topLevelPlan(workspace.printers,workspace.projects,workspace.defaultDestinationId);
  const printing = workspace.jobs.some(j => j.kind === "print") ||
    workspace.printers.some(p => p.state === "printing") ||
    workspace.projects.some(p => p.state === "printing" || p.printConfirmation);
  const news = useReleaseNotes(status, !!status?.running && workspace.connected && workspace.activityReady &&
    destination === "projects" && !printing && !workspace.questions.length && !selected && !preview && !settingsTab && !creating &&
    !invitation && !plan && !plate);
  const visible = eligible.filter((p) => searchProject(p, search));
  const defaultPrinterControl = workspace.capabilities?.defaultPrinter === true ? {
    id: workspace.defaultDestinationId,
    choose: workspace.setDefaultPrinter,
    reload: workspace.reloadPrinters,
  } : undefined;
  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          ◈ <span>Counterpart</span>
        </div>
        <button
          className={`nav ${destination === "projects" && !selected ? "selected" : ""}`}
          onClick={() => {
            setDestination("projects");
            setSelected(undefined);
            setFilter("all");
            setPreview(undefined);
          }}
        >
          ⌂ Projects
        </button>
        <button
          className={`nav ${destination === "printers" ? "selected" : ""}`}
          aria-label={printerStatus.label}
          onClick={() => {
            setDestination("printers");
            setSelected(undefined);
            setPreview(undefined);
          }}
        >
          Printers{" "}
          {printerStatus.problems > 0 && (
            <span className="attention-badge">{printerStatus.problems}</span>
          )}
        </button>
        <button
          className={`nav ${destination === "materials" ? "selected" : ""}`}
          onClick={() => {
            setDestination("materials");
            setSelected(undefined);
            setPreview(undefined);
          }}
        >
          ◈ Materials
        </button>
        {status?.running && (
          <button className="new-sidebar" onClick={() => setCreating(true)}>
            + New project
          </button>
        )}
        {status?.running && together &&
          <button className="nav" onClick={()=>setPlan(together)}>Print Together…</button>}
        <div className="sidebar-projects">
          {projectGroups(workspace.projects).map((group) => (
            <section key={group.title} aria-label={group.title}>
              <h3>{group.title}</h3>
              {group.projects.map((p) => (
                <button
                  key={p.id}
                  className={destination === "projects" && selected === p.id ? "selected" : ""}
                  onClick={() => {
                    setDestination("projects");
                    setSelected(p.id);
                    setPreview(undefined);
                  }}
                >
                  {p.title}
                  <small>{rowWords(p)}</small>
                </button>
              ))}
            </section>
          ))}
        </div>
        <div className="sidebar-foot">
          {workspace.jobs.map(job => (
            <p key={job.id}>
              {job.projectName ?? (job.kind === "print" ? "Print handoff" : "Scan cleanup")} · {job.status}
            </p>
          ))}
          <p>
            <span
              className={`status-dot ${workspace.connected ? "connected" : ""}`}
            />
            {workspace.connected
              ? "Computer connected"
              : status?.running
                ? "Reconnecting…"
                : status?.configured
                  ? "Computer stopped"
                  : "Computer not set up"}
          </p>
          <p>{printerStatus.status}</p>
          <button className="nav" onClick={() => setSettingsTab("General")}>
            ⚙ Settings
          </button>
          <small>Your work stays on your computer.</small>
        </div>
      </aside>
      <main>
        {preview ? (
          <>
            <header>
              <h1>Model preview</h1>
              <button onClick={() => setPreview(undefined)}>
                Close preview
              </button>
            </header>
            <ModelStage bytes={preview} />
          </>
        ) : !status?.running ? (
          <>
            <header>
              <h1>Welcome to Counterpart</h1>
            </header>
            <section className="welcome">
              <div className="welcome-mark">◈</div>
              <h2>Make things that fit your life.</h2>
              <p>
                Connect your phone, bring an idea or scan, and make it real with
                your printer.
              </p>
              <Action
                className="primary"
                disabled={checking}
                run={async () => {
                  setError("");
                  const next = await host(
                    status?.configured ? "start" : "setup",
                  );
                  setStatus(next);
                  if (!next.running) {
                    setError(
                      "Setup is saved, but the companion has not started. Check again shortly. If it stays stopped, the companion needs attention before projects can connect.",
                    );
                  }
                }}
                onError={setError}
              >
                {status?.configured
                  ? "Start this computer"
                  : "Set up this computer"}
              </Action>
              <Action
                run={async () => {
                  const data = await previewFile();
                  if (data.length) setPreview(data);
                }}
              >
                Preview an STL file…
              </Action>
              {error && (
                <p role="alert" className="error">
                  {error}
                </p>
              )}
              <Action run={readHost}>Check again</Action>
              {status?.configured && (
                <Action
                  run={async () => {
                    setError("");
                    const next = await host("setup");
                    setStatus(next);
                    if (!next.running)
                      setError(
                        "Setup was repaired, but the companion has not started. Check again shortly.",
                      );
                  }}
                  onError={setError}
                >
                  Repair setup
                </Action>
              )}
              <small>
                Fusion and iCloud project sync are unavailable on Linux. Connect
                over your home network or Tailscale.
              </small>
            </section>
          </>
        ) : destination === "printers" ? (
          <>
            <header>
              <div>
                <h1>Printers</h1>
                <p>{printerStatus.status}</p>
              </div>
              <div className="toolbar">
                <button onClick={() => setSettingsTab("Printer Software")}>
                  Printer Software…
                </button>
              </div>
            </header>
            <section className="home">
              <Printers
                printers={workspace.printers}
                defaultPrinter={defaultPrinterControl}
                onRefresh={workspace.refresh}
                notices={workspace.mcpNotices}
                settingsVersion={workspace.settingsVersion}
                setNotice={workspace.recordMcpNotice}
              />
            </section>
          </>
        ) : destination === "materials" ? (
          <Library
            embedded
            settingsVersion={workspace.settingsVersion}
            printers={workspace.printers}
            defaultDestinationId={workspace.defaultDestinationId}
          />
        ) : selected ? (
          current ? (
            <ProjectView
              key={current.id}
              changes={changes}
              project={current}
              printers={workspace.printers}
              reloadPrinters={workspace.reloadPrinters}
              defaultDestinationId={workspace.defaultDestinationId}
              apply={workspace.apply}
              mutate={workspace.mutate}
              capabilities={workspace.capabilities}
              onBack={() => setSelected(undefined)}
              projects={workspace.projects}
              onOpenProject={(id) => { const p = workspace.projects.find((x) => x.id === id); if (p) open(p); }}
              onMakeFromScan={(p) => { setSeed(p); setCreating(true); }}
            />
          ) : (
            <section className="welcome">
              <h2>Project unavailable</h2>
              <p>
                {workspace.connected
                  ? "This project was removed or is no longer available."
                  : "Waiting for this computer to reconnect."}
              </p>
              <button onClick={() => setSelected(undefined)}>
                Back to projects
              </button>
            </section>
          )
        ) : (
          <>
            <header>
              <div>
                <h1>
                  {filter === "archived"
                    ? "Archive"
                    : filter === "working"
                      ? "In progress"
                      : "Projects"}
                </h1>
                <p>
                  {workspace.connected
                    ? "This computer is connected"
                    : "Connecting to this computer"}{" "}
                  · {printerStatus.status}
                </p>
              </div>
              <div className="toolbar">
                <Action run={pair}>Add a phone…</Action>
                <button className="primary" onClick={() => setCreating(true)}>
                  + New project
                </button>
              </div>
            </header>
            <section className="home">
              <div className="home-tools">
                <div className="filter-bar" role="tablist" aria-label="Project filters">
                  <button
                    role="tab"
                    aria-selected={filter === "all"}
                    className={filter === "all" ? "selected" : ""}
                    onClick={() => setFilter("all")}
                  >
                    All
                  </button>
                  <button
                    role="tab"
                    aria-selected={filter === "working"}
                    className={filter === "working" ? "selected" : ""}
                    onClick={() => setFilter("working")}
                  >
                    In progress
                    {workspace.projects.filter(
                      (p) => p.state === "printing" || p.state === "touching-up",
                    ).length > 0 && (
                      <span>
                        {" "}
                        {workspace.projects.filter(
                          (p) => p.state === "printing" || p.state === "touching-up",
                        ).length}
                      </span>
                    )}
                  </button>
                  <button
                    role="tab"
                    aria-selected={filter === "archived"}
                    className={filter === "archived" ? "selected" : ""}
                    onClick={() => setFilter("archived")}
                  >
                    Archive
                  </button>
                </div>
                <input
                  id="project-search"
                  type="search"
                  aria-label="Search projects and conversations"
                  placeholder="Search projects, requests, and notes"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                <Action run={workspace.refresh}>Refresh</Action>
                {visible.length < eligible.length && (
                  <div role="status" className="search-summary">
                    <span>
                      {visible.length} of {eligible.length} projects match “
                      {search}”
                    </span>
                    <button onClick={() => setSearch("")}>Show All</button>
                  </div>
                )}
              </div>
              {workspace.error && (
                <p role="alert" className="notice">
                  {workspace.error} Existing work is retained. Requests are
                  never replayed automatically.
                </p>
              )}
              {workspace.eventNotice && (
                <p role="status" className="notice">
                  {workspace.eventNotice}
                </p>
              )}
              <div className="project-grid">
                {visible.map((p) => (
                  <button
                    className="project-card"
                    key={p.id}
                    onClick={() => setSelected(p.id)}
                  >
                    <Picture
                      id={p.id}
                      path={projectThumbnail(p)}
                      revision={p.updatedAtMs}
                      alt={p.title}
                    />
                    <div>
                      <h3>{p.title}</h3>
                      <p>{words(p)}</p>
                      <SearchReason project={p} search={search} />
                    </div>
                  </button>
                ))}
              </div>
              {visible.length === 0 && (
                <div className="empty">
                  <h2>
                    {search
                      ? "No matching projects"
                      : filter === "all"
                        ? "What will you make?"
                        : "Nothing here yet"}
                  </h2>
                  <p>
                    {search
                      ? "Search includes the conversation and notes."
                      : "Start with an idea, a scan from your phone, or an original model file."}
                  </p>
                </div>
              )}
              {startersShown({ search, filter }) && (
                <>
                  <div className="section-head">
                    <div>
                      <h2>A little help getting started</h2>
                      <p>Useful tools for better scans and a better fit.</p>
                    </div>
                  </div>
                  <div className="starter-grid">
                    {catalog.map((starter) => (
                      <article className="starter" key={starter.id}>
                        {starter.id === "long-vernier-caliper" ? (
                          <img
                            src={vernierImage}
                            alt={starter.title}
                          />
                        ) : (
                          <div className="starter-symbol" aria-hidden>
                            ◎
                          </div>
                        )}
                        <div>
                          <h3>{starter.title}</h3>
                          <p>{starter.summary}</p>
                          <small>
                            {starter.detail} · {starter.designer}
                          </small>
                          <Action
                            run={async () => {
                              const r = await workspace.mutate(
                                "objects.addStarter",
                                { starterId: starter.id },
                              );
                              if (r.object) open(r.object);
                            }}
                          >
                            Start this project
                          </Action>
                        </div>
                      </article>
                    ))}
                  </div>
                </>
              )}
            </section>
          </>
        )}
      </main>
      {news.open && <WhatsNew onClose={()=>news.setOpen(false)}
        library={()=>{news.setOpen(false); setDestination("materials"); setSelected(undefined);}}
        printers={()=>{news.setOpen(false); setDestination("printers"); setSelected(undefined);}} />}
      {plan && <PlatePlanner plan={plan} printers={workspace.printers} finish={made=>{
        setPlan(undefined);
        if (made) { open(made); setPlate(made); }
      }} />}
      {plate && <PrintSheet createdPlate project={workspace.projects.find(p=>p.id===plate.id) ?? plate}
        printers={workspace.printers} reloadPrinters={workspace.reloadPrinters} projects={workspace.projects} defaultDestinationId={workspace.defaultDestinationId}
        capabilities={workspace.capabilities} apply={workspace.apply} onClose={()=>setPlate(undefined)} />}
      {settingsTab && (
        <Settings
          initialTab={settingsTab}
          onWhatsNew={()=>{setSettingsTab(undefined); news.setOpen(true);}}
          printers={workspace.printers}
          mcpNotices={workspace.mcpNotices}
          settingsVersion={workspace.settingsVersion}
          recordMcpNotice={workspace.recordMcpNotice}
          onClose={() => {
            setSettingsTab(undefined);
            void readHost();
          }}
          onRefresh={workspace.refresh}
          defaultPrinter={defaultPrinterControl}
          onPair={pair}
        />
      )}{" "}
      {creating && (
        <NewProject
          seed={seed}
          projects={workspace.projects}
          printers={workspace.printers}
          defaultDestinationId={workspace.defaultDestinationId}
          capabilities={workspace.capabilities}
          onClose={() => { setCreating(false); setSeed(undefined); }}
          onCreated={(p) => {
            workspace.apply(p);
            open(p);
            setCreating(false);
            setSeed(undefined);
          }}
        />
      )}
      {invitation && <Pairing invitation={invitation} onClose={closePairing} />}{" "}
      {(workspace.questions[0] ||
        workspace.projects.some((p) => p.printConfirmation)) && (
        <ConfirmationInbox
          question={workspace.questions[0]}
          project={workspace.projects.find((p) => p.printConfirmation)}
          mutate={workspace.mutate}
        />
      )}
    </div>
  );
}
function printerOptionLabel(printer: Printer) {
  const model = printer.model?.trim();
  return model && !printer.name.toLowerCase().includes(model.toLowerCase())
    ? `${printer.name} (${model})`
    : printer.name;
}
function NewProject({
  onClose,
  onCreated,
  seed: initialSeed,
  projects = [],
  printers = [],
  defaultDestinationId,
  capabilities,
}: {
  onClose: () => void;
  onCreated: (p: Project) => void;
  /** A project whose scan this one is made from ("Make something else from this scan", design §3.3). */
  seed?: Project;
  projects?: Project[];
  printers?: Printer[];
  defaultDestinationId?: string;
  capabilities?: Record<string, unknown>;
}) {
  const [seed, setSeed] = useState<Project | undefined>(initialSeed);
  const [instructions, setInstructions] = useState("");
  // Nothing is chosen for the person (#867): no kind is sent until they pick one; a second tap clears it.
  const [kind, setKind] = useState<NewProjectKind>();
  // A kept scan asks first what it becomes: nothing is chosen for the person.
  const [scanUse, setScanUse] = useState<"fit" | "copy">();
  // A fit's exact size, as the iPhone and the Mac ask it: starts on "Use scan", the thing it must fit.
  const [fitChoice, setFitChoice] = useState<FitChoice>(newFitChoice);
  const [url, setUrl] = useState("");
  // Only an explicit user selection is sent; leaving the picker on default omits destinationId
  // so the companion's offline-printer recovery stays intact.
  const [explicitDestinationId, setExplicitDestinationId] = useState<string>();
  const [draft, setDraft] = useState<Project>();
  const [seededDraft, setSeededDraft] = useState<Project>();
  const [seedSubmitting, setSeedSubmitting] = useState(false);
  const [seedPicking, setSeedPicking] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const [inputs, setInputs] = useState<PickedInput[]>([]);
  const [reasoningEffort, setReasoningEffort] = useState<string>("");
  const [error, setError] = useState("");
  const defaultListedId =
    (defaultDestinationId && printers.some((p) => p.id === defaultDestinationId)
      ? defaultDestinationId
      : printers[0]?.id) ?? "";
  const resolvedExplicitId =
    printers.length > 1 && explicitDestinationId && printers.some((p) => p.id === explicitDestinationId)
      ? explicitDestinationId
      : undefined;
  const displayedDestinationId = resolvedExplicitId ?? defaultListedId;
  const supportsTargetOnCreate = capabilities?.targetPrinterOnCreate === true;
  const supportsMakeFromScanPhotos = capabilities?.makeFromScanPhotos === true;
  const targetPrinterField = printers.length > 1 && (
    <label className="field">
      Target printer
      <select
        aria-label="Target printer"
        data-testid="new-project-target-printer"
        value={displayedDestinationId}
        disabled={!!draft || !!seededDraft || seedSubmitting}
        onChange={(e) => setExplicitDestinationId(e.target.value)}
      >
        {printers.map((p) => (
          <option key={p.id} value={p.id}>
            {printerOptionLabel(p)}
          </option>
        ))}
      </select>
    </label>
  );
  const reasoningEffortField = (
    <label className="field">
      Reasoning level
      <select
        aria-label="Reasoning level"
        data-testid="new-project-reasoning-effort"
        value={reasoningEffort}
        disabled={!!draft || !!seededDraft || seedSubmitting}
        onChange={(e) => setReasoningEffort(e.target.value)}
      >
        <option value="">Default</option>
        <option value="low">Low</option>
        <option value="medium">Medium</option>
        <option value="high">High</option>
        <option value="xhigh">Extra high</option>
      </select>
    </label>
  );
  if (seed) {
    const fitWithoutWords = scanUse === "fit" && !instructions.trim();
    const sizeMissing = scanUse === "fit" ? fitMissing(fitChoice) : undefined;
    const seedPhotos = inputs.filter((i) => i.kind === "photos");
    const locked = !!seededDraft || seedSubmitting || seedPicking;
    const closeSeed = () => {
      if (seedSubmitting || seedPicking) return;
      if (inputs.length) void releaseInputs(inputs.map((i) => i.token));
      onClose();
    };
    return (
      <Modal title="New project" onClose={closeSeed}>
        <div className="seed-scan">
          <Picture id={seed.id} path={seed.pictures?.scan ?? seed.picture} alt={`The scan from ${seed.title}`} />
          <div>
            <h3>What should this scan become?</h3>
            <p className="muted">{seed.title} · {scannedLine(seed)}</p>
          </div>
          {!initialSeed && !locked && <button onClick={() => { setSeed(undefined); setSeededDraft(undefined); setScanUse(undefined); setFitChoice(newFitChoice()); }}>Remove</button>}
        </div>
        <div className="segmented">
          {([["copy", COPY_CHOICE], ["fit", FIT_CHOICE]] as const).map(([v, l]) => (
            <button key={v} aria-pressed={scanUse === v} disabled={locked} onClick={() => setScanUse(v)}>{l}</button>
          ))}
        </div>
        {scanUse === "fit" && (
          <div className="field">
            Exact size
            <div className="segmented">
              {FIT_SIZE_SOURCES.map(([v, l]) => (
                <button key={v} aria-pressed={fitChoice.source === v} disabled={locked} onClick={() => setFitChoice({ ...fitChoice, source: v })}>{l}</button>
              ))}
            </div>
            <p className="muted">{fitSizeDetail(fitChoice.source)}</p>
            {fitChoice.source === "measured" && (
              <div className="fit-sides">
                {(["longest", "middle", "shortest"] as const).map((edge) => (
                  <label key={edge} className="field">
                    {edge.charAt(0).toUpperCase() + edge.slice(1)} (mm)
                    <input inputMode="decimal" disabled={locked} value={fitChoice[edge]} placeholder="0"
                      onChange={(e) => setFitChoice({ ...fitChoice, [edge]: e.target.value })} />
                  </label>
                ))}
              </div>
            )}
            {sizeMissing && <p className="error">{sizeMissing}</p>}
          </div>
        )}
        <label className="field">
          What do you need?
          <textarea autoFocus disabled={locked} value={instructions} maxLength={8000}
            placeholder={scanUse === "copy" ? "Copy this. Close up the bottom." : "A belt case for it…"}
            onChange={(e) => setInstructions(e.target.value)} />
        </label>
        <div className="actions">
          <Action
            disabled={seedSubmitting || seedPicking || seedPhotos.length >= 24}
            onError={setError}
            run={async () => {
              setSeedPicking(true);
              try {
                const picked = await pickInputs("photos");
                if (!mountedRef.current) {
                  if (picked.length) void releaseInputs(picked.map((i) => i.token));
                  return;
                }
                const room = Math.max(0, 24 - seedPhotos.length);
                const keep = picked.slice(0, room);
                const overflow = picked.slice(room);
                if (overflow.length) void releaseInputs(overflow.map((i) => i.token));
                if (keep.length) setInputs((all) => [...all, ...keep]);
              } finally {
                if (mountedRef.current) setSeedPicking(false);
              }
            }}
          >
            Add photos{seedPhotos.length ? ` (${seedPhotos.length})` : ""}…
          </Action>
        </div>
        {seedPhotos.length > 0 && (
          <div className="selected-inputs">
            {seedPhotos.map((i) => (
              <p key={i.token}>
                {i.name}{" "}
                <button
                  type="button"
                  disabled={seedSubmitting || seedPicking}
                  onClick={() => {
                    void releaseInputs([i.token]);
                    setInputs((all) => all.filter((x) => x.token !== i.token));
                  }}
                >
                  Remove
                </button>
              </p>
            ))}
          </div>
        )}
        {targetPrinterField}
        {reasoningEffortField}
        <p className="muted">
          {scanUse ? "Your computer copies this scan, its photos and its checked sizes into a new project. The project it came from stays as it is."
            : "Choose what this scan becomes, then add anything your computer should know."}
        </p>
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button disabled={seedSubmitting || seedPicking} onClick={closeSeed}>Cancel</button>
          <Action className="primary" disabled={!scanUse || fitWithoutWords || !!sizeMissing || seedPicking} onError={setError}
            run={async () => {
              setSeedSubmitting(true);
              try {
                let targetToSend: string | undefined;
                if (resolvedExplicitId) {
                  if (supportsTargetOnCreate) {
                    targetToSend = resolvedExplicitId;
                  } else if (resolvedExplicitId !== defaultListedId) {
                    throw new Error(
                      "Update Counterpart on this computer to choose a target printer when making something from an existing scan.",
                    );
                  }
                }
                if (seedPhotos.length > 0 && !supportsMakeFromScanPhotos) {
                  throw new Error(
                    "Update Counterpart on this computer to attach extra photos when making something from an existing scan.",
                  );
                }
                const hadDeferred = !!seededDraft;
                const deferred = hadDeferred || seedPhotos.length > 0;
                let object = seededDraft;
                if (object) {
                  const latest = await call<{ object: Project }>("objects.get", { id: object.id });
                  object = latest.object;
                  setSeededDraft(object);
                } else {
                  const created = await call<{ object: Project }>(
                    "objects.makeFromScan",
                    makeFromScanParams(seed.id, scanUse!, instructions, fitChoice, targetToSend, deferred, deferred ? undefined : (reasoningEffort || undefined)),
                  );
                  object = created.object;
                  if (deferred) setSeededDraft(object);
                }
                let finalObject = object;
                if (seedPhotos.length > 0) {
                  const tokens = seedPhotos.map((i) => i.token);
                  const tokenSet = new Set(tokens);
                  try {
                    const imported = await importSelected(object.id, tokens);
                    if (imported.object) {
                      finalObject = imported.object;
                      setSeededDraft(imported.object);
                    }
                    if (imported.errors.length) throw new Error(imported.errors.join("\n"));
                  } finally {
                    // import_selected consumes the picker grants up front; remove them so a retry never submits expired tokens.
                    setInputs((all) => all.filter((x) => !tokenSet.has(x.token)));
                  }
                }
                const needsStart =
                  finalObject.state === "new" ||
                  ((finalObject.state === "touching-up" || finalObject.state === "failed") && !finalObject.scan);
                if (deferred && needsStart) {
                  const started = await call<{ object: Project }>("objects.start", {
                    id: object.id,
                    ...(reasoningEffort ? { reasoningEffort } : {}),
                  });
                  finalObject = started.object;
                }
                setSeededDraft(undefined);
                onCreated(finalObject);
              } finally {
                setSeedSubmitting(false);
              }
            }}>
            {!scanUse ? "Choose what this scan becomes" : fitWithoutWords ? "Say what it should hold or fit" : scanUse === "copy" ? COPY_CHOICE : "Make it"}
          </Action>
        </div>
      </Modal>
    );
  }
  const create = async () => {
    let object = draft;
    const sendOnCreate = !!resolvedExplicitId && supportsTargetOnCreate;
    const selectAfterCreate = !!resolvedExplicitId && !sendOnCreate && resolvedExplicitId !== defaultListedId;
    if (!object) {
      const created = await call<{ object: Project }>(
        "objects.create",
        newProjectParams(instructions, kind, url, sendOnCreate ? resolvedExplicitId : undefined),
      );
      object = created.object;
      // Retain the draft immediately so a failed selectPrinter retries on this same draft instead of duplicating it.
      setDraft(object);
    }
    if (selectAfterCreate && resolvedExplicitId && object.printerDestinationId !== resolvedExplicitId) {
      const selected = await call<{ object: Project }>("objects.selectPrinter", {
        id: object.id,
        destinationId: resolvedExplicitId,
      });
      object = selected.object;
      setDraft(object);
    }
    if (inputs.length) {
      const tokens = inputs.map((i) => i.token);
      setInputs([]);
      const imported = await importSelected(object.id, tokens);
      if (imported.object) setDraft(imported.object);
      if (imported.errors.length) throw new Error(imported.errors.join("\n"));
      return imported.object ?? object;
    }
    return object;
  };
  return (
    <Modal title="New project" onClose={onClose}>
      <div className="segmented">
        {([
          ["fit", "Make something that fits"],
          ["copy", "Copy an object"],
          ["published", "Print a published model"],
        ] as const).map(([v, l]) => (
          <button
            key={v}
            disabled={!!draft}
            aria-pressed={kind === v}
            onClick={() => setKind(kind === v ? undefined : v)}
          >
            {l}
          </button>
        ))}
      </div>
      <label className="field">
        What do you need?
        <textarea
          autoFocus
          value={instructions}
          disabled={!!draft}
          maxLength={8000}
          placeholder="Describe it, scan it, or both. Your computer can look up published sizes."
          onChange={(e) => setInstructions(e.target.value)}
        />
      </label>
      {kind === "published" && (
        <label className="field">
          Designer’s model page
          <input
            type="url"
            value={url}
            disabled={!!draft}
            placeholder="https://makerworld.com/…"
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
      )}
      {targetPrinterField}
      {reasoningEffortField}
      <p className="muted">
        Photos and originals stay with this project. Use your paired phone to
        scan an object.
      </p>
      <div className="actions">
        {(["photos", "model", "scan"] as const).map((k) => (
          <Action
            key={k}
            disabled={kind === "published" && !url}
            onError={setError}
            run={async () => {
              if (draft) {
                const r = await importFiles(draft.id, k);
                if (r.object) setDraft(r.object);
                if (r.errors.length) throw new Error(r.errors.join("\n"));
              } else {
                const picked = await pickInputs(k);
                setInputs((all) => [...all, ...picked]);
              }
            }}
          >
            Add {k === "model" ? "originals" : k}…
          </Action>
        ))}
      </div>
      {!draft && !inputs.length && scansToReuse(projects).length > 0 && (
        <section className="reuse-scans" aria-label={USE_EXISTING_SCAN}>
          <h3>{USE_EXISTING_SCAN}</h3>
          <div className="reuse-scan-row">
            {scansToReuse(projects).map((p) => (
              <button key={p.id} className="reuse-scan" onClick={() => { setSeed(p); setScanUse(undefined); setError(""); }}>
                <Picture id={p.id} path={p.pictures?.scan ?? p.picture} alt="" />
                <strong>{p.title}</strong>
                <span className="muted">{scannedLine(p)}</span>
              </button>
            ))}
          </div>
        </section>
      )}
      {inputs.length > 0 && (
        <div className="selected-inputs">
          {inputs.map((i) => (
            <p key={i.token}>
              {i.name}{" "}
              <button
                onClick={() => {
                  void releaseInputs([i.token]);
                  setInputs((all) => all.filter((x) => x.token !== i.token));
                }}
              >
                Remove
              </button>
            </p>
          ))}
        </div>
      )}
      {draft && (
        <p>
          {draft.photos.length} photos · {draft.files?.original.length ?? 0}{" "}
          original files. Draft saved.
        </p>
      )}
      {error && <p className="error">{error}</p>}
      <div className="dialog-actions">
        <button onClick={onClose}>
          {draft ? "Keep draft & close" : "Cancel"}
        </button>
        <Action
          className="primary"
          disabled={
            !draft && !inputs.length && !instructions.trim() && !url.trim()
          }
          onError={setError}
          run={async () => {
            const p = await create();
            if (p.current || p.ask?.status === "open") {
              onCreated(p);
              return;
            }
            try {
              const r = await call<{ object: Project }>("objects.start", {
                id: p.id,
                ...(reasoningEffort ? { reasoningEffort } : {}),
              });
              onCreated(r.object);
            } catch (e) {
              setDraft(p);
              throw e;
            }
          }}
        >
          Make it
        </Action>
      </div>
    </Modal>
  );
}

function ConfirmationInbox({
  question,
  project,
  mutate,
}: {
  question?: import("./types").RawQuestion;
  project?: Project;
  mutate: (m: string, p: object) => Promise<unknown>;
}) {
  const raw = question ?? project!.printConfirmation!;
  const [answered, setAnswered] = useState<string>();
  const [error, setError] = useState("");
  const answer = async (value: object) => {
    if (question)
      await call("confirmations.answer", { id: raw.id, answer: value });
    else
      await mutate("objects.answerPrintConfirmation", {
        id: project!.id,
        confirmationId: raw.id,
        answer: value,
      });
    setAnswered(raw.id);
  };
  if (answered === raw.id) return null;
  return (
    <Modal
      key={raw.id}
      title="Your printer needs you"
      onClose={() =>
        void answer({ action: "cancel" }).catch((e) => setError(String(e)))
      }
    >
      <Question key={raw.id} raw={raw} answer={answer} />
      {error && <p className="error">{error}</p>}
    </Modal>
  );
}

/** Why a search found a project whose title doesn't say (first look U10): the matching words, marked. */
function SearchReason({ project, search }: { project: Project; search: string }) {
  const snippet = searchSnippet(project, search);
  if (!snippet) return null;
  const [from, to] = snippet.match;
  return (
    <p className="search-reason" data-testid="search-reason">
      {snippet.text.slice(0, from)}
      <mark>{snippet.text.slice(from, to)}</mark>
      {snippet.text.slice(to)}
    </p>
  );
}

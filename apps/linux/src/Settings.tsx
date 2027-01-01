import { FilamentLibrary, ScanSlotPhoto } from "./FilamentLibrary";
import { addressField, AUTO_UPDATE_LABEL, AUTO_UPDATE_WORDS, autoUpdatePatch, autoUpdateSwitch, folderModel, keepFields, mcpMoveNotice, mcpPackageIds, isDefaultPrinter, isMonitoring, printerSoftwareRow, printerStatus, resolvedPrinter, obtainControl, obtainValue, setupField, slicerControls, slotUpdateOutcome, typeSerial, codeEngineRow, type CodeEngineView } from "./domain";
import { deviceConnected } from "./device-presence";
import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { mcpUpdateNotice, mcpPhase, type McpPhase } from "./domain";
import { listFilaments, printerFilaments, setPrinterSlot, type PrinterFilaments, call, host, storeCredential, openLink, exportDiagnostics, readPrinterSoftware, uncertainWrite, writeMessage } from "./bridge";
import type { ObtainStep, SpareFilament } from "./types";
import { invoke } from "@tauri-apps/api/core";
import { Action, Modal, SpoolRack, Swatch } from "./ui";
import type {
  CompanionSettings,
  HostStatus,
  McpPackage,
  ModelChoice,
  LoginKind,
  ModelRecord,
  Printer,
  PrinterCatalog,
  ReasoningEffort,
  Route,
  SetupOptions,
} from "./types";
export function Pairing({
  invitation,
  onClose,
}: {
  invitation: { qrPayload: string; expiresAt: number; code: string };
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [src, setSrc] = useState("");
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    ref.current?.showModal();
    void QRCode.toDataURL(invitation.qrPayload, {
      width: 420,
      margin: 3,
      errorCorrectionLevel: "M",
    }).then(setSrc);
    const timer = setTimeout(
      () => setExpired(true),
      Math.max(0, invitation.expiresAt - Date.now()),
    );
    let live = true;
    const check = setInterval(() => {
      void call<{ active: boolean }>("pairing.isActive", {
        code: invitation.code,
      }).then(
        (r) => {
          if (live && !r.active) onClose();
        },
        () => {},
      );
    }, 3000);
    return () => {
      live = false;
      clearTimeout(timer);
      clearInterval(check);
    };
  }, [invitation, onClose]);
  return (
    <dialog
      className="qr-only"
      ref={ref}
      aria-label="Connect a phone. Scan this QR code. Press Escape to close."
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      {expired ? (
        <p>Pairing code expired. Press Escape and add a phone again.</p>
      ) : src ? (
        <img
          src={src}
          alt="Scan this code with your phone to connect to this computer"
        />
      ) : (
        <p>Creating QR code…</p>
      )}
    </dialog>
  );
}
/** The default printer as the companion keeps it. Absent when the companion is too old to change it. */
export interface DefaultPrinterControl {
  id?: string;
  choose: (destinationId: string) => Promise<PrinterCatalog>;
  reload: () => Promise<PrinterCatalog>;
}
function normalizeSettingsTab(tab: string): string {
  switch (tab) {
    case "Printers":
      return "Printer Software";
    case "Model access":
      return "AI & Design";
    case "Devices":
      return "Phones & iPads";
    case "About":
      return "Help & About";
    default:
      return tab;
  }
}

export function Settings({
  initialTab = "Printer Software",
  onWhatsNew,
  printers,
  defaultPrinter,
  onClose,
  onRefresh,
  onPair,
  mcpNotices,
  settingsVersion = 0,
  recordMcpNotice,
}: {
  initialTab?: string;
  onWhatsNew?: () => void;
  printers: Printer[];
  defaultPrinter?: DefaultPrinterControl;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onPair: () => Promise<void>;
  mcpNotices: Record<string, string>;
  settingsVersion?: number;
  recordMcpNotice: (id: string, words: string, begins?: boolean, phase?: McpPhase) => void;
}) {
  const [tab, setTab] = useState(() => normalizeSettingsTab(initialTab));
  return (
    <Modal title="Settings" onClose={onClose} wide>
      <div className="settings-layout">
        <nav aria-label="Settings sections">
          {["General", "Phones & iPads", "AI & Design", "Printer Software", "Help & About"].map(
            (t) => (
              <button
                key={t}
                aria-current={t === tab ? "page" : undefined}
                onClick={() => setTab(t)}
              >
                {t}
              </button>
            ),
          )}
        </nav>
        <section>
          {tab === "General" && <General />}
          {tab === "Phones & iPads" && <Devices onPair={onPair} />}{" "}
          {tab === "AI & Design" && <Models />}
          {tab === "Printer Software" && (
            <Printers printers={printers} defaultPrinter={defaultPrinter} onRefresh={onRefresh} notices={mcpNotices} settingsVersion={settingsVersion} setNotice={recordMcpNotice} />
          )}{" "}
          {tab === "Help & About" && (
            <>
              <h3>Counterpart for Linux</h3>
              <p>
                Make things that fit your life. Your projects and scans stay on
                this computer.
              </p>
              <p>
                Fusion and CloudKit are unavailable on Linux. Phones connect
                through the local network or Tailscale with the companion’s
                pinned identity.
              </p>
              <Action
                run={() => openLink("https://counterpart.dtmont.com/help.html")}
              >
                Open guide
              </Action>
              <Action
                run={() =>
                  openLink("https://counterpart.dtmont.com/help.html#privacy")
                }
              >
                Privacy
              </Action>
              <Action
                run={() =>
                  openLink("https://counterpart.dtmont.com/help.html#report")
                }
              >
                Report a problem
              </Action>
              {onWhatsNew && <button onClick={onWhatsNew}>What’s New</button>}
              <Diagnostics />
              <p>
                Scan rig by Kass 3D. Vernier caliper by 3D Print Masters
                Hub. Their original files and licenses stay with their model
                pages.
              </p>
            </>
          )}
        </section>
      </div>
    </Modal>
  );
}
/** #799, Export Diagnostics on Linux, beside the guide; the same companion part the Mac's ZIP holds. */
function Diagnostics() {
  const [saved, setSaved] = useState("");
  return (
    <>
      <h3>Diagnostics</h3>
      <p>
        A ZIP of the companion’s event log, your printers, their printer
        software and its own diagnostics. It removes the tokens, keys and
        email addresses it recognises; look before you send. Nothing is sent
        anywhere.
      </p>
      <Action
        run={async () => {
          setSaved("");
          const result = await exportDiagnostics();
          if (result.saved)
            setSaved(
              result.companion
                ? `Saved ${result.name ?? "the ZIP"}.`
                : `Saved ${result.name ?? "the ZIP"}, without the companion’s part: it didn’t answer. Its notes.txt says so.`,
            );
        }}
      >
        Export Diagnostics…
      </Action>
      {saved && <p role="status">{saved}</p>}
    </>
  );
}
function General() {
  const [settings, setSettings] = useState<CompanionSettings>();
  const [status, setStatus] = useState<HostStatus>();
  const [error, setError] = useState("");
  useEffect(() => {
    void host("status").then(setStatus, (e) => setError(String(e)));
    void call<{ settings: CompanionSettings }>("settings.get").then(
      (r) => setSettings(r.settings),
      (e) => setError(String(e)),
    );
  }, []);
  return (
    <>
      <h3>This computer</h3>
      <p>
        {status?.running
          ? "The companion is running. Jobs continue when you close this window."
          : "The companion is stopped."}
      </p>
      <div className="actions">
        <Action run={async () => setStatus(await host("start"))}>
          Start companion
        </Action>
        <Action run={async () => setStatus(await host("setup"))}>
          Repair setup
        </Action>
        <Action
          run={async () => {
            if (
              !window.confirm(
                "Stop the companion? Active design work will be interrupted and phones will disconnect.",
              )
            )
              return;
            setStatus(await host("stop"));
          }}
        >
          Stop companion…
        </Action>
      </div>
      <label className="field">
        Print milestone notifications
        <select
          disabled={!settings}
          value={settings?.milestones ?? "off"}
          onChange={(e) =>
            void call<{ settings: CompanionSettings }>("settings.set", {
              milestones: e.target.value,
            }).then(
              (r) => setSettings(r.settings),
              (e) => setError(String(e)),
            )
          }
        >
          {[
            ["off", "Off"],
            ["50", "Halfway"],
            ["25-50-75", "25%, 50%, 75%"],
            ["every-10", "Every 10%"],
          ].map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      </label>
      <p className="muted">
        The user service starts with your desktop session. Linux has no Dock or
        iCloud notification relay. Sleep prevention and desktop notifications
        depend on host support; no unsupported switches are shown.
      </p>
      {error && <p className="error">{error}</p>}
    </>
  );
}
function Models() {
  return (
    <>
      <ModelAccess />
      <hr />
      <h3>Design engine</h3>
      <CodeEngine />
    </>
  );
}

export function ModelAccess() {
  const [record, setRecord] = useState<ModelRecord>();
  const [kind, setKind] = useState("none");
  const [provider, setProvider] = useState<"anthropic" | "openai" | "openrouter">("openai");
  const [model, setModel] = useState("");
  const [url, setUrl] = useState("");
  const [effort, setEffort] = useState<ReasoningEffort | "">("");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const load = (r: ModelRecord) => {
    setRecord(r);
    setKind(r.automatic ? "automatic" : r.choice.kind);
    setEffort("reasoningEffort" in r.choice && r.choice.reasoningEffort ? r.choice.reasoningEffort : "");
    setError("");
    if (r.choice.kind === "api") {
      setProvider(r.choice.provider);
      setModel(r.choice.model);
    }
    if (r.choice.kind === "endpoint") {
      setUrl(r.choice.url);
      setModel(r.choice.model);
    }
  };
  useEffect(() => {
    void call<ModelRecord>("modelAccess.get").then(load, (e) =>
      setError(String(e)),
    );
  }, []);
  useEffect(() => {
    if (record?.check?.state !== "checking") return;
    let live = true;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const next = await call<ModelRecord>("modelAccess.get");
        if (!live) return;
        if (next.revision !== record.revision) {
          load(next);
          setSecret("");
          return;
        }
        setRecord(next);
        if (next.check?.state === "checking" && ++attempts < 36)
          timer = setTimeout(refresh, Math.min(attempts + 1, 5) * 1000);
      } catch (error) {
        if (live) setError(String(error));
      }
    };
    timer = setTimeout(refresh, 1000);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [record?.check?.state, record?.revision]);
  const savedKind = record?.automatic ? "automatic" : record?.choice.kind;
  return (
    <>
      <h3>Your model access</h3>
      <p>
        Choose the account or provider that does design and cleanup. Keys are
        stored by the native host in Secret Service, bound to this exact
        provider, endpoint and model.
      </p>
      <label className="field">
        Use
        <select
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
            setSecret("");
          }}
        >
          {record?.logins ? (
            <>
              <option value="automatic">
                {record.automatic ? 'Automatic · ' + (record.modelLabel ?? "No login found") : "Automatic"}
              </option>
              {record.logins.map(({ kind, provider, label }) => (
                <option key={kind} value={kind}>{provider} · {label}</option>
              ))}
            </>
          ) : (
            <>
              <option value="claude-code">Claude Code</option>
              <option value="codex-cli">Codex CLI</option>
            </>
          )}
          <option value="none">Off</option>
          <option value="api">API provider</option>
          <option value="endpoint">OpenAI-compatible endpoint</option>
        </select>
      </label>
      {kind === "api" && (
        <label className="field">
          Provider
          <select
            value={provider}
            onChange={(e) => {
              const next = e.target.value as typeof provider;
              setProvider(next);
              setSecret("");
              if (next === "openrouter" && !model.trim()) setModel("anthropic/claude-sonnet-4.6");
            }}
          >
            <option value="openai">OpenAI</option>
            <option value="anthropic">Anthropic</option>
            <option value="openrouter">OpenRouter</option>
          </select>
        </label>
      )}
      {kind !== "none" && (
        <label className="field">
          Reasoning level
          <select
            value={effort}
            onChange={(e) => setEffort(e.target.value as ReasoningEffort | "")}
          >
            <option value="">Default</option>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="xhigh">Extra high</option>
          </select>
        </label>
      )}
      {kind === "endpoint" && (
        <label className="field">
          Endpoint URL
          <input
            type="url"
            value={url}
            placeholder="https://openrouter.ai/api/v1"
            onChange={(e) => {
              setUrl(e.target.value);
              setSecret("");
            }}
          />
          <small>
            OpenRouter or an OpenAI-compatible local service. Plain HTTP is
            intended for local services.
          </small>
        </label>
      )}
      {(kind === "api" || kind === "endpoint") && (
        <>
          <label className="field">
            Model
            <input
              value={model}
              placeholder="Provider’s model identifier"
              onChange={(e) => setModel(e.target.value)}
            />
          </label>
          <label className="field">
            API key{kind === "endpoint" ? " (optional for local servers)" : ""}
            <input
              type="password"
              autoComplete="off"
              value={secret}
              placeholder="Stored only in Secret Service"
              onChange={(e) => setSecret(e.target.value)}
            />
          </label>
        </>
      )}
      <p className="muted">
        {record?.logins && "Automatic uses the first available login in the order shown. Pick one to keep using it. "}
        Test connection sends a small request.
        {(kind === "antigravity-cli" || (kind === "automatic" && record?.automatic && record.choice.kind === "antigravity-cli")) &&
          " Antigravity uses your plan quota. Credit overages are off."}
      </p>
      <div className="actions">
        <Action
          disabled={!record}
          className="primary"
          onError={setError}
          run={async () => {
            if (!record) return;
            let choice: ModelChoice | { kind: "automatic"; reasoningEffort?: ReasoningEffort };
            const reasoning = effort ? { reasoningEffort: effort } : {};
            if (kind === "api")
              choice = {
                kind: "api",
                provider,
                model: model.trim(),
                keychainRef: crypto.randomUUID(),
                ...reasoning,
              };
            else if (kind === "endpoint")
              choice = {
                kind: "endpoint",
                url: url.trim(),
                model: model.trim(),
                ...reasoning,
              };
            else if (kind === "none")
              choice = { kind: "none" };
            else
              choice = { kind: kind as "automatic" | LoginKind, ...reasoning };
            if (choice.kind === "api" || choice.kind === "endpoint") {
              if (!choice.model)
                throw new Error("Enter the provider’s model identifier.");
              if (secret) {
                const key = secret;
                setSecret("");
                choice = (await storeCredential(choice, key)).choice;
              } else {
                const old = record.choice;
                const same =
                  choice.kind === old.kind &&
                  "model" in old &&
                  old.model === choice.model &&
                  (choice.kind === "api" && old.kind === "api"
                    ? choice.provider === old.provider
                    : choice.kind === "endpoint" &&
                      old.kind === "endpoint" &&
                      choice.url === old.url);
                if (same && "keychainRef" in old && old.keychainRef)
                  choice = { ...choice, keychainRef: old.keychainRef };
                else if (choice.kind === "api")
                  throw new Error(
                    "Enter a new API key for this exact provider and model.",
                  );
              }
            }
            const saved = await call<ModelRecord>("modelAccess.set", {
              expectedRevision: record.revision,
              choice,
            });
            load(saved);
          }}
        >
          {kind === "automatic" && record?.automatic && record.choice.kind === "none" ? "Check for logins" : "Save choice"}
        </Action>
        <Action
          disabled={!record || kind !== savedKind || record.choice.kind === "none" || record.check?.state === "checking"}
          onError={setError}
          run={async () => {
            if (record)
              setRecord(
                await call<ModelRecord>("modelAccess.check", {
                  revision: record.revision,
                }),
              );
          }}
        >
          Test connection
        </Action>
        <Action
          run={async () => load(await call<ModelRecord>("modelAccess.get"))}
        >
          Refresh
        </Action>
      </div>
      <p role="status">
        {record?.check
          ? `${record.check.state}${record.check.outcome ? ` · ${record.check.outcome}` : ""}`
          : "Connection not tested"}
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </>
  );
}
/** The printer MCP's code design engine: its cad_status, and Set Up or Take Out (cad_setup), run by the companion. */
function CodeEngine() {
  const [view, setView] = useState<CodeEngineView>();
  const [error, setError] = useState("");
  const read = async () =>
    setView((await call<{ cad: CodeEngineView }>("cad.status")).cad);
  useEffect(() => {
    void read().catch((e) => setError(String(e)));
  }, []);
  const row = codeEngineRow(view);
  useEffect(() => {
    if (!row.working || !view) return;
    const timer = setInterval(
      () => void read().catch((e) => setError(String(e))),
      2000,
    );
    return () => clearInterval(timer);
  }, [row.working, view?.state]);
  return (
    <>
      <h4>Code design engine</h4>
      <p role="status">{row.message}</p>
      {row.size && <p>{row.size}</p>}
      {row.action && (
        <Action
          run={async () =>
            setView((await call<{ cad: CodeEngineView }>("cad.setup")).cad)
          }
        >
          {row.action}
        </Action>
      )}
      {row.takeOut && (
        <Action
          run={async () =>
            setView((await call<{ cad: CodeEngineView }>("cad.setup", { remove: true })).cad)
          }
        >
          Take Out
        </Action>
      )}
      {row.result && (
        <p className={row.result.ok ? undefined : "notice"}>
          {row.result.message}
        </p>
      )}
      {row.result?.suggestion && <p>{row.result.suggestion}</p>}
      <p>
        Designs new parts and cleans up scans as a script, and a later change
        starts from that script. It runs inside{" "}
        {view?.server ?? "your printer MCP"} on this computer, and Counterpart
        sets it up by itself. Take Out frees its space: your designs stay, and
        it stays out until you press Set Up. Printing an existing model never
        needs it.
      </p>
      {error && <p className="notice">{error}</p>}
    </>
  );
}
interface Device {
  deviceId: string;
  deviceName: string;
  model?: string;
  pairedAt: number;
  lastSeenAt?: number;
  lastRefreshedAt: number;
  legacy?: boolean;
}
function Devices({ onPair }: { onPair: () => Promise<void> }) {
  const [devices, setDevices] = useState<Device[]>([]);
  const [nearby, setNearby] = useState<
    { id: string; deviceName: string; code: string; expiresAt: number }[]
  >([]);
  const [error, setError] = useState("");
  const refresh = async () => {
    const [a, b] = await Promise.all([
      call<{ devices: Device[] }>("devices.list"),
      call<{ items: typeof nearby }>("nearby.list"),
    ]);
    setDevices(a.devices);
    setNearby(b.items);
  };
  useEffect(() => {
    void refresh().catch((e) => setError(String(e)));
    const timer = setInterval(() => void refresh().catch(() => {}), 4000);
    return () => clearInterval(timer);
  }, []);
  return (
    <>
      <h3>Phones & tablets</h3>
      <Action className="primary" run={onPair}>
        Add a phone…
      </Action>
      {nearby
        .filter((r) => r.expiresAt > Date.now())
        .map((r) => (
          <section className="question" key={r.id}>
            <h3>{r.deviceName}</h3>
            <p>
              Check that the phone shows{" "}
              <strong className="pair-code">{r.code}</strong>.
            </p>
            <Action
              run={async () => {
                await call("nearby.answer", { id: r.id, allow: false });
                await refresh();
              }}
            >
              Deny
            </Action>
            <Action
              className="primary"
              run={async () => {
                await call("nearby.answer", { id: r.id, allow: true });
                await refresh();
              }}
            >
              Allow this phone
            </Action>
          </section>
        ))}
      {devices.map((d) => (
        <div className="settings-row" key={d.deviceId}>
          <div>
            <strong>{d.deviceName}</strong>
            <small>
              {d.model} ·{" "}
              {d.legacy
                ? "Older pairing"
                : deviceConnected(d)
                  ? "Connected"
                  : d.lastSeenAt === undefined
                    ? "Not seen yet"
                    : `Last seen ${new Date(d.lastSeenAt).toLocaleString()}`}
            </small>
            <small>Paired {new Date(d.pairedAt).toLocaleDateString()}</small>
          </div>
          <Action
            run={async () => {
              if (
                window.confirm(
                  `Remove ${d.deviceName}? It will need to connect again.`,
                )
              ) {
                await call("devices.remove", { deviceId: d.deviceId });
                await refresh();
              }
            }}
          >
            Remove…
          </Action>
        </div>
      ))}
      {!devices.length && <p>No paired devices yet.</p>}
      {error && <p className="error">{error}</p>}
      <p className="muted">
        QR and nearby pairing use the companion’s pinned identity and available
        LAN/Tailscale addresses. iCloud enrollment is unavailable on Linux.
      </p>
    </>
  );
}
export function Printers({
  printers,
  defaultPrinter,
  onRefresh,
  notices,
  settingsVersion = 0,
  setNotice,
}: {
  printers: Printer[];
  defaultPrinter?: DefaultPrinterControl;
  onRefresh: () => Promise<void>;
  notices: Record<string, string>;
  settingsVersion?: number;
  setNotice: (id: string, words: string, begins?: boolean, phase?: McpPhase) => void;
}) {
  const [packages, setPackages] = useState<McpPackage[]>([]);
  const [options, setOptions] = useState<SetupOptions>();
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const [settings, setSettings] = useState<CompanionSettings>();
  const autoUpdate = autoUpdateSwitch(settings);
  useEffect(() => {
    void call<{ settings: CompanionSettings }>("settings.get").then((r) => setSettings(r.settings), () => {});
  }, []);
  const refresh = async (retry = false) => {
    const r = await readPrinterSoftware(retry);
    setPackages(r.packages);
    setOptions(r.options);
    await onRefresh();
  };
  useEffect(() => {
    void refresh().catch((e) => setError(String(e)));
    const timer = setInterval(() => void refresh().catch(() => {}), 12000);
    return () => clearInterval(timer);
  }, []);
  return (
    <>
      <div className="section-head">
        <h3>Your printers</h3>
        <button onClick={() => setAdding(true)}>Add printer…</button>
      </div>
      {defaultPrinter && printers.length > 0 && <DefaultPrinter printers={printers} control={defaultPrinter} />}
      {printers.map((p) => (
        <PrinterRow
          key={p.id}
          printer={p}
          options={options}
          refresh={refresh}
        />
      ))}
      {!printers.length && (
        <p>
          Add your printer when you’re ready. Pairing and projects work without
          one.
        </p>
      )}
      <FilamentLibrary
        settingsVersion={settingsVersion}
        printers={printers}
        defaultDestinationId={defaultPrinter?.id}
      />
      <h3>Printer software</h3>
      {autoUpdate.shown && (
        <>
          <label className="choice">
            <input
              type="checkbox"
              checked={autoUpdate.on}
              onChange={(e) =>
                void call<{ settings: CompanionSettings }>("settings.set", autoUpdatePatch(e.target.checked)).then(
                  (r) => setSettings(r.settings),
                  (e) => setError(String(e)),
                )
              }
            />
            <span>{AUTO_UPDATE_LABEL}</span>
          </label>
          <p className="muted">{AUTO_UPDATE_WORDS}</p>
        </>
      )}
      {packages.map((pkg) => {
        // #775: one quiet row per MCP (domain.ts printerSoftwareRow, the same words as every other layout).
        const row = printerSoftwareRow(pkg);
        return (
        // One group per MCP: a screen reader names it, and its Update and Use Counterpart’s buttons and progress belong to it.
        <section className="package" key={pkg.package} role="group" aria-labelledby={`mcp-${pkg.package}`}>
          <div className="row">
            <strong id={`mcp-${pkg.package}`}>{row.name}</strong>
            {row.version && <span className="muted">{row.version}</span>}
          </div>
          {(row.status || row.update || row.check) && (
            <div className="row">
              {row.status && <span>{row.status}</span>}
              {row.check && (
                <Action label={`Check for updates to ${row.name}`} run={() => refresh(true)}>
                  {row.check}
                </Action>
              )}
              {row.update && (
                <Action
                  label={`Update ${row.name}`}
                  run={async () => {
                    setNotice(pkg.appMcpId, "Requesting update…", true);
                    const r = await call<{
                      update?: { state: string; toVersion?: string; found?: string };
                      state?: string;
                      toVersion?: string;
                      found?: string;
                    }>("printers.updateMcp", { mcpId: pkg.appMcpId });
                    setNotice(pkg.appMcpId, mcpUpdateNotice(r), false, mcpPhase(r));
                    await refresh();
                  }}
                >
                  Update
                </Action>
              )}
            </div>
          )}
          <p className="muted">{row.usedBy}</p>
          {row.others.map((other) => (
            <div key={other.mcpId}>
              <p>{other.words}</p>
              <Action
                label={other.label}
                run={async () => {
                  setNotice(other.mcpId, "Requesting move…", true);
                  const result = await call<{ update: {state: string; found?: string} }>(
                    "printers.updateMcp",
                    { mcpId: other.mcpId, fresh: true },
                  );
                  setNotice(other.mcpId, mcpMoveNotice(result), false, mcpPhase(result));
                  await refresh();
                }}
              >
                {other.button}
              </Action>
              <small>{other.footnote}</small>
            </div>
          ))}
          {!pkg.installed && (
            <div className="actions">
              <Action
                run={async () => {
                  setNotice(pkg.appMcpId, "Checking download…", true);
                  const r = await call<{
                    update?: { state: string; found?: string };
                  }>("printers.installMcp", { package: pkg.package });
                  // A download that waits or starts gets the same clock as Update and Move: one that never hears back
                  // says so instead of "started" forever.
                  setNotice(
                    pkg.appMcpId,
                    r.update?.found ?? r.update?.state ?? "Already installed.",
                    false,
                    mcpPhase(r),
                  );
                  await refresh();
                }}
              >
                Download
              </Action>
            </div>
          )}
          {/* Whichever client started it (the Mac, a phone, this one): the events say where it is. */}
          {mcpPackageIds(pkg).filter((id) => notices[id]).map((id) => (
            <p role="status" className="notice" key={id}>{notices[id]}</p>
          ))}
        </section>
        );
      })}
      {Object.entries(notices).filter(([id]) => !packages.some((pkg) => mcpPackageIds(pkg).includes(id))).map(([id, notice]) => (
        <p role="status" className="notice" key={id}>{notice}</p>
      ))}
      {error && <p className="error">{error}</p>}
      {adding && (
        <AddPrinter
          options={options}
          onClose={() => setAdding(false)}
          onAdded={async () => {
            await refresh();
            setAdding(false);
          }}
        />
      )}
    </>
  );
}
/** #913: the printer for every project without its own. "Saved" only ever repeats what the companion's catalog says. */
function DefaultPrinter({ printers, control }: { printers: Printer[]; control: DefaultPrinterControl }) {
  const [asked, setAsked] = useState("");
  const [phase, setPhase] = useState<"saving" | "saved" | "unconfirmed">();
  const [error, setError] = useState("");
  const current = resolvedPrinter(printers, control.id);
  const settle = (catalog: PrinterCatalog, id: string) => {
    const kept = isDefaultPrinter(catalog, id);
    setPhase(kept ? "saved" : undefined);
    setError(kept ? "" : "Your default printer didn’t change. Choose it again.");
  };
  const choose = async (id: string) => {
    if (!id || phase === "saving") return;
    setAsked(id);
    setPhase("saving");
    setError("");
    try {
      settle(await control.choose(id), id);
    } catch (e) {
      const uncertain = uncertainWrite(e);
      setPhase(uncertain ? "unconfirmed" : undefined);
      setError(uncertain
        ? "Counterpart couldn’t confirm the change. Reload your printers to check the default."
        : writeMessage(e));
    }
  };
  const displayed = phase === "saving" ? printers.find(p=>p.id===asked) : current;
  // While nobody can say which printer is the default, none is shown as it.
  const value = phase === "saving" ? asked : phase === "unconfirmed" ? "" : current?.id ?? "";
  return (
    <div className="default-printer">
      <label className="field">
        Default printer
        <span aria-hidden="true" className="default-selection">
          {value && displayed ? displayed.name + " · " + printerStatus(displayed) : phase === "unconfirmed" ? "Not confirmed" : "Choose a printer…"}
          <span>⌄</span>
        </span>
        <select aria-label="Default printer" aria-describedby="default-printer-help" value={value} disabled={phase === "saving" || phase === "unconfirmed"}
          onChange={(e) => void choose(e.target.value)}>
          {!value && <option value="" disabled>{phase === "unconfirmed" ? "Not confirmed" : "Choose a printer…"}</option>}
          {printers.map((p) => (
            // An offline printer can be the default for when it's back; one that only reports status can never print.
            <option key={p.id} value={p.id} disabled={isMonitoring(p)}>
              {p.name} · {printerStatus(p)}
            </option>
          ))}
        </select>
        <small id="default-printer-help">Projects print here unless you chose another printer for them.</small>
      </label>
      {phase === "saving" && <p role="status">Saving…</p>}
      {phase === "saved" && current && isDefaultPrinter({ destinations: printers, defaultDestinationId: control.id }, asked) && (
        <p role="status">Saved. {current.name} is your default printer.</p>
      )}
      {error && <p role="alert" className="error">{error}</p>}
      {phase === "unconfirmed" && (
        <Action onError={setError} run={async () => settle(await control.reload(), asked)}>
          Reload Printers
        </Action>
      )}
    </div>
  );
}
function PrinterRow({
  printer: p,
  options,
  refresh,
}: {
  printer: Printer;
  options?: SetupOptions;
  refresh: () => Promise<void>;
}) {
  const [inventory, showInventory] = useState(false);
  const [route, setRoute] = useState<Route | null>();
  const [routeBusy, setRouteBusy] = useState<string | null>(null);
  const [model, setModel] = useState(p.model ?? "");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void call<{ route: Route | null }>("printers.route", {
      destinationId: p.id,
    }).then(
      (r) => {
        if (live) setRoute(r.route);
      },
      (e) => {
        if (live) setError(String(e));
      },
    );
    return () => {
      live = false;
    };
  }, [p.id]);
  return (
    <section className="printer-row">
      <h3>
        {p.name} <span className="status-dot" />
        {printerStatus(p)}
      </h3>
      <p>
        {[p.address, p.backend].filter(Boolean).join(" · ")}
      </p>
      {!isMonitoring(p) && <button disabled={p.state === "offline"} onClick={()=>showInventory(true)}>Loaded filaments…</button>}
      {inventory && <PrinterInventory printer={p} close={()=>showInventory(false)} />}
      {p.mcps && p.mcps.length > 1 && (
        <label className="field">
          Printer MCP
          <select
            value={p.backend}
            onChange={(e) =>
              void call("printers.chooseMcp", {
                destinationId: p.id,
                backend: e.target.value,
              }).then(refresh, (e) => setError(String(e)))
            }
          >
            {p.mcps.map((m) => (
              <option key={m.backend}>{m.backend}</option>
            ))}
          </select>
        </label>
      )}
      {route && (
        <fieldset className="field">
          <legend>Connection</legend>
          {(
            route.options ??
            route.choices.map((id) => ({
              id,
              route: undefined,
              value: undefined,
              label:
                id === "open_bamboo_networking"
                  ? "Open Bamboo Networking"
                  : id === "lan"
                    ? "Local network"
                    : id === "cloud"
                      ? "Bambu Cloud"
                      : id === "developer"
                        ? "Local network, Developer Mode"
                        : id,
              available: true,
              canSetUp: undefined,
              reason: undefined,
              controls: undefined,
            }))
          ).map((r) => {
            const id = r.id ?? r.route ?? r.value ?? "";
            const selected = id === route.route;
            const available = r.available !== false;
            const offersSetUp = !available && r.canSetUp === true;
            return (
              <div key={id} className="route-option">
                <label>
                  <input
                    type="radio"
                    name={`route-${p.id}`}
                    value={id}
                    checked={selected}
                    disabled={!available || Boolean(routeBusy)}
                    onChange={() => {
                      setRouteBusy(id);
                      setError("");
                      void call<{ route: Route }>("printers.route", {
                        destinationId: p.id,
                        route: id,
                      }).then(
                        (reply) => {
                          setRoute(reply.route);
                          setRouteBusy(null);
                        },
                        (e) => {
                          setError(String(e));
                          setRouteBusy(null);
                        },
                      );
                    }}
                  />{" "}
                  <span>{r.label ?? id}</span>
                </label>
                {offersSetUp && (
                  <button
                    type="button"
                    disabled={Boolean(routeBusy)}
                    onClick={() => {
                      setRouteBusy(id);
                      setError("");
                      void call<{ route: Route }>("printers.route", {
                        destinationId: p.id,
                        route: id,
                        setup: true,
                      }).then(
                        (reply) => {
                          setRoute(reply.route);
                          setRouteBusy(null);
                        },
                        (e) => {
                          setError(String(e));
                          setRouteBusy(null);
                        },
                      );
                    }}
                  >
                    {routeBusy === id ? "Setting up…" : "Set Up"}
                  </button>
                )}
                {!available && r.reason && <small>{r.reason}</small>}
              </div>
            );
          })}
          {route.options?.find((r) => (r.id ?? r.route ?? r.value) === route.route)
            ?.controls && (
            <small>
              {
                route.options.find((r) => (r.id ?? r.route ?? r.value) === route.route)
                  ?.controls
              }
            </small>
          )}
        </fieldset>
      )}
      {route === null && (
        <small>This MCP does not offer a connection choice.</small>
      )}
      {p.incomplete && (
        <div className="notice">
          <p>Missing settings: {p.incomplete.missing.join(", ")}</p>
          <select
            aria-label="Printer model"
            value={model}
            onChange={(e) => setModel(e.target.value)}
          >
            <option value="">Choose model</option>
            {options?.models[p.backend]?.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
          <Action
            run={async () => {
              await call("printers.completeSettings", {
                destinationId: p.id,
                ...(model ? { model } : {}),
              });
              await refresh();
            }}
          >
            Complete settings
          </Action>
        </div>
      )}
      <div className="actions">
        {p.mcpId && (
          <Action
            run={async () => {
              const r = await call<{
                update: { state: string; found?: string };
              }>("printers.updateMcp", { mcpId: p.mcpId });
              setMessage(r.update.found ?? r.update.state);
              await refresh();
            }}
          >
            Update this printer’s MCP
          </Action>
        )}
        {message && /unresolved|checkout|fresh/i.test(message) && (
          <Action
            run={async () => {
              await call("printers.updateMcp", { mcpId: p.mcpId, fresh: true });
              await refresh();
            }}
          >
            Install a fresh published copy
          </Action>
        )}
        <Action
          run={async () => {
            if (window.confirm(`Remove ${p.name} from Counterpart?`)) {
              await call("printers.remove", { destinationId: p.id });
              await refresh();
            }
          }}
        >
          Remove…
        </Action>
      </div>
      {message && <p className="notice">{message}</p>}
      {error && <p className="notice">{error}</p>}
    </section>
  );
}
interface Candidate {
  id: string;
  name: string;
  suggestedName?: string;
  host?: string;
  port?: string;
  serial?: string;
  model?: string;
  backend: string;
  printerType: string;
  folder?: string;
  added: boolean;
  /** A folder's `.env` lacks these (names only), and Add fills `fill` (only the model). */
  missing?: string[];
  fill?: Record<string, string>;
}
function AddPrinter({
  options: initial,
  onClose,
  onAdded,
}: {
  options?: SetupOptions;
  onClose: () => void;
  onAdded: () => Promise<void>;
}) {
  const [options, setOptions] = useState(initial);
  const [found, setFound] = useState<Candidate[]>([]);
  // The kind and its MCP come from the MCPs' own list, the first until the person chooses (below).
  const [form, setForm] = useState<Record<string, string>>({ host: "" });
  // The model came from discovery or the serial number, not the person: a changed serial picks it again.
  const [modelInferred, setModelInferred] = useState(false);
  // A found folder's model, chosen when Counterpart couldn't tell it.
  const [folderModels, setFolderModels] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [check, setCheck] = useState<{
    reached: boolean;
    camera: string;
    image?: { mimeType: string; base64: string };
  }>();
  const type = options?.types.find((t) => t.printerType === form.printerType);
  const slicer = slicerControls(options, form.backend);
  // The key fetched through the MCP (approved in the printer's own page), when its field says it can.
  const obtain = obtainControl(options, form);
  const [obtaining, setObtaining] = useState<ObtainStep>();
  // Bumped when the sheet closes or the printer changes: an approval still waiting stops asking and isn't shown.
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  useEffect(() => { generation.current++; setObtaining(undefined); }, [form.backend, form.printerType, form.host, form.port]);
  const update = (key: string, value: string) =>
    setForm((f) => ({ ...f, [key]: value }));
  // A kind the MCPs list (the first, until one is chosen), and the MCP that drives it here: never one that isn't installed.
  useEffect(() => {
    const first = options?.types[0];
    if (!type && first) setForm((f) => keepFields({ ...f, printerType: first.printerType, backend: first.backends[0] ?? "", slicer: "" }, options));
    else if (type && !type.backends.includes(form.backend) && type.backends[0])
      setForm((f) => ({ ...f, backend: type.backends[0]!, slicer: "" }));
  }, [type, form.backend, options]);
  const modelField = setupField(options, form.printerType, "model");
  const payload = () =>
    Object.fromEntries(Object.entries(form).filter(([, v]) => v !== ""));
  return (
    <Modal title="Add a printer" onClose={onClose}>
      <Action
        run={async () => {
          const r = await call<{
            found: Candidate[];
            options: SetupOptions;
            network: string;
          }>("printers.discover");
          setFound(r.found);
          setOptions(r.options);
          // #826: nothing is installed to listen, so nothing else is to blame.
          if (r.network === "no-software")
            setError(
              "No printer software is installed yet. Install it first under Printer software in Settings, then look again.",
            );
          else if (r.network === "unavailable")
            setError(
              "Network discovery is unavailable. You can enter the printer address below.",
            );
        }}
      >
        Find printers
      </Action>
      {found.map((p) => {
        // A found folder whose MCP needs a model nobody could tell: the person chooses it (from that MCP's own list).
        const model = folderModel(p, options);
        const chosen = folderModels[p.id];
        return (
        <div className="settings-row" key={p.id}>
          <strong>{p.name}</strong>
          {p.folder && !p.added && model.needed && (
            <select
              aria-label={`Model for ${p.name}`}
              value={chosen ?? ""}
              onChange={(e) => setFolderModels((m) => ({ ...m, [p.id]: e.target.value }))}
            >
              <option value="">Choose model</option>
              {options?.models[p.backend]?.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
          )}
          {p.folder ? (
            <Action
              disabled={p.added || (model.needed && !chosen)}
              run={async () => {
                // Exactly what the row says it will add: the chosen model, else the one Counterpart found.
                const value = chosen || model.filled;
                await invoke("add_discovered_printer", { id: p.id, ...(value ? { model: value } : {}) });
                await onAdded();
              }}
            >
              {p.added ? "Added" : "Add configured printer"}
            </Action>
          ) : (
            <button
              disabled={p.added}
              onClick={() => {
                setForm(keepFields({
                  backend: p.backend,
                  printerType: p.printerType,
                  host: p.host ?? "",
                  port: p.port ?? "",
                  serial: p.serial ?? "",
                  model: p.model ?? "",
                  ...(p.suggestedName ? { name: p.suggestedName } : {}),
                }, options));
                setModelInferred(!!p.model);
              }}
            >
              Use
            </button>
          )}
        </div>
        );
      })}
      <label className="field">
        Type
        <select
          value={form.printerType}
          onChange={(e) => {
            const t = options?.types.find(
              (x) => x.printerType === e.target.value,
            );
            setForm({
              host: form.host,
              printerType: e.target.value,
              backend: t?.backends[0] ?? form.backend,
            });
            setModelInferred(false);
          }}
        >
          {options?.types.map((t) => (
            <option key={t.printerType} value={t.printerType}>
              {t.label}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        Printer MCP
        <select
          value={form.backend}
          // A slicer choice belongs to the MCP that offered it.
          onChange={(e) => { setForm((f) => ({ ...f, backend: e.target.value, slicer: "", model: "" })); setModelInferred(false); }}
        >
          {type?.backends.map((b) => (
            <option key={b}>{b}</option>
          ))}
        </select>
      </label>
      {["name", "host", ...(["port", "serial"] as const).filter((key) => setupField(options, form.printerType, key))].map(
        (key) => (
          <label className="field" key={key}>
            {
              (
                {
                  name: "Name (optional)",
                  host: "Address",
                  port: "Port (optional)",
                  serial: "Serial number",
                } as Record<string, string>
              )[key]
            }
            <input
              value={form[key] ?? ""}
              placeholder={key === "host" ? addressField(options, form.printerType).placeholder : undefined}
              onChange={(e) => {
                if (key !== "serial") return update(key, e.target.value);
                // The serial names the model (the MCP's own table) unless the person chose one.
                const typed = typeSerial(form, e.target.value, options, modelInferred);
                setForm(typed.form);
                setModelInferred(typed.inferred);
              }}
            />
            {key === "host" && addressField(options, form.printerType).hint && (
              <small>{addressField(options, form.printerType).hint}</small>
            )}
          </label>
        ),
      )}
      {modelField && (
        <label className="field">
          {modelField.label}
          <select
            value={form.model ?? ""}
            onChange={(e) => {
              update("model", e.target.value);
              setModelInferred(false);
            }}
          >
            <option value="">Choose model</option>
            {options?.models[form.backend]?.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {type?.secret && (
        <label className="field">
          {type.secret.label}
          {type.secret.required ? " *" : ""}
          <input
            type="password"
            autoComplete="off"
            value={form.secret ?? ""}
            onChange={(e) => update("secret", e.target.value)}
          />
          {type.secret.hint && <small>{type.secret.hint}</small>}
        </label>
      )}
      {obtain && (
        <div className="field">
          <Action
            disabled={!form.host || obtaining?.status === "pending"}
            onError={(message) => setObtaining({ status: "failed", message })}
            run={async () => {
              const asked = { ...form };
              const mine = generation.current;
              const stopped = () => generation.current !== mine;
              const last = await obtainValue(call, asked, (step) => { if (!stopped()) setObtaining(step); }, stopped);
              if (last.status === "approved" && last.value && !stopped()) setForm((f) => ({ ...f, secret: last.value! }));
            }}
          >
            {obtain.label}
          </Action>
          {obtain.hint && !obtaining && <small>{obtain.hint}</small>}
          {obtaining && (
            <p className={obtaining.status === "failed" ? "error" : "notice"}>
              {obtaining.status === "approved" ? `✓ ${obtaining.message}` : obtaining.message}
              {obtaining.status === "pending" && obtaining.approveUrl && (
                <>
                  {" "}
                  <button className="link" onClick={() => void openLink(obtaining.approveUrl!)}>
                    Open the approval page
                  </button>
                </>
              )}
            </p>
          )}
        </div>
      )}
      {/* The slicer the MCP runs, from its own list: chosen with its app below, so the two always agree. */}
      {slicer?.choice && (
        <label className="field">
          {slicer.choice.label}
          <select value={slicer.selected(form)} onChange={(e) => update("slicer", slicer.choose(e.target.value))}>
            {slicer.choice.choices!.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {/* Where the slicer and its Bambu profiles are, when the MCP can't find them (the MCP's own fields). */}
      {(slicer?.paths ?? []).map(({ field: f, key, placeholder }) => (
        <label className="field" key={f.name}>
          {f.label}
          {f.required ? " *" : ""}
          <input value={form[key] ?? ""} placeholder={placeholder} onChange={(e) => update(key, e.target.value)} />
          {f.hint && <small>{f.hint}</small>}
        </label>
      ))}
      {(options?.updates ?? []).map((u) => (
        <p className="notice" key={u.package}>
          {u.message}
        </p>
      ))}
      {check && (
        <div className="notice">
          {check.reached ? "Printer connected" : "Printer not reached"} ·
          Camera: {check.camera}
          {check.image && (
            <img
              className="check-camera"
              src={`data:${check.image.mimeType};base64,${check.image.base64}`}
              alt="Camera test"
            />
          )}
        </div>
      )}
      {error && <p className="error">{error}</p>}
      <div className="dialog-actions">
        <Action
          disabled={!form.host}
          onError={setError}
          run={async () =>
            setCheck(
              (
                await call<{ check: NonNullable<typeof check> }>(
                  "printers.check",
                  { printer: payload() },
                )
              ).check,
            )
          }
        >
          Check connection
        </Action>
        <Action
          disabled={!form.host}
          className="primary"
          onError={setError}
          run={async () => {
            await call("printers.add", { printer: payload() });
            setForm((f) => ({ ...f, secret: "" }));
            await onAdded();
          }}
        >
          Add printer
        </Action>
      </div>
    </Modal>
  );
}

function PrinterInventory({ printer, close }: { printer: Printer; close: () => void }) {
  const [inventory, setInventory] = useState<PrinterFilaments>();
  const [library, setLibrary] = useState<SpareFilament[]>([]);
  const [profile, setProfile] = useState("");
  const [ams, setAms] = useState("");
  const [tray, setTray] = useState("");
  const [target, setTarget] = useState("ams");
  const [busy, setBusy] = useState(false);
  const [reload, refresh] = useState(0);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  useEffect(() => {
    let live = true;
    setInventory(undefined);
    setError("");
    setMessage("");
    setLibrary([]);
    setProfile("");
    setBusy(true);
    void Promise.allSettled([printerFilaments(printer.id), listFilaments()]).then(
      ([loaded, profiles]) => {
        if (!live) return;
        if (loaded.status === "fulfilled") setInventory(loaded.value);
        else setError(writeMessage(loaded.reason));
        if (profiles.status === "fulfilled") setLibrary(profiles.value.spools);
        else setMessage("Couldn’t read the Filament Library.");
        setBusy(false);
      },
    );
    return () => {
      live = false;
    };
  }, [printer.id, reload]);
  const selected = library.find((s) => s.id === profile);
  const valid = target !== "ams" || (/^\d+$/.test(ams) && Number(ams) <= 135 && /^[0-8]$/.test(tray));
  async function declare(spool = selected) {
    if (busy || !valid || !spool) return;
    setBusy(true);
    setMessage("");
    setError("");
    try {
      // A tray's absolute slot is not the AMS unit/tray address. Never infer either from a display label.
      const address =
        target === "ams"
          ? { amsId: Number(ams), trayId: Number(tray) }
          : {
              external: true as const,
              ...(target === "external" ? {} : { nozzle: target as "main" | "deputy" }),
            };
      const reply = await setPrinterSlot({
        destinationId: printer.id,
        ...address,
        libraryFilamentId: spool.id,
      });
      if (reply.spools) setInventory(reply.spools);
      const outcome = slotUpdateOutcome(reply);
      if (outcome.ok) {
        setMessage(outcome.text);
        setProfile("");
      } else {
        setError(outcome.text);
      }
    } catch (e) {
      if (uncertainWrite(e)) {
        setInventory(undefined);
        const detail = writeMessage(e).trim();
        setError(
          detail && detail !== "[object Object]"
            ? `${detail} Refresh to check the slot before trying again.`
            : "Couldn’t confirm the change. Refresh to check the slot before trying again.",
        );
      } else setError(writeMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={printer.name + " · Loaded filaments"}
      onClose={() => {
        if (!busy || !inventory) close();
      }}
    >
      {inventory && (
        <>
          <SpoolRack {...inventory} />
          {inventory.problem && <p className="notice">{inventory.problem}</p>}
          {!inventory.filaments.length && !inventory.unavailable?.length && <p>No spools reported.</p>}
          {printer.capabilities?.filaments !== "single" &&
            printer.capabilities?.filaments !== "none" && (
              <details className="slot-editor">
                <summary>Declare a non-RFID spool</summary>
                <p>
                  Match the address to the loaded spool. This changes the printer’s stored filament
                  information.
                </p>
                <fieldset className="profile-editor" disabled={busy}>
                  <label className="field">
                    Feed
                    <select value={target} onChange={(e) => setTarget(e.target.value)}>
                      <option value="ams">AMS</option>
                      <option value="external">External spool</option>
                      <option value="main">External spool · Main nozzle</option>
                      <option value="deputy">External spool · Deputy nozzle</option>
                    </select>
                  </label>
                  {target === "ams" && (
                    <div className="profile-grid">
                      <label className="field">
                        AMS unit ID
                        <input
                          type="number"
                          min={0}
                          max={135}
                          value={ams}
                          onInput={(e) => setAms(e.currentTarget.value)}
                        />
                      </label>
                      <label className="field">
                        Tray ID (0–8)
                        <input
                          type="number"
                          min={0}
                          max={8}
                          value={tray}
                          onInput={(e) => setTray(e.currentTarget.value)}
                        />
                      </label>
                    </div>
                  )}
                  <label className="field">
                    Filament Library
                    <select
                      aria-label="Loaded profile"
                      value={profile}
                      onChange={(e) => setProfile(e.target.value)}
                    >
                      <option value="">Choose a profile…</option>
                      {library.map((s) => (
                        <option key={s.id} value={s.id}>
                          {[s.name, s.material, s.colour].filter(Boolean).join(" · ")}
                        </option>
                      ))}
                    </select>
                    {selected && <Swatch colour={selected.colour} opacity={selected.opacity} />}
                  </label>
                  <ScanSlotPhoto key={printer.id} destinationId={printer.id}
                    disabled={!valid || busy || printer.state === "offline" || library.length >= 256}
                    onReading={setBusy}
                    unconfirmed={() => {
                      setInventory(undefined);
                      setError("Couldn’t confirm the save. Refresh to check the library before assigning.");
                    }}
                    assign={(spools) => {
                      setLibrary(spools);
                      setProfile(spools.at(-1)!.id);
                      void declare(spools.at(-1));
                    }}
                  />
                  <button
                    disabled={!valid || !selected || printer.state === "offline"}
                    onClick={() => void declare()}
                  >
                    Assign to slot
                  </button>
                </fieldset>
              </details>
            )}
        </>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      <div className="dialog-actions">
        <button disabled={busy} onClick={() => refresh((n) => n + 1)}>
          {busy ? "Working…" : "Refresh"}
        </button>
        <button disabled={busy && !!inventory} onClick={close}>
          Done
        </button>
      </div>
    </Modal>
  );
}

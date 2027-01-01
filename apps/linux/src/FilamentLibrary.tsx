import { useEffect, useMemo, useRef, useState } from "react";
import {
  call,
  identifyFilamentPhoto,
  listFilaments,
  filamentPresets,
  importFilaments,
  printerFilaments,
  removeFilament,
  saveFilament,
  uncertainWrite,
  writeMessage,
} from "./bridge";
import fields from "./filament-fields.json";
import {
  fromPreset,
  opacityFor,
  resolvedPrinter,
  tintedColour,
  slicerSummary,
  spoolLabels,
  spoolTitle,
  spareProblem,
  unavailableTitle,
} from "./domain";
import type {
  Filament,
  FilamentCatalog,
  FilamentOpacity,
  FilamentSlicerSettings,
  Printer,
  SpareFilament,
  SpareFilamentDraft,
  UnavailableFilament,
} from "./types";
import { MaterialLab } from "./MaterialLab";
import { Modal, Swatch, spoolGroups } from "./ui";

function usePhotoScan() {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    void call<{ capabilities?: { filamentPhotoScan?: boolean } }>("status.get")
      .then((status) => setAvailable(status.capabilities?.filamentPhotoScan === true))
      .catch(() => {});
  }, []);
  return available;
}

export function FilamentLibrary({
  settingsVersion = 0,
  printers = [],
  defaultDestinationId,
}: {
  settingsVersion?: number;
  printers?: Printer[];
  defaultDestinationId?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Filament Library…</button>
      {open && (
        <Library
          settingsVersion={settingsVersion}
          printers={printers}
          defaultDestinationId={defaultDestinationId}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

interface LiveInventoryState {
  destinationId?: string;
  filaments: Filament[];
  unavailable: UnavailableFilament[];
  problem?: string;
  notice?: string;
  loading: boolean;
  stale: boolean;
  error: string;
  loadedOnce: boolean;
}

const EMPTY_LIVE: LiveInventoryState = {
  filaments: [],
  unavailable: [],
  loading: false,
  stale: false,
  error: "",
  loadedOnce: false,
};

function chooseScopedPrinter(
  printers: Printer[],
  selectedId?: string,
  defaultDestinationId?: string,
): Printer | undefined {
  if (!printers.length) return undefined;
  if (selectedId) {
    const picked = resolvedPrinter(printers, selectedId);
    if (picked) return picked;
  }
  const preferred = defaultDestinationId
    ? resolvedPrinter(printers, defaultDestinationId)
    : undefined;
  if (preferred) return preferred;
  return printers.find((p) => p.state !== "offline") ?? printers[0];
}

function slotCaption(item: { label?: string; slot: number }): string {
  const text = item.label?.trim();
  return text ? text : `Slot ${item.slot}`;
}

function matchesQuery(fieldsToSearch: (string | undefined)[], query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return fieldsToSearch.some((text) => text?.toLowerCase().includes(needle));
}

export function Library({
  settingsVersion,
  printers = [],
  defaultDestinationId,
  onClose,
  embedded = false,
}: {
  settingsVersion: number;
  printers?: Printer[];
  defaultDestinationId?: string;
  onClose?: () => void;
  embedded?: boolean;
}) {
  const [lab, showLab] = useState(false);
  const [spools, setSpools] = useState<SpareFilament[]>();
  const [draft, edit] = useState<SpareFilamentDraft>();
  const [removing, remove] = useState<SpareFilament>();
  const [feedback, setFeedback] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [selectedPrinterId, setSelectedPrinterId] = useState<string>();
  const [live, setLive] = useState<LiveInventoryState>(EMPTY_LIVE);
  const [liveReload, setLiveReload] = useState(0);
  const liveReqSeq = useRef(0);
  const available = usePhotoScan();
  const [reading, setReading] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const scopedPrinter = useMemo(
    () => chooseScopedPrinter(printers, selectedPrinterId, defaultDestinationId),
    [printers, selectedPrinterId, defaultDestinationId],
  );
  const scopedPrinterId = scopedPrinter?.id;
  const scopedOffline = scopedPrinter?.state === "offline";

  async function scan() {
    setBusy(true);
    setReading(true);
    setError("");
    try {
      const result = await identifyFilamentPhoto(scopedPrinterId);
      if (result) {
        setWarnings(result.warnings);
        edit({ ...result.draft, id: undefined });
      }
    } catch (e) {
      setError(writeMessage(e));
    } finally {
      setBusy(false);
      setReading(false);
    }
  }
  const [reload, setReload] = useState(0);
  const lastSettingsVersion = useRef(settingsVersion);
  useEffect(() => {
    if (settingsVersion === lastSettingsVersion.current) return;
    if (busy || draft || removing) return;
    lastSettingsVersion.current = settingsVersion;
    setReload((n) => n + 1);
  }, [settingsVersion, busy, draft, removing]);
  useEffect(() => {
    let active = true;
    setError("");
    setBusy(true);
    void listFilaments()
      .then(
        (result) => {
          if (active) setSpools(result.spools);
        },
        (e) => {
          if (active) setError(writeMessage(e));
        },
      )
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [reload]);

  useEffect(() => {
    const reqId = ++liveReqSeq.current;
    if (!scopedPrinterId) {
      setLive(EMPTY_LIVE);
      return;
    }
    if (scopedOffline) {
      setLive((prev) =>
        prev.destinationId === scopedPrinterId
          ? { ...prev, loading: false, error: "", stale: prev.loadedOnce }
          : { ...EMPTY_LIVE, destinationId: scopedPrinterId },
      );
      return;
    }
    let active = true;
    setLive((prev) =>
      prev.destinationId === scopedPrinterId
        ? { ...prev, loading: true, error: "" }
        : { ...EMPTY_LIVE, destinationId: scopedPrinterId, loading: true },
    );
    void printerFilaments(scopedPrinterId).then(
      (result) => {
        if (!active || reqId !== liveReqSeq.current) return;
        setLive({
          destinationId: scopedPrinterId,
          filaments: Array.isArray(result?.filaments) ? result.filaments : [],
          unavailable: Array.isArray(result?.unavailable) ? result.unavailable : [],
          problem: result?.problem,
          notice: result?.notice,
          loading: false,
          stale: false,
          error: "",
          loadedOnce: true,
        });
      },
      (e) => {
        if (!active || reqId !== liveReqSeq.current) return;
        const message = writeMessage(e);
        setLive((prev) =>
          prev.destinationId === scopedPrinterId && prev.loadedOnce
            ? { ...prev, loading: false, stale: true, error: message }
            : {
                ...EMPTY_LIVE,
                destinationId: scopedPrinterId,
                loading: false,
                stale: false,
                error: message,
              },
        );
      },
    );
    return () => {
      active = false;
    };
  }, [scopedPrinterId, scopedOffline, reload, liveReload]);

  const problem = draft && spareProblem(draft);
  function cancel() {
    setWarnings([]);
    edit(undefined);
    remove(undefined);
    setError("");
  }
  async function submit(importing = false) {
    if (busy || problem) return;
    const change = importing
      ? () => importFilaments(scopedPrinterId ? { destinationId: scopedPrinterId } : {})
      : draft
        ? () => saveFilament(cleanDraft(draft))
        : removing
          ? () => removeFilament(removing.id)
          : undefined;
    if (!change) return;
    setFeedback("");
    setBusy(true);
    setError("");
    try {
      const result = await change();
      if (!Array.isArray(result?.spools)) throw new Error();
      setSpools(result.spools);
      if ("imported" in result)
        setFeedback(
          result.imported
            ? `Imported ${result.imported} user preset${result.imported === 1 ? "" : "s"}.`
            : "Imported 0 presets. No new user presets were found.",
        );
      setSearch("");
      cancel();
      if (scopedPrinterId) setLiveReload((n) => n + 1);
    } catch (e) {
      if (uncertainWrite(e)) {
        cancel();
        setSpools(undefined);
        setSearch("");
        setError(
          "Counterpart couldn’t confirm the change. Reload the library to check your saved profiles.",
        );
      } else setError(writeMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const loadedByLibraryId = useMemo(() => {
    const map = new Map<string, string[]>();
    if (!scopedPrinterId || live.destinationId !== scopedPrinterId || scopedOffline) {
      return map;
    }
    for (const item of [...live.filaments, ...live.unavailable]) {
      const libId = item.libraryFilamentId?.trim();
      if (!libId) continue;
      const list = map.get(libId) ?? [];
      list.push(slotCaption(item));
      map.set(libId, list);
    }
    return map;
  }, [scopedPrinterId, scopedOffline, live.destinationId, live.filaments, live.unavailable]);

  const savedById = useMemo(
    () => new Map((spools ?? []).map((s) => [s.id, s])),
    [spools],
  );

  const filteredLoaded = useMemo(
    () =>
      live.filaments.filter((f) => {
        const linked = f.libraryFilamentId ? savedById.get(f.libraryFilamentId) : undefined;
        return matchesQuery(
          [f.label, f.name, f.material, f.colour, f.filamentId, f.feed, linked?.name, linked?.vendor],
          search,
        );
      }),
    [live.filaments, savedById, search],
  );

  const filteredUnavailable = useMemo(
    () =>
      live.unavailable.filter((u) => {
        const linked = u.libraryFilamentId ? savedById.get(u.libraryFilamentId) : undefined;
        return matchesQuery(
          [u.label, u.name, u.material, u.colour, u.filamentId, u.feed, u.reason, linked?.name],
          search,
        );
      }),
    [live.unavailable, savedById, search],
  );

  const loadedGroups = useMemo(
    () => spoolGroups(filteredLoaded, filteredUnavailable),
    [filteredLoaded, filteredUnavailable],
  );

  if (lab)
    return (
      <MaterialLab
        destinationId={scopedPrinterId ?? defaultDestinationId}
        back={() => showLab(false)}
      />
    );

  const matches = spools?.filter((spool) =>
    matchesQuery(
      [
        spool.material,
        spool.colour,
        spool.name,
        spool.vendor,
        spool.finish,
        ...(loadedByLibraryId.get(spool.id) ?? []),
      ],
      search,
    ),
  );

  const hasAnyLiveSlots = live.filaments.length > 0 || live.unavailable.length > 0;
  const searchActive = search.trim().length > 0;

  const title = draft
    ? draft.id
      ? "Edit Profile"
      : "Add Profile"
    : removing
      ? "Remove this profile?"
      : embedded
        ? "Materials"
        : "Filament Library";

  const body = (
    <>
      {available && !draft?.id && !removing && spools && (
        <button disabled={busy || spools.length >= 256} onClick={() => void scan()}>
          {reading ? "Reading spool label…" : "Choose Spool Photo…"}
        </button>
      )}
      {draft && warnings.length > 0 && <p role="status">{warnings.join(" ")}</p>}
      {draft ? (
        <Editor
          destinationId={scopedPrinterId}
          draft={draft}
          edit={edit}
          busy={busy}
          problem={problem}
        />
      ) : removing ? (
        <p>
          {removing.name ?? removing.material} ({removing.colour}) will be
          removed from the library. Your printer settings stay the same.
        </p>
      ) : (
        <>
          <p>Use a saved profile when slicing or declaring a loaded spool.</p>
          {spools && (
            <>
              <button
                disabled={busy || spools.length >= 256}
                onClick={() => void submit(true)}
              >
                Import from Slicer
              </button>
              <small className="import-note">
                Adds user presets from Bambu Studio, OrcaSlicer or PrusaSlicer.
              </small>
            </>
          )}
          {feedback && <p role="status">{feedback}</p>}
          {(spools || scopedPrinter) && (
            <label className="field">
              Find a material, color or name
              <input
                type="search"
                value={search}
                onInput={(e) => setSearch(e.currentTarget.value)}
              />
            </label>
          )}
          {scopedPrinter && (
            <section className="library-section" aria-label={`Loaded on ${scopedPrinter.name}`}>
              <div className="section-head">
                <h4>Loaded on {scopedPrinter.name}</h4>
                {printers.length > 1 && (
                  <label className="field">
                    Printer
                    <select
                      aria-label="Printer"
                      value={scopedPrinter.id}
                      onChange={(e) => setSelectedPrinterId(e.currentTarget.value)}
                    >
                      {printers.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                          {p.state === "offline" ? " (Offline)" : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {!scopedOffline && (
                  <button
                    type="button"
                    disabled={live.loading}
                    onClick={() => setLiveReload((n) => n + 1)}
                  >
                    {live.loading ? "Reading…" : "Read Again"}
                  </button>
                )}
              </div>
              {scopedOffline ? (
                <p role="status">
                  {scopedPrinter.name} is offline. Saved profiles are still available below.
                </p>
              ) : (
                <>
                  {live.stale && (
                    <p role="status">
                      Couldn’t refresh {scopedPrinter.name} — showing last read.
                    </p>
                  )}
                  {live.error && !live.stale && (
                    <p role="alert" className="error">
                      Couldn’t read {scopedPrinter.name}: {live.error}
                    </p>
                  )}
                  {live.problem && (
                    <p role="alert" className="error">
                      {live.problem}
                    </p>
                  )}
                  {live.notice && <p role="status">{live.notice}</p>}
                  {live.loading && !hasAnyLiveSlots ? (
                    <p>Reading loaded spools…</p>
                  ) : !hasAnyLiveSlots ? (
                    !live.error && <p>No spools reported on {scopedPrinter.name}.</p>
                  ) : !loadedGroups.length && searchActive ? (
                    <p>No matching loaded spools.</p>
                  ) : (
                    <div className="library-list" aria-label="Loaded printer slots">
                      {loadedGroups.map(({ label, rows }) => (
                        <div key={label}>
                          {(loadedGroups.length > 1 || rows[0].feed === "external") && (
                            <small>{label}</small>
                          )}
                          {rows.map((item) => {
                            const blocked = "reason" in item;
                            const rowKey = `${blocked ? "blocked" : "loaded"}:${item.destinationId}:${item.feed ?? "ams"}:${item.slot}`;
                            const linked = item.libraryFilamentId
                              ? savedById.get(item.libraryFilamentId)
                              : undefined;
                            return (
                              <div key={rowKey} className="library-row">
                                {item.colour ? (
                                  <Swatch colour={item.colour} opacity={item.opacity} />
                                ) : (
                                  <span className="swatch clear" aria-hidden="true" />
                                )}
                                <div>
                                  <strong>
                                    {blocked ? unavailableTitle(item) : spoolTitle(item)}
                                  </strong>
                                  {blocked && (
                                    <>
                                      {" "}
                                      <span className="opacity-badge">Blocked</span>
                                    </>
                                  )}
                                  {linked && (
                                    <>
                                      {" "}
                                      <span className="opacity-badge">
                                        Saved: {linked.name ?? linked.material}
                                      </span>
                                    </>
                                  )}
                                  <br />
                                  <small>
                                    {[
                                      item.material,
                                      item.colour,
                                      blocked ? item.reason : undefined,
                                    ]
                                      .filter(Boolean)
                                      .join(" · ")}
                                  </small>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </section>
          )}
          {spools ? (
            <section className="library-section" aria-label="Saved Profiles">
              <h4>Saved Profiles</h4>
              <div className="library-list">
                {!spools.length ? (
                  <p>
                    No saved profiles yet. Add the material and color from a spool’s
                    label.
                  </p>
                ) : (
                  !matches?.length && <p>No matching saved profiles.</p>
                )}
                {matches?.map((s) => {
                  const loadedSlots = loadedByLibraryId.get(s.id);
                  return (
                    <div key={s.id} className="library-row">
                      <Swatch colour={s.colour} opacity={s.opacity} />
                      <div>
                        <strong>{s.name ?? s.material}</strong>
                        {loadedSlots && loadedSlots.length > 0 && (
                          <>
                            {" "}
                            <span className="opacity-badge">
                              Loaded in {loadedSlots.join(", ")}
                            </span>
                          </>
                        )}
                        {opacityFor(s.colour, s.opacity) !== "opaque" && (
                          <>
                            {" "}
                            <span className="opacity-badge">
                              {opacityFor(s.colour, s.opacity)}
                            </span>
                          </>
                        )}
                        <br />
                        <small>
                          {s.name && s.material + " · "}
                          {s.colour}
                          {s.vendor && " · " + s.vendor}
                          {s.finish && " · " + s.finish}
                          {slicerSummary(s.settings) && (
                            <>
                              <br />
                              {slicerSummary(s.settings)}
                            </>
                          )}
                        </small>
                      </div>
                      <button
                        aria-label={"Edit " + (s.name ?? s.material)}
                        disabled={busy}
                        onClick={() => edit(s)}
                      >
                        Edit…
                      </button>
                      <button
                        aria-label={"Remove " + (s.name ?? s.material)}
                        disabled={busy}
                        onClick={() => remove(s)}
                      >
                        Remove
                      </button>
                    </div>
                  );
                })}
              </div>
              {spools.length >= 256 && (
                <small>
                  The library holds 256 profiles. Remove one to add another.
                </small>
              )}
            </section>
          ) : (
            busy && <p>Loading profiles…</p>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        {draft || removing ? (
          <>
            <button disabled={busy} onClick={cancel}>
              Cancel
            </button>
            <button
              className={removing ? "danger" : "primary"}
              disabled={busy || !!problem}
              onClick={() => void submit()}
            >
              {busy ? "Working…" : draft ? "Save" : "Remove"}
            </button>
          </>
        ) : (
          <>
            <button disabled={busy} onClick={() => showLab(true)}>Material Lab…</button>
            {!embedded && onClose && (
              <button disabled={busy} onClick={onClose}>
                Done
              </button>
            )}
            {spools ? (
              <button
                className="primary"
                disabled={busy || spools.length >= 256}
                onClick={() => edit({ material: "", colour: "#808080" })}
              >
                Add Spool…
              </button>
            ) : (
              !busy && (
                <button onClick={() => setReload((n) => n + 1)}>
                  Reload Library
                </button>
              )
            )}
          </>
        )}
      </div>
    </>
  );

  if (embedded) {
    return (
      <>
        <header>
          <div>
            <h1>{title}</h1>
            <p>Filament Library, loaded spools, slicer imports, and Material Lab.</p>
          </div>
        </header>
        <section className="home materials-pane">{body}</section>
      </>
    );
  }

  return (
    <Modal
      title={title}
      onClose={() => {
        if (!busy) (draft || removing ? cancel : onClose)?.();
      }}
    >
      {body}
    </Modal>
  );
}

function cleanDraft(draft: SpareFilamentDraft) {
  const next = {
    ...draft,
    colour: tintedColour(draft.colour, opacityFor(draft.colour, draft.opacity)),
  };
  for (const key of Object.keys(spoolLabels) as (keyof typeof spoolLabels)[]) {
    const value = draft[key]?.trim();
    if (value) next[key] = value;
    else delete next[key];
  }
  if (!next.opacity) delete next.opacity;
  return next;
}

const sections = {
  "Temperatures (°C)": Object.keys(fields).filter(
    (key) => /Temp/.test(key) && key !== "dryingTemp",
  ),
  "Flow & Speed": [
    "flowRatio",
    "maxVolumetricSpeed",
    "pressureAdvance",
    "diameterMm",
    "density",
    "shrinkagePct",
    "costPerKg",
  ],
  Cooling: [
    "fanMinSpeed",
    "fanMaxSpeed",
    "noCoolingFirstLayers",
    "fullFanSpeedLayer",
    "slowDownLayerTime",
    "slowDownMinSpeed",
    "overhangFanSpeed",
    "auxFanSpeed",
    "exhaustFanSpeed",
  ],
  "Retraction & Drying": [
    "retractionLength",
    "retractionSpeed",
    "zHop",
    "wipeDistance",
    "dryingTemp",
    "dryingHours",
    "requiredNozzleHrc",
  ],
};

function Editor({
  destinationId,
  draft,
  edit,
  busy,
  problem,
}: {
  destinationId?: string;
  draft: SpareFilamentDraft;
  edit: (value: SpareFilamentDraft) => void;
  busy: boolean;
  problem?: string;
}) {
  const [catalog, setCatalog] = useState<FilamentCatalog>();
  const [query, setQuery] = useState("");
  useEffect(() => {
    let live = true;
    void filamentPresets({ destinationId }).then(
      (result) => {
        if (live) setCatalog(result);
      },
      () => {
        if (live) setCatalog({ presets: [], fallbackDefaults: {} });
      },
    );
    return () => {
      live = false;
    };
  }, [destinationId]);
  const matches = (value: string) =>
    value.toLowerCase().includes(query.trim().toLowerCase());
  const presets =
    catalog?.presets?.filter((p) =>
      matches([p.displayName, p.material, p.vendor, p.id].join(" ")),
    ) ?? [];
  const defaults = Object.entries(catalog?.fallbackDefaults ?? {}).filter(
    ([name]) => matches(name),
  );
  const opacity = opacityFor(draft.colour, draft.opacity);
  const changeSettings = (patch: FilamentSlicerSettings) =>
    edit({ ...draft, settings: { ...draft.settings, ...patch } });
  const label = (key: keyof typeof spoolLabels) => {
    const [title, max] = spoolLabels[key];
    return (
      <label className="field">
        {title}
        <input
          aria-label={title}
          maxLength={max}
          required={key === "material"}
          value={draft[key] ?? ""}
          onInput={(e) => edit({ ...draft, [key]: e.currentTarget.value })}
        />
      </label>
    );
  };
  return (
    <>
      <fieldset className="profile-editor" disabled={busy}>
        <strong>Start from Slicer Preset</strong>
        <div className="profile-grid">
          <label className="field">
            Search presets
            <input
              type="search"
              value={query}
              onInput={(e) => setQuery(e.currentTarget.value)}
              placeholder="Material, vendor or name"
            />
          </label>
          <label className="field">
            Preset
            <select
              aria-label="Start from Slicer Preset"
              value=""
              onChange={(e) => {
                const value = e.target.value;
                const preset = presets.find((p) => "preset:" + p.id === value);
                const fallback = defaults.find(
                  ([name]) => "default:" + name === value,
                );
                if (preset) edit({ id: draft.id, ...fromPreset(preset) });
                else if (fallback)
                  edit({
                    id: draft.id,
                    material: fallback[0],
                    settings: { ...fallback[1] },
                    colour: draft.colour,
                    opacity: draft.opacity,
                    source: "manual",
                  });
              }}
            >
              <option value="" disabled>
                {!catalog
                  ? "Reading presets…"
                  : presets.length || defaults.length
                    ? "Choose a preset…"
                    : "No matches"}
              </option>
              {(["user", "system"] as const).map((source) => {
                const group = presets.filter((p) => p.source === source);
                return (
                  !!group.length && (
                    <optgroup
                      key={source}
                      label={
                        source === "user" ? "User Presets" : "System Presets"
                      }
                    >
                      {group.map((p) => (
                        <option key={p.id} value={"preset:" + p.id}>
                          {p.displayName} · {p.vendor}
                        </option>
                      ))}
                    </optgroup>
                  )
                );
              })}
              {!!defaults.length && (
                <optgroup label="Material defaults">
                  {defaults.map(([name]) => (
                    <option key={name} value={"default:" + name}>
                      {name}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
        </div>
        {catalog && !catalog.presets?.length && (
          <small>
            No installed presets available.{" "}
            {defaults.length
              ? "Choose material defaults or enter settings below."
              : "Enter settings below."}
          </small>
        )}
        <div className="profile-grid">
          {label("material")}
          {label("name")}
          {label("vendor")}
          {label("finish")}
        </div>
        <div className="library-row">
          <Swatch colour={draft.colour} opacity={opacity} />
          <label className="field">
            Opacity
            <select
              aria-label="Opacity"
              value={opacity}
              onChange={(e) => {
                const next = e.target.value as FilamentOpacity;
                edit({
                  ...draft,
                  opacity: next,
                  colour: tintedColour(draft.colour, next),
                });
              }}
            >
              <option value="opaque">Opaque</option>
              <option value="translucent">Translucent</option>
              <option value="clear">Clear</option>
            </select>
          </label>
          <input
            type="color"
            aria-label="Tint color"
            disabled={opacity === "clear"}
            value={tintedColour(draft.colour, "opaque")}
            onInput={(e) =>
              edit({
                ...draft,
                colour: tintedColour(
                  e.currentTarget.value + draft.colour.slice(7),
                  opacity,
                ),
              })
            }
          />
          <label className="field">
            Hex color
            <input
              aria-label="Hex color"
              maxLength={9}
              value={draft.colour}
              onInput={(e) => {
                const colour = e.currentTarget.value;
                edit({
                  ...draft,
                  colour,
                  opacity:
                    colour.length === 9
                      ? opacityFor(colour)
                      : opacity === "clear"
                        ? "opaque"
                        : draft.opacity,
                });
              }}
            />
          </label>
        </div>
        {(draft.basePreset || draft.filamentId) && (
          <div className="preset-metadata" data-testid="preset-metadata">
            {draft.basePreset && <small>Base preset: {draft.basePreset}</small>}
            {draft.filamentId && <small>Filament ID: {draft.filamentId}</small>}
          </div>
        )}
        {label("notes")}
        <small>Leave settings blank to inherit slicer values.</small>
        {Object.entries(sections).map(([title, keys]) => (
          <details key={title}>
            <summary>{title}</summary>
            <div className="profile-grid">
              {(keys as (keyof typeof fields)[]).map((key) => {
                const rule = fields[key];
                return (
                  <label key={key} className="field">
                    {rule.label}
                    <input
                      type="number"
                      aria-label={rule.label}
                      min={rule.min}
                      max={rule.max}
                      step={"integer" in rule ? 1 : "any"}
                      value={draft.settings?.[key] ?? ""}
                      placeholder="Inherit"
                      onInput={(e) =>
                        changeSettings({
                          [key]:
                            e.currentTarget.value === ""
                              ? undefined
                              : Number(e.currentTarget.value),
                        })
                      }
                    />
                  </label>
                );
              })}
              {keys.includes("wipeDistance") && (
                <label className="field">
                  Wipe
                  <select
                    value={String(draft.settings?.wipe ?? "")}
                    onChange={(e) =>
                      changeSettings({
                        wipe:
                          e.target.value === ""
                            ? undefined
                            : e.target.value === "true",
                      })
                    }
                  >
                    <option value="">Inherit</option>
                    <option value="true">On</option>
                    <option value="false">Off</option>
                  </select>
                </label>
              )}
            </div>
          </details>
        ))}
      </fieldset>
      {problem && (
        <p className="error" role="alert">
          {problem}
        </p>
      )}
    </>
  );
}

export function ScanSlotPhoto({
  destinationId, disabled, assign, onReading, unconfirmed,
}: {
  destinationId: string;
  disabled: boolean;
  assign: (spools: SpareFilament[]) => void;
  onReading: (reading: boolean) => void;
  unconfirmed: () => void;
}) {
  const available = usePhotoScan();
  const [draft, edit] = useState<SpareFilamentDraft>();
  const [warnings, setWarnings] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!available) return null;
  const problem = draft && spareProblem(draft);
  async function scan() {
    setError("");
    setBusy(true);
    onReading(true);
    try {
      const result = await identifyFilamentPhoto(destinationId);
      if (result) {
        edit({ ...result.draft, id: undefined });
        setWarnings(result.warnings);
      }
    } catch (e) {
      setError(writeMessage(e));
    } finally {
      setBusy(false);
      onReading(false);
    }
  }
  async function save() {
    if (!draft || busy || disabled || problem) return;
    setBusy(true);
    try {
      const { spools } = await saveFilament(cleanDraft(draft));
      if (!spools?.at(-1)?.id) throw new Error();
      edit(undefined);
      setError("");
      assign(spools);
    } catch (e) {
      if (uncertainWrite(e)) {
        edit(undefined);
        unconfirmed();
      } else setError(writeMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return draft ? (
    <Modal title="Add Filament" onClose={() => { if (!busy) edit(undefined); }}>
      {warnings.length > 0 && <p role="status">{warnings.join(" ")}</p>}
      <Editor destinationId={destinationId} draft={draft} edit={edit} busy={busy} problem={problem} />
      {error && <p role="alert">{error}</p>}
      <div className="dialog-actions">
        <button disabled={busy} onClick={() => edit(undefined)}>Cancel</button>
        <button disabled={busy || disabled || !!problem} className="primary" onClick={() => void save()}>Save and Assign</button>
      </div>
    </Modal>
  ) : (
    <>
      <button disabled={busy || disabled} onClick={() => void scan()}>
        {busy ? "Reading spool label…" : "Scan New Spool Photo…"}
      </button>
      {error && <p role="alert">{error}</p>}
    </>
  );
}

import { useEffect, useRef, useState } from "react";
import {
  call,
  identifyFilamentPhoto,
  listFilaments,
  filamentPresets,
  importFilaments,
  removeFilament,
  saveFilament,
  uncertainWrite,
  writeMessage,
} from "./bridge";
import fields from "./filament-fields.json";
import {
  fromPreset,
  opacityFor,
  tintedColour,
  slicerSummary,
  spoolLabels,
  spareProblem,
} from "./domain";
import type {
  FilamentCatalog,
  FilamentOpacity,
  FilamentSlicerSettings,
  SpareFilament,
  SpareFilamentDraft,
} from "./types";
import { Modal, Swatch } from "./ui";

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
}: {
  settingsVersion?: number;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Filament Library…</button>
      {open && (
        <Library
          settingsVersion={settingsVersion}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

export function Library({
  settingsVersion,
  onClose,
}: {
  settingsVersion: number;
  onClose: () => void;
}) {
  const [spools, setSpools] = useState<SpareFilament[]>();
  const [draft, edit] = useState<SpareFilamentDraft>();
  const [removing, remove] = useState<SpareFilament>();
  const [feedback, setFeedback] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const available = usePhotoScan();
  const [reading, setReading] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  async function scan() {
    setBusy(true);
    setReading(true);
    setError("");
    try {
      const result = await identifyFilamentPhoto();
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
    let live = true;
    setError("");
    setBusy(true);
    void listFilaments()
      .then(
        (result) => {
          if (live) setSpools(result.spools);
        },
        (e) => {
          if (live) setError(writeMessage(e));
        },
      )
      .finally(() => {
        if (live) setBusy(false);
      });
    return () => {
      live = false;
    };
  }, [reload]);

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
      ? () => importFilaments()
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
    } catch (e) {
      if (uncertainWrite(e)) {
        cancel();
        setSpools(undefined);
        setSearch("");
        setError(
          "Counterpart couldn’t confirm the change. Reload the library to check your spares.",
        );
      } else setError(writeMessage(e));
    } finally {
      setBusy(false);
    }
  }
  const matches = spools?.filter((spool) =>
    [spool.material, spool.colour, spool.name, spool.vendor, spool.finish].some(
      (text) => text?.toLowerCase().includes(search.trim().toLowerCase()),
    ),
  );
  return (
    <Modal
      title={
        draft
          ? draft.id
            ? "Edit Spare Spool"
            : "Add Spare Spool"
          : removing
            ? "Remove this spare?"
            : "Filament Library"
      }
      onClose={() => {
        if (!busy) (draft || removing ? cancel : onClose)();
      }}
    >
      {available && !draft?.id && !removing && spools && (
        <button disabled={busy || spools.length >= 256} onClick={() => void scan()}>
          {reading ? "Reading spool label…" : "Choose Spool Photo…"}
        </button>
      )}
      {draft && warnings.length > 0 && <p role="status">{warnings.join(" ")}</p>}
      {draft ? (
        <Editor draft={draft} edit={edit} busy={busy} problem={problem} />
      ) : removing ? (
        <p>
          {removing.name ?? removing.material} ({removing.colour}) will be
          removed from the library. Your printer settings stay the same.
        </p>
      ) : spools ? (
        <>
          <p>Use a saved profile when slicing or declaring a loaded spool.</p>
          <button
            disabled={busy || spools.length >= 256}
            onClick={() => void submit(true)}
          >
            Import from Slicer
          </button>
          <small className="import-note">
            Adds user presets from Bambu Studio, OrcaSlicer or PrusaSlicer.
          </small>
          {feedback && <p role="status">{feedback}</p>}
          <label className="field">
            Find a material, color or name
            <input
              type="search"
              value={search}
              onInput={(e) => setSearch(e.currentTarget.value)}
            />
          </label>
          <div className="library-list">
            {!spools.length ? (
              <p>
                No spare spools yet. Add the material and color from a spool’s
                label.
              </p>
            ) : (
              !matches?.length && <p>No matching spools.</p>
            )}
            {matches?.map((s) => (
              <div key={s.id} className="library-row">
                <Swatch colour={s.colour} opacity={s.opacity} />
                <div>
                  <strong>{s.name ?? s.material}</strong>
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
            ))}
          </div>
          {spools.length >= 256 && (
            <small>
              The library holds 256 spools. Remove a spare to add another.
            </small>
          )}
        </>
      ) : (
        busy && <p>Loading spools…</p>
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
            <button disabled={busy} onClick={onClose}>
              Done
            </button>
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

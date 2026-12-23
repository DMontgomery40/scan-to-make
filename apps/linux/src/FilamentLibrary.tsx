import { useEffect, useRef, useState } from "react";
import {
  listFilaments,
  removeFilament,
  saveFilament,
  uncertainWrite,
  writeMessage,
} from "./bridge";
import { spareProblem } from "./domain";
import type { SpareFilament, SpareFilamentDraft } from "./types";
import { Modal } from "./ui";

export function FilamentLibrary({ settingsVersion = 0 }: { settingsVersion?: number }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Filament Library…</button>
      {open && <Library settingsVersion={settingsVersion} onClose={() => setOpen(false)} />}
    </>
  );
}

function Library({ settingsVersion, onClose }: { settingsVersion: number; onClose: () => void }) {
  const [spools, setSpools] = useState<SpareFilament[]>();
  const [draft, edit] = useState<SpareFilamentDraft>();
  const [removing, remove] = useState<SpareFilament>();
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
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
    edit(undefined);
    remove(undefined);
    setError("");
  }
  async function submit() {
    if (busy || problem) return;
    const change = draft
      ? () =>
          saveFilament({
            ...(draft.id ? { id: draft.id } : {}),
            material: draft.material.trim(),
            colour: draft.colour.toUpperCase(),
            ...(draft.name?.trim() ? { name: draft.name.trim() } : {}),
          })
      : removing
        ? () => removeFilament(removing.id)
        : undefined;
    if (!change) return;
    setBusy(true);
    setError("");
    try {
      const result = await change();
      if (!Array.isArray(result?.spools)) throw new Error();
      setSpools(result.spools);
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
    [spool.material, spool.colour, spool.name].some((text) =>
      text?.toLowerCase().includes(search.trim().toLowerCase()),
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
      <p>
        Counterpart can suggest these spares when designing a project. To print
        with one, load it into your printer first.
      </p>
      {draft ? (
        <>
          <label className="field">
            Material
            <input
              aria-label="Material"
              placeholder="PLA Wood"
              maxLength={48}
              required
              disabled={busy}
              value={draft.material}
              onInput={(e) =>
                edit({ ...draft, material: e.currentTarget.value })
              }
            />
          </label>
          <div className="library-row">
            <input
              type="color"
              aria-label="Color"
              disabled={busy}
              value={
                /^#[0-9a-f]{6}$/i.test(draft.colour) ? draft.colour : "#808080"
              }
              onInput={(e) =>
                edit({ ...draft, colour: e.currentTarget.value.toUpperCase() })
              }
            />
            <label className="field">
              Hex color
              <input
                aria-label="Hex color"
                placeholder="#RRGGBB"
                maxLength={7}
                required
                disabled={busy}
                value={draft.colour}
                onInput={(e) =>
                  edit({ ...draft, colour: e.currentTarget.value })
                }
              />
            </label>
          </div>
          <label className="field">
            Name (optional)
            <input
              aria-label="Spool name"
              placeholder="Walnut"
              maxLength={80}
              disabled={busy}
              value={draft.name ?? ""}
              onInput={(e) => edit({ ...draft, name: e.currentTarget.value })}
            />
          </label>
          {problem && <small>{problem}</small>}
        </>
      ) : removing ? (
        <p>
          {removing.name ?? removing.material} ({removing.colour}) will be
          removed from the library. Your printer settings stay the same.
        </p>
      ) : spools ? (
        <>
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
                <span
                  className="swatch"
                  style={{ backgroundColor: s.colour }}
                />
                <div>
                  <strong>{s.name ?? s.material}</strong>
                  <br />
                  <small>
                    {s.name && s.material + " · "}
                    {s.colour}
                  </small>
                </div>
                <button
                  aria-label={"Edit " + (s.name ?? s.material)}
                  onClick={() => edit(s)}
                >
                  Edit…
                </button>
                <button
                  aria-label={"Remove " + (s.name ?? s.material)}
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
                disabled={spools.length >= 256}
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

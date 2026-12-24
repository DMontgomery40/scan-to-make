import { useState } from "react";
import { makePlate, uncertainWrite, writeMessage } from "./bridge";
import { plateEligible, plateItems, printDestination } from "./domain";
import type { Printer, Project } from "./types";
import { Modal } from "./ui";

export interface PlatePlan {
  printer: Printer;
  projects: Project[];
  unanchored?: boolean;
}

export function topLevelPlan(
  printers: Printer[],
  projects: Project[],
  defaultId?: string,
): PlatePlan | undefined {
  const eligible = projects.filter(plateEligible);
  const supported = printers.filter((p) => p.capabilities?.plateLayout === true);
  if (eligible.length < 2 || !supported.length) return;
  const preferred = printDestination(supported, defaultId);
  const printer =
    preferred ??
    supported.find((p) => printDestination(supported, p.id)) ??
    supported[0];
  return { printer, projects: eligible, unanchored: true };
}

export function planPlate(
  printer: Printer,
  first: Project,
  projects: Project[],
): PlatePlan {
  return {
    printer,
    projects: [
      first,
      ...projects.filter((p) => p.id !== first.id && plateEligible(p)),
    ],
  };
}

export function PlatePlanner({
  plan,
  printers,
  finish,
}: {
  plan: PlatePlan;
  printers: Printer[];
  finish: (plate?: Project) => void;
}) {
  const [target, setTarget] = useState(plan.printer.id);
  const first = plan.unanchored ? undefined : plan.projects[0];
  const [selection, select] = useState(
    () => new Map<Project, symbol>(first ? [[first, Symbol()]] : []),
  );
  const [shared, setShared] = useState(false);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState("");
  const locked = busy || uncertain;
  const items = plateItems(selection, shared);
  const colors = new Set(items.map((item) => item.filament)).size;
  const printer = printDestination(printers, target);
  const limit = printer?.capabilities?.plateFilamentLimit;
  const problem =
    printer?.capabilities?.plateLayout !== true
      ? "This printer is no longer available for Print Together. Choose an available printer."
      : limit !== undefined && colors > limit
        ? `This printer supports up to ${limit} colors on one plate. Share a spool or choose fewer projects.`
        : "";
  const filtered = plan.projects.filter(
    (p) =>
      p === first ||
      p.title.toLowerCase().includes(search.trim().toLowerCase()),
  );
  async function create() {
    if (locked || problem || items.length < 2 || items.length > 64 || !printer)
      return;
    setBusy(true);
    setError("");
    try {
      const result = await makePlate(printer.id, items);
      if (!result?.object?.id) throw new Error();
      finish(result.object);
    } catch (e) {
      setBusy(false);
      if (uncertainWrite(e)) {
        setUncertain(true);
        setError(
          "Counterpart couldn’t confirm the new plate. Check your projects before creating another one.",
        );
      } else setError(writeMessage(e));
    }
  }
  return (
    <Modal
      title="Print Together"
      onClose={() => {
        if (!busy) finish();
      }}
    >
      <p>
        Arrange 2–64 finished STL projects on one plate. The original projects
        stay unchanged.
      </p>
      <label className="field">
        Printer
        <select
          aria-label="Print Together printer"
          disabled={locked}
          value={target}
          onChange={(e) => {
            setTarget(e.target.value);
            setError("");
          }}
        >
          {!printers.some(
            (p) => p.id === target && p.capabilities?.plateLayout,
          ) && (
            <option value={target} disabled>
              Unavailable
            </option>
          )}
          {printers
            .filter((p) => p.capabilities?.plateLayout)
            .map((p) => (
              <option
                key={p.id}
                value={p.id}
                disabled={!printDestination(printers, p.id)}
              >
                {p.name}
                {p.state === "offline" ? " · Offline" : ""}
              </option>
            ))}
        </select>
      </label>
      <div className="segmented">
        <button
          disabled={locked}
          aria-pressed={!shared}
          onClick={() => setShared(false)}
        >
          A spool per project
        </button>
        <button
          disabled={locked}
          aria-pressed={shared}
          onClick={() => setShared(true)}
        >
          One shared spool
        </button>
      </div>
      <label className="field">
        Find a project
        <input
          type="search"
          value={search}
          onInput={(e) => setSearch(e.currentTarget.value)}
        />
      </label>
      <div className="library-list">
        {filtered.map((p) => {
          const item = items.find((i) => i.id === p.id);
          return (
            <div className="library-row" key={p.id}>
              <label>
                <input
                  type="checkbox"
                  checked={!!item}
                  disabled={
                    locked || p === first || (!item && items.length >= 64)
                  }
                  onChange={() => {
                    const next = new Map(selection);
                    if (item) next.delete(p);
                    else next.set(p, Symbol());
                    select(next);
                  }}
                />{" "}
                {p.title}
              </label>
              {item && !shared && (
                <select
                  aria-label={"Color for " + p.title}
                  value=""
                  disabled={locked}
                  onChange={(e) => {
                    const other = Array.from(selection.keys()).find(
                      (q) => q.id === e.target.value,
                    );
                    select(
                      new Map(selection).set(
                        p,
                        other ? selection.get(other)! : Symbol(),
                      ),
                    );
                  }}
                >
                  <option value="" disabled>
                    Color {item.filament}
                  </option>
                  <option value="own">Use its own spool</option>
                  {Array.from(selection.keys())
                    .filter((q) => selection.get(q) !== selection.get(p))
                    .map((q) => (
                      <option key={q.id} value={q.id}>
                        Share with {q.title}
                      </option>
                    ))}
                </select>
              )}
            </div>
          );
        })}
        {filtered.length === (first ? 1 : 0) && (
          <p>
            {plan.projects.length === 1
              ? "Add another finished STL project to print together."
              : "No other matching projects."}
          </p>
        )}
      </div>
      <p>
        <strong>
          {items.length} selected · {colors} {colors === 1 ? "color" : "colors"}
        </strong>
      </p>
      <small>
        {shared
          ? "Choose one spool for the whole plate in the preview."
          : "Use the same color number to share a spool. Choose the spools in the preview."}
      </small>
      {(problem || error) && (
        <p className="error" role="alert">
          {error || problem}
        </p>
      )}
      <div className="dialog-actions">
        <button disabled={busy} onClick={() => finish()}>
          {uncertain ? "Close" : "Cancel"}
        </button>
        <button
          className="primary"
          disabled={locked || !!problem || items.length < 2}
          onClick={() => void create()}
        >
          {busy ? "Creating plate…" : "Create Plate"}
        </button>
      </div>
    </Modal>
  );
}

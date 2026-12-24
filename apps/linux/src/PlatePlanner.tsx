import { useRef, useState } from "react";
import { makePlate, uncertainWrite, writeMessage } from "./bridge";
import { plateEligible, plateItems, printDestination, type PlatePick } from "./domain";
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
  if (!eligible.length || !supported.length) return;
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
  const nextKey = useRef(first ? 2 : 1);
  const [picks, setPicks] = useState<PlatePick[]>(() =>
    first ? [{ key: 1, project: first, group: Symbol() }] : [],
  );
  const [shared, setShared] = useState(false);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState("");
  const locked = busy || uncertain;
  const items = plateItems(picks, shared);
  const colorOf = new Map<number, number>();
  picks.forEach((pick, index) => colorOf.set(pick.key, items[index]!.filament));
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
  const pickLabel = (pick: PlatePick) => {
    const same = picks.filter((entry) => entry.project.id === pick.project.id);
    const index = same.findIndex((entry) => entry.key === pick.key);
    return same.length <= 1 || index <= 0
      ? pick.project.title
      : `${pick.project.title} (${index + 1})`;
  };
  const pickOptionValue = (pick: PlatePick) => {
    const firstForProject = picks.find((entry) => entry.project.id === pick.project.id);
    return firstForProject?.key === pick.key
      ? pick.project.id
      : `${pick.project.id}#${pick.key}`;
  };
  const addCopy = (project: Project) => {
    if (picks.length >= 64) return;
    setPicks((current) => [
      ...current,
      { key: nextKey.current++, project, group: Symbol() },
    ]);
  };
  const removeCopy = (project: Project) => {
    setPicks((current) => {
      const same = current.filter((entry) => entry.project.id === project.id);
      if (!same.length || (project === first && same.length <= 1)) return current;
      const last = same[same.length - 1]!;
      return current.filter((entry) => entry.key !== last.key);
    });
  };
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
  const renderColorSelect = (pick: PlatePick, label: string) => (
    <select
      key={pick.key}
      aria-label={"Color for " + label}
      value=""
      disabled={locked}
      onChange={(e) => {
        const value = e.target.value;
        const other = picks.find((entry) => pickOptionValue(entry) === value);
        setPicks((current) =>
          current.map((entry) =>
            entry.key === pick.key
              ? { ...entry, group: other ? other.group : Symbol() }
              : entry,
          ),
        );
      }}
    >
      <option value="" disabled>
        Color {colorOf.get(pick.key)}
      </option>
      <option value="own">Use its own spool</option>
      {picks
        .filter((other) => other.group !== pick.group)
        .map((other) => (
          <option key={other.key} value={pickOptionValue(other)}>
            Share with {pickLabel(other)}
          </option>
        ))}
    </select>
  );
  return (
    <Modal
      title="Print Together"
      onClose={() => {
        if (!busy) finish();
      }}
    >
      <p>
        Arrange 2–64 finished STL or 3MF models on one plate, including multiple
        copies of the same project. The original projects stay unchanged.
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
          const projectPicks = picks.filter((entry) => entry.project.id === p.id);
          const count = projectPicks.length;
          return (
            <div className="library-row" key={p.id}>
              <label>
                <input
                  type="checkbox"
                  checked={count > 0}
                  disabled={
                    locked || p === first || (count === 0 && items.length >= 64)
                  }
                  onChange={() => {
                    if (count > 0)
                      setPicks((current) =>
                        current.filter((entry) => entry.project.id !== p.id),
                      );
                    else addCopy(p);
                  }}
                />{" "}
                {p.title}
              </label>
              <div className="copy-controls">
                <button
                  type="button"
                  aria-label={"Remove a copy of " + p.title}
                  disabled={locked || count === 0 || (p === first && count <= 1)}
                  onClick={() => removeCopy(p)}
                >
                  −
                </button>
                <span>{count}×</span>
                <button
                  type="button"
                  aria-label={"Add another copy of " + p.title}
                  disabled={locked || items.length >= 64}
                  onClick={() => addCopy(p)}
                >
                  +
                </button>
              </div>
              {count === 1 && !shared && renderColorSelect(projectPicks[0]!, p.title)}
              {count > 1 && !shared && (
                <div className="copy-colors">
                  {projectPicks.map((pick, idx) => (
                    <div key={pick.key}>
                      <span>Copy {idx + 1}</span>
                      {renderColorSelect(
                        pick,
                        idx === 0 ? p.title : `${p.title} (${idx + 1})`,
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
        {filtered.length === (first ? 1 : 0) && (
          <p>
            {plan.projects.length === 1
              ? "Add another copy above or add another finished STL or 3MF project to print together."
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

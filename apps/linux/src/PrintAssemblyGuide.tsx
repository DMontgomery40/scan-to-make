import { useEffect, useState } from "react";
import type { PrintInsertPlan } from "./types";

export function PrintAssemblyGuide({plan, paused = false, layer = 0}: {
  plan: PrintInsertPlan;
  paused?: boolean;
  layer?: number;
}) {
  const [open, setOpen] = useState(paused);
  useEffect(() => { if (paused) setOpen(true); }, [paused]);
  const upcoming = plan.steps.find(step => step.layer !== undefined && step.layer >= layer);
  return (
    <details className="print-inserts" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>
        <strong>{plan.title}</strong>
        {!open && <small>{upcoming?.title ?? "Assembly instructions"}</small>}
      </summary>
      {plan.steps.map((s, i) => (
        <div key={i}>
          <strong>{s.title}</strong>
          {s.mapPng && <>
            <img alt="" width="360" style={{ display: "block", maxWidth: "100%", borderRadius: 12 }}
              src={`data:image/png;base64,${s.mapPng}`} />
            <small>From above · +Y at top · N or S faces up</small>
          </>}
          <p>{s.detail}</p>
        </div>
      ))}
    </details>
  );
}

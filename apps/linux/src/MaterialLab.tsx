import { useEffect, useRef, useState } from "react";
import { call, writeMessage } from "./bridge";
import { Modal } from "./ui";

export type SetupField = {
  id: string; label: string; numeric?: boolean;
  options?: string[]; preset?: string; example?: string;
};
export type Test = {
  id: string; title: string; instrument: string; instructions: string;
  columns: string[]; minRows: number; paired: boolean; precision: boolean;
  setupFields?: SetupField[];
};
export type SpecimenProject = {
  projectId: string; title: string; token: string; partnerToken?: string;
  test: string; createdAt: string; setup?: Record<string, string>;
};
export type Feed = { feedToken: string; label: string };
export type Spool = { token: string; label: string; estimate?: string; linkedFeed?: string };
export type RecordEntry = {
  id: string; printer: string; spool: string; partner?: string;
  test?: string; title: string; conditions: string; source: string; summary: string; count: number;
  readings: string; recordedAt: string; active: boolean;
  reusable?: boolean; setup?: Record<string, string>;
};
export type Clarification = { followUp: string; reply: string };
export type Reply = {
  answer?: {answer:string; assumptions:string; followUp:string; choices:string[];
    calculations:{title:string;detail:string}[]; history?: Clarification[]};
  enabled: boolean; destinationId?: string; printerToken?: string;
  tools?: {id:string; label:string; diameterMm?:number; availability:"spare"|"installed"}[];
  destinations: {id: string; name: string}[];
  spools: Spool[];
  tests: Test[]; notice?: string; projectTitle?: string;
  specimens?: SpecimenProject[];
  feeds?: Feed[];
  records: RecordEntry[];
};

export function initialSetup(test?: Test, projectSetup?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of test?.setupFields ?? []) {
    const value = projectSetup?.[field.id] ?? field.preset ?? "";
    if (value) out[field.id] = value;
  }
  return out;
}

export function buildSetupPayload(test: Test | undefined, values: Record<string, string>): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const field of test?.setupFields ?? []) {
    const trimmed = (values[field.id] ?? "").trim();
    if (trimmed) out[field.id] = trimmed;
  }
  return Object.keys(out).length ? out : undefined;
}

export function matchingSpecimensFor(
  specimens: SpecimenProject[] | undefined,
  token: string,
  test: Test | undefined,
  second: string,
): SpecimenProject[] {
  if (!specimens?.length || !token || !test) return [];
  return specimens.filter((s) =>
    s.token === token &&
    s.test === test.id &&
    (test.paired ? !!second && s.partnerToken === second : !s.partnerToken),
  );
}

export function MaterialLab({
  destinationId,
  back,
}: {
  destinationId?: string;
  back: () => void;
}) {
  const [lab, setLab] = useState<Reply>();
  const [question, setQuestion] = useState("");
  const [asked, setAsked] = useState<{question:string; destinationId:string; printerToken:string; token:string} | null>(null);
  const [reply, setReply] = useState("");
  const [tool, setTool] = useState("");
  const [diameter, setDiameter] = useState("");
  const [availability, setAvailability] = useState("spare");
  const size = Number(diameter.replace(",", "."));
  const [token, pick] = useState("");
  const [second, pair] = useState("");
  const [testId, select] = useState("");
  const [source, instrument] = useState("");
  const [conditions, describe] = useState("");
  const [readings, enter] = useState("");
  const [setup, setSetup] = useState<Record<string, string>>({});
  const [projectId, setProjectId] = useState("");
  const [loadedFeeds, setLoadedFeeds] = useState<Feed[] | null>(null);
  const [renewing, setRenewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [message, report] = useState("");
  const [removing, remove] = useState("");
  const pending = useRef(false);
  function resetEntry(nextTest?: Test) {
    enter(""); describe(""); setProjectId(""); setSetup(initialSetup(nextTest)); report("");
  }
  async function request(action: string, extra: Record<string,unknown> = {}) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    fail(""); report("");
    const destId = typeof extra.destinationId === "string" ? extra.destinationId : (lab?.destinationId ?? destinationId);
    const payload: Record<string, unknown> = {action, ...(destId ? {destinationId: destId} : {}), ...extra};
    try {
      const next = await call<Reply>("filaments.lab", payload);
      const printerChanged = next.destinationId !== lab?.destinationId || next.printerToken !== lab?.printerToken;
      if (action === "addTool" || next.printerToken !== lab?.printerToken) {
        setTool(""); setDiameter(""); setAvailability("spare");
      }
      const firstLoad = !lab;
      setLab(next);
      setReply("");

      let nextToken = token;
      let nextSecond = second;
      let nextTestId = testId;
      let selectionChanged = printerChanged;

      const resolvedToken = next.spools.some(s=>s.token === nextToken) ? nextToken : (next.spools[0]?.token ?? "");
      if (resolvedToken !== nextToken) {
        nextToken = resolvedToken;
        nextSecond = next.spools.find(s=>s.token !== nextToken)?.token ?? "";
        pick(nextToken); pair(nextSecond);
        selectionChanged = true;
      } else {
        const resolvedSecond = next.spools.some(s=>s.token === nextSecond && s.token !== nextToken)
          ? nextSecond : (next.spools.find(s=>s.token !== nextToken)?.token ?? "");
        if (resolvedSecond !== nextSecond) {
          nextSecond = resolvedSecond;
          pair(nextSecond);
          if (next.tests.find(t=>t.id === nextTestId)?.paired) selectionChanged = true;
        }
      }
      const resolvedTestId = next.tests.some(t=>t.id === nextTestId) ? nextTestId : (next.tests[0]?.id ?? "");
      if (resolvedTestId !== nextTestId) {
        nextTestId = resolvedTestId;
        select(nextTestId);
        selectionChanged = true;
      }
      if (action === "ask" && !printerChanged && nextToken === token && question.trim() && next.destinationId && next.printerToken) {
        setAsked({question, destinationId: next.destinationId, printerToken: next.printerToken, token: nextToken});
      } else {
        setAsked(null);
      }
      const resolvedTest = next.tests.find(t=>t.id === nextTestId);
      const nextSpecimens = matchingSpecimensFor(next.specimens, nextToken, resolvedTest, nextSecond);

      if (action === "feeds" && !selectionChanged) {
        setLoadedFeeds(next.feeds ?? []);
      } else if (selectionChanged || action === "link" || action === "unlink" || action === "renew" || (action === "enable" && !next.enabled)) {
        setLoadedFeeds(null);
        setRenewing(false);
      }

      if (selectionChanged || firstLoad) {
        enter(""); describe("");
        setProjectId("");
        setSetup(initialSetup(resolvedTest));
      } else if (projectId && !nextSpecimens.some(s=>s.projectId === projectId)) {
        setProjectId("");
        setSetup(initialSetup(resolvedTest));
      }

      if (action === "record") {
        enter("");
        setProjectId("");
        setSetup(initialSetup(resolvedTest));
        report(next.records[0]?.summary ?? "Saved.");
      } else if (action === "link") {
        report("Loaded spool linked.");
      } else if (action === "unlink") {
        report("Loaded spool unlinked.");
      } else if (action === "renew") {
        report("Started a new spool. Earlier readings stay in history.");
      }
      if (next.projectTitle) report(next.projectTitle + " is ready in Projects.");
      remove("");
    } catch (e) {
      fail(action === "list" ? String(e) : writeMessage(e));
    } finally { pending.current = false; setBusy(false); }
  }
  useEffect(()=>{void request("list", destinationId ? {destinationId} : {});},[]);
  const test = lab?.tests.find(t=>t.id === testId);
  const spool = lab?.spools.find(s=>s.token===token);
  const valid = !!spool && !!test && !!lab?.destinationId && (!test.paired || (!!second && second!==token));
  const choice = {test:testId, token, ...(test?.paired && {partnerToken:second})};
  const matchingSpecimens = matchingSpecimensFor(lab?.specimens, token, test, second);
  const selectedSpecimen = matchingSpecimens.find(s=>s.projectId === projectId);
  const result = asked && asked.question.trim() && asked.question === question
    && asked.destinationId === (lab?.destinationId ?? "")
    && asked.printerToken === (lab?.printerToken ?? "")
    && asked.token === token ? lab?.answer : undefined;
  const ask = (value?:string) => {
    const trimmedReply = value?.trim();
    const prior = trimmedReply && result?.history?.length
      ? result.history.slice(-3).map(({followUp, reply: priorReply}) => ({followUp, reply: priorReply}))
      : undefined;
    void request("ask", {
      question,
      printerToken: lab?.printerToken,
      ...(token ? {token} : {}),
      ...(trimmedReply && result?.followUp ? {
        reply: trimmedReply,
        followUp: result.followUp,
        ...(prior?.length ? {history: prior} : {}),
      } : {}),
    });
  };
  const rowCount = readings.trim().split(/\r?\n/).filter(r=>r.trim()).length;
  const setupPayload = buildSetupPayload(test, setup);
  const fieldLabel = (record: RecordEntry, key: string) =>
    lab?.tests.find(t => t.id === record.test || t.title === record.title)?.setupFields?.find(f => f.id === key)?.label ?? key;
  const close = () => {if (!pending.current) back();};
  return <Modal title="Material Lab" onClose={close}>
    {lab && <fieldset disabled={busy} className="material-lab">
      <div className="profile-grid">
        <label className="field">Printer
          <select value={lab.destinationId ?? ""} onChange={e=>{setAsked(null); setReply(""); void request("list",{destinationId:e.target.value});}}>
            {!lab.destinationId && <option value="">Choose a printer</option>}
            {lab.destinations.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </label>
        <label className="field">Filament
          <select value={token} onChange={e=>{
            const id=e.target.value; setAsked(null); setReply(""); pick(id); pair(lab.spools.find(s=>s.token!==id)?.token ?? "");
            setLoadedFeeds(null); setRenewing(false); resetEntry(test);
          }}>
            {lab.spools.map(s=><option key={s.token} value={s.token}>{s.label}</option>)}
          </select>
        </label>
      </div>
      {!lab.spools.length && <p>Add a spool in Filament Library to see estimates and create tests.</p>}
      {spool?.estimate && <p className="notice"><strong>Best available estimate</strong><br/>{spool.estimate}</p>}
      {lab.notice && <p>{lab.notice}</p>}
      {lab.printerToken && <section className="lab-question">
        <label className="field">Engineering question
          <textarea rows={2} maxLength={5000} value={question} placeholder="Describe the part, load or finish"
            onInput={e=>{setQuestion(e.currentTarget.value); setAsked(null); setReply("");}}/>
        </label>
        <p>Compare an existing design or check a material with your chosen AI. No project or test print required.</p>
        <button type="button" disabled={!question.trim()} onClick={()=>ask()}>Ask about this setup</button>
        {result && <div aria-live="polite">
          <p>{result.answer}</p>{result.assumptions && <p>{result.assumptions}</p>}
          {result.calculations.length ? <details>
            <summary>Engine results ({result.calculations.length})</summary>
            {result.calculations.map((row,i)=><details key={i}><summary>{row.title}</summary><pre>{row.detail}</pre></details>)}
          </details> : <small>Model reply without a recorded calculation</small>}
          {result.followUp && <>
            <p><strong>{result.followUp}</strong></p>
            {result.choices.map(choice=><button type="button" key={choice} onClick={()=>ask(choice)}>{choice}</button>)}
            <label className="field">Your own answer
              <input type="text" maxLength={1200} value={reply} onInput={e=>setReply(e.currentTarget.value)}/>
            </label>
            <button type="button" disabled={!reply.trim()} onClick={()=>ask(reply)}>Continue</button>
          </>}
        </div>}
      </section>}
      {lab.printerToken && <details>
        <summary>Nozzles and toolheads</summary>
        <p>Add what this printer can’t report. A spare is considered only when a swap could help.</p>
        {lab.tools?.map(item=><p key={item.id}>
          {item.label}{item.diameterMm ? " · " + item.diameterMm + " mm" : ""} · {item.availability}{" "}
          <button type="button" aria-label={"Remove "+item.label}
            onClick={()=>void request("removeTool",{id:item.id,printerToken:lab.printerToken})}>Remove</button>
        </p>)}
        <div className="profile-grid">
          <label className="field">Tool name, type or dock
            <input maxLength={96} value={tool} onChange={e=>setTool(e.target.value)}/></label>
          <label className="field">Diameter in mm (optional)
            <input inputMode="decimal" value={diameter} onChange={e=>setDiameter(e.target.value)}/></label>
          <label className="field">Availability
            <select value={availability} onChange={e=>setAvailability(e.target.value)}>
              <option value="spare">Spare</option><option value="installed">Installed</option>
            </select>
          </label>
        </div>
        <button type="button" disabled={!tool.trim() || (!!diameter && !(size>=0.01 && size<=10))}
          onClick={()=>void request("addTool",{label:tool.trim(),availability,printerToken:lab.printerToken,
            ...(diameter ? {diameterMm:size}:{})})}>Add tool</button>
      </details>}
      <label className="lab-enable"><input type="checkbox" checked={lab.enabled}
        onChange={e=>void request("enable",{enabled:e.target.checked})}/> Engineering measurements</label>
      <small>{lab.enabled ? "Saved readings apply only to matching printers, spools and test conditions. Turning this off keeps the history." :
        "Tests are optional. Turn on measurements to prepare specimens and save instrument readings."}</small>
      {lab.enabled && spool && lab.destinationId && lab.printerToken && <section className="lab-spool-controls">
        {spool.linkedFeed && <div>
          <p>
            Linked to recorded feed · {spool.linkedFeed}{" "}
            <button type="button" onClick={()=>void request("unlink",{printerToken:lab.printerToken,token})}>Unlink</button>
          </p>
          <small>Tagged rolls follow this feed. For manual links, relink after swapping rolls or restarting the companion. An identical replacement can’t be detected.</small>
        </div>}
        <div className="lab-actions">
          <button type="button" onClick={()=>void request("feeds",{printerToken:lab.printerToken})}>Link loaded spool</button>
          <button type="button" onClick={()=>setRenewing(true)}>Start new spool</button>
        </div>
        {loadedFeeds !== null && (loadedFeeds.length === 0
          ? <p>No identified spools on this printer. Measurements stay with the library spool.</p>
          : <div className="lab-feed-picker">
              <p>Choose a loaded spool to link</p>
              {loadedFeeds.map(feed => <button type="button" key={feed.feedToken}
                onClick={()=>void request("link",{printerToken:lab.printerToken,token,feedToken:feed.feedToken})}>{feed.label}</button>)}
              <button type="button" onClick={()=>setLoadedFeeds(null)}>Cancel</button>
            </div>)}
        {renewing && <div className="notice" role="region" aria-label="Confirm new spool">
          <p>Start a new spool? This removes any linked loaded spool and retires earlier measurements from automatic reuse while keeping them in history.</p>
          <div className="lab-actions">
            <button type="button" onClick={()=>setRenewing(false)}>Cancel</button>
            <button type="button" className="danger"
              onClick={()=>void request("renew",{printerToken:lab.printerToken,token})}>Confirm new spool</button>
          </div>
        </div>}
      </section>}
      {lab.enabled && spool && test && <>
        <label className="field">What to measure
          <select value={testId} onChange={e=>{
            const nextId = e.target.value; select(nextId);
            resetEntry(lab.tests.find(t=>t.id === nextId));
          }}>
            {lab.tests.map(t=><option key={t.id} value={t.id}>{t.title}{t.precision?" · Advanced":""}</option>)}
          </select>
        </label>
        {test.paired && <label className="field">Second filament
          <select value={second} onChange={e=>{pair(e.target.value); resetEntry(test);}}>
            {!second && <option value="">Add a second spool in Filament Library</option>}
            {lab.spools.filter(s=>s.token!==token).map(s=><option key={s.token} value={s.token}>{s.label}</option>)}
          </select>
        </label>}
        <section>
          <strong>{test.instrument}</strong>
          <p>{test.instructions}</p>
          <button disabled={!valid} onClick={()=>void request("project",choice)}>Create Test Project</button>
          <small> Review and print it in Projects, or use a matching specimen.</small>
        </section>
        {matchingSpecimens.length > 0 && <label className="field">Test specimen project
          <select value={selectedSpecimen ? projectId : ""} onChange={e=>{
            const nextProjectId = e.target.value;
            setProjectId(nextProjectId);
            const picked = matchingSpecimens.find(s=>s.projectId === nextProjectId);
            setSetup(initialSetup(test, picked?.setup));
          }}>
            <option value="">Other matching specimen</option>
            {matchingSpecimens.map(s=><option key={s.projectId} value={s.projectId}>
              {s.title} · {s.createdAt.slice(0, 10)}
            </option>)}
          </select>
          <small>Recent projects are optional and do not prove a print finished.</small>
        </label>}
        {(test.setupFields?.length ?? 0) > 0 && <details className="lab-setup">
          <summary>Match future designs</summary>
          <small>Complete setup lets matching designs reuse this reading automatically. Partial logs stay in history for reference.</small>
          <div className="profile-grid">
            {test.setupFields!.map(field => {
              const current = setup[field.id] ?? "";
              if (field.options && field.options.length > 0) {
                const choices = current && !field.options.includes(current)
                  ? [current, ...field.options] : field.options;
                return <label className="field" key={field.id}>{field.label}
                  <select value={current} onChange={e=>setSetup(prev => ({...prev, [field.id]: e.target.value}))}>
                    <option value="">Not set</option>
                    {choices.map(opt => <option key={opt} value={opt}>{opt}</option>)}
                  </select>
                </label>;
              }
              return <label className="field" key={field.id}>{field.label}
                <input type="text" inputMode={field.numeric ? "decimal" : undefined} placeholder={field.example ?? ""}
                  maxLength={128} value={current}
                  onInput={e=>{ const v = e.currentTarget.value; setSetup(prev => ({...prev, [field.id]: v})); }}/>
              </label>;
            })}
          </div>
        </details>}
        <label className="field">Instrument and resolution
          <input type="text" value={source} maxLength={128} onInput={e=>instrument(e.currentTarget.value)}/>
        </label>
        <label className="field">Conditions
          <input type="text" placeholder="Lot, nozzle, profile, axis, temperature and dwell" value={conditions}
            maxLength={240} onInput={e=>describe(e.currentTarget.value)}/>
        </label>
        <label className="field">{test.columns.join(", ")}
          <small>At least {test.minRows} rows. Use decimal points, commas between columns and one reading per line.</small>
          <textarea value={readings} onInput={e=>enter(e.currentTarget.value)} maxLength={8192} rows={5} spellCheck={false}/>
        </label>
        <button className="primary" disabled={!valid || !source.trim() || !conditions.trim() || rowCount < test.minRows || rowCount > 128}
          onClick={()=>void request("record",{
            ...choice, source, conditions, readings,
            ...(setupPayload ? {setup: setupPayload} : {}),
            ...(selectedSpecimen ? {projectId: selectedSpecimen.projectId} : {}),
          })}>Save Measurements</button>
      </>}
      {message && <p className="notice" role="status">{message}</p>}
      {lab.records.length > 0 && <section>
        <h3>Saved measurements</h3>
        {lab.records.map(r=><details key={r.id}>
          <summary>{r.title} · {r.spool}{!r.active && " · Inactive"}</summary>
          <p><strong>{r.summary}</strong></p>
          {r.reusable !== undefined && <p>{r.reusable ? "Reusable in matching designs" : "History only"}</p>}
          <p>{r.printer}{r.partner && " / "+r.partner} · {r.recordedAt.slice(0,10)} · {r.count} readings</p>
          <p>{r.source} · {r.conditions}</p>
          {r.setup && Object.keys(r.setup).length > 0 && <ul className="lab-setup-list">
            {Object.entries(r.setup).map(([k, v]) => <li key={k}>{fieldLabel(r, k)} · {v}</li>)}
          </ul>}
          <pre>{r.readings}</pre>
          {removing === r.id ? <>
            <button onClick={()=>remove("")}>Cancel</button>
            <button className="danger" onClick={()=>void request("remove",{id:r.id})}>Confirm Removal</button>
          </> : <button onClick={()=>remove(r.id)}>Remove Measurement…</button>}
        </details>)}
      </section>}
    </fieldset>}
    {error && <p className="error" role="alert">{error}</p>}
    {busy && <p role="status">Reading material evidence…</p>}
    <div className="dialog-actions">
      {!busy && !lab && <button onClick={()=>void request("list")}>Retry</button>}
      <button disabled={busy} onClick={close}>Back to Library</button>
    </div>
  </Modal>;
}

import {randomUUID} from 'node:crypto';
import type {PhysicalAssessment, PhysicalEvidence, PrintReport} from '@scan-to-make/printer-handoff';
import type {CounterpartEventType, PrintLive, PrintMonitor} from '@scan-to-make/contracts/counterpart';
import {printPreparing} from '../events/words.js';

/** Cadence. */
export const MONITOR = {
  startWindowMs: 180_000,
  startPollMs: 3_000,
  watchPollMs: 10_000,
  unreachablePollMs: 30_000,
  unreachableAfterFailures: 3,
  offlineUnreachableMs: 60_000,
  statusEveryMs: 60_000,
  /** A gap longer than this between two reports means the Mac slept or the companion was down: no back-fill. */
  backfillGapMs: 60_000,
  frameCapMs: 10_000,
  /** One camera check (#630) never runs longer than this; it runs beside the reads, never holding one back. */
  checkCapMs: 150_000,
  checkTries: 3,
  /** With no report at all for this long, the monitor stops and says contact was lost. */
  giveUpAfterMs: 12 * 60 * 60_000,
} as const;

/** One event as the monitor raises it; the event log adds `seq`, the time and the words. */
export interface EventDraft {
  /** A project may silence routine print notifications while retaining the event. */
  notify?: import('@scan-to-make/contracts/counterpart').NotifyLevel;
  id: string;
  type: CounterpartEventType;
  /** Absent for an event about the Mac, not a project (mcp.update.*). */
  projectId?: string;
  printId?: string;
  destinationId?: string;
  printerName?: string;
  data?: NonNullable<import('@scan-to-make/contracts/counterpart').CounterpartEvent['data']>;
  /** Relative to the project directory. */
  frame?: string;
  /** Facts only the words need (they end up in title and body, not in `data`). */
  detail?: {item?: string; question?: string; size?: string; reason?: string; message?: string; title?: string; package?: string; printedBefore?: boolean; draft?: boolean};
}

export interface MonitorClock {
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}
export const systemMonitorClock: MonitorClock = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() { signal.removeEventListener('abort', done); clearTimeout(timer); resolve(); }
    signal.addEventListener('abort', done, {once: true});
  }),
};

export type MonitorEnd = NonNullable<PrintMonitor['endState']>;
export interface MonitorTarget {
  projectId: string;
  printId: string;
  destinationId: string;
  printerName: string;
  /** The printer's task id from the print call, when it returned one. */
  taskId?: string;
  /** The job name the printer reports for this print. */
  jobName?: string;
  /**
   * Without a task id or job name: the sliced file's base name. A job whose name
   * matches it within the start window is adopted; otherwise the print ends `sent`.
   */
  fileBase?: string;
  dispatchedAtMs: number;
  estimate?: {seconds?: number; grams?: number};
}

/** What a camera check (#630) saw in one saved frame, after it was submitted to the MCP. */
export interface PhysicalCheck {
  frameId: string;
  /** The MCP saved this frame as the first layer's. */
  firstLayer: boolean;
  deposition: 'absent' | 'present' | 'unknown';
  /** The frame that was judged, to attach to the event it causes. */
  jpeg?: Buffer;
  /** The MCP's verdict after the observation, when it gave one. */
  physical?: PhysicalEvidence;
}

interface RunningCheck {frameId: string; controller: AbortController; outcome?: PhysicalCheck; settled: boolean; done: Promise<void>}

/**
 * What a camera check came to: an observation submitted (`PhysicalCheck`), `no-worker` (no Claude Code login chosen:
 * nothing was tried, so the frame stays eligible on every read, for the moment one is chosen), or undefined (nothing
 * could be judged or submitted: no record or assess tool, a stale or changed frame; a bounded number of tries).
 */
export type CheckResult = PhysicalCheck | 'no-worker' | undefined;

export interface MonitorDeps {
  clock?: MonitorClock;
  /** One report through the destination's held session. */
  read(signal: AbortSignal): Promise<PrintReport>;
  /** A camera frame for event `eventId`, saved under the project; resolves to its relative path. */
  frame?(eventId: string, signal: AbortSignal): Promise<string | undefined>;
  /** Persists the monitor's state and the latest report of our job. `persist: false` means routine in-memory live telemetry. */
  save(monitor: PrintMonitor, live: PrintLive | undefined, options?: {persist?: boolean}): Promise<void>;
  /** Our job ended (or never started, or was replaced). Called once. */
  end(state: MonitorEnd, report: PrintReport | undefined, monitor: PrintMonitor): Promise<void>;
  emit(draft: EventDraft): Promise<void>;
  /** The milestone percentages currently chosen (companion setting). */
  milestones(): readonly number[];
  /**
   * #630: judge the saved frame the MCP asked about (`progress.physical.assessment`) with the vision worker and submit
   * the observation. Undefined when it couldn't (no worker, no frame, nothing certain enough to submit).
   */
  check?(assessment: PhysicalAssessment, signal: AbortSignal): Promise<CheckResult>;
  /** Saves a judged camera frame as event `eventId`'s frame; resolves to its relative path. */
  keepFrame?(eventId: string, jpeg: Buffer): Promise<string | undefined>;
  /** Tests only: the frame wait cap (PRD: 10 s). */
  frameCapMs?: number;
  /** A print dispatched without an identity was recognised by its file name: persist the job name. */
  adopted?(jobName: string): Promise<void>;
}

export function milestonesFor(setting: 'off' | '50' | '25-50-75' | 'every-10'): number[] {
  switch (setting) {
    case 'off': return [];
    case '50': return [50];
    case '25-50-75': return [25, 50, 75];
    case 'every-10': return [10, 20, 30, 40, 50, 60, 70, 80, 90];
  }
}

const strip = (name: string) => name.trim().toLowerCase().replace(/\.(gcode\.3mf|3mf|gcode|bgcode)$/i, '');
const activeStates = new Set(['preparing', 'printing', 'paused']);
const realId = (id: string | undefined) => id !== undefined && id !== '' && id !== '0' ? id : undefined;

/** Does this report describe our print, someone else's, or nothing identifiable? */
export function matchJob(target: Pick<MonitorTarget, 'taskId' | 'jobName' | 'fileBase'>, report: Pick<PrintReport, 'job'>): 'ours' | 'other' | 'none' {
  const job = report.job;
  if (!job?.name && !realId(job?.id)) return 'none';
  // No identity from the dispatch: only a job named after our file counts, and nothing else is "other".
  if (!target.taskId && !target.jobName) {
    const base = target.fileBase ? strip(target.fileBase) : undefined, name = job?.name ? strip(job.name) : undefined;
    return base && name && (name === base || name.endsWith(`-${base}`) || name.endsWith(`_${base}`)) ? 'ours' : 'none';
  }
  const taskId = realId(target.taskId), reportedId = realId(job?.id);
  if (taskId && reportedId) return taskId === reportedId ? 'ours' : 'other';
  if (target.jobName && job?.name) return strip(job.name) === strip(target.jobName) ? 'ours' : 'other';
  return 'none';
}

/**
 * The report as Counterpart shows it. Until the first layer the printer is getting ready: the state is `preparing`
 * and there is no percent or time left (Bambu reports a few percent and the whole print's time then).
 */
function liveFrom(report: PrintReport): PrintLive {
  const preparing = printPreparing(report.state, report.job);
  const job = report.job && preparing ? (({progress: _progress, remainingSec: _remaining, ...rest}) => rest)(report.job) : report.job;
  const remaining = preparing ? undefined : report.job?.remainingSec;
  const observed = Date.parse(report.observedAt);
  return {
    source: report.source, observedAt: report.observedAt, state: preparing ? 'preparing' : report.state,
    ...(job ? {job: structuredClone(job)} : {}),
    ...(remaining !== undefined && Number.isFinite(observed) ? {endsAt: new Date(observed + remaining * 1000).toISOString()} : {}),
    ...(report.temps ? {temps: structuredClone(report.temps)} : {}),
    ...(report.activeFilament ? {activeFilament: structuredClone(report.activeFilament)} : {}),
    problems: report.problems.map(problem => ({...problem})),
  };
}

function eventData(report: PrintReport): EventDraft['data'] {
  const live = liveFrom(report), job = live.job;
  // Getting ready: the stage only (a layer count then is 0, or the previous job's).
  const preparing = live.state === 'preparing';
  return {
    state: live.state,
    ...(job?.progress !== undefined ? {progress: job.progress} : {}),
    ...(job?.remainingSec !== undefined ? {remainingSec: Math.round(job.remainingSec)} : {}),
    ...(live.endsAt ? {endsAt: live.endsAt} : {}),
    ...(job?.layer !== undefined && !preparing ? {layer: job.layer} : {}),
    ...(job?.totalLayers !== undefined && !preparing ? {totalLayers: job.totalLayers} : {}),
    ...(job?.stage ? {stage: job.stage} : {}),
    ...(report.problems.length ? {problems: report.problems.slice(0, 16).map(({code, message}) => ({code, message}))} : {}),
  };
}

/** A real task id, or a job name only this dispatch can have (bambu-printer-mcp's checked-<uuid>-<file>). */
export function uniqueIdentity(target: Pick<MonitorTarget, 'taskId' | 'jobName'>): boolean {
  return !!realId(target.taskId) || /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(target.jobName ?? '');
}

const problemsKey = (report: PrintReport) => report.problems.map(problem => problem.code).sort().join(',');

/**
 * Watches one dispatched print until it ends. It confirms the start from the printer's own reports, raises the print
 * events, and saves its state after every change so a restarted companion carries on without repeating a milestone.
 * It never sends anything to the printer.
 */
export class PrintMonitorRunner {
  readonly target: MonitorTarget;
  readonly #deps: MonitorDeps;
  readonly #clock: MonitorClock;
  #state: PrintMonitor;
  #failures = 0;
  #offlineSince?: number;
  #lastGoodAt?: number;
  #lastStatus?: {at: number; progress?: number; state: string; layer?: number; stage?: string; problems: string};
  #lastState?: string;
  #live?: PrintLive;
  #lastPersistedAt?: number;
  #lastPersistedColour?: string;
  /** The camera check running now (one at a time), and the frames already judged or tried (one try each). */
  #check?: RunningCheck;
  #checked = new Set<string>();
  /** Tries per frame whose check failed on the way (the session reconnecting, a timeout): a few more on later reads. */
  #tries = new Map<string, number>();
  #evidence?: {frameId: string; jpeg: Buffer};

  constructor(target: MonitorTarget, deps: MonitorDeps, state?: PrintMonitor, live?: PrintLive) {
    this.target = target;
    this.#deps = deps;
    this.#clock = deps.clock ?? systemMonitorClock;
    this.#state = state ? structuredClone(state) : {phase: 'starting', startedAt: new Date(target.dispatchedAtMs).toISOString(), milestonesSent: [], firstLayerSent: false};
    // Resuming after a restart: the last report this print saw is the reference for "no back-fill".
    if (this.#state.lastReportAt) this.#lastGoodAt = Date.parse(this.#state.lastReportAt);
    if (this.#state.phase === 'watching') {
      // A restart during an insert stop or printer fault is still the same pause.
      // Use only the observation saved with this job, never an earlier job's telemetry.
      const paused = live?.state === 'paused' && live.observedAt === state?.lastReportAt
        && Date.parse(live.observedAt) >= target.dispatchedAtMs && matchJob(target, live) === 'ours';
      this.#lastState = paused ? 'paused' : 'printing';
    }
  }

  get state(): PrintMonitor { return structuredClone(this.#state); }

  #draft(type: CounterpartEventType, report?: PrintReport, extra: Partial<EventDraft> = {}): EventDraft {
    return {id: randomUUID(), type, projectId: this.target.projectId, printId: this.target.printId,
      destinationId: this.target.destinationId, printerName: this.target.printerName,
      ...(report ? {data: eventData(report)} : {}), ...extra};
  }

  async #emit(type: CounterpartEventType, report: PrintReport | undefined, options: {frame?: boolean; jpeg?: Buffer; signal: AbortSignal; data?: EventDraft['data']; detail?: EventDraft['detail']}) {
    const draft = this.#draft(type, report, options.detail ? {detail: options.detail} : {});
    if (options.data) draft.data = {...draft.data, ...options.data};
    // The judged frame itself, not a newer one from a different moment.
    if (options.jpeg && this.#deps.keepFrame) {
      const kept = await this.#deps.keepFrame(draft.id, options.jpeg).catch(() => undefined);
      if (kept) draft.frame = kept;
    }
    if (options.frame && !draft.frame && this.#deps.frame) {
      // A frame never holds an event back more than 10 s: a slow camera means no frame.
      const controller = new AbortController();
      const abort = () => controller.abort();
      options.signal.addEventListener('abort', abort, {once: true});
      let timer: ReturnType<typeof setTimeout> | undefined;
      const capped = new Promise<undefined>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(undefined); }, this.#deps.frameCapMs ?? MONITOR.frameCapMs); });
      try {
        const frame = await Promise.race([this.#deps.frame(draft.id, controller.signal).catch(() => undefined), capped]);
        if (frame) draft.frame = frame;
      } finally { clearTimeout(timer); options.signal.removeEventListener('abort', abort); }
    }
    await this.#deps.emit(draft);
  }

  async #save(persist = true) {
    if (persist) {
      this.#lastPersistedAt = this.#clock.now();
      this.#lastPersistedColour = this.#live?.activeFilament?.color;
    }
    await this.#deps.save(this.state, this.#live, {persist});
  }

  async #finish(end: MonitorEnd, report: PrintReport | undefined, signal: AbortSignal) {
    const now = this.#clock.now();
    this.#check?.controller.abort();
    // A failure's own report is the record: its problems are what stopped the print (an idle report after the
    // job is gone carries the code that stopped it), not the last report while it ran.
    if (report && end === 'failed') this.#observe(report);
    this.#state = {...this.#state, phase: 'ended', endState: end, endedAt: new Date(now).toISOString()};
    delete this.#state.unreachableSince;
    const events: Partial<Record<MonitorEnd, [CounterpartEventType, boolean]>> = {
      done: ['print.done', true], failed: ['print.failed', true], cancelled: ['print.cancelled', false], 'not-started': ['print.not-started', false],
      sent: ['print.sent', false],
    };
    await this.#save();
    await this.#deps.end(end, report, this.state);
    const event = events[end];
    // #630: firmware "finished" after the MCP's camera evidence said nothing was coming out: the done event says so,
    // in the MCP's own words (its first problem; the MCP keeps that verdict and its problem after FINISH).
    const check = end === 'done' && this.#state.checkSent ? this.#state.checkMessage : undefined;
    if (event) await this.#emit(event[0], report, {frame: event[1], signal, ...(check ? {detail: {reason: check}} : {})});
  }

  #interval(): number {
    if (this.#state.unreachableSince) return MONITOR.unreachablePollMs;
    return this.#state.phase === 'starting' ? MONITOR.startPollMs : MONITOR.watchPollMs;
  }

  /** Runs until the print ends or `signal` aborts (shutdown); resolves with the end state, if any. */
  async run(signal: AbortSignal): Promise<MonitorEnd | undefined> {
    while (!signal.aborted && this.#state.phase !== 'ended') {
      await this.step(signal);
      if (signal.aborted || (this.#state.phase as PrintMonitor['phase']) === 'ended') break;
      await this.#clock.sleep(this.#interval(), signal);
    }
    return this.#state.endState;
  }

  /** One read and everything it implies. Exposed for tests. */
  async step(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.#state.phase === 'ended') return;
    const now = this.#clock.now();
    let report: PrintReport;
    try { report = await this.#deps.read(signal); }
    catch {
      if (signal.aborted) return;
      this.#failures++;
      if (this.#failures >= MONITOR.unreachableAfterFailures) await this.#unreachable(now, signal);
      await this.#giveUp(now, signal);
      return;
    }
    // Even a dispatch-unique name can be paired with cached state from before
    // dispatch. Only advance this watch with a timestamp at/after dispatch and
    // strictly newer than its last accepted report (also persisted on restart).
    const observedAt = Date.parse(report.observedAt);
    const lastObservedAt = this.#state.lastReportAt ? Date.parse(this.#state.lastReportAt) : undefined;
    if (!Number.isFinite(observedAt) || observedAt < this.target.dispatchedAtMs
        || (lastObservedAt !== undefined && observedAt <= lastObservedAt)) {
      // Stale data proves neither completion nor failure to start.
      await this.#giveUp(now, signal);
      return;
    }
    this.#failures = 0;
    if (report.state === 'offline') {
      this.#offlineSince ??= now;
      if (now - this.#offlineSince >= MONITOR.offlineUnreachableMs) await this.#unreachable(now, signal);
      await this.#giveUp(now, signal);
      return;
    }
    this.#offlineSince = undefined;
    const recovered = this.#state.unreachableSince !== undefined;
    if (recovered) delete this.#state.unreachableSince;
    const gap = this.#lastGoodAt === undefined ? 0 : now - this.#lastGoodAt;
    const quiet = gap > MONITOR.backfillGapMs;
    this.#lastGoodAt = now;
    const match = matchJob(this.target, report);
    const active = activeStates.has(report.state);

    if (this.#state.phase === 'starting') {
      if (match === 'other' && active) return this.#finish('replaced', report, signal);
      if (match !== 'ours') { await this.#checkStartWindow(now, report, signal); if (recovered) await this.#save(); return; }
      if (report.state === 'idle') { await this.#checkStartWindow(now, report, signal); return; }
      // A finished or failed report under a reused name can be an earlier print's: until this print has been seen
      // running, only a dispatch-unique identity (a real task id, or Bambu's checked-<uuid>- name) proves an ending is ours.
      if (!active && !uniqueIdentity(this.target)) { await this.#checkStartWindow(now, report, signal); return; }
      if (!this.target.taskId && !this.target.jobName && report.job?.name) {
        (this.target as {jobName?: string}).jobName = report.job.name;
        await this.#deps.adopted?.(report.job.name);
      }
      this.#state = {...this.#state, phase: 'watching'};
      report = await this.#physical(report, signal);
      this.#observe(report);
      await this.#save();
      await this.#emit('print.started', report, {signal, data: {
        ...(this.target.estimate?.seconds !== undefined ? {estimateSec: Math.round(this.target.estimate.seconds)} : {}),
        ...(this.target.estimate?.grams !== undefined ? {grams: this.target.estimate.grams} : {}),
      }});
      if (report.state === 'paused') await this.#emit('print.paused', report, {frame: true, signal});
      this.#lastState = report.state;
      this.#lastStatus = {at: now, ...(report.job?.progress !== undefined ? {progress: report.job.progress} : {}), state: report.state,
        ...(report.job?.layer !== undefined ? {layer: report.job.layer} : {}), ...(report.job?.stage !== undefined ? {stage: report.job.stage} : {}), problems: problemsKey(report)};
      // A print that was already well under way when first seen (a restart) records its milestones silently.
      await this.#progressEvents(report, true, signal);
      await this.#terminal(report, signal);
      return;
    }

    // Watching.
    if (match === 'other' && active) return this.#finish('replaced', report, signal);
    if (match !== 'ours') {
      // Our job is gone without an ending we could see (the printer was reset): say so honestly.
      if (report.state === 'idle') return this.#finish('failed', report, signal);
      if (recovered) await this.#save();
      return;
    }
    report = await this.#physical(report, signal);
    this.#observe(report);
    const previous = this.#lastState;
    this.#lastState = report.state;
    if (report.state === 'paused' && previous !== 'paused') await this.#emit('print.paused', report, {frame: true, signal});
    if (previous === 'paused' && (report.state === 'printing' || report.state === 'preparing')) await this.#emit('print.resumed', report, {signal});
    await this.#progressEvents(report, quiet, signal);
    if (await this.#terminal(report, signal)) return;
    const status = {progress: report.job?.progress, state: report.state, layer: report.job?.layer, stage: report.job?.stage, problems: problemsKey(report)};
    const last = this.#lastStatus;
    // A new stage is news too: while it gets ready, "Heating" → "Cleaning" → "Auto bed leveling" is all there is to say.
    const changed = recovered || !last || last.state !== status.state || last.layer !== status.layer || last.stage !== status.stage || last.problems !== status.problems
      || (status.progress !== undefined && (last.progress === undefined || Math.abs(status.progress - last.progress) >= 1))
      || now - last.at >= MONITOR.statusEveryMs;
    const colourChanged = this.#live?.activeFilament?.color !== this.#lastPersistedColour;
    const pauseChanged = (previous === 'paused') !== (report.state === 'paused');
    const shouldPersist = pauseChanged || recovered || colourChanged || this.#lastPersistedAt === undefined
      || now - this.#lastPersistedAt >= MONITOR.statusEveryMs;
    await this.#save(shouldPersist);
    if (changed) {
      this.#lastStatus = {at: now, ...(status.progress !== undefined ? {progress: status.progress} : {}), state: status.state,
        ...(status.layer !== undefined ? {layer: status.layer} : {}), ...(status.stage !== undefined ? {stage: status.stage} : {}), problems: status.problems};
      await this.#emit('print.status', report, {signal});
    }
  }

  #observe(report: PrintReport) {
    this.#live = liveFrom(report);
    this.#state = {...this.#state, lastReportAt: report.observedAt};
  }

  async #terminal(report: PrintReport, signal: AbortSignal): Promise<boolean> {
    if (report.state === 'finished') { await this.#finish('done', report, signal); return true; }
    if (report.state === 'failed') { await this.#finish('failed', report, signal); return true; }
    if (report.state === 'cancelled') { await this.#finish('cancelled', report, signal); return true; }
    return false;
  }

  /** First layer and milestones. `quiet` records them as sent without an event (no back-fill). */
  async #progressEvents(report: PrintReport, quiet: boolean, signal: AbortSignal) {
    // Getting ready isn't printing: no first layer or milestone from it (nor from the previous job's numbers a
    // printer still shows while it prepares the next one).
    if (printPreparing(report.state, report.job)) return;
    if (report.state === 'finished' || report.state === 'failed' || report.state === 'cancelled') quiet = true;
    // "First layer's down" is said only from the camera (#630, `#physical`): a layer counter isn't plastic on the plate.
    // After a camera check found nothing coming out, a percentage isn't news either: it's recorded without a notification.
    if (this.#state.checkSent) quiet = true;
    const progress = report.job?.progress;
    if (progress === undefined) return;
    const crossed = this.#deps.milestones().filter(milestone => progress >= milestone && !this.#state.milestonesSent.includes(milestone)).sort((a, b) => a - b);
    if (!crossed.length) return;
    this.#state = {...this.#state, milestonesSent: [...this.#state.milestonesSent, ...crossed].sort((a, b) => a - b)};
    await this.#save();
    // Several at once (a fast jump): only the highest is news.
    if (!quiet) await this.#emit('print.milestone', report, {frame: true, signal, data: {progress: crossed.at(-1)!}});
  }

  /**
   * #630: the camera checks the MCP asks for. A check runs beside the reads (one at a time, capped); what it saw is
   * acted on at the next read. "First layer's down" only when the judged first-layer frame shows plastic; when the
   * MCP's verdict is that nothing is coming out, one time-sensitive `print.check` with the frame. Never a control.
   */
  async #physical(report: PrintReport, signal: AbortSignal): Promise<PrintReport> {
    const check = this.#check;
    if (check?.settled) {
      this.#check = undefined;
      const outcome = check.outcome;
      if (outcome?.jpeg) this.#evidence = {frameId: outcome.frameId, jpeg: outcome.jpeg};
      if (outcome?.firstLayer && outcome.deposition === 'present' && !this.#state.firstLayerSent && !this.#state.checkSent
          && !printPreparing(report.state, report.job) && activeStates.has(report.state)) {
        this.#state = {...this.#state, firstLayerSent: true};
        await this.#save();
        await this.#emit('print.first-layer', report, {jpeg: outcome.jpeg, frame: true, signal});
      }
    }
    // Sent once, from a report that itself carries the MCP's verdict and its words (a read that crossed the submit
    // waits for the next one). The words are kept, so the card and the done keep them if a later report drops them.
    const words = report.problems[0]?.message;
    if (report.physical?.status === 'suspect_no_extrusion' && words && !this.#state.checkSent) {
      this.#state = {...this.#state, checkSent: true, checkMessage: words.slice(0, 500)};
      await this.#save();
      const named = report.physical.evidence;
      const evidence = this.#evidence && (named.includes(this.#evidence.frameId) || !named.length) ? this.#evidence.jpeg : undefined;
      await this.#emit('print.check', report, {jpeg: evidence, frame: true, signal});
    }
    const asked = report.physical?.assessment;
    // After the check was sent nothing more is judged: a later observation can't take the MCP's verdict back.
    if (!asked?.required || !this.#deps.check || this.#check || this.#state.checkSent || this.#checked.has(asked.frameId) || !activeStates.has(report.state)) return report;
    this.#checked.add(asked.frameId);
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, {once: true});
    const timer = setTimeout(abort, MONITOR.checkCapMs);
    const running: RunningCheck = {frameId: asked.frameId, controller, settled: false, done: Promise.resolve()};
    // Only a submitted observation uses the frame up. The MCP asks for an unobserved first-layer frame before any later
    // one, so a frame left unobserved would stop every later check: one that wasn't tried (no worker) stays eligible,
    // and one that failed or couldn't be judged is tried again on a later read, up to three times.
    const release = (counts: boolean) => {
      if (signal.aborted) return;
      if (counts) {
        const tries = (this.#tries.get(asked.frameId) ?? 0) + 1;
        this.#tries.set(asked.frameId, tries);
        if (tries >= MONITOR.checkTries) return;
      }
      this.#checked.delete(asked.frameId);
    };
    running.done = this.#deps.check(structuredClone(asked), controller.signal).then(outcome => {
      if (outcome === 'no-worker') return release(false);
      if (!outcome) return release(true);
      if (!controller.signal.aborted) running.outcome = outcome;
    }, () => release(true))
      .finally(() => { running.settled = true; clearTimeout(timer); signal.removeEventListener('abort', abort); });
    this.#check = running;
    return report;
  }

  /** Tests: resolves when the camera check now running has finished. */
  async checked(): Promise<void> { await this.#check?.done; }

  async #unreachable(now: number, signal: AbortSignal) {
    if (this.#state.unreachableSince) return;
    this.#state = {...this.#state, unreachableSince: new Date(now).toISOString()};
    await this.#save();
    await this.#emit('print.unreachable', undefined, {signal});
  }

  /**
   * "Didn't start" is said only from a report: while the printer can't be read
   * the monitor keeps trying, and gives up only after a long silence.
   */
  async #giveUp(now: number, signal: AbortSignal) {
    const since = this.#lastGoodAt ?? this.target.dispatchedAtMs;
    if (now - since < MONITOR.giveUpAfterMs) return;
    // Silence proves nothing either way: the printer has it, and Counterpart can't follow it.
    await this.#finish('sent', undefined, signal);
  }

  async #checkStartWindow(now: number, report: PrintReport | undefined, signal: AbortSignal) {
    if (this.#state.phase !== 'starting') return;
    // Without an identity, not seeing our job proves nothing: it was sent, and that is all Counterpart can say.
    if (now - this.target.dispatchedAtMs >= MONITOR.startWindowMs) await this.#finish(this.target.taskId || this.target.jobName ? 'not-started' : 'sent', report, signal);
  }
}


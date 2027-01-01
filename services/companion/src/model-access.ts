import {LOGIN_MODELS,loginModel,type LoginKind,type ReasoningEffort} from '@scan-to-make/contracts/model-access';
import {WorkerLifetime} from './worker-group.js';
import {constants} from 'node:fs';
import {lstat,open,rename,rm,link} from 'node:fs/promises';
import {mkdtemp,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import type {ProjectWorker,WorkerRun} from './touchup/runner.js';
import {publicTouchupText} from './touchup/runner.js';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ControlFailure} from './local-control-protocol.js';
import {ModelPreferenceSchema,ModelAccessRecordSchema,type ModelAccessCheck,type ModelAccessRecord} from './model-access-protocol.js';
import {createModelCredentialHelper,createModelWorker,type ModelCredentialHelper,type ModelWorker} from './model-access-worker.js';

async function writeRecord(path:string,record:ModelAccessRecord,createOnly=false,signal?:AbortSignal) {
  const temporary = path+'.'+randomUUID();
  try {
    const file = await open(temporary,'wx',0o600);
    try { await file.writeFile(JSON.stringify(record)+'\n'); await file.sync(); } finally { await file.close(); }
    // Publishing a hard link is atomic and exclusive: concurrent initialization
    // cannot replace another owner's complete record with a fresh default.
    signal?.throwIfAborted();
    if (createOnly) await link(temporary,path);
    else await rename(temporary,path);
  } finally { await rm(temporary,{force:true}); }
}

type LoginDefault = (signal:AbortSignal) => Promise<{kind:LoginKind|'none'}>;
const automatic = async (select:LoginDefault,signal:AbortSignal,reasoningEffort?:ReasoningEffort) => {
  const resolved = await select(signal);
  signal.throwIfAborted();
  const choice = resolved.kind === 'none' || !reasoningEffort ? resolved : {...resolved, reasoningEffort};
  return {version:1 as const,revision:randomUUID(),choice,automatic:true as const};
};

/** Single companion owner; choice writes are atomic and serialized with CAS.
 * Connection results are deliberately ephemeral and bound to the exact revision. */
export class ModelAccessService {
  private check?:ModelAccessCheck;
  private listeners = new Set<()=>void>();
  onChange(listener:()=>void) {this.listeners.add(listener);return ()=>this.listeners.delete(listener);}
  private changed() {for(const listener of this.listeners)listener();}
  private controller?:AbortController;
  private writes:Promise<unknown> = Promise.resolve();
  readonly #closing = new AbortController();
  readonly #workers = new WorkerLifetime();
  private readonly worker:ModelWorker;
  private readonly credentials:ModelCredentialHelper;
  private constructor(private path:string,private record:ModelAccessRecord,launch:ModelWorker,private readonly select?:LoginDefault,credentials?:ModelCredentialHelper) {
    this.worker = (choice, args, options) =>
      this.#workers.run(signal => launch(choice, args, {...options, signal}), options.signal);
    this.credentials = credentials ?? createModelCredentialHelper(process.env.SCAN_TO_MAKE_MODEL_WORKER);
  }
  static async open(directory:string,worker:ModelWorker = createModelWorker(process.env.SCAN_TO_MAKE_MODEL_WORKER), options:{legacyClaude?:boolean;defaultLogin?:LoginDefault;credentials?:ModelCredentialHelper} = {}):Promise<ModelAccessService> {
    const parent = await lstat(directory);
    if (!parent.isDirectory() || (parent.mode & 0o077) !== 0 || parent.uid !== process.getuid?.()) throw new Error('Model access requires private storage');
    const path = join(directory,'model-access.json');
    let record:ModelAccessRecord;
    try {
      const file = await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > 16384 || (info.mode & 0o077) !== 0 || info.uid !== parent.uid) throw new Error('Invalid model access storage');
        record = ModelAccessRecordSchema.parse(JSON.parse(await file.readFile('utf8')));
      } finally { await file.close(); }
      // Resolve again on launch. Never write an inferred preference over an
      // existing choice, including an older record without provenance.
      if (record.automatic && options.defaultLogin) {
        const effort = 'reasoningEffort' in record.choice ? record.choice.reasoningEffort : undefined;
        record = await automatic(options.defaultLogin, new AbortController().signal, effort);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      record = options.defaultLogin ? await automatic(options.defaultLogin, new AbortController().signal) : {version:1,revision:randomUUID(),choice:{kind:options.legacyClaude?'claude-code':'none'}};
      try { await writeRecord(path,record,true); }
      catch (failure) {
        if ((failure as NodeJS.ErrnoException).code === 'EEXIST') return ModelAccessService.open(directory,worker,options);
        throw failure;
      }
    }
    return new ModelAccessService(path,record,worker,options.defaultLogin,options.credentials);
  }
  get() {
    const {revision,choice,automatic}=this.record;
    const modelLabel = choice.kind==='none'||choice.kind==='api'||choice.kind==='endpoint' ? undefined : loginModel(choice.kind).label;
    const logins=LOGIN_MODELS.map(({kind,model,label,provider})=>({kind,model,label,provider}));
    return structuredClone({revision,choice,logins,check:this.check ?? null,...(automatic?{automatic}:{}),...(modelLabel?{modelLabel}:{})});
  }
  async set(expectedRevision:string,raw:unknown,request?:AbortSignal) {
    const choice = ModelPreferenceSchema.parse(raw);
    // Start the budget at submission. Keep enough of the shortest client's
    // 10-second window to drain a cancelled CLI and return the failure.
    const signal = AbortSignal.any([this.#closing.signal,AbortSignal.timeout(7500),...(request?[request]:[])]);
    const operation = this.writes.then(async () => {
      signal.throwIfAborted();
      if (expectedRevision.toLowerCase() !== this.record.revision) throw new ControlFailure('conflict');
      if (choice.kind === 'automatic' && !this.select) throw new ControlFailure('unavailable');
      const record:ModelAccessRecord = choice.kind === 'automatic' ? await automatic(this.select!,signal,choice.reasoningEffort) : {version:1,revision:randomUUID(),choice};
      await writeRecord(this.path,record,false,signal);
      this.controller?.abort(); this.controller = undefined; this.check = undefined;
      this.record = record; this.changed();
      return this.get();
    }).catch(error=>{
      if(signal.aborted)throw new ControlFailure('unavailable','The change took too long. Check your logins and try again.');
      throw error;
    });
    this.writes = operation.catch(() => {});
    return operation;
  }
  async setReasoningEffort(expectedRevision:string,effort:ReasoningEffort|null,request?:AbortSignal) {
    const signal = AbortSignal.any([this.#closing.signal,AbortSignal.timeout(7500),...(request?[request]:[])]);
    const operation = this.writes.then(async () => {
      signal.throwIfAborted();
      if (expectedRevision.toLowerCase() !== this.record.revision) throw new ControlFailure('conflict');
      const current = this.record.choice;
      if (current.kind === 'none') throw new ControlFailure('invalid-request','Choose an AI provider before setting reasoning level.');
      const next = structuredClone(current);
      if (effort) next.reasoningEffort = effort;
      else delete next.reasoningEffort;
      const record:ModelAccessRecord = {version:1,revision:randomUUID(),choice:next,...(this.record.automatic?{automatic:true as const}:{})};
      await writeRecord(this.path,record,false,signal);
      this.controller?.abort(); this.controller = undefined; this.check = undefined;
      this.record = record; this.changed();
      return this.get();
    }).catch(error=>{
      if(signal.aborted)throw new ControlFailure('unavailable','The change took too long. Check your logins and try again.');
      throw error;
    });
    this.writes = operation.catch(() => {});
    return operation;
  }
  async setApiKey(
    expectedRevision:string,
    input:{provider:'anthropic'|'openai'|'openrouter';model:string;apiKey:string;reasoningEffort?:ReasoningEffort},
    request?:AbortSignal,
  ) {
    const signal = AbortSignal.any([this.#closing.signal,AbortSignal.timeout(10000),...(request?[request]:[])]);
    const operation = this.writes.then(async () => {
      signal.throwIfAborted();
      if (expectedRevision.toLowerCase() !== this.record.revision) throw new ControlFailure('conflict');
      const effort = input.reasoningEffort ?? ('reasoningEffort' in this.record.choice ? this.record.choice.reasoningEffort : undefined);
      const draft = {
        kind:'api' as const,
        provider:input.provider,
        model:input.model,
        keychainRef:randomUUID(),
        ...(effort ? {reasoningEffort:effort} : {}),
      };
      const bound = await this.credentials.store(draft, input.apiKey, signal);
      const record:ModelAccessRecord = {version:1,revision:randomUUID(),choice:bound};
      try {
        await writeRecord(this.path,record,false,signal);
      } catch (error) {
        if ('keychainRef' in bound && bound.keychainRef) await this.credentials.remove(bound.keychainRef).catch(()=>{});
        throw error;
      }
      this.controller?.abort(); this.controller = undefined; this.check = undefined;
      this.record = record; this.changed();
      return this.get();
    }).catch(error=>{
      if(signal.aborted && !(error instanceof ControlFailure))throw new ControlFailure('unavailable','Saving the key took too long. Try again.');
      throw error;
    });
    this.writes = operation.catch(() => {});
    return operation;
  }
  startCheck(revision:string) {
    if (revision.toLowerCase() !== this.record.revision) throw new ControlFailure('conflict');
    if (this.check?.state === 'checking') return this.get();
    const check:ModelAccessCheck = {id:randomUUID(),revision:this.record.revision,state:this.record.choice.kind === 'none' ? 'skipped' : 'checking'};
    this.check = check;
    if (check.state === 'skipped') { check.outcome = 'skipped'; this.changed(); return this.get(); }
    const controller = new AbortController(); this.controller = controller; this.changed();
    void this.worker(structuredClone(this.record.choice),['check'],{signal:controller.signal,timeoutMs:150000}).then(result => {
      if (this.check !== check || controller.signal.aborted) return;
      const value:unknown = JSON.parse(result.stdout);
      const response = value as {ok?:unknown;outcome?:unknown};
      check.state = result.exitCode === 0 && response?.ok === true ? 'connected' : 'failed';
      if (check.state === 'failed') {
        const outcomes = ['auth-failed','needs-gui-session','timed-out','cancelled','failed'] as const;
        check.outcome = outcomes.find(value => value === response?.outcome) ?? 'failed';
      }
      this.changed();
    }).catch(() => { if (this.check === check && !controller.signal.aborted) { check.state = 'failed'; check.outcome = 'failed'; this.changed(); } });
    return this.get();
  }
  /** Snapshot before any preparation/queue wait. Settings writes cancel checks, never jobs. */
  projectWorker(reasoningEffort?:ReasoningEffort):ProjectWorker {
    const choice = structuredClone(this.record.choice);
    if (choice.kind === 'none') throw new ControlFailure('unavailable','AI is off. Choose an AI provider in Settings before starting a model job.');
    if (reasoningEffort) choice.reasoningEffort = reasoningEffort;
    // Only Claude Code takes the invocation's own arguments, `--chrome` among them; API, endpoint and Codex workers don't.
    return Object.assign(async (inv: Parameters<ProjectWorker>[0], options: Parameters<ProjectWorker>[1]): Promise<WorkerRun> => {
      options.signal?.throwIfAborted();
      const dir = await mkdtemp(join(tmpdir(),'stm-project-worker-'));
      try {
        const path = join(dir,'request.json');
        // No caller environment or redaction secrets cross into the keyed helper.
        await writeFile(path,JSON.stringify({visionImage:options.visionImage,args:inv.args,cwd:inv.cwd,mcpConfig:inv.mcpConfig,timeoutMs:options.timeoutMs,inactivityMs:options.inactivityMs,maxToolCalls:options.maxToolCalls}),{mode:0o600});
        const result = await this.worker(choice,['project',path],{signal:options.signal,timeoutMs:options.timeoutMs===undefined ? undefined : options.timeoutMs+15000,onProgress:options.onProgress});
        if (result.exitCode !== 0) throw new Error('The selected AI worker could not start. Check its login or API key in Settings.');
        const run = JSON.parse(result.stdout) as WorkerRun;
        if (!run || typeof run.toolCalls !== 'number' || typeof run.seconds !== 'number') throw new Error('Invalid model worker response');
        return {...run,publicText:(text:string)=>publicTouchupText(text,inv.redactionEnv)};
      } finally { await rm(dir,{recursive:true,force:true}); }
    }, {browser: choice.kind === 'claude-code'});
  }
  /**
   * #630's camera check: the person's own Claude login (Claude Code), never an API key or another provider. Undefined
   * with any other choice: the check doesn't run and nothing claims a first layer.
   */
  claudeWorker():ProjectWorker|undefined {
    return this.record.choice.kind === 'claude-code' ? this.projectWorker() : undefined;
  }
  async close() {
    this.#closing.abort();
    this.controller?.abort();
    this.listeners.clear();
    await Promise.all([this.writes,this.#workers.close()]);
  }
}

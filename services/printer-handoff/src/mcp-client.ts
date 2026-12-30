import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {ElicitRequestSchema, ErrorCode, McpError, ProgressNotificationSchema, type CallToolResult, type GetPromptResult, type ListPromptsResult, type ListResourcesResult, type ReadResourceResult, type ServerCapabilities, type Tool} from '@modelcontextprotocol/sdk/types.js';
import {Ajv, type ValidateFunction} from 'ajv';
import {appOwnedPrinterProcess} from './node-runtime.js';
import {timeoutsFor, type PrinterHandoffConfig} from './config.js';
import type {ElicitationContext, ElicitationRelay} from './elicitation.js';
import {refusalMessage, slicerReport} from './slicer-report.js';

/** A stdio transport needs process details and timeouts only. Workers
 * that only broker tools have no need to invent a printer identity. */
export type McpConnectionConfig = Pick<PrinterHandoffConfig, 'process' | 'timeouts'>;

export class PrinterMcpError extends Error {
  readonly code: string;
  readonly detail?: string;
  /**
   * The request itself didn't complete (aborted, timed out, connection lost):
   * the server's handler may still be running and may still ask a question.
   */
  incomplete?: boolean;
  /** A tool's own error result (`isError`), its structuredContent as the MCP gave it: passed on, never interpreted here. */
  structured?: unknown;
  constructor(code: string, cause?: unknown, detail?: string) {
    super(`Printer MCP failed: ${code}`);
    this.code = code;
    this.detail = detail;
    if (cause !== undefined) this.cause = cause;
  }
}
function fail(code: string, cause?: unknown, detail?: string, structured?: unknown): never {
  const error = new PrinterMcpError(code, cause, detail);
  if (structured !== undefined) error.structured = structuredClone(structured);
  throw error;
}

/** The server's user-facing failure, bounded and stripped of configured credentials. */
function failureDetail(result: CallToolResult, config: McpConnectionConfig): string | undefined {
  let text = (result.content ?? []).filter(item => item.type === 'text').map(item => item.text).join(' ').slice(0, 4096);
  for (const [key, value] of Object.entries(config.process.env ?? {})) {
    if (/token|secret|password|access.?code|api.?key/i.test(key) && typeof value === 'string' && value.length >= 4)
      text = text.split(value).join('[redacted]');
  }
  text = text.replace(/((?:access[_ -]?(?:token|code)|password|api[_ -]?key|secret)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/[\x00-\x1f]/g, ' ').trim();
  return text ? text.slice(0, 1000) : undefined;
}

export interface PrinterToolCatalog {
  server: {name: string; version: string};
  tools: Tool[];
  /** The working directory's `.env` as this process started with it (the MCP reads it once, at start):
   * its digest and the preset paths it names, for the slice cache. Never its other values. */
  /** What the server declared at initialize (prompts, resources, …); absent from catalogs made before it was kept. */
  capabilities?: ServerCapabilities;
}

const MAX_PAGES = 20;
const MAX_TOOLS = 256;
const MAX_RESULT_BYTES = 1024 * 1024;
const MAX_FORWARDED_BYTES = 8 * 1024 * 1024;
const MAX_SCHEMA_CACHE = 512;

/**
 * Shared Ajv instance and LRU cache of compiled tool input validators so short-lived
 * setup/CAD/inspection clients avoid instantiating Ajv and compiling identical schemas repeatedly.
 */
const sharedAjv = new Ajv({strict: false});
const compiledSchemas = new Map<string, ValidateFunction>();

function compileToolSchema(schema: Tool['inputSchema']): ValidateFunction {
  const key = JSON.stringify(schema);
  const cached = compiledSchemas.get(key);
  if (cached) {
    compiledSchemas.delete(key);
    compiledSchemas.set(key, cached);
    return cached;
  }
  let compiled: ValidateFunction;
  try {
    const copy = structuredClone(schema);
    // Schemas declaring $id register globally on an Ajv instance; isolate them to prevent cross-server collisions.
    const compiler = typeof (copy as {$id?: unknown}).$id === 'string' ? new Ajv({strict: false}) : sharedAjv;
    compiled = compiler.compile(copy);
  } catch (error) {
    fail('invalid-tool-schema', error);
  }
  compiledSchemas.set(key, compiled);
  if (compiledSchemas.size > MAX_SCHEMA_CACHE) {
    const oldest = compiledSchemas.keys().next().value;
    if (oldest !== undefined) compiledSchemas.delete(oldest);
  }
  return compiled;
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value as object)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (alive(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  return !alive(pid);
}

export interface PrinterMcpClientOptions {
  relay?: ElicitationRelay;
  /** Receives bounded chunks of the MCP server's stderr, for field diagnosis. */
  onStderr?: (chunk: string) => void;
  /** Called once when an established connection ends without close() (the MCP process exited or its pipe broke). */
  onClose?: () => void;
}

/** A prompt or resource request passed through for a transparent adapter (`/v1/mcp`). */
export interface PassthroughOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  context?: ElicitationContext;
}

/**
 * One `notifications/progress` from the printer MCP during a tool call. `stage` is the MCP's
 * `_meta["counterpart/stage"]` (counterpart/1): "upload" while print_3mf sends the file, progress and total in
 * bytes. The app reads the stage, never the message's words.
 */
export interface McpProgress {progress: number; total?: number; message?: string; stage?: string}

export interface PrinterToolCallOptions {
  /** Transparent MCP adapters preserve tool errors and media under the SDK's
   * transport frame limit, without applying printer-domain result semantics. */
  forwardResult?: boolean;
  /** A read whose answer carries pictures (list_3mf_plates' plate images): bounded by the forwarding limit. */
  largeResult?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  dispatchSensitive?: boolean;
  beforeDispatch?: () => Promise<void>;
  /**
   * Tags the server's questions asked during this call. The caller must make
   * this call the only one that can elicit (a session mutex), because the
   * server's elicitation requests carry no reference to the call that caused them.
   */
  elicitationContext?: ElicitationContext;
  /** The MCP's progress notifications for this call. Given, the call asks for them, and each restarts its timeout;
   * the whole call is then bounded by toolTotalMs instead (or by timeoutMs, if that is longer). */
  onProgress?: (progress: McpProgress) => void;
}

// The companion creates short-lived setup, CAD and inspection clients as
// well as pooled sessions. A closing owner also covers a connection whose
// process command is still resolving. Unrelated library callers stay independent.
const owners = new AsyncLocalStorage<PrinterClientScope>();
export class PrinterClientScope {
  readonly #active = new Set<PrinterMcpClient>();
  #closed = false;
  run<T>(work: () => T): T { return owners.run(this, work); }
  attach(client: PrinterMcpClient): void {
    if (this.#closed) fail('session-closed');
    this.#active.add(client);
  }
  detach(client: PrinterMcpClient): void { this.#active.delete(client); }
  async close(): Promise<void> {
    this.#closed = true;
    await Promise.allSettled([...this.#active].map(client => client.close()));
  }
}

/** One stdio MCP session against the operator-configured printer server. */
export class PrinterMcpClient {
  readonly #config: McpConnectionConfig;
  readonly #relay?: ElicitationRelay;
  #client?: Client;
  #transport?: StdioClientTransport;
  #catalog?: PrinterToolCatalog;
  #elicitationContext: ElicitationContext = {};
  #declinedElicitations = 0;
  readonly #validators = new Map<Tool, ValidateFunction>();
  readonly #onStderr?: (chunk: string) => void;
  readonly #onClose?: () => void;
  readonly #outstandingElicitations = new Set<string>();
  /** Each running call's progress listener, by the progressToken it sent. */
  readonly #progress = new Map<string, (params: {progress: number; total?: number; message?: string; _meta?: Record<string, unknown>}) => void>();
  readonly #owner = owners.getStore();
  #closing?: Promise<void>;
  #connecting?: Promise<PrinterToolCatalog>;
  #generation = 0;

  constructor(config: McpConnectionConfig | PrinterHandoffConfig, options: PrinterMcpClientOptions = {}) {
    this.#config = structuredClone(config);
    this.#relay = options.relay;
    this.#onStderr = options.onStderr;
    this.#onClose = options.onClose;
  }

  get catalog(): PrinterToolCatalog | undefined { return this.#catalog; }
  /** Connected, listed and not closed since. */
  get connected(): boolean { return this.#catalog !== undefined && this.#client !== undefined; }
  setElicitationContext(context: ElicitationContext): void { this.#elicitationContext = context; }
  clearElicitationContext(): void { this.#elicitationContext = {}; }

  async connect(signal?: AbortSignal): Promise<PrinterToolCatalog> {
    if (signal?.aborted) fail('cancelled');
    if (this.#catalog) return this.#catalog;
    if (!this.#connecting) {
      const attempt = this.#connect(signal);
      this.#connecting = attempt;
      try { return await attempt; }
      finally { if (this.#connecting === attempt) this.#connecting = undefined; }
    }
    // A joining caller owns its wait, never a second transport.
    if (!signal) return this.#connecting;
    const pending = this.#connecting;
    let abort: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(new PrinterMcpError('cancelled'));
      signal.addEventListener('abort', abort, {once: true});
    });
    try { return await Promise.race([pending, cancelled]); }
    finally { signal.removeEventListener('abort', abort!); }
  }

  async #connect(signal?: AbortSignal): Promise<PrinterToolCatalog> {
    const timeouts = timeoutsFor(this.#config);
    const generation = this.#generation;
    if (this.#closing) await this.#closing;
    const processConfig = await appOwnedPrinterProcess(this.#config.process);
    if (signal?.aborted || this.#generation !== generation) fail('cancelled');
    const transport = new StdioClientTransport({
      command: processConfig.command,
      args: [...(processConfig.args ?? [])],
      cwd: processConfig.cwd,
      env: {...processConfig.env},
      stderr: 'pipe',
    });
    this.#owner?.attach(this);
    this.#transport = transport;
    transport.stderr?.on('data', (chunk: Buffer) => this.#onStderr?.(chunk.toString('utf8', 0, Math.min(chunk.length, 4096))));
    const client = new Client(
      {name: 'scan-to-make-printer-handoff', version: '0.1.0'},
      {capabilities: this.#relay ? {elicitation: {form: {}, url: {}}} : {}},
    );
    this.#client = client;
    // This client routes progress itself. The SDK runs notification handlers a microtask late but drops a call's
    // progress handler as soon as its result arrives, so the last progress (an upload's 100%) was lost whenever it
    // came in the same read as the result. Here the call's listener stays until the call has settled. This replaces
    // the SDK's own progress handler for this Client: SDK `onprogress` options do nothing here, and progress for an
    // unknown token is dropped rather than reported as an error.
    client.setNotificationHandler(ProgressNotificationSchema, ({params: {progressToken, ...params}}) => {
      this.#progress.get(String(progressToken))?.(params);
    });
    if (this.#relay) {
      const relay = this.#relay;
      client.setRequestHandler(ElicitRequestSchema, request => {
        // Registration is synchronous, so the new pending id is visible
        // immediately; track it so close() can cancel this session's prompts.
        const before = new Set(relay.pending().map(item => item.id));
        const answer = relay.request(request, this.#elicitationContext);
        const tracked = relay.pending().map(item => item.id).filter(id => !before.has(id));
        for (const id of tracked) this.#outstandingElicitations.add(id);
        return answer.then(result => {
          if (result.action !== 'accept') this.#declinedElicitations++;
          return result;
        }).finally(() => { for (const id of tracked) this.#outstandingElicitations.delete(id); });
      });
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, {once: true});
    const timer = setTimeout(() => controller.abort(), timeouts.connectMs);
    try {
      await client.connect(transport, {signal: controller.signal, timeout: timeouts.connectMs, maxTotalTimeout: timeouts.connectMs});
      const server = client.getServerVersion();
      if (!server?.name || !server?.version) fail('invalid-server');
      const tools: Tool[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const result = await client.listTools(cursor ? {cursor} : {}, {
          signal: controller.signal, timeout: timeouts.connectMs, maxTotalTimeout: timeouts.connectMs,
        });
        for (const tool of structuredClone(result.tools)) {
          if (seen.has(tool.name)) fail('duplicate-tool');
          seen.add(tool.name);
          tools.push(tool);
          if (tools.length > MAX_TOOLS) fail('catalog-limit');
        }
        cursor = result.nextCursor;
        if (!cursor) break;
        if (page === MAX_PAGES - 1) fail('catalog-limit');
      }
      if (this.#client !== client || controller.signal.aborted) fail('cancelled');
      const capabilities = client.getServerCapabilities();
      this.#catalog = freeze({server: {name: server.name, version: server.version}, tools,
        ...(capabilities ? {capabilities: structuredClone(capabilities)} : {})});
      // A process that exits later ends this session; the owner reconnects on its next call.
      client.onclose = () => {
        if (this.#closing || this.#client !== client) return;
        void this.close().catch(() => undefined).finally(() => this.#onClose?.());
      };
      return this.#catalog;
    } catch (error) {
      if (this.#client === client) await this.close().catch(() => undefined);
      if (error instanceof PrinterMcpError) throw error;
      return fail(signal?.aborted ? 'cancelled' : 'connection-failed', error);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }

  getTool(name: string): Tool {
    const tool = this.#catalog?.tools.find(candidate => candidate.name === name);
    if (!tool) fail('missing-tool');
    return tool;
  }
  hasTool(name: string): boolean { return this.#catalog?.tools.some(tool => tool.name === name) ?? false; }

  #validate(tool: Tool, args: Record<string, unknown>): void {
    let compiled = this.#validators.get(tool);
    if (!compiled) {
      compiled = compileToolSchema(tool.inputSchema);
      this.#validators.set(tool, compiled);
    }
    if (!compiled(args)) fail('invalid-tool-arguments');
  }

  /**
   * The text of one of the server's MCP prompts, such as its `fdm_design` guidance. Undefined when the
   * installed MCP predates prompts or doesn't have that one: guidance is optional, never a reason to fail.
   */
  async prompt(name: string, options: {signal?: AbortSignal; timeoutMs?: number; args?:Record<string,string>} = {}): Promise<string | undefined> {
    if (!this.#client || !this.#catalog) fail('not-connected');
    if (!this.#client.getServerCapabilities()?.prompts) return undefined;
    const timeout = options.timeoutMs ?? 15_000;
    try {
      const result = await this.#client.getPrompt({name, ...(options.args ? {arguments:options.args} : {})}, {signal: options.signal, timeout, maxTotalTimeout: timeout});
      const text = result.messages.flatMap(message => message.content.type === 'text' ? [message.content.text] : []).join('\n\n').trim();
      return text && Buffer.byteLength(text) <= MAX_RESULT_BYTES ? text : undefined;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      return undefined;
    }
  }

  async callTool(name: string, args: Record<string, unknown> = {}, options: PrinterToolCallOptions = {}): Promise<CallToolResult> {
    if (!options.elicitationContext) return this.#callTool(name, args, options);
    const previous = this.#elicitationContext, before = new Set(this.#outstandingElicitations);
    this.#elicitationContext = options.elicitationContext;
    try { return await this.#callTool(name, args, options); }
    finally {
      if (this.#elicitationContext === options.elicitationContext) this.#elicitationContext = previous;
      // A call that ended (answered, aborted or timed out) leaves no question of its own behind.
      for (const id of [...this.#outstandingElicitations].filter(id => !before.has(id))) {
        this.#outstandingElicitations.delete(id);
        try { this.#relay?.respond(id, {action: 'cancel'}); } catch { /* Already answered. */ }
      }
    }
  }

  async #callTool(name: string, args: Record<string, unknown>, options: PrinterToolCallOptions): Promise<CallToolResult> {
    if (!this.#client || !this.#catalog) fail('not-connected');
    const tool = this.getTool(name);
    this.#validate(tool, args);
    const timeouts = timeoutsFor(this.#config);
    const timeout = options.timeoutMs ?? timeouts.toolMs;
    // With progress, `timeout` is the longest wait without any and toolTotalMs bounds the whole call, so a large
    // upload that keeps reporting can finish (audit F3). Without progress nothing resets it: `timeout` is the total.
    const totalTimeout = options.onProgress ? Math.max(timeout, timeouts.toolTotalMs) : timeout;
    const declinedBefore = this.#declinedElicitations;
    if (options.signal?.aborted) fail('cancelled');
    await options.beforeDispatch?.();
    if (options.signal?.aborted) fail('cancelled');
    let result: CallToolResult;
    // Progress is asked for only when the caller wants it, so other calls (the Fusion worker's pass-through) send
    // exactly what they always did. With it, the SDK bounds the total and this client the time between progress.
    const onProgress = options.onProgress;
    const token = onProgress ? `counterpart-${randomUUID()}` : undefined;
    const stalled = new AbortController();
    let idle: ReturnType<typeof setTimeout> | undefined;
    const restartIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(() => stalled.abort(McpError.fromError(ErrorCode.RequestTimeout, 'Request timed out', {timeout})), timeout);
    };
    if (token && onProgress) {
      restartIdle();
      this.#progress.set(token, ({progress, total, message, _meta}) => {
        restartIdle();
        const stage = _meta?.['counterpart/stage'];
        try { onProgress({progress, ...(total !== undefined ? {total} : {}), ...(message !== undefined ? {message} : {}), ...(typeof stage === 'string' ? {stage} : {})}); }
        catch { /* A caller's progress display never fails the call. */ }
      });
    }
    try {
      const signal = token ? (options.signal ? AbortSignal.any([options.signal, stalled.signal]) : stalled.signal) : options.signal;
      result = await this.#client.callTool({name, arguments: args, ...(token ? {_meta: {progressToken: token}} : {})}, undefined, {
        ...(signal ? {signal} : {}), timeout: token ? totalTimeout : timeout, maxTotalTimeout: totalTimeout,
      }) as CallToolResult;
    } catch (error) {
      const failure = new PrinterMcpError(options.dispatchSensitive && this.#declinedElicitations === declinedBefore
        ? 'dispatch-uncertain' : options.signal?.aborted ? 'cancelled' : 'tool-failed', error,
        failureDetail({content:[{type:'text',text:error instanceof Error ? error.message : String(error)}]}, this.#config));
      failure.incomplete = true;
      throw failure;
    } finally {
      clearTimeout(idle);
      if (token) this.#progress.delete(token);
    }
    // A transparent adapter keeps errors and media, within a wider bound than domain results.
    if (options.forwardResult) {
      if (Buffer.byteLength(JSON.stringify(result)) > MAX_FORWARDED_BYTES) fail('result-limit');
      return structuredClone(result);
    }
    // A printer refusal names itself with a stable code in the MCP's structured error (both MCPs, src/refusal.ts):
    // keep the actionable refusal instead of inventing uncertainty. The app never reads the words.
    // printer-upload-failed: the file never reached the printer and no command was sent (bambu-printer-mcp 1.1.74).
    if (result.isError && (name === 'print_3mf' || name === 'upload_gcode')) {
      const {code, tool, status, printOutcome} = result.structuredContent ?? {};
      // A newer server reports dispatch separately from the reason. An unknown outcome
      // or a reply for another command cannot authorize another attempt.
      const legacy = printOutcome === undefined && name === 'print_3mf';
      const own = status === 'error' && tool === name;
      if (code === 'printer-command-rejected' && (legacy || (own && printOutcome === 'rejected')))
        fail(code, undefined, failureDetail(result, this.#config));
      if (legacy || (own && printOutcome === 'not-sent')) {
        if (code === 'printer-not-ready' || code === 'printer-upload-failed')
          fail(code, undefined, failureDetail(result, this.#config));
        if (!legacy) fail('tool-failed', undefined, failureDetail(result, this.#config), result.structuredContent);
      }
    }
    // Unstructured tool errors can include a lost post-dispatch acknowledgement.
    // A declined confirmation is known not to dispatch; other ambiguous results
    // must be reconciled at the printer before another print is attempted.
    if (options.dispatchSensitive && this.#declinedElicitations === declinedBefore
      && (result.isError || Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES)) fail('dispatch-uncertain', undefined, failureDetail(result, this.#config));
    // The slicer's own refusal, word for word, from the MCP's verdict on it (slicer_report).
    if (result.isError && (name === 'slice_stl' || name === 'slice_with_template')) {
      const report = slicerReport(result.structuredContent);
      if (report?.failed) fail('slicer-error', undefined, refusalMessage(report), result.structuredContent);
      const info = result.structuredContent;
      if (info?.code === 'process-mismatch' && info.tool === name && info.status === 'error')
        fail('slicer-error', undefined, failureDetail(result, this.#config) ?? 'The sliced plate does not match the requested design settings. Review the slice.', info);
    }
    if (result.isError) fail('tool-failed', undefined, failureDetail(result, this.#config), result.structuredContent);
    if (Buffer.byteLength(JSON.stringify(result)) > (options.largeResult ? MAX_FORWARDED_BYTES : MAX_RESULT_BYTES)) fail('result-limit');
    return structuredClone(result);
  }

  /** Prompts and resources, passed through unchanged for a transparent adapter (`/v1/mcp`); the result size limit still applies. */
  async listPrompts(cursor?: string, options: PassthroughOptions = {}): Promise<ListPromptsResult> {
    return this.#passthrough(options, (client, request) => client.listPrompts(cursor ? {cursor} : {}, request));
  }
  async getPrompt(name: string, args: Record<string, string> | undefined, options: PassthroughOptions = {}): Promise<GetPromptResult> {
    return this.#passthrough(options, (client, request) => client.getPrompt({name, ...(args ? {arguments: args} : {})}, request));
  }
  async listResources(cursor?: string, options: PassthroughOptions = {}): Promise<ListResourcesResult> {
    return this.#passthrough(options, (client, request) => client.listResources(cursor ? {cursor} : {}, request));
  }
  async readResource(uri: string, options: PassthroughOptions = {}): Promise<ReadResourceResult> {
    return this.#passthrough(options, (client, request) => client.readResource({uri}, request));
  }
  /**
   * With a context, a question the server asks meanwhile is tagged like a tool call's (the caller holds
   * the mutex), and any it leaves unanswered is cancelled when it ends. A JSON-RPC error the server
   * answered is a finished request; only a timeout, abort or lost connection is `incomplete`.
   */
  async #passthrough<T>(options: PassthroughOptions, request: (client: Client, requestOptions: {signal?: AbortSignal; timeout: number; maxTotalTimeout: number}) => Promise<T>): Promise<T> {
    if (!this.#client || !this.#catalog) fail('not-connected');
    const {context, signal} = options;
    const timeout = options.timeoutMs ?? timeoutsFor(this.#config).toolMs;
    const previous = this.#elicitationContext, before = new Set(this.#outstandingElicitations);
    if (context) this.#elicitationContext = context;
    let result: T;
    try { result = await request(this.#client, {...(signal ? {signal} : {}), timeout, maxTotalTimeout: timeout}); }
    catch (error) {
      const answered = error instanceof McpError && error.code !== ErrorCode.RequestTimeout && error.code !== ErrorCode.ConnectionClosed && !signal?.aborted;
      const failure = new PrinterMcpError(answered ? 'request-failed' : 'tool-failed', error, failureDetail({content: [{type: 'text', text: error instanceof Error ? error.message : String(error)}]}, this.#config));
      if (!answered) failure.incomplete = true;
      throw failure;
    } finally {
      if (context) {
        if (this.#elicitationContext === context) this.#elicitationContext = previous;
        for (const id of [...this.#outstandingElicitations].filter(id => !before.has(id))) {
          this.#outstandingElicitations.delete(id);
          try { this.#relay?.respond(id, {action: 'cancel'}); } catch { /* Already answered. */ }
        }
      }
    }
    // Passed through as it is, like a forwarded tool result, so the same wider bound applies.
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_FORWARDED_BYTES) fail('result-limit');
    return structuredClone(result);
  }

  close(): Promise<void> {
    this.#generation++;
    this.#connecting = undefined;
    this.#closing ??= this.#close().finally(() => {
      this.#owner?.detach(this);
      this.#closing = undefined;
    });
    return this.#closing;
  }

  async #close(): Promise<void> {
    const client = this.#client, transport = this.#transport, pid = transport?.pid ?? null;
    this.#client = undefined; this.#transport = undefined; this.#catalog = undefined;
    this.#elicitationContext = {};
    this.#progress.clear();
    this.#validators.clear();
    // Cancel this session's unanswered prompts so no stale confirmation (or
    // its ref'd expiry timer) outlives the connection on abort/timeout.
    for (const id of [...this.#outstandingElicitations]) {
      try { this.#relay?.respond(id, {action: 'cancel'}); } catch { /* Already answered. */ }
    }
    this.#outstandingElicitations.clear();
    try { await client?.close(); } catch { /* Transport close below still runs. */ }
    try { await transport?.close(); } catch { /* Process check below still runs. */ }
    if (pid !== null && alive(pid)) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* Already gone. */ }
      if (!await waitForExit(pid, 1000)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* Already gone. */ }
        await waitForExit(pid, 1000);
      }
    }
  }
}

export function toolResultText(result: CallToolResult): string {
  if (result.isError) fail('tool-failed');
  const texts = (result.content ?? []).filter(item => item.type === 'text').map(item => item.text);
  if (texts.length !== 1 || !texts[0]) fail('invalid-tool-result');
  return texts[0];
}
export function toolResultJson<T = Record<string, unknown>>(result: CallToolResult): T {
  if (result.isError) fail('tool-failed');
  if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent as T;
  try { return JSON.parse(toolResultText(result)) as T; }
  catch (error) { return fail('invalid-tool-result', error); }
}

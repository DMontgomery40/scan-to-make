import {createServer, createConnection, type Socket} from 'node:net';
import {chmod, lstat, mkdir, unlink} from 'node:fs/promises';
import {dirname, isAbsolute, join} from 'node:path';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {DEFAULT_TIMEOUTS} from '@scan-to-make/printer-handoff';
import {acquireInstanceLock} from './instance-lock.js';
import {controlError, ControlFailure, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, parseRequest, type ControlMethod} from './local-control-protocol.js';

async function privateDirectory(path: string) {
  await mkdir(path, {recursive:true, mode:0o700});
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077) !== 0) throw new ControlFailure('unavailable');
}
async function removeStaleSocket(path: string) {
  const info = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!info) return;
  if (!info.isSocket() || info.uid !== process.getuid!()) throw new ControlFailure('conflict');
  const stale = await new Promise<boolean>(resolve => {
    const probe = createConnection(path);
    probe.setTimeout(1000);
    probe.once('connect', () => { probe.destroy(); resolve(false); });
    probe.once('timeout', () => { probe.destroy(); resolve(false); });
    probe.once('error', error => resolve((error as NodeJS.ErrnoException).code === 'ECONNREFUSED'));
  });
  if (!stale) throw new ControlFailure('conflict');
  const current = await lstat(path);
  if (current.ino !== info.ino || current.dev !== info.dev) throw new ControlFailure('conflict');
  await unlink(path);
}

/** Every refused control request is logged with its method, code, and (for invalid-request) Zod issue paths, so a refusal is never invisible. */
function logRefusal(method: string | undefined, error: unknown) {
  const {code, message} = controlError(error);
  const diagnostic = error instanceof ControlFailure && error.diagnostic ? ` (${error.diagnostic})` : '';
  console.error(`control ${method ?? 'request'} refused: ${code}: ${message}${diagnostic}`);
}

/** Methods allowed past the usual 10 s connection deadline. */
export function methodDeadlineMs(method: ControlMethod, params: unknown): number | undefined {
  if (method === 'filaments.lab') return (params as {action?:string})?.action==='ask' ? 240_000 : 120_000;
  if (method === 'filaments.identify') return 120_000;
  if (method === 'objects.correct') return 25_000; // a completion classification is bounded to 20 s
  // A model file of up to 64 MB is read, hashed, inspected and kept twice (original and current).
  if (method === 'objects.addFile') return 120_000;
  if (method === 'objects.makePlate') return 180_000;
  // Its slice may take ESTIMATE_TIMEOUT_MS (600 s); 30 s more for reading the plates, own settings and spools first.
  if (method === 'objects.estimate') return 630_000;
  // Receipt verification and MCP cache_only lookup can take up to 120 s (cold MCP start + inspect); give 135 s.
  if (method === 'objects.cachedEstimate' || method === 'objects.print') return 135_000;
  // Direct printer filament reads, slot writes and preset catalogs/imports may cold-start the printer MCP.
  if (method === 'printers.filaments' || method === 'printers.setSlot' || method === 'filaments.presets' || method === 'filaments.import') return 120_000;
  // Sheet filament menu and colour mapping may cold-start the MCP and inspect model plates (up to 60 s).
  if (method === 'objects.filaments' || method === 'objects.colourMapping') return 90_000;
  // Plate selection inspects plates via modelPlates (bounded to 60 s).
  if (method === 'objects.selectPlate') return 75_000;
  // Copying a scan and its photos into a new project can take past 10 s on large captures.
  if (method === 'objects.makeFromScan') return 60_000;
  // Camera snapshots wait up to CAMERA_CAP_MS (10 s) + CAMERA_TIMEOUT_MS (8 s).
  if (method === 'objects.camera' || method === 'printers.camera') return 25_000;
  // npm lookup is bounded to 7 s, then admission waits at most 250 ms; longer printer checks continue under the update reservation.
  if (method === 'printers.updateMcp' || method === 'printers.installMcp' || method === 'printers.discover') return 15_000;
  // It looks for copies in the home folder and waits up to 3 s for npm: inside the Mac's 15 s, past the usual 10 s.
  if (method === 'printers.mcps') return 13_000;
  // Check starts the MCP (up to 25 s), then status (20 s) and the camera (12 s).
  if (method === 'printers.check') return 60_000;
  // Obtain starts the MCP (up to 25 s), then waits up to 20 s for the person's answer in the MCP's own page.
  if (method === 'printers.obtain') return 60_000;
  // Add, Remove and a Printer MCP choice read every printer config again and restart the printers' services.
  if (method === 'printers.add' || method === 'printers.remove' || method === 'printers.chooseMcp' || method === 'printers.completeSettings') return 30_000;
  // Starting the printer MCP's session can take a few seconds before its route is read; in-app route setup downloads and builds a helper.
  if (method === 'printers.route' && (params as {setup?: unknown})?.setup === true) return 190_000;
  if (method === 'printers.setDefault' || method === 'printers.route') return 25_000;
  // fusion.setup waits for the printer MCP's own setup tool, which may take minutes (it allows itself 300 s).
  if (method === 'fusion.setup') return (params as {install?: unknown})?.install === true ? 330_000 : 100_000;
  // fusion.status may start Fusion and waits up to 90 s for its add-in, then lists the Fusion MCP's tools.
  if (method === 'fusion.status') return 160_000;
  // cad.status starts the printer MCP to ask cad_status; cad.setup may ask it first, then returns while it installs.
  if (method === 'cad.status' || method === 'cad.setup') return 40_000;
  // Export Diagnostics may start each printer's MCP to ask for its bundle (30 s), beside the printer software list (15 s).
  if (method === 'diagnostics.bundle') return 45_000;
  // The printer MCP may ask its own confirmation: the control waits the question's window (10 min) plus 2 min,
  // so the app's request must outlive it, or an answer after the app gave up would still run the control.
  if (method === 'objects.pausePrint' || method === 'objects.resumePrint' || method === 'objects.cancelPrint') return DEFAULT_TIMEOUTS.elicitationMs + 130_000;
  if (method === 'events.wait') {
    const timeout = (params as {timeoutMs?: unknown})?.timeoutMs;
    return (typeof timeout === 'number' && Number.isFinite(timeout) ? Math.min(Math.max(timeout, 0), 25_000) : 25_000) + 5_000;
  }
  return undefined;
}

/** Host-local administration only: a filesystem endpoint, never an HTTP route. */
export async function startLocalControl(options: {
  path: string;
  dispatch: (method: ControlMethod, params: unknown) => Promise<unknown>;
  timeoutMs?: number;
}) {
  if (!process.getuid || !isAbsolute(options.path) || options.path.includes('\0') || Buffer.byteLength(options.path) > 103) throw new ControlFailure('unavailable');
  const parent = dirname(options.path);
  await privateDirectory(parent);
  const lockDirectory = join(parent, '.control-' + createHash('sha256').update(options.path).digest('hex').slice(0,16));
  await privateDirectory(lockDirectory);
  const lock = await acquireInstanceLock(lockDirectory).catch(() => { throw new ControlFailure('conflict'); });
  const clients = new Set<Socket>();
  const active = new Set<Promise<void>>();
  const server = createServer({allowHalfOpen:true}, socket => {
    socket.on('error', () => {});
    // Past the limit the request is answered `busy`, so the app can say so.
    if (clients.size >= 16 || active.size >= 16) {
      logRefusal(undefined, new ControlFailure('busy'));
      socket.resume(); // its request is never read; draining lets the client's end close the socket
      socket.setTimeout(options.timeoutMs ?? 10_000, () => socket.destroy());
      socket.end(JSON.stringify({v:1,id:null,error:controlError(new ControlFailure('busy'))}) + '\n');
      return;
    }
    clients.add(socket);
    let bytes = Buffer.alloc(0), received = false, answered = false, method: string | undefined, id: string | null = null;
    /** A frame never completed is closed; a request being worked on is answered `timed-out` (the work goes on). */
    const expire = () => { if (received && !answered) reply(id, null, new ControlFailure('timed-out')); else socket.destroy(); };
    let timer = setTimeout(expire, options.timeoutMs ?? 10_000);
    /** Long methods get their own deadline once their request is read (events.wait, objects.estimate). */
    const extend = (ms: number) => { clearTimeout(timer); timer = setTimeout(expire, ms); };
    socket.once('close', () => { clearTimeout(timer); clients.delete(socket); });
    const reply = (replyId: string | null, result: unknown, error?: unknown) => {
      if (socket.destroyed || answered) return;
      answered = true;
      if (error) logRefusal(method, error);
      let encoded = JSON.stringify(error ? {v:1,id:replyId,error:controlError(error)} : {v:1,id:replyId,result}) + '\n';
      if (Buffer.byteLength(encoded) > MAX_RESPONSE_BYTES) encoded = JSON.stringify({v:1,id:replyId,error:controlError(new ControlFailure('unavailable'))}) + '\n';
      socket.end(encoded);
    };
    socket.once('end', () => { if (!received) { received = true; reply(null, null, new ControlFailure('invalid-request')); } });
    socket.on('data', chunk => {
      if (received) return; // One request per connection; never replay a mutation.
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length > MAX_REQUEST_BYTES) { received = true; reply(null, null, new ControlFailure('invalid-request')); return; }
      const newline = bytes.indexOf(10);
      if (newline < 0) return;
      received = true;
      const work = (async () => {
        try {
          if (newline !== bytes.length - 1) throw new ControlFailure('invalid-request');
          const raw: unknown = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0,newline)));
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            const rawMethod = (raw as {method?: unknown}).method;
            if (typeof rawMethod === 'string' && rawMethod.trim()) method = rawMethod.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 128);
          }
          const possibleID = z.object({id:z.uuid()}).safeParse(raw);
          if (possibleID.success) id = possibleID.data.id;
          const request = parseRequest(raw);
          method = request.method;
          const deadline = methodDeadlineMs(request.method, request.params);
          if (deadline !== undefined) extend(deadline);
          const result = await options.dispatch(request.method, request.params);
          reply(id, result);
        } catch (error) {
          reply(id, null, error instanceof SyntaxError || error instanceof TypeError ? new ControlFailure('invalid-request') : error);
        }
      })();
      active.add(work);
      void work.finally(() => active.delete(work));
    });
  });
  try {
    await removeStaleSocket(options.path);
    await new Promise<void>((resolve,reject) => {
      server.once('error',reject);
      server.listen(options.path, () => { server.off('error',reject); resolve(); });
    });
    await chmod(options.path,0o600);
  } catch (error) {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await lock.release();
    throw error instanceof ControlFailure ? error : new ControlFailure('unavailable');
  }
  let closing: Promise<void> | undefined;
  return {path:options.path, close() {
    return closing ??= (async () => {
      for (const socket of clients) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await Promise.allSettled(active);
      await lock.release();
    })();
  }};
}

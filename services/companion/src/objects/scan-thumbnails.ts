import {spawn} from 'node:child_process';
import type {FileHandle} from 'node:fs/promises';
import {findMacReconstruct} from './reconstruct.js';
import {reapWorkerGroup, WorkerLifetime} from '../worker-group.js';

export type ScanThumbnail = (file: FileHandle, signal: AbortSignal) => Promise<Buffer | undefined>;
const MAX_BYTES = 256 * 1024;
const MAX_CACHED = 4 * 1024 * 1024;
const MAX_CONCURRENCY = 4;

// The Linux payload already includes Pillow for its JPEG and PNG captures.
const resize = `import sys
from PIL import Image, ImageOps
im = Image.open(sys.stdin.buffer, formats=("JPEG","PNG"))
if im.width * im.height > 64_000_000:
    sys.exit(1)
im.thumbnail((384,384))
im = ImageOps.exif_transpose(im).convert("RGB")
im.info.clear()
im.save(sys.stdout.buffer, format="JPEG", quality=80)`;

/** Only the already-open, checked photo goes to the decoder. No temporary
 * files or shell. A missing codec leaves the original route usable. */
const makeThumbnail: ScanThumbnail = async (file, signal) => {
  const mac = process.platform === 'darwin';
  const command = mac ? findMacReconstruct() : process.env.SCAN_TO_MAKE_CAPTURE_PYTHON || 'python3';
  if (!command || (!mac && process.platform !== 'linux')) return;
  return new Promise(resolve => {
    const child = spawn(command, mac ? ['thumbnail'] : ['-I', '-c', resize], {
      stdio: [file.fd, 'pipe', 'ignore'], detached: true,
      env: {PATH: process.env.PATH, LANG: 'en_US.UTF-8'},
    });
    const stop = reapWorkerGroup(child);
    const kill = () => stop('SIGKILL');
    const timer = setTimeout(kill, 8_000).unref();
    const chunks: Buffer[] = [];
    let length = 0;
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
      resolve(ok && length > 0 && length <= MAX_BYTES ? Buffer.concat(chunks) : undefined);
    };
    signal.addEventListener('abort', kill, {once: true});
    child.stdout!.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > MAX_BYTES) kill();
      else chunks.push(chunk);
    });
    child.stdout!.on('error', kill);
    child.once('error', () => { if (!child.pid) finish(false); else kill(); });
    child.once('close', code => finish(code === 0));
  });
};

/** Serialize the visible grid cells, discard work that scrolled away, and
 * share the result between devices only after each has passed authorization. */
export class ScanThumbnails {
  readonly #workers = new WorkerLifetime();
  readonly #cache = new Map<string, Buffer>();
  readonly #inFlight = new Map<string, {promise: Promise<Buffer | undefined>; files: Map<symbol, FileHandle>; controller: AbortController}>();
  readonly #concurrency: number;
  #bytes = 0;
  #active = 0;
  readonly #waiting = new Set<() => void>();

  // The HTTP route keeps a file open until this request settles. Drop a
  // cancelled waiter immediately, without letting anyone pass an active draw.
  async #acquire(signal: AbortSignal): Promise<void> {
    if (this.#active < this.#concurrency) { this.#active++; return; }
    return new Promise<void>((resolve, reject) => {
      const next = () => {
        this.#waiting.delete(next);
        signal.removeEventListener('abort', abort);
        this.#active++;
        resolve();
      };
      const abort = () => { this.#waiting.delete(next); reject(signal.reason); };
      this.#waiting.add(next);
      signal.addEventListener('abort', abort, {once: true});
    });
  }

  #release(): void {
    this.#active--;
    const next = this.#waiting.values().next().value;
    if (next) next();
  }

  constructor(private readonly draw: ScanThumbnail = makeThumbnail, concurrency = MAX_CONCURRENCY) {
    this.#concurrency = Math.max(1, Math.floor(concurrency));
  }

  get(file: FileHandle, tag: string, caller: AbortSignal): Promise<Buffer | undefined> {
    if (caller.aborted) return Promise.reject(caller.reason);
    const cached = this.#cache.get(tag);
    if (cached) return Promise.resolve(cached);
    let flight = this.#inFlight.get(tag);
    if (!flight) {
      const controller = new AbortController();
      const files = new Map<symbol, FileHandle>();
      const promise = this.#workers.run(async signal => {
        await this.#acquire(signal);
        try {
          signal.throwIfAborted();
          const hit = this.#cache.get(tag);
          if (hit) return hit;
          // While queued, the first request can close its handle. Use a
          // still-authorized waiter's descriptor when spawning the decoder.
          const available = files.values().next();
          if (available.done) return;
          const bytes = await this.draw(available.value, signal);
          signal.throwIfAborted();
          if (!bytes || bytes.length < 4 || bytes.length > MAX_BYTES ||
              bytes.readUInt16BE() !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return;
          const previous = this.#cache.get(tag);
          if (previous) {
            this.#bytes -= previous.length;
            this.#cache.delete(tag);
          }
          this.#bytes += bytes.length;
          this.#cache.set(tag, bytes);
          for (const [key, old] of this.#cache) {
            if (this.#bytes <= MAX_CACHED && this.#cache.size <= 128) break;
            this.#cache.delete(key);
            this.#bytes -= old.length;
          }
          return bytes;
        } finally {
          this.#release();
        }
      }, controller.signal).finally(() => {
        if (this.#inFlight.get(tag) === entry) this.#inFlight.delete(tag);
      });
      const entry = {promise, files, controller};
      this.#inFlight.set(tag, entry);
      flight = entry;
    }
    const active = flight;
    const waiter = Symbol();
    active.files.set(waiter, file);
    return new Promise<Buffer | undefined>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        active.files.delete(waiter);
        if (!active.files.size) {
          if (this.#inFlight.get(tag) === active) this.#inFlight.delete(tag);
          active.controller.abort(caller.reason);
        }
        reject(caller.reason);
      };
      caller.addEventListener('abort', onAbort, {once: true});
      active.promise.then(
        value => {
          if (settled) return;
          settled = true;
          caller.removeEventListener('abort', onAbort);
          resolve(value);
        },
        error => {
          if (settled) return;
          settled = true;
          caller.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  async close(): Promise<void> {
    await this.#workers.close();
    this.#inFlight.clear();
    this.#cache.clear();
    this.#bytes = 0;
  }
}

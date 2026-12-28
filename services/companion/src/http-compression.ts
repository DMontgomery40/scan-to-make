import type {IncomingMessage, ServerResponse} from 'node:http';
import {promisify} from 'node:util';
import {createGzip, gzip, gzipSync} from 'node:zlib';

const gzipAsync = promisify(gzip);

/** Balanced fast compression for companion JSON and STL payloads over LAN/Tailscale. */
export const GZIP_LEVEL = 3;
/** Payloads smaller than this rarely shrink after gzip headers/trailers. */
export const GZIP_MIN_BYTES = 256;
const GZIP_ASYNC_THRESHOLD = 16 * 1024;

/** True when `Accept-Encoding` permits `gzip` with a non-zero quality weight (RFC 9110 §12.5.3). */
export function acceptsGzip(header: string | string[] | undefined): boolean {
  const value = Array.isArray(header) ? header.join(',') : header;
  if (!value) return false;
  for (const part of value.split(',')) {
    const [encoding, ...params] = part.trim().toLowerCase().split(';');
    if (encoding?.trim() !== 'gzip') continue;
    const qParam = params.map(p => p.trim()).find(p => p.startsWith('q='));
    if (!qParam) return true;
    const q = Number(qParam.slice(2));
    return Number.isFinite(q) && q > 0;
  }
  return false;
}

export function gzipStream() {
  return createGzip({level: GZIP_LEVEL});
}

export async function compressGzip(bytes: Buffer): Promise<Buffer> {
  if (bytes.length < GZIP_ASYNC_THRESHOLD) return gzipSync(bytes, {level: GZIP_LEVEL});
  return gzipAsync(bytes, {level: GZIP_LEVEL});
}

/** Appends `Accept-Encoding` to `Vary` without clobbering existing tokens. */
export function addVaryAcceptEncoding(response: ServerResponse): void {
  const existing = response.getHeader('vary');
  if (!existing) { response.setHeader('vary', 'Accept-Encoding'); return; }
  const text = Array.isArray(existing) ? existing.join(', ') : String(existing);
  if (text.toLowerCase().split(',').some(item => item.trim() === 'accept-encoding')) return;
  response.setHeader('vary', `${text}, Accept-Encoding`);
}

/** Sends pre-serialized UTF-8 JSON bytes with optional level-3 gzip when requested by the client. */
export async function sendJsonBytes(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  bytes: Buffer,
): Promise<void> {
  if (response.destroyed || response.writableEnded) return;
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  if (!response.getHeader('cache-control')) response.setHeader('cache-control', 'no-store');
  addVaryAcceptEncoding(response);
  if (bytes.length >= GZIP_MIN_BYTES && acceptsGzip(request.headers['accept-encoding'])) {
    const compressed = await compressGzip(bytes);
    if (response.destroyed || response.writableEnded) return;
    response.setHeader('content-encoding', 'gzip');
    response.setHeader('content-length', String(compressed.length));
    response.end(compressed);
    return;
  }
  response.setHeader('content-length', String(bytes.length));
  response.end(bytes);
}

export function sendJson(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  value: unknown,
): Promise<void> {
  return sendJsonBytes(request, response, status, Buffer.from(JSON.stringify(value), 'utf8'));
}

import {MAX_SPOOL_PHOTO,spoolTypes} from './filament-identify.js';
import {printCheckId} from './print-check.js';
import {CadSetupRefused} from '../cad-settings.js';
import {galleryParts, keptFile, projectPlates, recordedDesign, sealedParts, type ProjectPlate} from './plates.js';
import {once} from 'node:events';
import {ScanThumbnails, type ScanThumbnail} from './scan-thumbnails.js';
import {createHash} from 'node:crypto';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {realpath, open} from 'node:fs/promises';
import {pipeline} from 'node:stream/promises';
import {constants} from 'node:fs';
import {basename, join, isAbsolute, sep} from 'node:path';
import {acceptsGzip, addVaryAcceptEncoding, GZIP_MIN_BYTES, gzipStream, sendJson, sendJsonBytes} from '../http-compression.js';
import type {RemoteScope} from '../remote-auth.js';
import {InvalidAnswerError, InvalidCaptureCameraError, InvalidCaptureManifestError, InvalidStateError, passKind, projectStatus, type ObjectService} from './service.js';
import {CameraUnavailableError, type CameraFrame} from '../printing/camera.js';
import {CompanionSettingsPatchSchema, FitSchema, PhoneAIApiKeySchema, SizesAnswerSchema, type CaptureDeclaration, type ObjectStatus} from '@scan-to-make/contracts/counterpart';
import {ReasoningEffortSchema} from '@scan-to-make/contracts/model-access';
import {fitRequest} from './fit.js';
import {askKind, closedByPrint} from './asks.js';
import {withNotesOnce} from './notes.js';
import {objectStatus, projectTitle} from '../events/words.js';
import {ObjectNotFoundError, type ObjectPass, type StmObject} from './store.js';
import {RECONSTRUCTION_FAILED} from './reconstruct.js';
import {canRetryPass, displayedStop, lastDesignPass, passWords} from './pass-end.js';
import {ControlFailure, MAX_REQUEST_BYTES, parameters} from '../local-control-protocol.js';
import {PrinterSetupError, type PrinterSetup} from '../printing/setup.js';

const READ: RemoteScope = 'projects:read', WRITE: RemoteScope = 'captures:import', PRINT: RemoteScope = 'printer-handoff:use';
const MAX_SCAN = 64 * 1024 * 1024, MAX_PHOTO = 25 * 1024 * 1024, MAX_JSON = 16 * 1024;
const MAX_DEPTH = 8 * 1024 * 1024;
const PATH = /^\/v1\/objects(?:\/([0-9a-f-]{36})(?:\/(scan|model|ask|plate-selection|settings|duplicate|make-from-scan|locate|photos|capture|capture-manifest|capture-depth|capture-camera|reconstruction|reconstruction-preview\.stl|start|cancel-pass|corrections|closeup|print|print\/pause|print\/resume|print\/cancel|estimate|estimate\/cached|camera\.jpg|prints\/[0-9a-f-]{36}\/frames\/[0-9a-f-]{36}\.jpg|asks\/[0-9a-f-]{36}\.jpg|filaments|colour-mapping|print-confirmation|printer|model\.stl|current\/(?:parts\/)?[^/]+|original\/[0-9]+|passes\/[^/]+\/activity|(?:renders|photos|capture|scan|pictures)\/[^/]+|versions\/[0-9a-f-]{36}\/(?:[^/]+|(?:renders|pictures|parts)\/[^/]+)))?)?$/;
const PRINTER_CAMERA = /^\/v1\/objects\/printers\/([A-Za-z0-9_-]{1,256})\/camera\.jpg$/;
/** Settings -> Printers: the printer MCP's connection (`route`) and which MCP a printer uses (`mcp`). */
const PRINTER_CHOICE = /^\/v1\/objects\/printers\/([A-Za-z0-9_-]{1,256})\/(route|mcp|default)$/;
const PRINTER_FILAMENTS = /^\/v1\/objects\/printers\/([A-Za-z0-9_-]{1,256})\/filaments$/;
const PRINTER_SLOT = /^\/v1\/objects\/printers\/([A-Za-z0-9_-]{1,256})\/slot$/;
const FILAMENT_ITEM = /^\/v1\/filaments\/([^/]+)$/;
const SETTINGS: RemoteScope = 'projects:write';

class HttpFailure extends Error {
  constructor(readonly status: number, readonly code: string, message = code) { super(message); }
}

/**
 * Export only regular files whose canonical location stays in this project, streamed from disk with their length: a
 * scan can be tens of megabytes and is never read into memory whole. Over the limit it is refused before a byte is
 * read.
 */
/**
 * A strong validator for a project file: the SHA-256 of its bytes, so a phone that already has them is answered 304 and
 * fetches nothing (issue #720: a completed pass changes a project's version, not its unchanged model or photos, and every
 * file came again). Hashing is remembered per file identity (device, inode, size, change time), so a file is read for its
 * hash once, not on every request. A rewritten file with the same bytes keeps its tag.
 */
const FILE_TAGS_MAX = 4096;
const fileTags = new Map<string, string>();
async function fileTag(file: Awaited<ReturnType<typeof open>>, stat: {dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint}): Promise<string> {
  const identity = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const known = fileTags.get(identity);
  if (known) {
    // Refresh recency for LRU eviction.
    fileTags.delete(identity);
    fileTags.set(identity, known);
    return known;
  }
  const hash = createHash('sha256');
  for await (const chunk of file.createReadStream({start: 0, autoClose: false})) hash.update(chunk as Buffer);
  const tag = `"${hash.digest('base64url')}"`;
  if (fileTags.has(identity)) fileTags.delete(identity);
  fileTags.set(identity, tag);
  while (fileTags.size > FILE_TAGS_MAX) {
    const oldest = fileTags.keys().next().value;
    if (oldest !== undefined) fileTags.delete(oldest);
  }
  return tag;
}
export function bytesTag(bytes: Uint8Array): string { return `"${createHash('sha256').update(bytes).digest('base64url')}"`; }
/** `If-None-Match` holds this tag (a list, or `*`); a weak form of it matches too (RFC 9110 §13.1.2). */
export function tagMatches(match: string | undefined, tag: string): boolean {
  if (!match) return false;
  return match.split(',').map(value => value.trim().replace(/^W\//, '')).some(value => value === '*' || value === tag);
}

async function exportFile(
  request: IncomingMessage,
  response: ServerResponse,
  directory: string,
  relative: string,
  headers: Record<string, string>,
  match?: string,
  previews?: ScanThumbnails,
  options: {sniffImageType?: boolean} = {},
): Promise<void> {
  if (isAbsolute(relative) || relative.split('/').some(part => !part || part === '.' || part === '..')) throw new HttpFailure(404, 'not-found');
  let file: Awaited<ReturnType<typeof open>>;
  let size: number;
  try {
    const root = await realpath(directory), path = await realpath(join(root, relative));
    if (!path.startsWith(root + sep)) throw new HttpFailure(404, 'not-found');
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) { if (error instanceof HttpFailure) throw error; throw new HttpFailure(404, 'not-found'); }
  let tag: string;
  let sniffedType: string | undefined;
  try {
    const stat = await file.stat({bigint: true});
    if (!stat.isFile()) throw new HttpFailure(404, 'not-found');
    if (stat.size > BigInt(MAX_SCAN)) throw new HttpFailure(413, 'file-too-large');
    size = Number(stat.size);
    if (options.sniffImageType) {
      const head = Buffer.alloc(2);
      const read = await file.read(head, 0, 2, 0);
      sniffedType = read.bytesRead >= 2 && head[0] === 0x89 && head[1] === 0x50 ? 'image/png' : 'image/jpeg';
    }
    tag = await fileTag(file, stat);
  } catch (error) { await file.close(); if (error instanceof HttpFailure) throw error; throw new HttpFailure(404, 'not-found'); }
  if (previews && size <= MAX_PHOTO && !response.destroyed) {
    const owner = new AbortController();
    const stop = () => owner.abort();
    response.once('close', stop);
    let thumbnail: Buffer | undefined;
    try { thumbnail = await previews.get(file, tag, owner.signal); }
    catch { /* The viewer can still use the original. */ }
    finally { response.off('close', stop); }
    if (response.destroyed || owner.signal.aborted) { await file.close(); return; }
    if (thumbnail) {
      await file.close();
      const validator = bytesTag(thumbnail);
      response.setHeader('etag', validator);
      response.setHeader('cache-control', 'private, no-store');
      response.setHeader('x-content-type-options', 'nosniff');
      response.setHeader('content-type', 'image/jpeg');
      if (tagMatches(match, validator)) { response.statusCode = 304; response.end(); }
      else { response.setHeader('content-length', String(thumbnail.length)); response.end(thumbnail); }
      return;
    }
  }
  for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
  if (sniffedType) response.setHeader('content-type', sniffedType);
  response.setHeader('etag', tag);
  // Only uncompressed meshes (model/stl) benefit from transfer compression; skip already-compressed
  // formats (.3mf, .usdz, .jpg, .png, .heic).
  const contentType = (sniffedType ?? headers['content-type'] ?? '').toLowerCase();
  const compressible = contentType === 'model/stl';
  if (compressible) addVaryAcceptEncoding(response);
  if (tagMatches(match, tag)) {
    // The phone has these bytes: nothing is sent.
    await file.close();
    response.statusCode = 304;
    response.end();
    return;
  }
  response.statusCode = 200;
  if (compressible && size >= GZIP_MIN_BYTES && acceptsGzip(request.headers['accept-encoding'])) {
    response.setHeader('content-encoding', 'gzip');
    await pipeline(file.createReadStream({start: 0}), gzipStream(), response).catch(() => undefined);
    return;
  }
  response.setHeader('content-length', String(size));
  // The stream closes the file when it ends or the phone goes away; a phone that leaves mid-way is not an error here.
  await pipeline(file.createReadStream({start: 0}), response).catch(() => undefined);
}

async function body(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpFailure(413, 'too-large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}
async function json<T>(request: IncomingMessage, limit = MAX_JSON): Promise<T> {
  const bytes = await body(request, limit);
  if (!bytes.length) return {} as T;
  try { return JSON.parse(bytes.toString('utf8')) as T; } catch { throw new HttpFailure(400, 'invalid-request'); }
}

export type PublicObject = Omit<StmObject, 'passes' | 'title' | 'failedPass' | 'pageDesign' | 'current' | 'captureDeclared'> & {captureDeclared?: CaptureDeclaration; current?: NonNullable<StmObject['current']> & {designId?: string}; plates?: ProjectPlate[]; printCheckId?: string; title: string; canRetryCleanup: boolean; status: ObjectStatus; settings: ReturnType<typeof projectSettingsView>; passes: (Omit<ObjectPass, 'dir' | 'activity' | 'sessionId' | 'resumable' | 'checkpoints' | 'resume' | 'sessionCwd'> & {activityCount: number; words?: string})[]};

// Earlier generic failures asserted a capture mistake without evidence. Correct the displayed
// advice for those retained attempts too, leaving their original stored records intact.
function currentFailureText(message: string | undefined): string | undefined {
  return message === "Your Mac couldn't build a model from these photos. Try again with the object filling more of the frame, turning it slowly."
    ? RECONSTRUCTION_FAILED : message;
}

/** Project metadata stays small; retained activity is read one pass at a time. */
/** Project Settings as the apps read them: the status, and whether it's hidden from Home. */
export function projectSettingsView(object: StmObject) {
  return {status: projectStatus(object), archived: !!object.archived, ...(object.printerDestinationId ? {printerDestinationId: object.printerDestinationId} : {}), ...object.preferences};
}

type Result = NonNullable<StmObject['current']>;
const severalPlates = (result: Result | undefined) => (result?.plateFile?.plates.length ?? 0) > 1;
/** A design's only plate is no choice, whatever its number: clients draw a picker for any plates they are given. */
function withoutLonePlate(result: Result): Result {
  if(result.installation) {
    const {installation:_installation,...rest}=result;
    // This is an offer to place components. There is no assembly to
    // render until the engine verifies every transform.
    result=_installation.inputSha256 && !_installation.poses && !rest.assembly
      ? {...rest,placementLayout:true} : rest;
  }
  if(result.placement) {
    const {placement:_placement,...rest}=result;
    result=rest;
  }
  if(result.assembly) {
    const {modelSha256:_modelSha256,scanSha256:_scanSha256,groups:_groups,subjects:_subjects,recipe:_recipe,capture:_capture,layoutChecked:_checked,previousSeats:_previousSeats,...assembly}=result.assembly;
    result={...result,assembly};
  }
  // A pre-upgrade CAD pass may have saved seats against the installed
  // design while exporting the print layout as its merged STL. Do not
  // let an older client pair them while recovery runs.
  // Legacy clients apply only rigid transforms. Even during packing a
  // scale-corrected pose may only travel on the installed-view channel.
  if(result.seats && (result.seats.some(s=>s.sizeReference) ||
      (!result.assembly && (result.togetherNotice || (result.model?.toLowerCase().endsWith('.3mf') && result.design))))){
    const {seats:_seats,...rest}=result;
    result=rest;
  }
  if (!result.plateFile || severalPlates(result)) return result;
  const {plateFile: _plateFile, ...rest} = result;
  return rest;
}

export function publicObject(stored: StmObject, caller: 'local' | {deviceId?: string} = {}): PublicObject {
  // What the person typed, and the fit choice as fields: never the brief a client once appended to the request.
  const {typed, fit} = fitRequest(stored);
  // A note sent again before any result came back is shown once (`withNotesOnce`); the stored record keeps them all.
  const {instructions: _instructions, fit: _fit, ...rest} = withNotesOnce(stored);
  // Every question says its kind, also one saved before kinds were written.
  const kind = askKind(stored);
  // A printed project's question is closed (#638), also one stored open before that rule.
  const object: StmObject = closedByPrint({...rest, ...(typed ? {instructions: typed} : {}), ...(fit ? {fit} : {}), ...(rest.ask && kind ? {ask: {...rest.ask, kind}} : {})});
  // Carry this worker stop's retry decision to every client, without exposing its local recovery fields.
  // A later printer failure must not inherit Retry from an older worker stop.
  const canRetryCleanup = canRetryPass(object);
  const failure = currentFailureText(displayedStop(object.failure, canRetryCleanup ? lastDesignPass(object.passes) : undefined));
  // Never null: until a title is generated (or backfilled for an older project), the request's first words.
  // The companion's decision (copy, new design or published), so neither app re-derives it.
  // Local bookkeeping, like the passes' recovery fields below.
  const {colourPrinterKey: _colourPrinterKey, historicalFeed: _historicalFeed, failedPass: _failedPass, checkedSizes: _checkedSizes, partsChecked: _partsChecked, pageDesign: _pageDesign, captureDeclared, ...shown} = object;
  // Derive this for each response. Never persist the permission or expose a phone's identity or lease.
  const declared = captureDeclared && {
    source: captureDeclared.source, images: captureDeclared.images,
    ...(captureDeclared.run ? {run: captureDeclared.run} : {}),
    canStartIncomplete: caller === 'local' || !captureDeclared.deviceId || caller.deviceId === captureDeclared.deviceId,
  };
  const plates = keptFile(object) || severalPlates(object.current) ? projectPlates(object) : undefined;
  const designId = recordedDesign(object);
  if (shown.current) shown.current = {...withoutLonePlate(shown.current), ...(designId ? {designId} : {})};
  if (shown.versions) shown.versions = shown.versions.map(version => ({...version,
    result:{...withoutLonePlate(version.result),...(object.kind==='fit' && object.scan?{versionPlacement:true}:{})}}));
  if (plates && shown.current) {
    const parts = galleryParts(object, plates);
    if (parts !== shown.current.parts) shown.current = {...shown.current, parts};
  }
  if (shown.versions?.some(version => version.result.parts))
    shown.versions = shown.versions.map(version => version.result.parts
      ? {...version, result: {...version.result, parts: sealedParts(object, version, plates ?? [])}} : version);
  const check = printCheckId(object);
  return {...shown, ...(declared ? {captureDeclared: declared} : {}), ...(check ? {printCheckId: check} : {}), ...(plates ? {plates} : {}), kind: passKind(object), title: projectTitle(object), failure, canRetryCleanup, status: objectStatus({...object, ...(failure !== undefined ? {failure} : {})}, object.updatedAtMs),
    settings: projectSettingsView(object),
    // The sender's own id for a message is how a repeat is recognised here; no client reads it back.
    ...(object.messages ? {messages: object.messages.map(({clientId: _clientId, ...message}) => message)} : {}),
    passes: object.passes.map(saved => {
      const {dir: _dir, activity, sessionId: _session, sessionCwd: _sessionCwd, resumable: _resumable, checkpoints: _checkpoints, resume: _resume, ...pass} = saved;
      const words = passWords(pass);
      return {...pass, summary: currentFailureText(displayedStop(pass.summary, saved)), activityCount: activity?.length ?? 0, ...(words ? {words} : {})};
    })};
}

function sendFrame(response: ServerResponse, frame: CameraFrame, match?: string): void {
  const etag = `"${createHash('sha256').update(frame.bytes).digest('base64url')}"`;
  response.statusCode = match === etag ? 304 : 200;
  response.setHeader('etag', etag);
  if (frame.stream) response.setHeader('x-camera-stream', '1');
  response.setHeader('content-type', 'image/jpeg');
  response.setHeader('cache-control', 'private, no-store');
  response.setHeader('x-captured-at', frame.capturedAt);
  response.setHeader('x-content-type-options', 'nosniff');
  response.end(response.statusCode === 304 ? undefined : frame.bytes);
}

/** A bounded NDJSON stream; old clients continue receiving JPEG from the same path without stream=1. */
async function sendCameraStream(response: ServerResponse, authorize: () => Promise<void>, open: (signal: AbortSignal) => Promise<AsyncGenerator<CameraFrame>>): Promise<void> {
  const controller = new AbortController();
  const close = () => controller.abort();
  response.once('close', close);
  let frames: AsyncGenerator<CameraFrame> | undefined, heartbeat: ReturnType<typeof setInterval> | undefined;
  try {
    frames = await open(controller.signal);
    const first = await frames.next(); // Unsupported capability/errors still have an ordinary HTTP status.
    if (controller.signal.aborted) return;
    if (first.done) throw new CameraUnavailableError('unreachable');
    response.statusCode = 200;
    response.setHeader('content-type', 'application/x-ndjson');
    response.setHeader('x-camera-protocol', '1');
    response.setHeader('cache-control', 'private, no-store');
    response.setHeader('x-content-type-options', 'nosniff');
    response.flushHeaders();
    let checking = false;
    heartbeat = setInterval(() => {
      if (checking) return;
      checking = true;
      void authorize().then(() => { if (!controller.signal.aborted && !response.write('\n')) close(); }, close)
        .finally(() => { checking = false; });
    }, 15000);
    heartbeat.unref?.();
    const write = async (frame: CameraFrame) => {
      controller.signal.throwIfAborted();
      await authorize();
      const line = JSON.stringify({v: 1, seq: frame.seq ?? 0, capturedAt: frame.capturedAt, base64: frame.bytes.toString('base64')}) + '\n';
      if (Buffer.byteLength(line) > 65536) throw new Error('Camera frame exceeded stream line limit');
      if (!response.write(line)) await once(response, 'drain', {signal: controller.signal});
    };
    await write(first.value);
    for await (const frame of frames) await write(frame);
  } catch (error) {
    if (!controller.signal.aborted && !response.headersSent) throw error;
  } finally {
    clearInterval(heartbeat);
    controller.abort();
    await frames?.return(undefined).catch(() => undefined);
    response.off('close', close);
    if (response.headersSent && !response.writableEnded) response.end();
  }
}

const publicJsonCache = new WeakMap<StmObject, string>();

/** Phone-facing objects: start something, send its scan and photos, follow it, correct it, print it. */
export function createObjectRoutes(service: ObjectService, options: {printerSetup?: Pick<PrinterSetup, 'chooseMcp'>; scanThumbnail?: ScanThumbnail} = {}) {
  const previews = new ScanThumbnails(options.scanThumbnail);
  return {
    close: () => previews.close(),
    async handle(request: IncomingMessage, response: ServerResponse, authorize: (scope: RemoteScope) => Promise<void>, header: (name: string) => string | undefined): Promise<void> {
      const send = (res: ServerResponse, status: number, value: unknown) => sendJson(request, res, status, value);
      const url = new URL(request.url ?? '/', 'http://localhost');
      const match = PATH.exec(url.pathname);
      // Use the same identity as the authorized upload and start routes, including for list responses.
      const shown = (object: StmObject) => publicObject(service.named(object), {deviceId: header('x-scan-device')});
      const shownJson = (object: StmObject) => {
        const named = service.named(object);
        // Frozen snapshots without device-scoped captureDeclared serialize identically for every caller.
        if (Object.isFrozen(named) && !named.captureDeclared) {
          let cached = publicJsonCache.get(named);
          if (!cached) {
            cached = JSON.stringify(publicObject(named, {}));
            publicJsonCache.set(named, cached);
          }
          return cached;
        }
        return JSON.stringify(publicObject(named, {deviceId: header('x-scan-device')}));
      };
      try {
        if (url.pathname === '/v1/objects/printers') {
          if (request.method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(READ);
          return send(response, 200, service.printers());
        }
        if (url.pathname === '/v1/objects/plate') {
          if (request.method !== 'POST') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(WRITE); await authorize(PRINT);
          const input = await json<unknown>(request);
          const parsed = parameters['objects.makePlate'].safeParse(input);
          if (!parsed.success) throw new HttpFailure(400, 'invalid-request');
          return send(response, 201, {object: shown(await service.makePlate(parsed.data))});
        }
        if (url.pathname === '/v1/filaments/identify') {
          if (request.method !== 'POST') throw new HttpFailure(405,'method-not-allowed');
          await authorize(SETTINGS);
          const type = header('content-type')?.toLowerCase();
          if (!type || !spoolTypes.some(t => t === type) || ![undefined,'identity'].includes(header('content-encoding')))
            throw new HttpFailure(415,'unsupported-media-type');
          const destination = parameters['filaments.identify'].shape.destinationId.safeParse(url.searchParams.get('destinationId') ?? undefined);
          if (!destination.success) throw new HttpFailure(400,'invalid-request');
          const bytes = await body(request,MAX_SPOOL_PHOTO);
          return send(response,200,await service.identifyFilament({bytes,type},destination.data));
        }
        if (url.pathname === '/v1/filaments/presets') {
          if (request.method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(READ);
          const parsed = parameters['filaments.presets'].safeParse({
            ...(url.searchParams.get('destinationId') ? {destinationId: url.searchParams.get('destinationId')!} : {}),
            ...(url.searchParams.get('material') ? {material: url.searchParams.get('material')!} : {}),
            ...(url.searchParams.get('query') ? {query: url.searchParams.get('query')!} : {}),
          });
          if (!parsed.success) throw new HttpFailure(400, 'invalid-request');
          return send(response, 200, await service.filamentPresets(parsed.data));
        }
        if (url.pathname === '/v1/filaments/lab') {
          if (request.method !== 'POST') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(READ);
          const parsed = parameters['filaments.lab'].safeParse(await json<unknown>(request, MAX_REQUEST_BYTES));
          if (!parsed.success) throw new HttpFailure(400, 'invalid-request');
          if (parsed.data.action !== 'list') await authorize(SETTINGS);
          if (parsed.data.action === 'project') await authorize(WRITE);
          return send(response, 200, await service.materialLab(parsed.data));
        }
        if (url.pathname === '/v1/filaments/import') {
          if (request.method !== 'POST') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(SETTINGS);
          const parsed = parameters['filaments.import'].safeParse(await json<unknown>(request));
          if (!parsed.success) throw new HttpFailure(400, 'invalid-request');
          return send(response, 200, await service.importFilamentPresets(parsed.data));
        }
        if (url.pathname === '/v1/filaments') {
          if (request.method === 'GET') {
            await authorize(READ);
            return send(response, 200, {spools: await service.spareFilaments()});
          }
          if (request.method !== 'POST' && request.method !== 'PUT') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(SETTINGS);
          const parsed = parameters['filaments.save'].safeParse(await json<unknown>(request));
          if (!parsed.success) throw new HttpFailure(400, 'invalid-request');
          return send(response, 200, {spools: await service.spareFilaments({save: parsed.data})});
        }
        const filamentItem = FILAMENT_ITEM.exec(url.pathname);
        if (filamentItem) {
          if (request.method !== 'DELETE') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(SETTINGS);
          const parsed = parameters['filaments.remove'].safeParse({id: filamentItem[1]});
          if (!parsed.success) throw new HttpFailure(400, 'invalid-request');
          return send(response, 200, {spools: await service.spareFilaments({remove: parsed.data.id})});
        }
        const printerFilamentsMatch = PRINTER_FILAMENTS.exec(url.pathname);
        if (printerFilamentsMatch) {
          if (request.method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(PRINT);
          return send(response, 200, await service.printerFilaments(printerFilamentsMatch[1]!));
        }
        const printerSlotMatch = PRINTER_SLOT.exec(url.pathname);
        if (printerSlotMatch) {
          if (request.method !== 'POST') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(PRINT); await authorize(SETTINGS);
          const input = await json<unknown>(request);
          if (!input || typeof input !== 'object' || Array.isArray(input) || Object.hasOwn(input, 'destinationId')) throw new HttpFailure(400, 'invalid-request');
          const parsed = parameters['printers.setSlot'].safeParse({...input, destinationId: printerSlotMatch[1]!});
          if (!parsed.success) throw new HttpFailure(400, 'invalid-request');
          return send(response, 200, await service.setPrinterSlot(parsed.data));
        }
        const printerCamera = PRINTER_CAMERA.exec(url.pathname);
        if (printerCamera) {
          if (request.method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(PRINT);
          if (url.searchParams.get('stream') === '1') return await sendCameraStream(response, () => authorize(PRINT), signal => service.printerCameraStream(printerCamera[1]!, {size: url.searchParams.get('size') === 'full' ? 'full' : 'card', signal}));
          return sendFrame(response, await service.printerCamera(printerCamera[1]!, {size: url.searchParams.get('size') === 'full' ? 'full' : 'card'}), header('if-none-match'));
        }
        const printerChoice = PRINTER_CHOICE.exec(url.pathname);
        if (printerChoice) {
          // The same companion methods as the Mac's Settings -> Printers (`printers.route`, `printers.chooseMcp`).
          // Reading needs printing; changing also needs settings, so a print-only token can't rewrite an MCP's .env.
          const [, destinationId, kind] = printerChoice as unknown as [string, string, 'route' | 'mcp' | 'default'];
          if (kind === 'default' && request.method !== 'POST') throw new HttpFailure(405, 'method-not-allowed');
          if (kind === 'route' && request.method === 'GET') {
            await authorize(PRINT);
            return send(response, 200, {route: await service.printRoute(destinationId) ?? null});
          }
          if (request.method !== 'PUT' && request.method !== 'POST') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(PRINT); await authorize(SETTINGS);
          const input = await json<unknown>(request);
          if (!input || typeof input !== 'object' || Array.isArray(input) || Object.hasOwn(input, 'destinationId')) throw new HttpFailure(400, 'invalid-request');
          if (kind === 'default') {
            if (Object.keys(input).length) throw new HttpFailure(400, 'invalid-request');
            return send(response, 200, await service.setDefaultPrinter(destinationId));
          }
          if (kind === 'route') {
            const parsed = parameters['printers.route'].safeParse({...input, destinationId});
            if (!parsed.success || !parsed.data.route) throw new HttpFailure(400, 'invalid-request');
            const route = await service.printRoute(destinationId, parsed.data.route, {setup: parsed.data.setup});
            if (!route) throw new HttpFailure(409, 'not-supported', 'This printer’s MCP has no connection choice.');
            return send(response, 200, {route});
          }
          const parsed = parameters['printers.chooseMcp'].safeParse({...input, destinationId});
          if (!parsed.success) throw new HttpFailure(400, 'invalid-request');
          if (!options.printerSetup) throw new HttpFailure(503, 'unavailable', 'Counterpart on this Mac can’t change a printer’s MCP.');
          try {
            const selected = await options.printerSetup.chooseMcp(destinationId, parsed.data.backend);
            return send(response, 200, request.method === 'POST' ? {...selected, ...service.printers()} : selected);
          }
          catch (error) {
            if (!(error instanceof PrinterSetupError)) throw error;
            const status = error.code === 'not-found' ? 404 : error.code === 'invalid' ? 400 : error.code === 'conflict' ? 409 : 503;
            throw new HttpFailure(status, error.code === 'invalid' ? 'invalid-request' : error.code, error.message);
          }
        }
        if (url.pathname === '/v1/settings/cad') {
          // The code design engine's row, read fresh: GET /v1/settings only carries the last answer.
          if (request.method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(READ);
          return send(response, 200, {cad: await service.codeEngine()});
        }
        if (url.pathname === '/v1/settings/cad/setup') {
          // Settings → the code design engine's Set Up, or Take Out ({remove: true}): the printer MCP's cad_setup.
          if (request.method !== 'POST') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(SETTINGS);
          const parsed = parameters['cad.setup'].safeParse(await json<unknown>(request));
          if (!parsed.success) throw new HttpFailure(400, 'invalid-request');
          try { await service.setupCad(parsed.data.remove === true); }
          catch (error) { if (error instanceof CadSetupRefused) throw new HttpFailure(409, 'conflict', error.message); throw error; }
          return send(response, 200, {settings: await service.settings()});
        }
        if (url.pathname === '/v1/settings/ai/api-key') {
          if (request.method !== 'POST') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(SETTINGS);
          const input = await json<unknown>(request, 32 * 1024);
          const parsed = PhoneAIApiKeySchema.safeParse(input);
          if (!parsed.success) throw new HttpFailure(400, 'invalid-request');
          return send(response, 200, {settings: await service.setAIApiKey(parsed.data)});
        }
        if (url.pathname === '/v1/settings/ai/test' || url.pathname === '/v1/settings/fusion/setup') {
          if (request.method !== 'POST') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(SETTINGS);
          const input = await json<unknown>(request);
          const method = url.pathname.endsWith('/ai/test') ? 'modelAccess.check' : 'settings.get';
          const parsed = parameters[method].safeParse(input);
          if (!parsed.success) throw new HttpFailure(400, 'invalid-request');
          if ('revision' in parsed.data) service.testAI(parsed.data.revision);
          else await service.setupFusion();
          return send(response, 200, {settings: await service.settings()});
        }
        if (url.pathname === '/v1/settings') {
          if (request.method === 'GET') { await authorize(READ); return send(response, 200, {settings: await service.settings()}); }
          if (request.method !== 'PATCH') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(SETTINGS);
          const input = await json<Record<string, unknown>>(request);
          const patch = CompanionSettingsPatchSchema.safeParse(input);
          if (!patch.success) throw new HttpFailure(400, 'invalid-request');
          return send(response, 200, {settings: await service.updateSettings(patch.data)});
        }
        if (!match) throw new HttpFailure(404, 'not-found');
        const [, id, action] = match;
        const method = request.method ?? 'GET';
        if (action === 'settings' && id) {
          // Project Settings. This version takes Status; the other settings come later.
          if (method === 'GET') { await authorize(READ); return send(response, 200, {settings: projectSettingsView(await service.get(id))}); }
          if (method !== 'PATCH') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(WRITE);
          const input = await json<Record<string, unknown>>(request);
          const parsed = parameters['objects.settings.set'].safeParse({...input, id});
          if (!parsed.success || 'id' in input) throw new HttpFailure(400, 'invalid-request');
          const {id: _id, ...patch} = parsed.data;
          const updated = await service.setProjectSettings(id, patch);
          return send(response, 200, {settings: projectSettingsView(updated), object: shown(updated)});
        }
        if (!id) {
          if (method === 'GET') {
            await authorize(READ);
            const ifNoneMatch = header('if-none-match');
            const list = await service.list({incremental: !!ifNoneMatch});
            const payload = Buffer.from(`{"objects":[${list.map(shownJson).join(',')}]}`, 'utf8');
            const tag = bytesTag(payload);
            response.setHeader('etag', tag);
            if (!response.getHeader('cache-control')) response.setHeader('cache-control', 'no-store');
            if (tagMatches(ifNoneMatch, tag)) {
              addVaryAcceptEncoding(response);
              response.statusCode = 304;
              response.end();
              return;
            }
            return sendJsonBytes(request, response, 200, payload);
          }
          if (method === 'POST') {
            await authorize(WRITE);
            const input = await json<{instructions?: unknown; kind?: unknown; url?: unknown; starterId?: unknown; fit?: unknown; destinationId?: unknown}>(request);
            const {instructions, kind, url: link, starterId, destinationId} = input;
            const fit = input.fit === undefined ? undefined : FitSchema.safeParse(input.fit);
            if (fit && !fit.success) throw new HttpFailure(400, 'invalid-request');
            if (starterId !== undefined) {
              if (typeof starterId !== 'string' || Object.keys(input).length !== 1) throw new HttpFailure(400, 'invalid-request');
              return send(response, 201, {object: shown(await service.addStarter(starterId))});
            }
            if (instructions !== undefined && (typeof instructions !== 'string' || instructions.length > 8000)) throw new HttpFailure(400, 'invalid-request');
            if (kind !== undefined && kind !== 'fit' && kind !== 'copy' && kind !== 'published') throw new HttpFailure(400, 'invalid-request');
            if (link !== undefined && (typeof link !== 'string' || link.length > 2048)) throw new HttpFailure(400, 'invalid-request');
            if (destinationId !== undefined && (typeof destinationId !== 'string' || !destinationId.length || destinationId.length > 256)) throw new HttpFailure(400, 'invalid-request');
            return send(response, 201, {object: shown(await service.create(instructions, kind, link, fit?.data, destinationId))});
          }
          throw new HttpFailure(405, 'method-not-allowed');
        }
        if (!action) {
          if (method === 'PATCH') {
            await authorize(WRITE);
            const {instructions, kind, fit: sent} = await json<{instructions?: unknown; kind?: unknown; fit?: unknown}>(request);
            if (instructions !== undefined && (typeof instructions !== 'string' || instructions.length > 8000)) throw new HttpFailure(400, 'invalid-request');
            if (kind !== undefined && kind !== 'fit' && kind !== 'copy') throw new HttpFailure(400, 'invalid-request');
            // `fit: null` clears the choice (the draft became a copy).
            const fit = sent === undefined || sent === null ? undefined : FitSchema.safeParse(sent);
            if (fit && !fit.success) throw new HttpFailure(400, 'invalid-request');
            if (instructions === undefined && kind === undefined && sent === undefined) throw new HttpFailure(400, 'invalid-request');
            return send(response, 200, {object: shown(await service.updateDraft(id, {
              ...(instructions !== undefined ? {instructions} : {}), ...(kind !== undefined ? {kind} : {}),
              ...(sent === null ? {fit: null} : fit ? {fit: fit.data} : {})}))});
          }
          if (method === 'DELETE') {
            await authorize(WRITE);
            // The device id authorize() just checked: the event says which phone deleted it.
            await service.delete(id, header('x-scan-device'));
            return send(response, 200, {deleted: true});
          }
          if (method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(READ);
          const ifNoneMatch = header('if-none-match');
          const payload = Buffer.from(`{"object":${shownJson(await service.view(id))}}`, 'utf8');
          const tag = bytesTag(payload);
          response.setHeader('etag', tag);
          if (!response.getHeader('cache-control')) response.setHeader('cache-control', 'no-store');
          if (tagMatches(ifNoneMatch, tag)) {
            addVaryAcceptEncoding(response);
            response.statusCode = 304;
            response.end();
            return;
          }
          return sendJsonBytes(request, response, 200, payload);
        }
        if (action === 'plate-selection') {
          if (method !== 'POST') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(WRITE);
          const input = await json<Record<string, unknown>>(request);
          const parsed = parameters['objects.selectPlate'].safeParse({...input, id});
          if (!parsed.success || 'id' in input) throw new HttpFailure(400, 'invalid-request');
          return send(response, 200, {object: shown(await service.selectPlate(id, parsed.data.fileIndex, parsed.data.plateIndex))});
        }
        if (action === 'filaments') {
          if (method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(PRINT);
          return send(response, 200, await service.filamentMenu(id));
        }
        if (action === 'colour-mapping') {
          if (method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(PRINT);
          return send(response, 200, await service.colourMapping(id));
        }
        if (action.startsWith('passes/')) {
          if (method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(READ);
          const value = action.split('/')[1]!, index = Number(value);
          if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(index)) throw new HttpFailure(400, 'invalid-request');
          return send(response, 200, {activity: await service.passActivity(id, index)});
        }
        if (action.startsWith('original/')) {
          if (method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(READ);
          const index = Number(action.slice('original/'.length));
          const object = await service.snapshotForMedia(id) as StmObject & {files?: {original?: unknown[]}};
          const path = Number.isSafeInteger(index) ? object.files?.original?.[index] : undefined;
          if (typeof path !== 'string' || isAbsolute(path) || path.split('/').some(part => !part || part === '.' || part === '..')) throw new HttpFailure(404, 'not-found');
          const extension = path.split('.').at(-1)?.toLowerCase();
          const type = extension === 'stl' ? 'model/stl' : extension === '3mf' ? 'model/3mf' : extension === 'usdz' ? 'model/vnd.usdz+zip' : undefined;
          if (!type) throw new HttpFailure(404, 'not-found');
          await exportFile(request, response, service.dir(id), path, {'content-type': type, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff'}, header('if-none-match'));
          return;
        }
        if (action.startsWith('photos/') || action.startsWith('capture/') || action.startsWith('scan/')) {
          if (method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(READ);
          const kind = action.startsWith('photos/') ? 'photos' : action.startsWith('scan/') ? 'scan' : 'capture';
          let name: string;
          try { name = decodeURIComponent(action.slice(kind.length + 1)); }
          catch { throw new HttpFailure(404, 'not-found'); }
          if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/.test(name) || name.includes('..')) throw new HttpFailure(404, 'not-found');
          const extension = name.split('.').at(-1)?.toLowerCase();
          const type = extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg'
            : extension === 'png' ? 'image/png' : extension === 'heic' ? 'image/heic'
            : kind === 'scan' && extension === 'usdz' ? 'model/vnd.usdz+zip'
            : kind === 'scan' && extension === 'stl' ? 'model/stl'
            : kind === 'scan' && extension === '3mf' ? 'model/3mf' : undefined;
          const object = await service.snapshotForMedia(id);
          // A scan file is one the project lists (its scan, and the phone's own model kept beside a Mac rebuild).
          const scanAllowed = object.scanFiles?.some(file => file.name === name) || object.scan === name || name === 'phone-preview.usdz';
          if (!type || !(kind === 'scan' ? scanAllowed : object[kind]?.includes(name))) throw new HttpFailure(404, 'not-found');
          await exportFile(request, response, service.dir(id), `${kind}/${name}`, {'content-type': type, 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store'}, header('if-none-match'),
            kind === 'capture' && url.searchParams.get('size') === 'grid' ? previews : undefined);
          return;
        }
        if (action.startsWith('current/')) {
          if (method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(READ);
          const object = await service.snapshotForMedia(id);
          // #769: what a stage turns and AR is written from: the current model, and a multi-part design's merged mesh
          // beside its 3MF (current/model.stl). A designer's published 3MF has none. Nothing else under current/ is
          // served here (renders by name under renders/). model.stl stays the file that prints.
          const model = object.current?.model;
          // For a multi-part design only the merged mesh: its 3MF comes from model.stl, as the doc says (review of #770).
          const pose = object.current?.assembly;
          const allowed = [...(pose?.mesh === 'current/use.stl' ? [pose.mesh] : []),
            ...(pose?.scene === 'current/together.usdz' ? [pose.scene] : []),
            ...(!model?.startsWith('current/') ? [] : model.toLowerCase().endsWith('.3mf') ? (object.kind !== 'published' ? ['current/model.stl'] : []) : [model]),
            // #691: each part's own mesh, drawn in its colour (a designer's 3MF's too).
            ...(galleryParts(object, projectPlates(object)) ?? []).map(part => part.mesh)];
          if (!allowed.includes(action)) throw new HttpFailure(404, 'not-found');
          await exportFile(request, response, service.dir(id), action, {'content-type': action === 'current/together.usdz' ? 'model/vnd.usdz+zip' : action.toLowerCase().endsWith('.3mf') ? 'model/3mf' : 'model/stl', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff'}, header('if-none-match'));
          return;
        }
        if (action.startsWith('versions/')) {
          if (method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(READ);
          const object = await service.snapshotForMedia(id);
          // A sealed design's own files: its model (and the merged STL sealed beside a multi-part 3MF), renders and pictures.
          const allowed = object.versions?.flatMap(v => [v.result.model, `${v.result.model.split('/').slice(0, -1).join('/')}/model.stl`, ...v.result.renders, ...Object.values(v.pictures ?? {}),
            ...(v.result.assembly?.mesh === 'versions/' + v.id + '/use.stl' ? [v.result.assembly.mesh] : []),
            ...(v.result.assembly?.scene === 'versions/' + v.id + '/together.usdz' ? [v.result.assembly.scene] : []),
            ...(v.result.parts ?? []).map(part => part.mesh)]);
          if (!allowed?.includes(action)) throw new HttpFailure(404, 'not-found');
          await exportFile(request, response, service.dir(id), action, {'content-type': action.endsWith('/together.usdz') ? 'model/vnd.usdz+zip' : action.endsWith('.png') ? 'image/png' : action.endsWith('.3mf') ? 'model/3mf' : 'model/stl', 'cache-control': /\/(use\.stl|together\.usdz)$/.test(action)?'private, no-store':'private, max-age=86400', 'x-content-type-options': 'nosniff'}, header('if-none-match'));
          return;
        }
        if (action.startsWith('pictures/')) {
          if (method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(READ);
          const object = await service.snapshotForMedia(id);
          // Only the project's own current pictures, never another file under it.
          if (!Object.values(object.pictures ?? {}).includes(action)) throw new HttpFailure(404, 'not-found');
          await exportFile(request, response, service.dir(id), action, {'content-type': 'image/png', 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff'}, header('if-none-match'));
          return;
        }
        if (action.startsWith('asks/')) {
          if (method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(READ);
          const object = await service.snapshotForMedia(id);
          // The Ask's own picture only, never another file under the project.
          if (!object.ask?.photo || object.ask.photo !== action) throw new HttpFailure(404, 'not-found');
          // JPEG, except on a host without sips, where a PNG render is passed on as it is.
          await exportFile(request, response, service.dir(id), action, {'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff'}, header('if-none-match'), undefined, {sniffImageType: true});
          return;
        }
        if (action.startsWith('prints/')) {
          if (method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(READ);
          await service.snapshotForMedia(id);
          await exportFile(request, response, service.dir(id), action, {'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff'}, header('if-none-match'));
          return;
        }
        if (action === 'camera.jpg') {
          if (method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(PRINT);
          if (url.searchParams.get('stream') === '1') return await sendCameraStream(response, () => authorize(PRINT), signal => service.cameraStream(id, {size: url.searchParams.get('size') === 'full' ? 'full' : 'card', signal}));
          return sendFrame(response, await service.camera(id, {size: url.searchParams.get('size') === 'full' ? 'full' : 'card'}), header('if-none-match'));
        }
        if (action === 'estimate') {
          if (method !== 'POST') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(PRINT);
          const input = await json<unknown>(request, MAX_REQUEST_BYTES);
          const parsed = parameters['objects.estimate'].safeParse({...(input && typeof input === 'object' && !Array.isArray(input) ? input : {}), id});
          if (!parsed.success || (input && typeof input === 'object' && Object.hasOwn(input, 'id'))) throw new HttpFailure(400, 'invalid-request');
          const {id: _id, ...estimate} = parsed.data;
          const clientId = estimate.clientId ?? header('x-scan-device');
          return send(response, 200, await service.estimate(id, {...estimate, ...(clientId ? {clientId} : {})}));
        }
        if (action === 'estimate/cached') {
          if (method !== 'POST') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(PRINT);
          const input = await json<unknown>(request, MAX_REQUEST_BYTES);
          const parsed = parameters['objects.cachedEstimate'].safeParse({...(input && typeof input === 'object' && !Array.isArray(input) ? input : {}), id});
          if (!parsed.success || (input && typeof input === 'object' && Object.hasOwn(input, 'id'))) throw new HttpFailure(400, 'invalid-request');
          const {id: _id, ...estimate} = parsed.data;
          const clientId = estimate.clientId ?? header('x-scan-device');
          return send(response, 200, await service.cachedEstimate(id, {...estimate, ...(clientId ? {clientId} : {})}));
        }
        if (action.startsWith('print/')) {
          if (method !== 'POST') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(PRINT);
          await json<unknown>(request);
          return send(response, 200, {object: shown(await service.control(id, action.slice('print/'.length) as 'pause' | 'resume' | 'cancel'))});
        }
        if (action === 'reconstruction-preview.stl') {
          if (method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(READ);
          const reviewId = url.searchParams.get('reviewId') ?? '';
          if (!/^[0-9a-f-]{36}$/i.test(reviewId)) throw new HttpFailure(404, 'not-found');
          // Only the current review's own preview; the service refuses any other id.
          const relative = await service.reconstructionPreview(id, reviewId);
          await exportFile(request, response, service.dir(id), relative, {'content-type': 'model/stl', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff'}, header('if-none-match'));
          return;
        }
        if (action === 'model.stl' || action.startsWith('renders/')) {
          if (method !== 'GET') throw new HttpFailure(405, 'method-not-allowed');
          await authorize(READ);
          const object = await service.snapshotForMedia(id);
          const relative = action === 'model.stl' ? object.current?.model
            : [...(object.current?.renders ?? []), ...(object.files?.receipts?.flatMap(file => file.plates.flatMap(plate => plate.thumbnail ? [plate.thumbnail] : [])) ?? [])].find(render => basename(render) === decodeURIComponent(action.slice('renders/'.length)));
          if (!relative) throw new HttpFailure(404, 'not-found');
          await exportFile(request, response, service.dir(id), relative, {'content-type': action === 'model.stl' ? (relative?.endsWith('.3mf') ? 'model/3mf' : 'model/stl') : 'image/png'}, header('if-none-match'));
          return;
        }
        if (action === 'capture-manifest' && method === 'DELETE') {
          // A walk-around taken off before its touch-up starts: its list and its frames go (forgetCapture).
          await authorize(WRITE);
          return send(response, 200, {object: shown(await service.forgetCapture(id, await json<unknown>(request, 256 * 1024), header('x-scan-device')))});
        }
        if (method !== (action === 'scan' ? 'PUT' : 'POST')) throw new HttpFailure(405, 'method-not-allowed');
        await authorize(['print', 'printer', 'print-confirmation'].includes(action) ? PRINT : WRITE);
        const sender = header('x-scan-device');
        let object: StmObject;
        switch (action) {
          case 'scan': {
            const name = url.searchParams.get('name') ?? 'scan.usdz';
            if (!/^scan\.(usdz|stl|3mf)$/.test(name)) throw new HttpFailure(400, 'invalid-name');
            const preview = url.searchParams.get('preview') === 'true';
            object = await service.receive(id, async () => service.addScan(id, name, await body(request, MAX_SCAN), {preview}, sender));
            break;
          }
          case 'ask': {
            // A choice Ask's answer (PR 7): {askId, choices: [optionId]}.
            const input = await json<{askId?: unknown; choices?: unknown; text?: unknown}>(request);
            if (typeof input.askId !== 'string' || !/^[0-9a-f-]{36}$/.test(input.askId) || !Array.isArray(input.choices) || input.choices.length > 32
              || input.choices.some(choice => typeof choice !== 'string' || choice.length > 64)) throw new HttpFailure(400, 'invalid-request');
            if (input.text !== undefined && (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 2000 || input.choices.length))
              throw new HttpFailure(400, 'invalid-request');
            object = await service.answerAsk(id, input.askId, input.choices as string[], input.text);
            break;
          }
          case 'model': {
            // The designer's file, shared for a file Ask (3MF or STL, ≤ 64 MiB).
            const name = url.searchParams.get('name') ?? '';
            if (!/\.(3mf|stl)$/i.test(name) || name.length > 255 || /[\/\\\u0000-\u001f]/.test(name) || name === '.' || name === '..') throw new HttpFailure(400, 'invalid-name');
            object = await service.addModelFile(id, name, await body(request, MAX_SCAN));
            break;
          }
          case 'capture-manifest': {
            // A walk-around names its every image before sending any (source: object-capture).
            object = await service.declareCapture(id, await json<unknown>(request, 256 * 1024), sender);
            break;
          }
          case 'capture-camera': {
            // capture-camera v1 JSON, bound by the service to the exact saved photos.
            const input = await json<unknown>(request, 4 * 1024 * 1024);
            object = await service.addCaptureCamera(id, input, sender);
            break;
          }
          case 'reconstruction': {
            const input = await json<{reviewId?: unknown; answer?: unknown}>(request, 64 * 1024);
            if (!input || typeof input !== 'object' || Array.isArray(input)
                || Object.keys(input).some(key => !['reviewId', 'answer'].includes(key))) throw new HttpFailure(400, 'invalid-request');
            object = await service.answerReconstruction(id, input.reviewId, input.answer);
            break;
          }
          case 'capture-depth': {
            const name = url.searchParams.get('name') ?? '';
            if (!/^[0-9]{4}\.depth\.plist$/.test(name)) throw new HttpFailure(400, 'invalid-name');
            object = await service.receive(id, async () => service.addCaptureDepth(id, name, await body(request, MAX_DEPTH), sender));
            break;
          }
          case 'photos':
          case 'capture': {
            const messageIntent = url.searchParams.get('forMessage');
            if (action === 'photos' && messageIntent !== null && !['true', 'false'].includes(messageIntent)) throw new HttpFailure(400, 'invalid-for-message');
            const name = url.searchParams.get('name') ?? '';
            if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/.test(name) || name.includes('..')) throw new HttpFailure(400, 'invalid-name');
            if (action === 'capture') {
              object = await service.receive(id, async () => service.addCapturePhoto(id, name, await body(request, MAX_PHOTO), sender));
              break;
            }
            const receipt = await service.receive(id, async () => service.addPhotoReceipt(id, name, await body(request, MAX_PHOTO), messageIntent === 'true'));
            return send(response, 200, {object: shown(receipt.object), photoName: receipt.photoName});
          }
          case 'start': {
            const input = await json<unknown>(request, 128 * 1024);
            if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpFailure(400, 'invalid-request');
            const {captureManifest, allowIncompleteCapture, expectedCapture, reasoningEffort: rawEffort} = input as Record<string, unknown>;
            const effort = rawEffort === undefined ? undefined : ReasoningEffortSchema.safeParse(rawEffort);
            if (effort && !effort.success) throw new HttpFailure(400, 'invalid-request');
            if (allowIncompleteCapture === undefined || allowIncompleteCapture === false) {
              object = await service.start(id, captureManifest, sender, effort ? {reasoningEffort: effort.data} : {});
              break;
            }
            const options = parameters['objects.start'].safeParse({id, allowIncompleteCapture, expectedCapture, ...(effort ? {reasoningEffort: effort.data} : {})});
            if (!options.success || captureManifest !== undefined) throw new HttpFailure(400, 'invalid-request');
            // Only local control can act without the identity of the declaring phone.
            object = await service.start(id, undefined, sender ?? '', options.data);
            break;
          }
          case 'cancel-pass': {
            await json<unknown>(request);
            object = await service.cancelPass(id);
            break;
          }
          case 'printer': {
            const {destinationId} = await json<{destinationId?: unknown}>(request);
            if (typeof destinationId !== 'string' || !destinationId.length || destinationId.length > 256) throw new HttpFailure(400, 'invalid-request');
            object = await service.selectPrinter(id, destinationId);
            break;
          }
          case 'duplicate': { object = await service.duplicate(id); break; }
          // Make something else from this scan: a new project seeded with a copy of this one's scan (design §3.3).
          case 'make-from-scan': {
            const input = await json<Record<string, unknown>>(request);
            const parsed = parameters['objects.makeFromScan'].safeParse({...input, id});
            if (!parsed.success || 'id' in input || 'photos' in input) throw new HttpFailure(400, 'invalid-request');
            const {id: _source, ...made} = parsed.data;
            return send(response, 201, {object: shown(await service.makeFromScan(id, made))});
          }
          // Where the scanned object sits in a fit part made before passes said (docs/protocols/seats.md).
          case 'locate': {
            const value=await json<{versionId?:unknown;refresh?:unknown}>(request);
            if(value?.refresh!==undefined && typeof value.refresh!=='boolean')throw new HttpFailure(400,'invalid-request');
            const versionId=value?.versionId;
            if(versionId!==undefined&&(typeof versionId!=='string'||!/^[a-f0-9-]{8,64}$/i.test(versionId)))throw new HttpFailure(400,'invalid-request');
            object=await service.locate(id,versionId,value?.refresh);break;
          }
          case 'corrections': {
            const {note, photoNames, messageId, reasoningEffort: rawEffort} = await json<{note?: unknown; photoNames?: unknown; messageId?: unknown; reasoningEffort?: unknown}>(request);
            if (typeof note !== 'string' || !note.trim() || note.length > 4000) throw new HttpFailure(400, 'invalid-request');
            // The client's own id for this note, so the same note sent again is never recorded twice.
            if (messageId !== undefined && (typeof messageId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(messageId))) throw new HttpFailure(400, 'invalid-request');
            if (photoNames !== undefined && (!Array.isArray(photoNames) || photoNames.length > 100 || photoNames.some(name => typeof name !== 'string' || name.length > 128))) throw new HttpFailure(400, 'invalid-request');
            const effort = rawEffort === undefined ? undefined : ReasoningEffortSchema.safeParse(rawEffort);
            if (effort && !effort.success) throw new HttpFailure(400, 'invalid-request');
            object = await service.correct(id, note, [], photoNames as string[] | undefined, messageId as string | undefined, effort?.data);
            break;
          }
          case 'closeup': {
            const input = await json<{bestGuess?: unknown; text?: unknown; photoNames?: unknown; sizes?: unknown; measured?: unknown}>(request);
            if (input.text !== undefined && (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 2000)) throw new HttpFailure(400, 'invalid-request');
            // A sizes question's numbers: {id, mm} for the sizes it listed, and the ids the person typed or edited
            // (contracts `SizesAnswerSchema`; a client from before Nov 12 sends no `measured`).
            if (input.measured !== undefined && input.sizes === undefined) throw new HttpFailure(400, 'invalid-request');
            const sizes = input.sizes === undefined ? undefined : SizesAnswerSchema.safeParse({sizes: input.sizes, ...(input.measured !== undefined ? {measured: input.measured} : {})});
            if (sizes && !sizes.success) throw new HttpFailure(400, 'invalid-request');
            if (input.photoNames !== undefined && (!Array.isArray(input.photoNames) || input.photoNames.length > 100 || input.photoNames.some(name => typeof name !== 'string' || !name || name.length > 128))) throw new HttpFailure(400, 'invalid-request');
            object = await service.answerCloseup(id, {photoNames: input.photoNames as string[] | undefined, bestGuess: input.bestGuess === true, ...(typeof input.text === 'string' ? {text: input.text} : {}), ...(sizes ? sizes.data : {})});
            break;
          }
          case 'print': {
            const input = await json<unknown>(request, MAX_REQUEST_BYTES);
            if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpFailure(400, 'invalid-request');
            const parsed = parameters['objects.print'].safeParse({...(input as object), id});
            if (!parsed.success || Object.hasOwn(input, 'id')) throw new HttpFailure(400, 'invalid-request');
            const {id: _id, ...options} = parsed.data;
            object = await service.print(id, options);
            break;
          }
          case 'print-confirmation': {
            const input = await json<unknown>(request);
            if (!input || typeof input !== 'object' || Array.isArray(input)
                || Object.keys(input).some(key => !['confirmationId', 'answer'].includes(key))) throw new HttpFailure(400, 'invalid-request');
            const {confirmationId, answer} = input as {confirmationId?: unknown; answer?: unknown};
            if (typeof confirmationId !== 'string' || !/^[0-9a-f-]{36}$/i.test(confirmationId)) throw new HttpFailure(400, 'invalid-request');
            object = await service.answerPrintConfirmation(id, confirmationId, answer);
            break;
          }
          default: throw new HttpFailure(404, 'not-found');
        }
        return send(response, 200, {object: shown(object)});
      } catch (error) {
        // Every refusal is logged with its status and code. `sentence` marks a message written for the person, which
        // the apps show as it is.
        const refuse = (status: number, code: string, message: string, sentence = false) => {
          console.error(`http ${request.method} ${url.pathname} refused: ${status} ${code}: ${message}`);
          return send(response, status, {error: {code, message, ...(sentence ? {sentence: message} : {})}});
        };
        if (error instanceof PrinterSetupError) return refuse(error.code === 'conflict' ? 409 : error.code === 'invalid' ? 400 : error.code === 'not-found' ? 404 : 503, error.code === 'invalid' ? 'invalid-request' : error.code, error.message, true);
        if (error instanceof ControlFailure) return refuse(error.code === 'conflict' ? 409 : error.code === 'invalid-request' ? 400 : 503, error.code, error.message, error.code !== 'internal');
        if (error instanceof HttpFailure) return refuse(error.status, error.code, error.message);
        if (error instanceof ObjectNotFoundError) return refuse(404, 'not-found', 'Object not found');
        if (error instanceof InvalidAnswerError) return refuse(400, 'invalid-request', error.message, true);
        if (error instanceof InvalidStateError) return refuse(409, 'invalid-state', error.message, true);
        if (error instanceof InvalidCaptureManifestError) return refuse(400, 'invalid-request', error.message);
        if (error instanceof InvalidCaptureCameraError) return refuse(400, 'invalid-request', error.message);
        if (error instanceof CameraUnavailableError) return refuse(error.reason === 'unreachable' ? 503 : 404, error.reason === 'not-supported' ? 'not-supported' : error.reason === 'no-camera' ? 'not-found' : 'unavailable', error.message);
        if (error instanceof Error && error.message === 'Invalid file name') return refuse(400, 'invalid-name', error.message);
        throw error;
      }
    },
  };
}

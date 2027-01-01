import {printCheckId} from './print-check.js';
import {previewScope, previewSettings, previewSlot, readSelection, rememberSelection, stillAvailable, type PreviewSelection, type PreviewSettings} from './preview-selection.js';
import {bindPreview, MAX_SHOWN_RECIPES, previewIdentifiesPrinter} from './preview-printers.js';
import {starterModelId, starterProject as bundledStarter, type StarterProject} from '../starters/catalog.js';
import {acknowledgePlate, answersAnotherPlate, answersLastPrint, keptFile, lastPrintOf, plateChecked, progressOf, projectPlates, recordedDesign, retainedPlateProgress, selectedPlateIdentity, selectingPlate, selectionAfterPass} from './plates.js';
import {WorkerLifetime} from '../worker-group.js';
import {arrangePlate, checkPlateEdit, plateSource, type PlateItem} from './plate.js';
import {copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, utimes, writeFile} from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import {constants as fsConstants} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {basename, dirname, extname, isAbsolute, join, relative} from 'node:path';
import {advertisedSliceDiameter, type PrintAsk, DispatchedPrintError, PrinterMcpError, STATUS_ONLY_MESSAGE, inspectModelFile, type McpModelPlates, readModelFile, type ModelFileInfo, type ModelFilament, packageLabel, readPrintReport, readPrintRoute, routeArgs, setPrintRoute, timeoutsFor, type PrintRoute,
  type PrintProgress, type PendingElicitation, type PrinterHandoffConfig, type PrinterSelection, type PrinterSlicer, type PrintReport, type PrinterSession, type FilamentProposalInput, type FilamentPresetMatch} from '@scan-to-make/printer-handoff';
import type {PrintEstimate, PrintSettings, ProjectStatus, ProjectSettingsPatch} from '@scan-to-make/contracts/counterpart';
import type {ReasoningEffort} from '@scan-to-make/contracts/model-access';
import {PrintMonitorRunner, matchJob, milestonesFor, type EventDraft, type MonitorClock, type MonitorEnd, type MonitorTarget} from '../printing/monitor.js';
import {checkPrintFrame, claudeVisionJudge} from '../printing/camera-check.js';
import {CameraFrames, CameraUnavailableError, type CameraFrame, type CameraSize} from '../printing/camera.js';
import {PrinterUpdatingError, type PrintGate} from '../printing/print-gate.js';
import {defaultRunPublished, folderAccess, publishedLink, type PublishedModel, type PublishedPassInput, type PublishedResult} from '../published/published.js';
import {filamentProposalUnavailable, plateFilamentsUnavailable, ownSettingsUnavailable, previewUnavailable, sliceOverrides, settingsUnsupported} from '../printing/print-settings.js';
import type {RuntimeSettings} from '../runtime-settings.js';
import type {CompanionSettingsStore, SpareChange, SpareFilament} from '../settings.js';
import {
  assertLibraryCompatibleWithLoaded, checkLibraryProfiles, checkedLibrary, type CompatibleProfiles,
  buildSetAmsSlotArgs,
  defaultsFromPresets,
  FilamentPresetsResponseSchema,
  libraryFilamentFingerprint,
  libraryLabel,
  matchLibrarySpares,
  matchPresetForMaterial,
  spareDisplayName,
  spareStrandMm,
  toCustomFilamentSpec,
  type FilamentPreset,
} from './filament-library.js';
import type {CompanionSettingsPatch} from '@scan-to-make/contracts/counterpart';
import {PRINT_LOG, printEndFailure, printLogLine, printedOut, projectTitle, sizeText} from '../events/words.js';
import {PassTimings, STAGE_DEFAULT_SEC, passEstimate, stageWords, type PassKind, type PassStage, type StageId} from '../touchup/stages.js';
import type {DesignEngine, SavedEngine} from '../touchup/invocation.js';
import {readDesignChecks, verifyStoredDesignChecks} from './design-checks.js';
import {codeStanding, copyDesign, declaredMaterial, isCodeDesign, latestCodeCheckpoint, redeclared, rejudged, type CodeDesign, type DesignSource} from '../touchup/code-engine.js';

const hasDesignChecks = (object: StmObject) =>
  !!object.current?.designChecks || !!object.versions?.some(v => !!v.result?.designChecks);
type ViewSource = Pick<NonNullable<StmObject['current']>, 'assembly' | 'seats'>;
const installedPose = (a?: ViewSource['assembly']) => a?.frame === 'model' ? undefined : a?.sha256;

// Model-frame recovery may copy the print mesh to use.stl. That alone
// changes no placement. A different installed mesh or scan transform does,
// even for identical print bytes. Rebuilt posters and fit notes do not.
function viewIdentity(view?: ViewSource): string | undefined {
  const installed = installedPose(view?.assembly);
  const seats = view?.assembly ? view.assembly.seats : view?.seats;
  if (!installed && !seats?.length) return;
  return JSON.stringify([installed, seats?.map(({name, translationMm, rotationDeg, replacesScan, sizeReference:q}) =>
    [name, translationMm, rotationDeg, !!replacesScan, q && [q.label, q.scanMm, q.measuredMm]])]);
}

const CURRENT_ENTRIES = ['renders', 'model.stl', 'model.3mf', 'use.stl', 'together.usdz', 'design', 'design.f3d', 'parameters.json'] as const;

type SavedDesign = NonNullable<NonNullable<StmObject['current']>['design']>;
const absoluteDesign = (dir: string, design: CodeDesign): CodeDesign => ({script: join(dir, design.script), parameters: join(dir, design.parameters),
  ...(design.inputs ? {inputs: join(dir, design.inputs)} : {}), ...(design.step ? {step: join(dir, design.step)} : {}), ...(design.result ? {result: join(dir, design.result)} : {})});
const relativeDesign = (dir: string, design: CodeDesign): CodeDesign => ({script: relative(dir, design.script), parameters: relative(dir, design.parameters),
  ...(design.inputs ? {inputs: relative(dir, design.inputs)} : {}), ...(design.step ? {step: relative(dir, design.step)} : {}), ...(design.result ? {result: relative(dir, design.result)} : {})});
/** The saved design a change starts from, as absolute paths: a Fusion design's archive, or a code design's script. */
function designInput(dir: string, engine: SavedEngine | undefined, design: SavedDesign): {design?: DesignSource} {
  if (engine === 'fusion' && !isCodeDesign(design)) return {design: {f3d: join(dir, design.f3d), ...(design.parameters ? {parameters: join(dir, design.parameters)} : {})}};
  if (engine === 'code' && isCodeDesign(design)) return {design: absoluteDesign(dir, design)};
  return {};
}
import type {PrintHandoffServices} from '../print-handoff-http.js';
import {InvalidAnswerError, printQuestion, validateAnswer, type ConfirmationValue} from './confirmation.js';
import {EstimateSupersededError, InvalidStateError, SlicerRefusedError} from './errors.js';
import type {TouchupInput} from '../touchup/touchup.js';
import {adoptProcess, designedProcess, designProcessIdentity, processExplanation} from './design-process.js';
import {carriedSeats, referenceProblem, scanBoundsFromObj, seatsProblem, stlBounds, stlFileBounds, type Bounds, type Seat} from './seats.js';
import {convertScanMesh, createCaptureConverter} from '../capture-converter.js';
import {GalleryChanges, ProjectPictures, leadPicture, type DrawPicture} from './pictures.js';
import {NO_PRINTER, NO_SOFTWARE_FOR_DESIGN} from '../no-printer.js';
import {isValidStl, publicTouchupText, limitWords, type TouchupActivity, type TouchupResult} from '../touchup/runner.js';
import {TogetherViews} from './together.js';
import {ObjectNotFoundError, ObjectStore, restoreLocate, type LocateSnapshot, type ObjectPass, type StmObject} from './store.js';
import {fitRequest, workerRequest} from './fit.js';
import {inheritHistory} from './inherited.js';
import {colourFileChanged, designId, hash as fileSha256, printedAt, sameFilaments, sealVersion, type DesignVersion} from './versions.js';
import {answeredSizes, askKind, closedByPrint, takesScan, InvalidSizesError, mergeCheckedSizes, sizesMessage, sizesNote, withCheckedSizes} from './asks.js';
/** An answer to an open question: photos, words, Best Guess, and for a sizes question its numbers with `measured`,
 *  the ids the person typed or edited (contracts `SizesAnswerSchema`); any together. */
export type AskAnswer = {decision?: {id: string; option?: string}; bestGuess?: boolean; text?: string; photoNames?: string[]; sizes?: {id: string; mm: number}[]; measured?: string[]};
import {AskSchema, PrintQualitySchema, PrintStrengthSchema, type Fit} from '@scan-to-make/contracts/counterpart';
import {displayedStop, failedPass, lastDesignPass, passCheckpoint, passResume, stopHint, withPassEnded, type PassEnd} from './pass-end.js';
import {conflictingSpools, readFilamentProposal, type FilamentProposal, type ProposalTray, type SpoolDecision, type UnavailableTray} from './filament-proposal.js';
import {engineeringAnswer, loadedFeeds} from './engineering-answer.js';
import {runLab, toolingFor, designSpares, specimenProcess, type LabRequest} from './material-lab.js';
import {identifySpool, type SpoolPhoto} from './filament-identify.js';
import {defaultReconstructRunner, RECONSTRUCTION_FAILED, ReconstructionReviewNeeded, type Reconstruct, type ReconstructInputs, type ScanToStl} from './reconstruct.js';
import {captureCameraDigest, validateCaptureCamera} from './capture-camera.js';
import {clearReconstructionInputs, publicReview, reconstructionInputs, reconstructionPaths, saveReviewPreview, writeCaptureCamera, writeMeasurement, writeObjectRegion} from './reconstruction.js';
import {ReconstructionAnswerSchema, type ReconstructionAnswer} from '@scan-to-make/contracts/reconstruction';
import {isGeneratedName, printerIdentity, UNNAMED_PRINTER, type PrinterCatalog} from './printers.js';
import type {PrinterDirectory, PublicDestination} from '../printing/directory.js';

/** How early before its deadline the relay's own expiry may report an unanswered question as cancelled. */
const CONFIRMATION_EXPIRY_SLACK_MS = 1000;

/** The completion check's failure in a few plain words: a timeout says so, anything else keeps its first line. */
function completionCheckReason(message: string): string {
  if (/timed? ?out|ETIMEDOUT|SIGTERM/i.test(message)) return 'it took too long';
  const line = message.split('\n')[0]!.trim();
  return line.length > 160 ? `${line.slice(0, 157)}…` : line || 'no answer';
}

const STAGE_DEFAULTS = (kind: PassKind) => ({...STAGE_DEFAULT_SEC[kind]});
/** A design pass that made a model or worked until a limit: its working time is how long a design takes (#859). */
const designed = (result: TouchupResult) => result.status === 'done' || result.status === 'unchanged' || result.status === 'capped';

/** Copies an Ask's picture as JPEG: PNG through macOS's sips; where there is no sips, the bytes as they are. */
async function askPicture(source: string, target: string): Promise<void> {
  const bytes = await readFile(source);
  const png = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (png && await stat('/usr/bin/sips').then(() => true, () => false)) {
    await promisify(execFile)('/usr/bin/sips', ['-s', 'format', 'jpeg', source, '--out', target]);
    return;
  }
  await writeFile(target, bytes);
}

/** How many of an object's photos go to one touch-up pass. More only costs time. */
export const PHOTOS_PER_PASS = 24;
const BEST_GUESS_NOTE = "Make your best guess for the parts you couldn't see in the photos, and carry on.";
/**
 * The starts of a pass that take an open question's place, by the pass's trigger:
 * - `new`: the first pass, and Try Again (a retry runs the request again from the start);
 * - `changes`, `late-photos`: a change sent instead of an answer, with or without photos;
 * - `ask-answer`: the answer itself (which has already closed the question it answers).
 * Not `locate` ("See it together"): it works out where the scanned object sits, changes no result and asks nothing,
 * so an open question, a failure and Done are exactly as they were when it ends.
 */
const SUPERSEDES_A_QUESTION: ReadonlySet<NonNullable<StmObject['passes'][number]['trigger']>> = new Set(['new', 'changes', 'late-photos', 'ask-answer']);
const UNCERTAIN = 'The printer may have started this print. Check the printer before printing again.';

export {EstimateSupersededError, InvalidStateError, SlicerRefusedError} from './errors.js';
export {InvalidAnswerError} from './confirmation.js';

/**
 * How long one estimate's slice may take. Ten minutes, as long as any printer MCP tool call (printer-handoff's toolMs):
 * Bambu Studio's CLI reports no progress while it slices, so a progress-aware limit can't be honest, and a big plate
 * alone can take minutes. The Nov 6 Screws plate slices in 18 s alone; 150 s ran out only because four slices ran at once.
 */
export const ESTIMATE_TIMEOUT_MS = 600_000;

/** What a project's print status says while the printer MCP sends the file, from its upload progress in bytes. */
const SENDING = 'Sending to the printer…';
/** Least time between the silent refreshes that carry a new upload percentage to the clients. */
const UPLOAD_REFRESH_MS = 2000;
export function sendingWords(sent: number, total: number): string {
  return `${SENDING} ${Math.max(0, Math.min(100, Math.floor(sent * 100 / total)))}%`;
}

export class InvalidCaptureManifestError extends Error {
  constructor() { super('Invalid capture manifest'); this.name = 'InvalidCaptureManifestError'; }
}

/**
 * `source: 'object-capture'`: every image of an iPhone Object Capture session, byte for byte as Apple wrote them
 * (each HEIC carrying its camera, LiDAR depth and gravity; named NNNN.heic in capture order by the phone), rebuilt on
 * this Mac by Apple's PhotogrammetrySession on the images folder. The phone's own model, sent with them, is only a
 * preview until that rebuild replaces it.
 */
export type CaptureSource = 'object-capture';
interface StartOptions {
  allowIncompleteCapture?: boolean;
  expectedCapture?: {received: number; total: number; run?: string};
  reasoningEffort?: ReasoningEffort;
}
interface PassOptions {
  note?: string; messageId?: string; photos?: string[]; trigger?: NonNullable<StmObject['passes'][number]['trigger']>; locate?: boolean;
  locateTarget?: {versionId?:string;mesh:string;sha256:string;frame:'model'|'use';modelSha256:string;scanSha256:string};
  partialCapture?: NonNullable<StmObject['captureCompletion']>;
  reasoningEffort?: ReasoningEffort;
}
export interface CaptureManifest {version: 1; images: string[]; depthRequired: boolean; cameraMetadataRequired?: boolean; scaleQualificationRequired?: boolean; source?: CaptureSource}

export {InvalidCaptureCameraError} from './capture-camera.js';

/** While a reconstruction review is open, only the preview answer counts; older clients get this. */
export const RECONSTRUCTION_REVIEW_UPDATE = 'This question is about the rebuilt model itself. Update Counterpart, then open this project to review the model and answer it.';
const CAPTURE_CAMERA_PENDING = 'The capture is still missing its camera information. Resume sending it from the phone that recorded it.';

/** A file on this Mac that `objects.addFile` refuses: the sentence says why. */
export class InvalidFileError extends Error {
  constructor(message: string) { super(message); this.name = 'InvalidFileError'; }
}
const FILE_KINDS = {
  photos: {extensions: ['.jpg', '.jpeg', '.png', '.heic'], limit: 25 * 1024 * 1024, words: 'a JPEG, PNG or HEIC photo'},
  scan: {extensions: ['.stl', '.3mf', '.usdz'], limit: 64 * 1024 * 1024, words: 'an STL, 3MF or USDZ file'},
  /** A published model's own file, shared for a file Ask. */
  model: {extensions: ['.stl', '.3mf'], limit: 64 * 1024 * 1024, words: 'a 3MF or STL model'},
} as const;
/** The first bytes must agree with the extension. */
function looksLike(extension: string, head: Buffer): boolean {
  switch (extension) {
    case '.jpg': case '.jpeg': return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case '.png': return head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case '.heic': return head.subarray(4, 8).toString('latin1') === 'ftyp' && /^(heic|heix|hevc|hevx|mif1|msf1|heim|heis)$/.test(head.subarray(8, 12).toString('latin1'));
    case '.3mf': case '.usdz': return head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
    case '.stl': return head.length >= 84 || head.subarray(0, 5).toString('latin1').toLowerCase() === 'solid';
    default: return false;
  }
}
/** A plain, unique file name for a photo copied in from this Mac. */
function photoName(path: string, taken: string[]): string {
  const extension = extname(path).toLowerCase();
  let stem = basename(path, extname(path)).replace(/[^A-Za-z0-9._ -]/g, '-').replace(/^[^A-Za-z0-9]+/, '').replace(/\.\.+/g, '.').slice(0, 100) || 'photo';
  if (!/^[A-Za-z0-9]/.test(stem)) stem = 'photo';
  // macOS volumes are usually case-insensitive: Photo.jpg and photo.jpg are one file.
  const used = new Set(taken.map(item => item.toLowerCase()));
  let name = `${stem}${extension}`, n = 2;
  while (used.has(name.toLowerCase())) name = `${stem}-${n++}${extension}`;
  return name;
}
/** Making something from a scan whose phone hasn't finished sending it (its preview came, its photos are still to come). */
const SCAN_STILL_ARRIVING = 'This scan is still arriving from the phone that recorded it. Finish sending it from that phone, then make something from it.';
/** A start on a draft whose declared scan hasn't begun to arrive (#791): the scan is on the phone, not lost. */
export function scanStillOnPhone(photos: number): string {
  return `Your scan is still on the phone that took it (${photos} photo${photos === 1 ? '' : 's'}). Send it from that phone; its project there has Send to your Mac.`;
}
/** How long an answer waits on a declared scan after its last frame or depth file arrived (review of #831, F2). */
const CAPTURE_LEASE_MS = 10 * 60_000;
const CAPTURE_PENDING ='The capture is still missing camera or depth files, or its completed file list. Resume sending it from the phone that recorded it.';
/** The design's Linux gate: an iPhone's Object Capture scan is rebuilt only by a Mac (PhotogrammetrySession). */
export const SCANS_NEED_A_MAC = 'Scans from iPhone are rebuilt on a Mac. Pair this iPhone with a Mac to use Scan it.';
/** A scan sent without a request, on a computer that can't keep it as a model: it is never touched up without asking. */
export const KEEP_SCAN_UNAVAILABLE = "This computer can't keep a scan as it is. Describe what you'd like changed, and it will be touched up.";
/** The phone's preview kept because no full rebuild was possible (an older Mac, or a send without every photo). */
export const PREVIEW_ONLY = "This is your phone's quick preview: this scan reached your Mac without every photo, so it couldn't be rebuilt in full detail. Scan it again for the full rebuild.";

function parseCaptureManifest(value: unknown): CaptureManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InvalidCaptureManifestError();
  const manifest = value as Record<string, unknown>;
  const source = manifest.source === 'object-capture' ? 'object-capture' as const : undefined;
  if (manifest.version !== 1 || typeof manifest.depthRequired !== 'boolean' || !Array.isArray(manifest.images)
      || (manifest.source !== undefined && !source)
      || (manifest.cameraMetadataRequired !== undefined && typeof manifest.cameraMetadataRequired !== 'boolean')
      || (manifest.scaleQualificationRequired !== undefined && typeof manifest.scaleQualificationRequired !== 'boolean')
      // Exactly {version, images, depthRequired: false, source}: an Object Capture HEIC carries its own depth, and has
      // no sidecars, camera file or qualification step.
      || (source && (manifest.depthRequired || manifest.cameraMetadataRequired !== undefined || manifest.scaleQualificationRequired !== undefined))
      || manifest.images.length < 1 || manifest.images.length > 10000
      || manifest.images.some(name => typeof name !== 'string' || !/^[0-9]{4}\.(heic|jpe?g|png)$/.test(name))
      // Depth companions belong to the iPhone HEIC protocol only.
      || (manifest.depthRequired && manifest.images.some(name => typeof name !== 'string' || !name.endsWith('.heic')))
      || new Set(manifest.images).size !== manifest.images.length) throw new InvalidCaptureManifestError();
  return {version: 1, images: [...manifest.images].sort(), depthRequired: manifest.depthRequired,
    ...(manifest.cameraMetadataRequired !== undefined ? {cameraMetadataRequired: manifest.cameraMetadataRequired} : {}),
    ...(manifest.scaleQualificationRequired !== undefined ? {scaleQualificationRequired: manifest.scaleQualificationRequired} : {}),
    ...(source ? {source} : {})};
}

const RUN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A different scan is waiting for this project: another phone's, or a newer one from this phone. */
const NOT_THIS_SCAN = 'A different scan is waiting for this project, so this one was left as it is.';

// A late upload can have the same name as a frame in the replacement run.
// The route passes the device checked by authorize. Legacy declarations have no sender.
function requireCaptureSender(object: StmObject, sender?: string): void {
  if (object.captureDeclared?.deviceId && object.captureDeclared.deviceId !== sender) throw new InvalidStateError(NOT_THIS_SCAN);
}

/** The phone's run a walk-around manifest names (`run`, optional: phones before #819 send none). */
function captureRun(value: unknown): string | undefined {
  const run = (value as Record<string, unknown>).run;
  if (run === undefined) return undefined;
  if (typeof run !== 'string' || !RUN.test(run)) throw new InvalidCaptureManifestError();
  return run;
}

/** Which walk-around a forget means: `{run, images}`, the run and its list as the phone declared them. */
function forgetIdentity(value: unknown): {run: string; images: string[]} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InvalidCaptureManifestError();
  const {run, images} = value as Record<string, unknown>;
  if (typeof run !== 'string' || !RUN.test(run) || !Array.isArray(images) || images.length > 10000
      || images.some(name => typeof name !== 'string' || !/^[0-9]{4}\.(heic|jpe?g|png)$/.test(name))) throw new InvalidCaptureManifestError();
  return {run, images: [...images as string[]].sort()};
}

function captureDigest(object: StmObject, depthRequired: boolean, cameraMetadataRequired = false, scaleQualificationRequired = false, source?: CaptureSource): string {
  return createHash('sha256').update(JSON.stringify({version: 1, depthRequired,
    // Only present fields bind, so digests of older image-only captures are unchanged.
    ...(cameraMetadataRequired ? {cameraMetadataRequired: true} : {}),
    ...(scaleQualificationRequired ? {scaleQualificationRequired: true} : {}),
    ...(source ? {source} : {}),
    ...(object.captureCamera ? {camera: object.captureCamera.sha256} : {}),
    images: [...(object.capture ?? [])].sort(), depth: [...(object.captureDepth ?? [])].sort()})).digest('hex');
}

export interface ObjectServiceDeps {
  store: ObjectStore;
  runTouchup: (input: TouchupInput) => Promise<TouchupResult & {passDir: string}>;
  /** Bounding box in millimetres, from the user's printer MCP (get_stl_info). */
  stlInfo: (stlPath: string, handoff?: PrinterHandoffConfig) => Promise<[number, number, number] | undefined>;
  claudePath: string;
  modelAccess?: import('../model-access.js').ModelAccessService;
  /** Starters' designer files, kept once per computer by model id (default: beside the projects folder). */
  starterCache?: string;
  /** Where the person's browser saves downloads (default ~/Downloads). */
  downloads?: string;
  /** The starter catalog (default: the bundled catalog.json). */
  starter?: (id: string) => StarterProject | undefined;
  requireModelAccess?:boolean;
  /** The Mac's own printer profile; none on a computer with no printer yet (#827), where printing says to add one. */
  handoff?: PrinterHandoffConfig;
  /** The handoff profile as the companion runs it now: after an MCP update it carries that update's command. */
  runningHandoff?: () => PrinterHandoffConfig | undefined;
  printerCatalog?: PrinterCatalog;
  /** Live destination state and capabilities, from each destination's long-lived session. */
  printers?: PrinterDirectory;
  onChange?: (object: StmObject) => void;
  /** Rebuilds a handheld scan from its photos (`mac-reconstruct samples`). Defaults to the bundled tool. */
  reconstruct?: Reconstruct;
  /**
   * Turns a scan into the project's printable STL without a touch-up (`mac-reconstruct stl`). With it, a scan sent
   * without a request becomes the project's model and waits for the person; without it (no tool on this computer)
   * such a scan is touched up as before.
   */
  scanToStl?: ScanToStl;
  /**
   * Draws a project's pictures, the object alone on the stage (`mac-reconstruct picture` on a Mac). Without it the
   * clients show a project's render, or a neutral placeholder, and never a photo of the room.
   */
  drawPicture?: DrawPicture;
  /** The scan's box in the seat frame (docs/protocols/seats.md), for the seats' nonsense check; the capture converter by default. */
  scanBounds?: (scanPath: string) => Promise<Bounds | undefined>;
  /** This computer has Apple's PhotogrammetrySession and the bundled `mac-reconstruct` (a Mac). */
  objectCaptureRebuild?: boolean;
  print?: {
    services: PrintHandoffServices;
    /** Built once from each catalog entry's entire MCP config, never a host override. */
    destinations?: ReadonlyMap<string, PrintHandoffServices>;
  };
  /** Companion settings: which milestones the print monitor announces. */
  settings?: CompanionSettingsStore;
  runtimeSettings?: RuntimeSettings;
  /** Settings → the code design engine: the printer MCP's cad_status and Set Up. */
  cadSettings?: import('../cad-settings.js').CadSettings;
  /** Where print and pass events go (the event log). */
  events?: {emit(draft: EventDraft): Promise<void>};
  /** Prints and MCP updates on a printer exclude each other. */
  printGate?: PrintGate;
  /** The worker that gets a published model's file (tests swap it). */
  runPublished?: (input: PublishedPassInput) => Promise<PublishedResult>;
  /** The printers' cameras, through their sessions, with a shared 3 s cache. */
  camera?: CameraFrames;
  /** Tests only. */
  monitorClock?: MonitorClock;
  /** How long one estimate's slice may take (default ESTIMATE_TIMEOUT_MS); tests shorten it. */
  estimateTimeoutMs?: number;
  /** This Mac's real stage durations, for pass estimates. */
  passTimings?: PassTimings;
  /** A short title for a request ("Mic mount"), best effort; the worker names it otherwise. */
  titleFor?: (request: string, signal: AbortSignal) => Promise<string | undefined>;
  reportsCompletion?: (note: string) => Promise<'works' | 'changes' | 'unknown'>;
  /** The clock a declared scan's lease is read by (tests set it). */
  now?: () => number;
  /** How long a `1 -> 0` receiving drop waits before clearing `#receiving` and emitting an update (default 2000 ms). */
  receiveDebounceMs?: number;
}

/** What the print sheet sends with Print. */
export interface PrintOptions extends PrintSettings {expectedDestinationId?: string; expectedPlate?: string; checked?: boolean; printCheckId?: string; filament?: FilamentChoice;
  /** The print sheet's estimate (`sliceSha256`): Print sends exactly that sliced file, the one its preview showed. */
  sliceSha256?: string;
  /** Echoed from the displayed estimate, including for a single spool on a single plate. */
  designId?: string;
  /** A multi-part 3MF: the spool chosen for each of the model's filaments, in filament order. */
  filaments?: FilamentChoice[];
  /** The model version those choices were made against (`colourMapping`'s), so a redesign can't inherit them. */
  filamentsModelVersion?: string;
  /** Optional Filament Library spool ID to compile a real slicer profile for a single-spool / fixed-feed print. */
  libraryFilamentId?: string;
  /** Optional positional Filament Library spool IDs (null = keep default slot profile) for multi-part prints. */
  libraryFilamentIds?: (string | null)[];
}
/** One of a multi-part model's filaments with its suggested (or chosen) spool, for the print sheet. */
export interface ColourMappingFilament extends ModelFilament {
  /** The MCP's proposed tray's absolute slot; absent when nothing can print this colour. */
  slot?: number; distance?: number; materialMismatch?: boolean; guessed?: boolean;
  /** The MCP's verdict on its proposal (`same-colour`, `closest`, `no-colour`, `none`) and what the person should know, in its words. */
  verdict?: 'same-colour' | 'closest' | 'no-colour' | 'none'; note?: string;
}
export interface ColourMapping extends BlockedSpools {filaments: ColourMappingFilament[]; trays: FilamentChoice[]; modelVersion?: string; mixedFeeds?: boolean}
/**
 * Print's question for a design made in several colours before Counterpart kept each colour as its own part
 * (`#legacyColourDesign`): its model is the merged STL, so it would print in one colour.
 */
const LEGACY_COLOUR_ASK: PrintAsk = {
  message: 'This design was made in several colours before Counterpart kept each colour as its own part, so it would print in one colour. Make it again to keep its colours, or print it in one colour.',
  title: 'Colours',
  choices: [{value: 'one-colour', title: 'Print it in one colour'}, {value: 'remake', title: 'Make it again in colour'}],
  proceed: 'one-colour',
};
/** What "Make it again in colour" asks for, sent as the person's own message. */
const REMAKE_IN_COLOUR = 'Make this design again in the colours it was designed with, with each colour as its own part.';
const BAMBU_TO_STATUS: Record<string, string> = {idle: 'IDLE', preparing: 'PREPARE', printing: 'RUNNING', paused: 'PAUSE', finished: 'FINISH', failed: 'FAILED', cancelled: 'FAILED', offline: 'OFFLINE', busy: 'UNKNOWN'};

export type ObjectPrintAnswer = {action: 'accept'; content: Record<string, ConfirmationValue>} | {action: 'decline' | 'cancel'; content?: never};
/** A loaded spool. `label` ("A2", "External") and `name` ("Sunflower Yellow PLA Basic") are the printer MCP's words for it. */
export interface FilamentChoice extends CompatibleProfiles {slot: number; colour: string; opacity?: 'opaque' | 'translucent' | 'clear'; material: string; name: string; filamentId: string; destinationId: string; label?: string;
  /** The physical source. The printer's proposal says when different sources can feed the same print. */
  feed?: string; manualFeedNote?: string; suggested?: boolean; suggestion?: string}
/** A loaded spool the printer MCP won't print from now, and its `reason`. Shown beside the choices, never one of them. */
export type UnavailableFilament = UnavailableTray & {destinationId: string};
interface BlockedSpools {
  /** Restore the sheet once. Print still verifies the new request and the previewed bytes. */
  resume?: PreviewSettings;
  /** Absent when the installed MCP doesn't report blocked spools. */
  unavailable?: UnavailableFilament[];
  /** The MCP's refusal, only when no choice here can lift it: nothing can be sliced or printed until the printer changes. */
  problem?: string;
}
/** The print sheet's spools for a one-colour model. */
export interface FilamentMenu extends BlockedSpools {filaments: FilamentChoice[]; notice?: string}
/** A loaded tray; `profile` is absent when the MCP resolves no slicer profile for it (usable for a sliced file, not for slicing). */
type LiveFilament = FilamentChoice & {profile?: string; nozzle?: ProposalTray['nozzle']};
interface JobColour {
  selection?: PrinterSelection;
  slicer?: PrinterSlicer;
  multipart?: {processDiameter?: PrinterSelection['nozzleDiameterMm']; modelTrays: LiveFilament[]; identities: ReturnType<typeof expectedSpool>[]; loading?: {index:number; note:string}[]; spools?: PrintSpool[]; recheck: () => Promise<void>};
  single?: {decision: SpoolDecision; tray?: LiveFilament; spoolId?: number; useSlicerDefault?: true; loadRequired?: true; recheck: () => Promise<void>};
}
function singleRequest(preferredMaterial?: string, colour?: PrintSettings['colour'], designMaterial?: string): NonNullable<FilamentProposalInput['single']> {
  const explicit = !!(colour && ('material' in colour || 'external' in colour || 'amsSlot' in colour));
  return {
    ...(preferredMaterial ? {preferredMaterial} : {}),
    ...(colour && 'material' in colour ? {material:colour.material.trim()}
      : !explicit && designMaterial ? {material:designMaterial.trim()} : {}),
    ...(colour && 'external' in colour ? {feed:'external'} : {}),
    ...(colour && 'amsSlot' in colour ? {feed:'ams', slot:colour.amsSlot} : {}),
  };
}
function chosenIdentity({slot, colour, material, filamentId}: Pick<FilamentChoice,'slot'|'colour'|'material'|'filamentId'>, index = 1) {
  return {index, slot, colour, material, filamentId};
}

// A newly empty hotend can require manual loading even if the reel and profile stayed the same.
function expectedSpool(tray: FilamentChoice, index = 1) {
  return {...chosenIdentity(tray, index), manualFeed: !!tray.manualFeedNote};
}

// A file hash can be identical before and after loading. Only the sheet knows which instruction it displayed, so an
// instruction that has since gone is as much a change as a new one.
function checkLoading(tray: FilamentChoice | undefined, choice: FilamentChoice | undefined, previewed: boolean) {
  const note = tray?.manualFeedNote;
  if ((choice?.manualFeedNote || undefined) === note && (!note || choice?.slot === tray?.slot)) return;
  throw new InvalidStateError(previewed ? 'Filament loading changed since the preview. Reopen Print and check the spool.'
    : note ? 'This spool needs manual loading. Reopen Print to see how to load it.'
    : 'Filament loading changed. Reopen Print and check the spool.');
}
/**
 * The spool a print uses, as the printer MCP reported it when the print was sent: what the project's result is drawn
 * in afterwards. `index` is the model's 1-based filament for a multi-part model; absent for one spool.
 */
export interface PrintSpool {index?: number; colour: string; material?: string; name?: string}
const slicerColour = (hex: string) => hex.toUpperCase().replace(/^(#[0-9A-F]{6})FF$/, '$1');
const spool = (tray: FilamentChoice, index?: number): PrintSpool | undefined => {
  const colour = /^#?([0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?)$/.exec(tray.colour.trim());
  return colour ? {...(index !== undefined ? {index} : {}), colour: `#${colour[1]!.toUpperCase()}`, ...(tray.material ? {material: tray.material} : {}), ...(tray.name ? {name: tray.name} : {})} : undefined;
};
function placementMesh(result: NonNullable<StmObject['current']>,prefix:string): string {
  return result.assembly?.mesh ?? (result.installation?.inputSha256 ? prefix+'/model.stl' : result.model);
}
/** The project as a locate pass finds it (docs/protocols/seats.md): everything it would otherwise disturb. */
function locateSnapshot(o: StmObject): LocateSnapshot {
  return {state: o.state, ...(o.question ? {question: o.question} : {}), ...(o.failure !== undefined ? {failure: o.failure} : {}),
    ...(o.failedPass !== undefined ? {failedPass: o.failedPass} : {}), ...(o.pendingFollowup !== undefined ? {pendingFollowup: o.pendingFollowup} : {}),
    ...(o.pendingMessageId !== undefined ? {pendingMessageId: o.pendingMessageId} : {}), ...(o.completion ? {completion: o.completion} : {})};
}

/** The project given back as the locate pass started at `startedAtMs` found it; an older record without a snapshot keeps `state`. */
function restoreLocateFrom(o: StmObject, startedAtMs: number, state: StmObject['state']): StmObject {
  const before = o.passes.find(pass => pass.startedAtMs === startedAtMs)?.before;
  if (before) return restoreLocate(o, before);
  return {...o, state: o.state === 'touching-up' ? state : o.state};
}

/** A part made to fit a scanned object, with a model: the only kind whose model has places for that object. */
export const canLocate = (object: StmObject): boolean => passKind(object) === 'fit' && !!object.scan && !!object.current;

/** The scan's box in the seat frame: an STL scan as it is (millimetres, Z up); a capture through the capture converter. */
async function defaultScanBounds(path: string): Promise<Bounds | undefined> {
  if (/\.stl$/i.test(path)) return stlBounds(await readFile(path));
  if (!/\.(usdz|usdc|usda)$/i.test(path)) return undefined;
  const converter = createCaptureConverter({temporaryRoot: tmpdir(), timeoutMs: 120_000});
  // A rebuild over the converter's usual limit is read for its mesh alone, in the same frame (#852).
  const converted = await convertScanMesh(converter, path);
  const report = JSON.parse(converted.report.toString('utf8')) as {metersPerUnit?: unknown; upAxis?: unknown};
  if (typeof report.metersPerUnit !== 'number' || typeof report.upAxis !== 'string') return undefined;
  return scanBoundsFromObj(converted.derived.toString('utf8'), report.metersPerUnit, report.upAxis);
}

const spools = (list: (PrintSpool | undefined)[]): PrintSpool[] | undefined => list.length && list.every(Boolean) ? list as PrintSpool[] : undefined;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
/** The installed MCP lacks a capability this needs: the person is asked to update it, never given a fallback. */
class McpUpdateNeeded extends InvalidStateError {}
/** The MCP's answer contradicts itself about which spools it can use: never a fallback to its defaults either. */
class ConflictingSpoolsError extends InvalidStateError {}
/** One of the model's filaments as `counterpart_propose_filaments` takes it. */
const proposalFilament = (filament: ModelFilament) => ({index: filament.index, ...(filament.name ? {name: filament.name.slice(0, 256)} : {}),
  ...(filament.colour && /^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/.test(filament.colour) ? {colour: filament.colour} : {}), ...(filament.material ? {material: filament.material.slice(0, 64)} : {})});

function toolProgress(name: string): string {
  if (['Read', 'WebSearch', 'WebFetch'].includes(name)) return 'Checking the reference material.';
  return 'Working on your project.';
}

/** Evenly spread picks from first to last, so every side of the object stays represented. */
export function spreadPick<T>(items: T[], count: number): T[] {
  if (count <= 0 || items.length === 0) return [];
  if (items.length <= count) return [...items];
  if (count === 1) return [items[0]!];
  return Array.from({length: count}, (_, i) => items[Math.round(i * (items.length - 1) / (count - 1))]!);
}

/** What `#build` left as the scan: this Mac's rebuild (from `photos`, `inputs` for an Object Capture folder), or the phone's preview when the rebuild `failed`. */
interface Rebuilt { scan: string; photos?: number; inputs?: ReconstructInputs; failed?: string }

/** Below this many photos a walk-around rarely rebuilds whole (the phone's Done waits for 60, from two heights). */
export const ENOUGH_PHOTOS = 60;

/** A project made from another's scan while that scan's files are being copied in (design §3.3). */
export function bringingScan(title: string): string {
  return `Bringing over the scan from “${title}”.`;
}

/** A walk-around with too few photos that Apple couldn't rebuild, said plainly. */
export function tooFewPhotos(count: number): string {
  return `Your Mac couldn't build a model from ${count === 1 ? 'this 1 photo' : `these ${count} photos`}. That's too few: scan it again, all the way round it, low and then from above, until the phone says it's ready.`;
}

/** A pass's stages: the rebuild when there is one, the touch-up only when one was asked for, then saving. */
export function passPlan(build: boolean, touchup: boolean): StageId[] {
  return [...(build ? ['building' as const] : []), ...(touchup ? ['preparing' as const, 'working' as const] : []), 'saving'];
}

/** Said when Apple's rebuild failed and the phone's preview is the scan. The generic failure repeats it; anything more specific ("…needs macOS 27", "Reinstall Counterpart") is kept. */
export function previewKept(failed: string): string {
  const detail = failed === RECONSTRUCTION_FAILED ? '' : ` ${failed.replace(/\s+/g, ' ').trim()}`;
  return `Your Mac couldn't rebuild this from the photos, so this is your phone's quick preview.${detail} Scan it again to retry the full rebuild.`;
}

/** The model's summary when the scan is kept as it is: where it came from and where its size came from, in words. */
export function scanSummary(rebuilt?: Rebuilt, scanSource?: StmObject['scanSource'], supportRemoved = false): string {
  const next = 'Nothing has been touched up yet. Ask for changes to clean it up.';
  const support = supportRemoved ? ' The surface it stood on was removed.' : '';
  if (rebuilt?.failed !== undefined) return `${previewKept(rebuilt.failed)}${support} ${next}`;
  if (!rebuilt) return `${scanSource === 'phone-preview' ? PREVIEW_ONLY : 'This is the scan as it came.'}${support} ${next}`;
  const inputs = rebuilt.inputs, count = inputs?.images ?? rebuilt.photos ?? 0, unused = Math.min(inputs?.skipped ?? 0, count);
  const from = !count ? 'your photos' : unused ? `${count - unused} of your ${count} photos` : `all ${count} photo${count === 1 ? '' : 's'}`;
  const size = !inputs ? '' : inputs.depth === 0 ? " These photos carry no depth, so its size isn't measured; check it before printing."
    : inputs.depth === inputs.images ? ' Its size comes from the LiDAR depth in every photo.'
    : ` Its size comes from the LiDAR depth in ${inputs.depth} of them.`;
  const joined = inputs?.stitchingIncomplete ? " Apple couldn't join every photo together, so check every side." : '';
  const left = unused ? ` Apple couldn't place the other ${unused}, so more overlapping photos, including some from above, would help.` : '';
  const few = inputs && count > 0 && count < ENOUGH_PHOTOS && !unused ? ` ${count} photo${count === 1 ? ' is' : 's are'} few, so expect gaps; more photos, including some from above, help.` : '';
  return `Rebuilt on your Mac from ${from} at full detail.${left}${few}${size}${joined}${support} ${next}`;
}

/** The object lifecycle: inputs arrive, a capture is rebuilt, a touch-up runs when asked for, and the result is ready to print. */
/**
 * A copy whose source is a 3MF the person added (a designer's project): its path in the project, else undefined.
 * Such a copy edits that file in place, so every pass starts from it rather than from the merged mesh.
 */
export function designerFile(object: Pick<StmObject, 'scan'>, kind: PassKind, scanName = object.scan): string | undefined {
  return kind === 'copy' && scanName?.toLowerCase().endsWith('.3mf') ? join('scan', scanName) : undefined;
}

/** What a print sheet's slice was made with (`recipeKey`), and whether the MCP drew it. Print must match `recipe`. */
type SliceInputs = {selected?: PrinterSelection; sliced: PrinterSlicer; designNote?:string};
type ResolvedSliceRecipe = NonNullable<Awaited<ReturnType<NonNullable<PrintHandoffServices['runner']['resolveRecipe']>>>>;
interface ReadyPreview {destinationId: string; clientId: string; aborted: boolean; modelSha256?: string; slicingKey?: string}
interface ShownSliceShape {sliceRecipe?: ResolvedSliceRecipe; insertPlan?: PrintEstimate['insertPlan']; recipe: string; destinationId: string; previewed: boolean; previewSupported: boolean; plateIndex?: number}
type StoredSliceEstimate = PrintEstimate & {engineeringNote?: string};
export type CachedEstimateResult =
  | {status: 'hit'; estimate: PrintEstimate}
  | {status: 'running'; estimate: null}
  | {status: 'miss'; estimate: null};
interface StoredShownSlice {
  extension: string;
  shape: ShownSliceShape;
  slicerWarning?: string;
  backend?: PrinterHandoffConfig['backend'];
  serverVersion?: string | null;
  plateIndex?: number;
  estimate?: StoredSliceEstimate;
}
/** The MCP takes previews but drew nothing for this file. */
const NOTHING_TO_PREVIEW = "Counterpart couldn't draw what this file would print, so it won't send it. Nothing was sent to the printer.";

/**
 * One string for a print's model, destination, selection and slicer arguments: equal only when the slice would be. A
 * design's names the design too: another one can be the same bytes, and a sheet opened on one never prints the other.
 */
function recipeKey(destinationId: string, recipe: {selected?: PrinterSelection; sliced: PrinterSlicer; single?: Pick<NonNullable<JobColour['single']>,'tray'|'spoolId'|'useSlicerDefault'>; multipart?: JobColour['multipart']}, model: string, design?: string, configuredSlicer?: PrinterSlicer): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]))
    : value;
  return createHash('sha256').update(JSON.stringify(canonical({model, design, destinationId, selection: recipe.selected ?? null, slicer: recipe.sliced,
    ...(configuredSlicer && Object.keys(configuredSlicer).length ? {configuredSlicer} : {}),
    ...(recipe.single?.tray ? {spool:expectedSpool(recipe.single.tray)} : {}),
    loading:recipe.single?.tray?.manualFeedNote ?? recipe.multipart?.loading,
    spools:recipe.multipart?.identities, spoolId:recipe.single?.spoolId, useSlicerDefault:recipe.single?.useSlicerDefault}))).digest('hex');
}

function sameMaterialFamily(a?: string, b?: string): boolean {
  const fam = (value?: string) => (value ?? '').trim().toUpperCase().split(/[\s\-_/]+/)[0] ?? '';
  const fa = fam(a), fb = fam(b);
  return !!fa && fa === fb;
}

/** Only a deliberate preference can select a feed. A remembered slot is display history. */
function defaultsForJob(object: StmObject): PrintSettings | undefined {
  const settings = object.preferences?.printDefaults;
  if (!object.historicalFeed || !settings?.colour) return settings;
  const {colour: _colour, ...rest} = settings;
  return rest;
}

function fromHistory(object: StmObject, colour: PrintSettings['colour']): true | undefined {
  if (object.preferences?.printDefaults && !object.historicalFeed) return undefined;
  const feed = colour ? 'amsSlot' in colour || 'external' in colour : object.print?.spoolDecision?.chosen;
  return feed ? true : undefined;
}

/**
 * The request as Print applies it: saved defaults fill gaps; a 3MF owns its colours; saved pauses never apply; a
 * file that prints with its own settings (a designer's 3MF) gets no quality or strength the request didn't name.
 */
function printOptions(object: StmObject, options: PrintOptions, ownSettings: boolean): PrintOptions {
  const {pauseBeforeLayers: _savedPauses, ...defaults} = {...defaultsForJob(object)};
  if (options.filament && options.colour) throw new InvalidStateError('Choose one colour.');
  if (isMultipart(object) || options.filament) delete defaults.colour;
  if (ownSettings) { delete defaults.quality; delete defaults.strength; }
  return {...defaults, ...options};
}

/** The same project on another printer: whether its file prints with its own settings is asked again there. */
function forgetOwnSettings(object: StmObject): Pick<StmObject, 'current'> {
  return object.current ? {current: {...object.current, ownSettings: undefined, ownSettingsFor: undefined}} : {};
}

/** A 3MF model owns its parts and their filaments: a published file, or a design in several colours. */
function isMultipart(object: Pick<StmObject, 'current'>): boolean {
  return object.current?.model.toLowerCase().endsWith('.3mf') === true;
}

// A pass declares the whole design. A name can identify a filament only when it is unique
// on both sides, even if the other part with that name is on a different plate.
type FilamentLabel = {name?: string; index?: number};
function declaredFilaments<T extends {name?: string}>(declared: T[], file: FilamentLabel[], slots: number, parts?: FilamentLabel[]) {
  const used = [...new Set(file.flatMap(({index}) => index ? [index] : []))].sort((a, b) => a - b);
  const count = Math.max(slots, used.at(-1) ?? 0);
  // The pass declares colours in project filament order. Two plates can call the
  // same filament by different part names, and a wall can use another part's spool.
  if (declared.length === count)
    return {count, byIndex: true, lookup: (_name?: string, index?: number) => index ? declared[index - 1] : undefined};
  // Some designs omit unused slots. An unnumbered mesh could occupy a gap.
  if (declared.length === used.length && file.every(part => part.index)) {
    const inUse = new Map(used.map((index, i) => [index, declared[i]]));
    return {count, byIndex: true, lookup: (_name?: string, index?: number) => index ? inUse.get(index) : undefined};
  }
  const key = (value?: string) => value?.trim().toLowerCase();
  const unique = <U extends {name?: string}>(names: U[]) => {
    const once = new Map<string, U | undefined>();
    for (const entry of names) {
      const name = key(entry.name);
      if (name) once.set(name, once.has(name) ? undefined : entry);
    }
    return once;
  };
  // Several parts can share one filament, and a single part can have different
  // base and wall filaments. The file names each filament after the first part that
  // uses it, which changes with the order of the copies. With a part list, only that
  // list says which filament a part is on. An empty one matches no name.
  const named = unique(parts ?? file);
  const byFilament = new Map<number, T | undefined>(), unnumbered = new Map<string, T>();
  for (const [name, entry] of unique(declared)) {
    const part = named.get(name);
    if (!entry || !part) continue;
    if (part.index) {
      if (used.includes(part.index)) byFilament.set(part.index, byFilament.has(part.index) ? undefined : entry);
    }
    else unnumbered.set(name, entry);
  }
  return {count, byIndex: false, lookup: (name?: string, index?: number) => index ? byFilament.get(index) : unnumbered.get(key(name) ?? '')};
}
/**
 * What a pass declared for each filament of its design, over all the plates the MCP lists. The print sheet and the part
 * pictures both read it here: a filament that prints only walls or supports is on the plates' lists and on no part's.
 */
function designFilaments<T extends {name?: string}>(declared: T[], {plates, projectFilaments}: McpModelPlates) {
  // A missing, invalid or truncated list on any plate means only filament order is reliable.
  const parts = plates.every(plate => plate.parts?.length)
    ? plates.flatMap(plate => plate.parts!.map(({name, filament}) => ({name, index: filament}))) : [];
  return declaredFilaments(declared, plates.flatMap(plate => plate.filaments ?? []), projectFilaments?.length ?? 0, parts);
}
/** #874 P2-3: a part mesh the printer MCP writes is read only up to these sizes (all of a design's parts or none). */
const MiB = 1024 * 1024, PART_MESH_LIMIT = 64 * MiB, PART_MESHES_LIMIT = 256 * MiB;
type ModelParts = NonNullable<NonNullable<StmObject['current']>['parts']>;
type DeclaredFilaments = NonNullable<StmObject['current']>['filaments'];
/** The design on the page (`pageDesign`), with its kept copy once it has one. */
interface PageDesign {id: string; version?: DesignVersion}
/** A design's parts, made and checked, in a folder beside `current/parts` until they land. */
interface BuiltParts {folder: string; sha256: string; parts: ModelParts; bytes: number;
  /** The same parts in the colours another design of these bytes was declared in. Undefined when its plates couldn't be read. */
  declaredIn(declared: DeclaredFilaments): ModelParts | undefined}
/** A design sealed before its 3MF, with this SHA-256, was meshed. */
const awaitsParts = (version: NonNullable<StmObject['versions']>[number], sha256: string) => version.modelSha256 === sha256 && !version.result.parts;
/** What a part-mesh job learned about a model (the project's `partsChecked`, without the path). */
type PartsCheck = Omit<NonNullable<StmObject['partsChecked']>, 'model'>;
/** A part-mesh job that failed on what the MCP gave it: the model was still checked. */
class PartsFailure extends Error {
  constructor(cause: unknown, readonly check: PartsCheck) { super(cause instanceof Error ? cause.message : String(cause)); }
}

/** #858: a 3MF a design pass made here (`current/model.3mf`) carries its whole mesh; a designer's file keeps the import limits. */
function madeByPass(object: Pick<StmObject, 'current' | 'files'>): boolean {
  return isMultipart(object) && !object.files?.receipts?.some(file => file.path === object.current!.model);
}

/** What a designer's 3MF kept as it came says next (#641). */
const DESIGNER_AS_IS = 'The designer’s file as they made it, with its plates and print settings. It’s ready to print. To change something, say what.';

/**
 * #641: a copy whose scan is a designer's 3MF and that has no words prints as the designer made it, with no pass.
 * Photos alone ask for no change. Words with it (or later) run the designer-copy pass.
 */
function designerAsIs(object: StmObject): boolean {
  return passKind(object) === 'copy' && !object.current && !!object.scan?.toLowerCase().endsWith('.3mf')
    && !object.instructions?.trim() && !object.capture?.length;
}

/**
 * The project kind describes its source, independent of the selected design engine. Set at creation, otherwise a project
 * with a scan (LiDAR or a handheld capture) is a copy, even with a request ("Copy this. Close up the bottom."),
 * since the phone sends only the request; a request with photos alone is a new design.
 */
export function passKind(object: Pick<StmObject, 'kind' | 'scan' | 'capture' | 'instructions' | 'current'>): PassKind {
  // A copy needs something to copy: one that never received a scan or capture is its request, a new design.
  // Its model, if any, came from passes run on the request alone (the Nov 2 guitar pick); a duplicate keeps its source's scan.
  if (object.kind === 'copy' && !object.scan && !object.capture?.length && object.instructions?.trim()) return 'fit';
  if (object.kind) return object.kind;
  // A link to a published model's page prints the designer's file; it is never designed.
  if (publishedLink(object.instructions)) return 'published';
  if (object.scan || object.capture?.length) return 'copy';
  return object.instructions?.trim() ? 'fit' : 'copy';
}

/** The Status Project Settings shows, from the project's state and what the person set. */
export function projectStatus(object: Pick<StmObject, 'state' | 'outcome'>): ProjectStatus {
  // `archived` is a separate flag now: the status underneath is what shows (KAN-217).
  // A known-good part stays known-good, through a reprint too.
  if (object.state === 'confirmed' || object.outcome === 'works') return 'works';
  if (object.outcome === 'needs-changes') return 'needs-changes';
  if (object.state === 'printed' || object.state === 'sent') return 'printed';
  return 'not-printed';
}

/** Anything sent into the project yet: a scan, photos, or a handheld capture. */
export function hasFiles(object: Pick<StmObject, 'scan' | 'photos' | 'capture' | 'captureDepth'>): boolean {
  return !!object.scan || object.photos.length > 0 || (object.capture?.length ?? 0) > 0 || (object.captureDepth?.length ?? 0) > 0;
}

const RESUMED_ELSEWHERE = 'Resumed outside Counterpart (on the printer or another app).';
/** Counterpart sent the Resume that ended the latest pause ("Resume sent." after the last "The printer paused it."). */
function resumedHere(events: readonly {message: string}[]): boolean {
  for (let index = events.length - 1; index >= 0; index--) {
    if (events[index]!.message === 'Resume sent.') return true;
    if (events[index]!.message === PRINT_LOG['print.paused']) return false;
  }
  return false;
}

/** The one sentence for a companion that macOS won't let read ~/Downloads (also how a waiting project is recognised). */
function downloadsDeniedQuestion(starter: boolean): string {
  return `Counterpart can’t open your Downloads folder, so it can’t use the designer’s files there. Turn on Downloads Folder for Counterpart in System Settings → Privacy & Security → Files & Folders, or drop the ${starter ? '3MF' : 'file'} here.`;
}
/** A starter's file Ask: the print profile's 3MF, by the site's own button (its raw model has lost the plates). */
function starterFileQuestion(starter: StarterProject): string {
  return `On ${starter.site}, open ${starter.title.toLowerCase()}, choose the designer’s print profile and press Download 3MF, then add that 3MF here. Not the raw model files (STL or a zip): they don’t have the designer’s plates.`;
}
function starterRawModel(starter: StarterProject): string {
  return `That’s the raw model from ${starter.site}, without the designer’s plates. On the model’s page, choose the designer’s print profile and press Download 3MF, then add that 3MF.`;
}

export class ObjectService {
  readonly #deps: ObjectServiceDeps;
  readonly #running = new Map<string, Promise<StmObject>>();
  readonly #controlling = new Set<string>();
  readonly #controllers = new Map<string, AbortController>();
  /** Active design/published/locate passes (distinct from print dispatches, which cancelPass/delete must never abort). */
  readonly #passIds = new Set<string>();
  readonly #cancelledPasses = new Set<string>();
  readonly #deleting = new Set<string>();
  readonly #confirmations = new Map<string, {pending: PendingElicitation; printing: NonNullable<ObjectServiceDeps['print']>; timer: ReturnType<typeof setTimeout>}>();
  readonly #cancelledPrints = new Set<string>();
  /** Projects whose print the person stopped to make the design again in colour: that pass starts once the print ends. */
  readonly #remakes = new Set<string>();
  /** list_3mf_plates answers by printer, MCP and model bytes: the print sheet and Print read the same file often. */
  readonly #listedPlates = new Map<string, McpModelPlates>();
  readonly #listingPlates = new Map<string, Promise<McpModelPlates>>();
  /** Per-print spool rechecks, run again when the printer's confirmation is accepted (it can wait minutes). */
  readonly #dispatchRechecks = new Map<string, () => Promise<void>>();
  /** Why a recheck declined a print, kept so the settled project still explains itself. */
  readonly #recheckFailures = new Map<string, string>();
  readonly #monitors = new Map<string, {
    id: string;
    runner: PrintMonitorRunner;
    controller: AbortController;
    done: Promise<void>;
    latest?: {monitor: import('@scan-to-make/contracts/counterpart').PrintMonitor; live?: import('@scan-to-make/contracts/counterpart').PrintLive};
    dirty: boolean;
    persistedPhase?: string;
    persistedColour?: string;
  }>();
  readonly #expiredConfirmations = new Set<string>();
  /** One action at a time per object, so a double tap can't start the same work twice. */
  readonly #gates = new Map<string, Promise<unknown>>();
  /** In-flight `#bringScan` copy promises per seeded project so concurrent HTTP `addPhoto` calls wait before inspecting/writing `photos/`. */
  readonly #bringing = new Map<string, Promise<unknown>>();
  /** Per-project serializer for photo filename lookup and reservation (never held across `store.addFile` I/O). */
  readonly #photoAllocGates = new Map<string, Promise<unknown>>();
  /** In-flight photo filenames reserved per project until `store.update` commits (or fails). */
  readonly #reservedPhotoNames = new Map<string, Set<string>>();
  #closed = false;
  constructor(deps: ObjectServiceDeps) {
    this.#deps = deps;
    const pictures = (sealed: boolean) => new ProjectPictures(deps.drawPicture, id => deps.store.snapshot(id),
      async (id, names, states, matches, versionId) => {
        const superseded = new Error('Picture inputs changed');
        const updated = await deps.store.update(id, o => {
          if (this.#closed || !matches(o)) throw superseded;
          if (versionId) return {...o, versions:o.versions?.map(v => v.id !== versionId ? v :
            {...v, pictures:names, picture:names.part, pictureStates:states})};
          const {pictureStates: _old, ...rest} = o;
          return {...rest, pictures:names, picture:leadPicture(names,o), ...(Object.keys(states).length ? {pictureStates:states} : {})};
        }, {keepUpdatedAt:true}).catch(error => {
          if (error !== superseded) throw error;
          return undefined;
        });
        if (!updated) return false;
        deps.onChange?.(updated);
        await this.#emit({id: randomUUID(), type:'project.updated', projectId:id, data:{keys:[versionId ? 'versions' : 'picture']}});
        return true;
      }, sealed);
    this.#pictures = pictures(false);
    this.#versionPictures = pictures(true);
    this.#together = new TogetherViews({
      page: async object=>recordedDesign(await this.#withPage(object)),
      store: deps.store,gate:(id,work)=>this.#gate(id,work),
      bounds: path=>this.#scanBounds(path),
      provider: object=>{
        const destination=this.#destinationId(object);
        return (destination?this.#deps.print?.destinations?.get(destination):undefined)?.runner??this.#deps.print?.services.runner;
      },
      layoutReader: object=>{
        const destination=this.#destinationId(object);
        const runner=(destination?this.#deps.print?.destinations?.get(destination):undefined)?.runner??this.#deps.print?.services.runner;
        return runner?.componentDisplay?.bind(runner);
      },
      scanReader: object=>{
        const destination=this.#destinationId(object);
        const runner=(destination?this.#deps.print?.destinations?.get(destination):undefined)?.runner??this.#deps.print?.services.runner;
        return runner?.captureSupport?.bind(runner);
      },
      reader: object=>{
        const destination=this.#destinationId(object);
        const runner=(destination?this.#deps.print?.destinations?.get(destination):undefined)?.runner??this.#deps.print?.services.runner;
        return runner?.assemblyDisplay?.bind(runner);
      },
      changed: object=>{
        this.#changed(object,false);
        void this.#emit({id:randomUUID(),type:'project.updated',projectId:object.id,data:{keys:['current','versions','scan','scanFiles']}});
      },
    });
  }
  #galleryChanges?: GalleryChanges;
  readonly #pictures: ProjectPictures;
  readonly #versionPictures: ProjectPictures;
  readonly #together: TogetherViews;
  async togetherReady(): Promise<void> { await this.#together.idle(); await this.picturesDrawn(); }
  async picturesDrawn(): Promise<void> {
    await Promise.all([this.#pictures.idle(), this.#versionPictures.idle()]);
  }

  #gate<T>(id: string, action: () => Promise<T>): Promise<T> {
    const next = (this.#gates.get(id) ?? Promise.resolve()).catch(() => undefined).then(() => {
      if (this.#closed) throw new InvalidStateError('Counterpart is shutting down on this Mac.');
      return action();
    });
    this.#gates.set(id, next);
    void next.catch(() => undefined).finally(() => { if (this.#gates.get(id) === next) this.#gates.delete(id); });
    return next;
  }

  #photoAllocGate<T>(id: string, action: () => Promise<T>): Promise<T> {
    const next = (this.#photoAllocGates.get(id) ?? Promise.resolve()).catch(() => undefined).then(() => action());
    this.#photoAllocGates.set(id, next);
    void next.catch(() => undefined).finally(() => { if (this.#photoAllocGates.get(id) === next) this.#photoAllocGates.delete(id); });
    return next;
  }

  /** Stops running touch-ups and prints and waits for them to finish. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const timer of this.#receivingTimers.values()) clearTimeout(timer);
    this.#receivingTimers.clear();
    this.#receiving.clear();
    this.#galleryChanges?.close();
    this.#deps.camera?.close();
    const previews = Promise.allSettled([this.#together.close(), this.#pictures.close(), this.#versionPictures.close(), this.#background.close(), this.#backfills]);
    for (const controller of this.#controllers.values()) controller.abort();
    // #874 re-check P2-2: part-mesh jobs stop and are waited for; the next start makes them again.
    for (const stop of this.#partsStops) stop.abort();
    await this.partsMeshed();
    // Monitors stop watching; flush any unpersisted in-memory live state so the next start carries on cleanly.
    const activeMonitors = [...this.#monitors.entries()];
    for (const [, monitor] of activeMonitors) monitor.controller.abort();
    await Promise.allSettled(activeMonitors.map(([, monitor]) => monitor.done));
    await Promise.allSettled(activeMonitors.map(async ([printId, entry]) => {
      if (!entry.dirty || !entry.latest || entry.latest.monitor.phase === 'ended') return;
      const {monitor, live} = entry.latest;
      await this.#deps.store.update(entry.id, o => o.print?.printId === printId ? {...o, print: {...o.print, monitor, ...(live ? {live} : {})}} : o).catch(() => undefined);
    }));
    for (const confirmation of this.#confirmations.values()) confirmation.printing.services.relay.respond(confirmation.pending.id, {action: 'cancel'});
    for (const id of [...this.#prewarms.keys()]) this.#cancelPrewarm(id, true);
    await Promise.allSettled([previews, ...this.#warming, ...this.#gates.values(), ...this.#photoAllocGates.values(), ...this.#running.values()]);
  }

  /** Print settings, controls and the monitor need the printers' sessions. */
  get printSettingsAvailable(): boolean { return !!this.#deps.printers; }
  async settings() { return {...(this.#deps.settings ? await this.#deps.settings.load() : {milestones: '50' as const}), ...this.#deps.runtimeSettings?.snapshot(),
    ...(this.#deps.cadSettings ? {cad: this.#deps.cadSettings.snapshot()} : {})}; }
  /** Settings → the code design engine's row, read fresh (the printer MCP's cad_status, at most 30 s old). */
  codeEngine() {
    if (!this.#deps.cadSettings) throw new InvalidStateError('Open an updated Counterpart on your Mac.');
    return this.#deps.cadSettings.view();
  }
  private admitSetup() {
    if (this.#deps.printGate?.restarting()) throw new InvalidStateError('Counterpart is restarting. Try again in a moment.');
  }
  /** Settings → Set Up (or Take Out) for the code design engine: starts the printer MCP's cad_setup and returns at once. */
  setupCad(remove = false) {
    this.admitSetup();
    if (!this.#deps.cadSettings) throw new InvalidStateError('Open an updated Counterpart on your Mac.');
    return remove ? this.#deps.cadSettings.takeOut() : this.#deps.cadSettings.setUp();
  }
  testAI(revision: string) { return this.runtimeSettings().testAI(revision); }
  async setAIApiKey(input: unknown) { await this.runtimeSettings().setAIApiKey(input); return this.settings(); }
  setupFusion() { this.admitSetup(); return this.runtimeSettings().requestFusion(); }
  private runtimeSettings() {
    if (!this.#deps.runtimeSettings) throw new InvalidStateError('Open an updated Counterpart on your Mac.');
    return this.#deps.runtimeSettings;
  }
  async spareFilaments(change?:SpareChange) {
    const settings = this.#deps.settings;
    if (!settings) throw new InvalidStateError('The filament library is unavailable on this Mac.');
    if (!change) return settings.spares();
    const spools = await settings.changeSpare(change);
    await this.#emit({id: randomUUID(), type: 'settings.changed', data: {keys: ['spareFilaments']}});
    return spools;
  }

  async materialLab(request:LabRequest) {
    const settings = this.#deps.settings, catalog = this.#deps.printerCatalog;
    if (!settings) throw new InvalidStateError('Open Filament Library on an updated companion.');
    const destinations = (catalog?.destinations ?? []).map(({id,name})=>({id,name}));
    const destinationId = request.destinationId ? catalog?.canonical(request.destinationId) ?? request.destinationId
      : catalog?.defaultDestinationId ?? destinations[0]?.id;
    return runLab(request, {
      settings,destinations,destinationId,
      identity: id => printerIdentity(catalog,id),
      profiles: (id,loaded,spares)=>checkLibraryProfiles(this.#deps.print?.destinations?.get(id)?.runner, loaded, spares, true),
      ask: async (id,request,stock,tools) => {
        const config = this.#deps.print?.destinations?.get(id)?.runner.session?.config ?? catalog?.resolve(id);
        if (!config) throw new InvalidStateError('Choose a printer to ask about.');
        const worker = this.#deps.modelAccess?.projectWorker();
        if (!worker) throw new InvalidStateError('Choose an AI provider in Settings to ask a question.');
        return engineeringAnswer(config,request,stock,tools,worker);
      },
      call: async (id,input) => {
        const runner = this.#deps.print?.destinations?.get(id)?.runner;
        if (!runner?.materialLab) throw new InvalidStateError('Choose a printer with an updated design engine.');
        return runner.materialLab(input);
      },
      changed: () => this.#emit({id:randomUUID(),type:'settings.changed',data:{keys:['materialLab']}}),
      feeds: async id=>{
        const config=this.#deps.print?.destinations?.get(id)?.runner.session?.config ?? catalog?.resolve(id);
        if(!config)throw new InvalidStateError('Choose a printer to read its loaded spools.');
        return loadedFeeds(config);
      },
      matches:async(projectId,id,binding)=>{
        const project=await this.#deps.store.get(projectId).catch(()=>undefined);
        const sample=project?.specimen, saved=sample?.binding;
        if(!project || !sample || !saved || project.printerDestinationId!==id || saved.test!==binding.test
          || saved.printerToken!==binding.printerToken || saved.token!==binding.token || saved.partnerToken!==binding.partnerToken)return false;
        const receipt=project.files?.receipts?.find(r=>r.path===project.current?.model);
        return receipt?.sha256===sample.sha256;
      },
      create: async (id,title,summary,name,bytes,process,binding) => {
        inspectModelFile(bytes, name.endsWith('.3mf') ? '3mf' : 'stl');
        const project = await this.#newProject(summary, 'published', undefined, this.#resolveNewDestination(id));
        try {
          const sha256 = createHash('sha256').update(bytes).digest('hex');
          await this.#deps.store.update(project.id,o=>({...o,title,specimen:{sha256,process,binding}}));
          const incoming = await mkdtemp(join(tmpdir(),'counterpart-specimen-'));
          try {
            const path = join(incoming,name);
            await writeFile(path,bytes,{flag:'wx',mode:0o600});
            await this.#gate(project.id,()=>this.#keepPublished(project.id,[path],{summary}));
          } finally {await rm(incoming,{force:true,recursive:true}).catch(()=>undefined);}
          return project.id;
        } catch (error) {
          await this.#deps.store.remove(project.id).catch(()=>undefined);
          throw error;
        }
      },
    });
  }

  identifyFilament(photo:SpoolPhoto, destinationId?:string) {
    const target = destinationId ? {destinationId} : {};
    return identifySpool(photo, this.#deps.modelAccess,
      async () => (await this.filamentPresets(target)).presets,
      match => this.filamentPresets({...target, match}));
  }

  /** Read installed slicer system and user filament presets with pre-filled defaults from the printer MCP. */
  async filamentPresets(options: {destinationId?: string; material?: string; query?: string; match?: FilamentPresetMatch} = {}): Promise<{
    slicer?: string; model?: string; nozzleDiameter?: string; presets: FilamentPreset[]; fallbackDefaults: Record<string, FilamentPreset['settings']>;
    matchedMaterial?: string; matchedPreset?: FilamentPreset;
  }> {
    const catalog = this.#deps.printerCatalog;
    const candidates = [
      ...(options.destinationId ? [catalog?.canonical(options.destinationId) ?? options.destinationId] : []),
      ...(catalog?.defaultDestinationId ? [catalog.defaultDestinationId] : []),
      ...(catalog?.destinations.map(d => d.id) ?? []),
    ].filter((id, i, arr) => Boolean(id) && arr.indexOf(id) === i);
    for (const id of candidates) {
      const services = this.#deps.print?.destinations?.get(id);
      if (!services?.runner.filamentPresets) continue;
      try {
        const raw = await services.runner.filamentPresets({
          ...(options.material ? {material: options.material} : {}),
          ...(options.query ? {query: options.query} : {}),
          ...(options.match ? {match: options.match} : {}),
        });
        const parsed = FilamentPresetsResponseSchema.safeParse(raw);
        if (parsed.success) {
          const {matchedMaterial, matchSupported, presets} = parsed.data;
          // A current MCP can decline a proposed ID. Only a legacy catalog needs an exact lookup.
          const matchedPreset = parsed.data.matchedPreset ?? (!matchSupported && !matchedMaterial && options.match?.basePreset
            ? presets.find(p => p.id === options.match?.basePreset) : undefined);
          return {
            slicer: parsed.data.slicer,
            ...(parsed.data.model ? {model: parsed.data.model} : {}),
            ...(parsed.data.nozzleDiameter ? {nozzleDiameter: parsed.data.nozzleDiameter} : {}),
            presets,
            ...(matchedMaterial ? {matchedMaterial} : {}),
            ...(matchedPreset ? {matchedPreset} : {}),
            fallbackDefaults: defaultsFromPresets(presets),
          };
        }
      } catch (error) {
        if (error instanceof PrinterMcpError && error.code === 'filament-presets-unavailable') continue;
        // Try next printer MCP before returning empty defaults.
      }
    }
    return {presets: [], fallbackDefaults: {}};
  }

  /** Import user filament presets from the installed slicer into the shared Filament Library. */
  async importFilamentPresets(options: {destinationId?: string; presetIds?: string[]} = {}): Promise<{spools: SpareFilament[]; imported: number}> {
    const {presets} = await this.filamentPresets({...(options.destinationId ? {destinationId: options.destinationId} : {})});
    const wanted = options.presetIds?.length ? new Set(options.presetIds) : undefined;
    const chosen = presets.filter(preset => (wanted ? wanted.has(preset.id) : preset.source === 'user'));
    const before = await this.spareFilaments();
    if (!chosen.length) return {spools: before, imported: 0};
    const spools = await this.spareFilaments({
      import: chosen.map(preset => ({
        material: preset.material.slice(0, 48),
        colour: preset.defaultColour ?? (preset.defaultOpacity === 'clear' ? '#00000000' : preset.defaultOpacity === 'translucent' ? '#80808080' : '#808080'),
        opacity: preset.defaultOpacity,
        name: preset.displayName.slice(0, 80),
        vendor: preset.vendor.slice(0, 64),
        basePreset: preset.id.slice(0, 200),
        ...(preset.filamentId ? {filamentId: preset.filamentId.slice(0, 32)} : {}),
        settings: preset.settings,
        source: 'slicer-import' as const,
      })),
    });
    return {spools, imported: Math.max(0, spools.length - before.length)};
  }

  async #libraryProfiles(proposal:FilamentProposal, runner:NonNullable<ObjectServiceDeps['print']>['services']['runner'],
    snapshot?: SpareFilament[]) {
    if (!runner.feedCompatibility || !proposal.trays.length || !this.#deps.settings) return;
    const matches=await checkLibraryProfiles(runner, proposal.trays, snapshot ?? await this.#deps.settings.spares())
      // A catalog failure can disable overlays for this reply. Leave the
      // printer's own choices available, and reject any stale custom ID.
      .catch(()=>proposal.trays.map(()=>({compatibleLibraryIds:[],[checkedLibrary]:'unavailable' as const})));
    proposal.trays.forEach((tray,index)=>Object.assign(tray,matches[index]));
  }

  /** Read a printer's live loaded and unavailable spools directly, without needing a project. */
  async printerFilaments(destinationId: string): Promise<FilamentMenu> {
    const catalog = this.#deps.printerCatalog;
    const canonical = catalog?.canonical(destinationId) ?? destinationId;
    const services = this.#deps.print?.destinations?.get(canonical);
    if (!services) throw new InvalidStateError('That printer is no longer available.');
    if (!services.runner.proposeFilaments) throw new McpUpdateNeeded(filamentProposalUnavailable(services.runner.backend));
    let value: unknown;
    try { value = await services.runner.proposeFilaments({single: {}, filaments: []}); }
    catch (error) {
      if (error instanceof PrinterMcpError && error.code === 'filament-proposal-unavailable') throw new McpUpdateNeeded(filamentProposalUnavailable(services.runner.backend));
      if (error instanceof PrinterMcpError && error.detail) {
        const route = services.runner.session?.config ?? catalog?.resolve(canonical);
        const detail = publicTouchupText(error.detail, route ? route.process.env : undefined);
        if (detail) throw new InvalidStateError(this.#publicText(detail));
      }
      throw new InvalidStateError('Couldn’t read the printer’s filament. Check its connection and try again.');
    }
    const proposal = readFilamentProposal(value);
    if (!proposal) throw new McpUpdateNeeded(filamentProposalUnavailable(services.runner.backend));
    if (conflictingSpools(proposal))
      throw new ConflictingSpoolsError(proposal.problems[0]?.message ?? 'The printer service reported conflicting spools. Refresh the loaded spools and try again.');
    await this.#libraryProfiles(proposal,services.runner);
    const blocking = proposal.trays.length ? undefined : (proposal.problems[0]?.message ?? (proposal.single?.needsChoice ? proposal.single.note : undefined));
    return {
      filaments: proposal.trays.map(tray => {
        const {profile: _profile, nozzle: _nozzle, ...choice} = ObjectService.#choice(tray, canonical);
        // Only the live inventory view needs this hint. Never turn it into a print override.
        return tray.libraryFilamentId ? {...choice,libraryFilamentId:tray.libraryFilamentId} : choice;
      }),
      ...ObjectService.#blocked(proposal, canonical, blocking),
    };
  }

  /** Declare a non-RFID AMS or external slot on a printer using a Filament Library entry (or clear it). */
  async setPrinterSlot(input: {
    destinationId: string; amsId?: number; trayId?: number; external?: boolean; nozzle?: 'main' | 'deputy';
    libraryFilamentId?: string; clear?: boolean;
  }): Promise<{result: unknown; spools?: FilamentMenu}> {
    const catalog = this.#deps.printerCatalog;
    const canonical = catalog?.canonical(input.destinationId) ?? input.destinationId;
    const services = this.#deps.print?.destinations?.get(canonical);
    if (!services) throw new InvalidStateError('That printer is no longer available.');
    if (!services.runner.setAmsSlot) throw new InvalidStateError('This printer service cannot declare AMS slots.');
    let spoolEntry: SpareFilament | undefined;
    if (!input.clear) {
      if (!input.libraryFilamentId) throw new InvalidStateError('Choose a filament from your Filament Library first.');
      const library = await this.spareFilaments();
      spoolEntry = library.find(s => s.id === input.libraryFilamentId);
      if (!spoolEntry) throw new InvalidStateError('That filament is no longer in your Filament Library.');
    }
    let matchedPreset: FilamentPreset | undefined;
    if (!input.clear && spoolEntry && !spoolEntry.basePreset && !spoolEntry.filamentId) {
      const match = {
        material: spoolEntry.material,
        ...(spoolEntry.finish ? {finish: spoolEntry.finish} : {}),
        ...(spoolEntry.vendor ? {vendor: spoolEntry.vendor} : {}),
        ...(spoolEntry.opacity ? {opacity: spoolEntry.opacity} : {}),
      };
      const catalogPresets = await this.filamentPresets({destinationId: canonical, match})
        .catch(() => ({presets: [] as FilamentPreset[], matchedPreset: undefined as FilamentPreset | undefined}));
      matchedPreset = catalogPresets.matchedPreset ?? matchPresetForMaterial(catalogPresets.presets, spoolEntry.material);
    }
    const args = buildSetAmsSlotArgs(input, spoolEntry, input.clear === true, matchedPreset);
    let result: unknown;
    try { result = await services.runner.setAmsSlot(args); }
    catch (error) {
      if (error instanceof PrinterMcpError && error.code === 'slot-declare-unsupported') {
        throw new InvalidStateError('Update your printer service in Settings → Printers to assign filaments to slots.');
      }
      throw new InvalidStateError(error instanceof PrinterMcpError && error.detail ? error.detail : error instanceof Error ? error.message : 'Couldn’t update that filament slot.');
    }
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const report = result as Record<string, unknown>;
      const status = typeof report.status === 'string' ? report.status.toLowerCase() : undefined;
      const explanation = typeof report.message === 'string' && report.message.trim() ? report.message.trim() : undefined;
      if (status === 'mismatch' || status === 'unconfirmed' || status === 'rejected' || status === 'error' || report.ok === false || report.confirmed === false) {
        throw new InvalidStateError(explanation ?? (status === 'mismatch'
          ? 'The printer still reports a different filament for that slot. Check the printer and try again.'
          : 'The printer did not confirm the filament slot change. Check the printer and try again.'));
      }
    }
    const spools = await this.printerFilaments(canonical).catch(() => undefined);
    return {result, ...(spools ? {spools} : {})};
  }

  async #resolveLibrarySpool(id: string): Promise<SpareFilament> {
    const library = await this.spareFilaments();
    const match = library.find(s => s.id === id);
    if (!match) throw new InvalidStateError('The chosen Filament Library profile was removed. Open Print again to choose a filament.');
    return match;
  }

  async updateSettings(patch: CompanionSettingsPatch) {
    if (!this.#deps.settings) throw new InvalidStateError('Settings are unavailable on this Mac.');
    if (patch.ai) await this.runtimeSettings().setAI(patch.ai);
    else await this.#deps.settings.update(patch);
    await this.#emit({id: randomUUID(), type: 'settings.changed', data: {keys: Object.keys(patch)}});
    return this.settings();
  }

  /** Hide from Home (KAN-217): a flag of its own. The status underneath stays exactly as it was, `sent` included. */
  setArchived(id: string, archived: boolean): Promise<StmObject> {
    return this.#gate(id, async () => this.#setArchivedNow(id, await this.get(id), archived));
  }
  async #setArchivedNow(id: string, object: StmObject, archived: boolean): Promise<StmObject> {
    if (!!object.archived === archived) return object;
    const updated = await this.#deps.store.update(id, o => {
      const {archived: _archived, ...rest} = o;
      return archived ? {...rest, archived: true} : rest;
    });
    await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: ['archived']}});
    return this.#emitChanged(updated);
  }

  /** Save future-work defaults through the same gate as the project's other mutations. */
  setProjectSettings(id: string, patch: ProjectSettingsPatch): Promise<StmObject> {
    return this.#gate(id, async () => {
      let object = await this.get(id);
      let destination = patch.printerDestinationId;
      if (destination !== undefined && destination !== null) {
        const catalog = this.#deps.printerCatalog;
        destination = catalog?.canonical(destination);
        if (!destination || !catalog?.resolve(destination)) throw new InvalidStateError('That printer is no longer available. Choose another printer.');
      }
      if (patch.printerDestinationId !== undefined && (object.state === 'touching-up' || object.state === 'printing'))
        throw new InvalidStateError('Wait until the current step finishes before changing printers.');
      if (patch.designEngine === 'fusion' && passKind(object) === 'copy')
        throw new InvalidStateError('Scanned copies are cleaned up by the code design engine.');
      const verifyTarget = (o: StmObject) => {
        const target = patch.printerDestinationId === undefined ? this.#destinationId(o) : destination ?? this.#deps.printerCatalog?.defaultDestinationId;
        const expected = patch.expectedDestinationId;
        if (expected !== undefined && (this.#deps.printerCatalog?.canonical(expected) ?? expected) !== target)
          throw new InvalidStateError('The printer changed. Reopen project settings to see its spools.');
        return target;
      };
      verifyTarget(object);
      this.#cancelPrewarm(id);
      // Validate all new fields before applying the existing status/archive actions.
      if (patch.status !== undefined) object = await this.#setStatusNow(id, patch.status, patch.versionId);
      if (patch.archived !== undefined) object = await this.#setArchivedNow(id, object, patch.archived);
      const keys = Object.keys(patch).filter(key => key !== 'status' && key !== 'archived' && key !== 'versionId' && key !== 'expectedDestinationId' && key !== 'changeColour');
      if (!keys.length) return object;
      const updated = await this.#deps.store.update(id, o => {
        const preferences = {...o.preferences};
        const target = verifyTarget(o);
        const moved = patch.printerDestinationId !== undefined && target !== this.#destinationId(o);
        let colourPrinterKey = o.colourPrinterKey, historicalFeed = o.historicalFeed;
        if (patch.printDefaults !== undefined || (patch.printerDestinationId !== undefined && preferences.printDefaults)) {
          const prior = this.#resolvedPrintDefaults(o)?.colour;
          const owner = preferences.printDefaults ? this.#savedColourPrinter(o)
            : target && printerIdentity(this.#deps.printerCatalog, target);
          const {colour, ...settings} = patch.printDefaults ?? preferences.printDefaults ?? {};
          // A fresh printer list can arrive before a fresh project. Editing copies never chooses a cached tray.
          const keep = !moved && (patch.expectedDestinationId !== undefined ? !patch.changeColour
            : JSON.stringify(colour) === JSON.stringify(prior));
          // A move can include the entire old form. Only a new picker action is for the new printer.
          const selected = keep ? (owner ? prior : undefined)
            : moved && !patch.changeColour ? undefined : patch.printDefaults?.colour;
          preferences.printDefaults = selected ? {...settings, colour: selected} : settings;
          historicalFeed = keep ? fromHistory(o, selected) : undefined;
          colourPrinterKey = !selected || !target ? undefined : keep ? owner
            : printerIdentity(this.#deps.printerCatalog, target);
        }
        if (patch.designEngine !== undefined) preferences.designEngine = patch.designEngine;
        if (patch.notifications !== undefined) preferences.notifications = patch.notifications;
        return {...o, colourPrinterKey, historicalFeed, ...(patch.title !== undefined ? {title: patch.title} : {}),
          ...(patch.printerDestinationId !== undefined ? {printerDestinationId: destination ?? undefined} : {}), preferences, ...(moved ? forgetOwnSettings(o) : {})};
      });
      await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys}});
      return this.#emitChanged(this.#settingsForPrinter(updated, this.#destinationId(updated)));
    });
  }

  /** Print Together produces a new project. It does not send anything to the printer. */
  async makePlate(input: {destinationId:string; items:PlateItem[]}): Promise<StmObject> {
    const destination = this.#deps.printerCatalog?.canonical(input.destinationId);
    const target = destination && this.#deps.print?.destinations?.get(destination);
    if (!destination || !target) throw new InvalidStateError('That printer is no longer available. Choose another printer.');
    const release = this.#deps.printGate ? this.#holdSoftware(destination) : target.admit?.();
    try {
      const capabilities = await this.#printCapabilities(destination);
      if (capabilities?.statusOnly || capabilities?.plateLayout !== true)
        throw new InvalidStateError('This printer cannot arrange projects on one plate.');
      const {bytes, names, filaments} = await arrangePlate(input.items, target.runner,
        item => this.#gate(item.id, async () => {
          const source = await plateSource(this.#deps.store, item);
          return {source, bytes:await this.#modelBytes(source)};
        }));
      if (this.#closed || this.#deps.print?.destinations?.get(destination) !== target)
        throw new InvalidStateError('The printer connection changed. Choose the printer again.');
      const summary = names.join(' + ');
      const created = await this.#deps.store.create(summary, 'fit', undefined, destination);
      try {
        const dir = this.dir(created.id);
        const current = {model:'current/plate.3mf', renders:[], summary, filaments, arrangedPlate:true as const};
        await mkdir(join(dir, 'current'), {mode:0o700});
        await writeFile(join(dir, current.model), bytes, {flag:'wx', mode:0o600});
        const version = await sealVersion(created, dir, current, {endedAtMs:Date.now()});
        const title = summary.length <= 112 ? summary : `${names[0]!.slice(0,82)} + ${names.length - 1} more`;
        const born = await this.#deps.store.update(created.id, o => ({...o, title, state:'ready', current, pageDesign:{id:version.id, model:current.model}, versions:[version]}));
        await this.#emit({id:randomUUID(), type:'project.updated', projectId:born.id, data:{keys:['created']}});
        void this.#queueParts(born.id, current.model, filaments);
        return this.#emitChanged(born);
      } catch (error) { await this.#deps.store.remove(created.id); throw error; }
    } finally { release?.(); }
  }

  /** An independent ready project: copy model/design files, never jobs, outcomes or pending work. */
  duplicate(id: string): Promise<StmObject> {
    return this.#gate(id, async () => {
      const source = await this.get(id);
      if (!source.current) throw new InvalidStateError('There is no model to duplicate yet.');
      if (source.state === 'touching-up') throw new InvalidStateError('Wait until the current step finishes.');
      const kind = passKind(source);
      // The copy keeps how the size is settled, or a change asked of it would be designed without the measured sizes.
      const request = fitRequest(source);
      const duplicate = await this.#deps.store.create(request.typed, kind, request.fit);
      try {
        let current = source.current;
        // A fit's geometry is meaningful against the same scan, even when
        // the next correction supplies caliper readings or another photo.
        const scan = kind === 'copy' || kind === 'fit' ? source.scan : undefined;
        const preview = !!scan && source.scanFiles?.some(f => f.name === 'phone-preview.usdz')
          && await stat(join(this.dir(id), 'scan', 'phone-preview.usdz')).then(f => f.isFile(), () => false);
        const assembly = current.assembly;
        // Duplicate the chosen original, not every alternate file or an earlier plate.
        const receipt = keptFile(source) ? source.files?.receipts?.find(file => file.path === current.model) : undefined;
        const files = receipt ? {original: [receipt.path], current: receipt.path, receipts: [receipt]} : undefined;
        const publishedSelection = source.publishedSelection ? {...source.publishedSelection, fileIndex: 0} : undefined;
        // A designed multi-colour model prints its 3MF but is corrected from the merged mesh beside it: both copy.
        const paths = [current.model, ...(isMultipart(source) && source.kind !== 'published' ? ['current/model.stl'] : []), ...current.renders, ...(scan ? [`scan/${scan}`] : []), ...(receipt?.plates.flatMap(plate => plate.thumbnail ? [plate.thumbnail] : []) ?? []), ...(current.design && !isCodeDesign(current.design) ? [current.design.f3d, ...(current.design.parameters ? [current.design.parameters] : [])] : [])];
        if (preview) paths.push('scan/phone-preview.usdz');
        if (assembly) {
          // Derived media never holds a printable duplicate hostage.
          const derived=async (name:string,expected:string|undefined)=>{
            const from=join(this.dir(id),name),to=join(this.dir(duplicate.id),name);
            if(!expected || await realpath(from).catch(()=>undefined)!==join(await realpath(this.dir(id)),name) ||
                !(await lstat(from).catch(()=>undefined))?.isFile())return false;
            await mkdir(dirname(to),{recursive:true});
            try {
              await copyFile(from,to,fsConstants.COPYFILE_FICLONE);
              if(await fileSha256(to)===expected)return true;
            } catch(e) {
              if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;
            }
            await rm(to,{force:true});
            return false;
          };
          if(assembly.mesh!=='current/use.stl'||!await derived(assembly.mesh,assembly.sha256)){
            const {assembly:_assembly,...remaining}=current;
            current=remaining;
          } else if(assembly.scene && (assembly.scene!=='current/together.usdz'||!await derived(assembly.scene,assembly.sceneSha256))){
            const {scene:_scene,sceneSha256:_digest,sceneBytes:_size,recipe:_recipe,...kept}=assembly;
            current={...current,assembly:kept};
          }
        }
        for (const path of new Set(paths)) {
          if (isAbsolute(path) || path.split('/').some(part => !part || part === '.' || part === '..')) throw new InvalidFileError('The model has an invalid file path.');
          const target = join(this.dir(duplicate.id), path);
          await mkdir(dirname(target), {recursive: true});
          // The merged mesh beside a designed 3MF is best-effort: a 3MF with none
          // (never written by a design pass) still duplicates as a printable model.
          if (path === 'current/model.stl' && current.model !== path)
            await copyFile(join(this.dir(id), path), target).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
          else await copyFile(join(this.dir(id), path), target, fsConstants.COPYFILE_FICLONE);
        }
        // #691: the parts' own meshes go with it, all of them or none: without them they are made again, below.
        if (current.parts) {
          const meshes = current.parts.map(part => part.mesh);
          const whole = await Promise.all(meshes.map(mesh => stat(join(this.dir(id), mesh)).then(info => info.isFile(), () => false)));
          if (whole.every(Boolean)) for (const mesh of new Set(meshes)) {
            await mkdir(dirname(join(this.dir(duplicate.id), mesh)), {recursive: true});
            await copyFile(join(this.dir(id), mesh), join(this.dir(duplicate.id), mesh));
          } else current = (({parts: _parts, ...rest}) => rest)(current);
        }
        // A code design's inputs list names its own snapshots, so the copy gets its own list.
        if (isCodeDesign(current.design)) await copyDesign(absoluteDesign(this.dir(id), current.design), join(this.dir(duplicate.id), 'current', 'design'));
        if (current.designChecks) {
          const verified = await verifyStoredDesignChecks(this.dir(duplicate.id), current);
          if (!verified) current = (({designChecks: _checks, ...rest}) => rest)(current);
        }
        const credit = (source as StmObject & {credit?: unknown}).credit;
        // A copy is made from another project too: what was asked and answered there goes with it.
        const inherited = inheritHistory(source, projectTitle(source));
        const target = this.#destinationId(source);
        const printDefaults = this.#resolvedPrintDefaults(this.#settingsForPrinter(source, target));
        const colourPrinterKey = printDefaults?.colour && target ? printerIdentity(this.#deps.printerCatalog, target) : undefined;
        const result = await this.#deps.store.update(duplicate.id, o => ({...o, state: 'ready', current, ...(source.checkedSizes?.length ? {checkedSizes: source.checkedSizes} : {}),
          ...(inherited.items.length || inherited.fit ? {inherited} : {}),
          ...(source.specimen && source.specimen.sha256 === receipt?.sha256 ? {specimen: source.specimen} : {}),
          title: `${projectTitle(source).slice(0, 114)} copy`, printerDestinationId: source.printerDestinationId,
          ...(colourPrinterKey ? {colourPrinterKey, historicalFeed: fromHistory(source, printDefaults?.colour)} : {}),
          preferences: {...source.preferences, printDefaults}, ...(credit ? {credit} : {}),
          ...(files ? {files} : {}), ...(publishedSelection ? {publishedSelection} : {}), ...(scan ? {scan, ...(source.scanSource ? {scanSource: source.scanSource} : {})} : {})}));
        // Born with its design sealed (review finding 5), so its first print names a design like any other project's.
        const sealed = result.kind !== 'published' ? await sealVersion(result, this.dir(result.id), current, {endedAtMs: Date.now()}) : undefined;
        const born = sealed ? await this.#deps.store.update(result.id, o => ({...o, pageDesign: {id: sealed.id, model: current.model}, versions: [sealed]}), {keepUpdatedAt: true}) : result;
        await this.#emit({id: randomUUID(), type: 'project.updated', projectId: born.id, data: {keys: ['created']}});
        if (isMultipart(born) && !born.current!.parts) this.#queueParts(born.id, born.current!.model, born.current!.filaments);
        return this.#emitChanged(born);
      } catch (error) { await this.#deps.store.remove(duplicate.id); throw error; }
    });
  }

  /**
   * Make something else from this scan (things-and-versions design §3.3): a new project, of the kind the person chose
   * and with their words, seeded with a copy of this project's scan, its photos and capture data, and its checked sizes.
   * Nothing is shared, so either project can be deleted without breaking the other. It returns at once with the new
   * project saying the scan is being brought over; the files follow (an APFS clone where it can, a copy elsewhere), and
   * its pass starts when they are all here. The source is not changed.
   */
  makeFromScan(sourceId: string, request: {kind: 'fit' | 'copy'; instructions?: string; fit?: Fit; destinationId?: string; photos?: string[]; deferStart?: boolean; reasoningEffort?: ReasoningEffort}): Promise<StmObject> {
    return this.#gate(sourceId, async () => {
      const source = await this.get(sourceId);
      if (!source.scan) throw new InvalidStateError(source.capture?.length
        ? 'Your Mac hasn’t finished building this scan yet. Wait until it has, then make something from it.'
        : 'This project has no scan to make something from.');
      // A rebuild from the photos writes the scan again: copying it halfway would copy half a scan.
      if (source.state === 'touching-up' && source.progress) throw new InvalidStateError('Your Mac is still building this scan. Wait until it has finished.');
      // A walk-around whose phone sent its preview but never finished sending its photos: copied now, it would be designed
      // from the preview, and the Mac's rebuild from every photo would never run.
      if (source.captureDeclared) throw new InvalidStateError(SCAN_STILL_ARRIVING);
      const words = request.instructions?.trim();
      if (request.kind === 'fit' && !words) throw new InvalidStateError('Say what it should hold, mount or adapt to.');
      const chosen = this.#resolveNewDestination(request.destinationId);
      const title = projectTitle(source);
      const created = await this.#newProject(words, request.kind, request.kind === 'fit' ? request.fit : undefined, chosen);
      try {
        for (const path of request.photos ?? []) {
          await this.#addFileReceipt(created.id, 'photos', path, false);
        }
      } catch (error) {
        await this.#deps.store.remove(created.id).catch(() => undefined);
        throw error;
      }
      // Busy while the files come: nothing can start, change or delete it halfway, and a restart says it was interrupted.
      const seeded = await this.#deps.store.update(created.id, o => ({...o, state: 'touching-up', progress: bringingScan(title), scanFrom: {id: sourceId, title}, inherited: inheritHistory(source, title)}));
      await this.#emit({id: randomUUID(), type: 'project.updated', projectId: seeded.id, data: {keys: ['created']}});
      const bring = this.#gate(seeded.id, () => this.#bringScan(seeded.id, {deferStart: request.deferStart, reasoningEffort: request.reasoningEffort})).catch(() => undefined);
      this.#bringing.set(seeded.id, bring);
      void bring.finally(() => { if (this.#bringing.get(seeded.id) === bring) this.#bringing.delete(seeded.id); });
      return this.#emitChanged(seeded);
    });
  }

  /**
   * Copies the scan from the project `scanFrom` names into this one, then starts its pass (unless `deferStart` holds
   * the project in `new` so a remote client can upload extra photos first). On failure the project says so in words
   * that name the source, and Try Again (start) runs this again. Called inside this project's gate.
   */
  async #bringScan(id: string, opts: {deferStart?: boolean; reasoningEffort?: ReasoningEffort} = {}): Promise<StmObject> {
    const object = await this.get(id);
    const from = object.scanFrom;
    if (!from) throw new InvalidStateError('This project has no scan to bring over.');
    // Once the files are in, a pass that can't start (AI off, say) fails in its own words, not as a failed copy.
    let copied = false;
    try {
      // The source's gate too: it can't be deleted, nor its scan rebuilt, while its files are read.
      await this.#gate(from.id, async () => {
        let source: StmObject;
        try { source = await this.get(from.id); } catch (error) {
          if (error instanceof ObjectNotFoundError) throw new InvalidStateError(`“${from.title}” has been deleted, so its scan can’t be brought over. Scan the object again.`);
          throw error;
        }
        if (!source.scan) throw new InvalidStateError(`“${projectTitle(source)}” no longer has a scan to bring over.`);
        if (source.captureDeclared) throw new InvalidStateError(SCAN_STILL_ARRIVING);
        // Photos sent with a message not yet asked are that message's: they never become the new project's evidence.
        const pending = new Set(source.pendingPhotos ?? []);
        const photos = source.photos.filter(name => !pending.has(name));
        const target = this.dir(id), origin = this.dir(from.id);
        // Reserve non-colliding destinations for inherited photos atomically with any concurrent remote upload.
        const photoPlan: {src: string; dest: string}[] = [];
        const reservedBringKeys: string[] = [];
        await this.#photoAllocGate(id, async () => {
          let reserved = this.#reservedPhotoNames.get(id);
          const reservedBefore = [...(reserved ?? [])];
          const existingPhotos = [...(await this.get(id)).photos];
          const taken = [...existingPhotos, ...reservedBefore, ...(reserved ?? [])];
          const takenLower = new Set(taken.map(n => n.toLowerCase()));
          for (const name of photos) {
            if (!name || name.includes('/') || name === '.' || name === '..') continue;
            const info = await lstat(join(origin, 'photos', name)).catch(() => undefined);
            if (!info?.isFile()) continue;
            let destName = name;
            if (takenLower.has(name.toLowerCase())) {
              destName = photoName(name, [...taken, ...photoPlan.map(p => p.dest)]);
            }
            const key = destName.toLowerCase();
            takenLower.add(key);
            if (!reserved) { reserved = new Set(); this.#reservedPhotoNames.set(id, reserved); }
            reserved.add(key);
            reservedBringKeys.push(key);
            photoPlan.push({src: name, dest: destName});
          }
        });
        try {
          // Copies, never links: an APFS clone shares no file, so deleting either project leaves the other whole.
          const copy = async (folder: string) => {
            const at = join(origin, folder);
            const listed = await readdir(at).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]; throw error; });
            if (!listed.length) return;
            await mkdir(join(target, folder), {recursive: true});
            for (const name of listed) {
              if (!name || name.includes('/') || name === '.' || name === '..') continue;
              const info = await lstat(join(at, name)).catch(() => undefined);
              if (!info?.isFile()) continue;
              await copyFile(join(at, name), join(target, folder, name), fsConstants.COPYFILE_FICLONE);
            }
          };
          await copy('scan');
          if (photoPlan.length) {
            await mkdir(join(target, 'photos'), {recursive: true});
            for (const {src, dest} of photoPlan) {
              await copyFile(join(origin, 'photos', src), join(target, 'photos', dest), fsConstants.COPYFILE_FICLONE);
            }
          }
          const copiedPhotos = photoPlan.map(p => p.dest);
          // The capture's photos, depth and camera file: a scan still on the phone's preview is rebuilt from them here.
          await copy('capture');
          await this.#deps.store.update(id, o => ({...o, state: 'new', progress: undefined, failure: undefined, scan: source.scan,
            photos: [...new Set([...copiedPhotos, ...o.photos])],
            ...(source.scanSource ? {scanSource: source.scanSource} : {}), ...(source.capture?.length ? {capture: [...source.capture]} : {}),
            ...(source.captureDepth?.length ? {captureDepth: [...source.captureDepth]} : {}),
            ...(source.captureCompletion ? {captureCompletion: source.captureCompletion} : {}), ...(source.captureCamera ? {captureCamera: source.captureCamera} : {}),
            ...(source.checkedSizes?.length ? {checkedSizes: source.checkedSizes} : {}),
            scanFrom: {id: from.id, title: projectTitle(source)}}));
        } finally {
          const reserved = this.#reservedPhotoNames.get(id);
          if (reserved) {
            for (const key of reservedBringKeys) reserved.delete(key);
            if (reserved.size === 0) this.#reservedPhotoNames.delete(id);
          }
        }
      });
      copied = true;
      await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: ['scan']}});
      if (opts.deferStart) return this.#emitChanged(await this.get(id));
      return await this.#start(id, undefined, undefined, opts.reasoningEffort);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const failure = copied || error instanceof InvalidStateError ? reason
        : `Counterpart couldn’t bring the scan over from “${from.title}”: ${reason.replace(/[.\s]+$/, '')}. Try again.`;
      const failed = await this.#deps.store.update(id, o => o.state === 'touching-up' && !o.scan || o.state === 'new'
        ? {...o, state: 'failed', progress: undefined, failure} : o).catch(() => undefined);
      if (failed) { this.#changed(failed); await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: ['failure']}}); }
      throw error;
    }
  }

  /**
   * How Print slices and routes this model with these choices (spools, colour mapping, quality, strength, copies,
   * pauses, plate, supports). The print sheet's estimate slices exactly this, and Print sends that file only when
   * its own recipe is the same (`recipeKey`).
   */
  async #sliceRecipe(id: string, object: StmObject, options: PrintOptions, selection: PrinterSelection | undefined, backend: PrinterHandoffConfig['backend'], destination?: {destinationId?: string}, mode?: {preview?: boolean}) {
    const {selection: colourSelection, slicer, multipart, single} = await this.#colour(id, options, selection, backend, destination, mode?.preview === true);
    const selected = object.publishedSelection ? {...colourSelection, plateIndex: object.publishedSelection.plateIndex} : colourSelection;
    const overrides = object.publishedSelection?.sliced
      ? {repetitions: 1, ...(options.pauseBeforeLayers?.length ? {pauseAtLayers: options.pauseBeforeLayers} : {})}
      : sliceOverrides(options);
    const specimen = object.specimen;
    const original = object.files?.receipts?.find(r=>r.path === object.current?.model);
    const fixed = specimen && original && original.sha256 === specimen.sha256 && !object.publishedSelection?.sliced
      ? specimenProcess.parse(specimen.process) : undefined;
    if (fixed?.wallLoops!==undefined && (overrides.strength || overrides.quality))
      throw new InvalidStateError('Choose Standard quality and strength to keep the test specimen’s prescribed settings.');
    const model = await this.#modelBytes(object);
    const modelHash = createHash('sha256').update(model).digest('hex');
    const printerKey = printerIdentity(this.#deps.printerCatalog, destination?.destinationId ?? 'current');
    const target = await this.#effectiveProcessTarget(object, destination?.destinationId, selected, multipart?.processDiameter);
    const defaults = designedProcess(object, {modelHash, printerKey, selection:target}, overrides);
    const sliced = {...slicer, ...defaults, ...overrides, ...fixed};
    const recipe = {selected, overrides, sliced, designNote:processExplanation(defaults), ...(single ? {single} : {}), ...(multipart ? {multipart} : {})};
    return {model, modelHash, recipe};
  }

  /**
   * The phone may send every image of an Object Capture session (`captureManifest.source: 'object-capture'`): this
   * computer rebuilds them with Apple's PhotogrammetrySession and can keep the result as a model. Only a Mac can.
   */
  get objectCaptureImages(): boolean { return !!this.#deps.scanToStl && !!this.#deps.objectCaptureRebuild; }

  /** The printer this project would print on takes `copies` (slice_stl repetitions). */
  get printCopiesAvailable(): boolean {
    return (this.#deps.printers?.list().destinations ?? []).some(destination => destination.capabilities?.copies);
  }

  /**
   * Status, set by hand at any time (for example to mark something done that printed elsewhere): `works` → state
   * `confirmed`; `printed`; `not-printed` → `ready`; `needs-changes`; `archived` hides it, keeping everything.
   */
  setStatus(id: string, status: ProjectStatus): Promise<StmObject> {
    return this.#gate(id, () => this.#setStatusNow(id, status));
  }
  async #setStatusNow(id: string, status: ProjectStatus, versionId?: string): Promise<StmObject> {
    let object = await this.get(id);
    const named = object.versions?.find(v => v.id === versionId);
    if (versionId && !named) throw new InvalidStateError('That design is no longer available.');
    // The project's own answer is about the design on the page, not always the newest one kept.
    const page = object.versions?.length || recordedDesign(object) ? await this.#pageDesign(object) : undefined, onPage = !versionId || versionId === page?.id;
    if (onPage && (object.state === 'touching-up' || object.state === 'printing')) throw new InvalidStateError('Wait until the current step finishes.');
    let target = named ?? page?.version;
    if (onPage && page && object.current && status !== 'archived') {
      // One a stopped pass left is kept once it has an answer: that never lands on the design before it.
      if (page.version || status !== 'not-printed') target = await this.#keep(object, page);
      else await this.#onPage(object, page.id);
      object = await this.get(id);
    }
    // The page's status is the chosen plate's. History's answer names the design, so it can be about another plate of it.
    const ofPage = onPage && !(versionId && answersAnotherPlate(object));
    let answered: StmObject | undefined;
    if (target && status !== 'archived') {
      // "Not printed" takes back a hand-set Printed as well as the answer (review finding 4); a print the monitor saw end
      // `done` is still on record in `prints` and still counts.
      const {printedAtMs: _printed, ...taken} = target;
      // A design on several plates: what is said of one leaves another that printed its date and the answer it was given
      // (choosing a plate takes that answer off the project, so one still there is about this plate).
      const otherPrinted = ofPage && projectPlates(object).some(plate => !plate.selected && plate.completedAtMs !== undefined);
      const rest = otherPrinted ? target : taken;
      // An answer to “Did it fit?” can arrive days later. Only a print without
      // a recorded completion needs a manual date. Future attempts stay visible.
      const markPrinted = (status === 'printed' || status === 'works') && printedAt(target, object.prints) === undefined;
      const version = {...(status === 'not-printed' ? rest : target), outcome: status === 'works' || status === 'needs-changes' ? status
        : otherPrinted && !object.outcome ? target.outcome : undefined,
        ...(markPrinted ? {printedAtMs: Date.now()} : {})};
      if (version.outcome === undefined) delete version.outcome;
      answered = await this.#deps.store.update(id, o => ({...o, versions: o.versions?.map(v => v.id === version.id ? version : v)}));
      if (!ofPage) {
        await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: ['versions']}});
        return this.#emitChanged(answered);
      }
    }
    // Already there (the state itself, not just the label: a sent project marked printed is a real change).
    // `archived` is its own flag (setArchived); the status alias `archived` still hides it.
    if (status === 'archived') return this.#setArchivedNow(id, object, true);
    const clean = !object.outcome;
    const there = {works: object.state === 'confirmed', printed: object.state === 'printed' && clean,
      'needs-changes': object.outcome === 'needs-changes',
      'not-printed': clean && (object.current ? object.state === 'ready' : !['printed', 'confirmed', 'sent'].includes(object.state))}[status];
    if (there && !(status === 'works' && object.pendingFollowup) && !(object.publishedSelection && ['works', 'printed', 'not-printed'].includes(status))) {
      // The project's own status was already this, but the newest design's answer may just have been written: say so,
      // and answer with the project as it now is (review finding 4), never the copy read before the write.
      if (!answered) return object;
      await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: ['versions']}});
      return this.#emitChanged(answered);
    }
    if (object.state === 'touching-up' || object.state === 'printing') throw new InvalidStateError('Wait until the current step finishes.');
    if ((status === 'works' || status === 'printed') && !object.current) throw new InvalidStateError("There's no model yet, so it can't be marked printed.");
    const updated = await this.#deps.store.update(id, stored => {
      // A question a recorded print closed stays closed, also one stored open before that rule (#638): Not printed
      // must not bring back a question nobody can answer.
      const o = closedByPrint(stored);
      const {outcome: _outcome, ...rest} = o;
      if (o.publishedSelection && (status === 'works' || status === 'printed' || status === 'not-printed'))
        rest.plateProgress = acknowledgePlate(o, status === 'not-printed' ? 'not-printed' : 'printed');
      if (status === 'works') {
        const message = o.messages?.find(item => item.id === o.pendingMessageId);
        if (message) rest.completion = {messageId: message.id, note: message.text, atMs: message.atMs, previousStatus: projectStatus(o)};
        rest.pendingFollowup = undefined; rest.pendingMessageId = undefined;
      }
      if (status !== 'works' && rest.completion) rest.completion = {...rest.completion, undone: true};
      // A person saying it printed (or works, or that nothing started) settles a print Counterpart couldn't follow, if it
      // was of this plate.
      const settled = o.print?.uncertain && answersLastPrint(o) ? {print: {...o.print, uncertain: undefined}} : {};
      switch (status) {
        // Hide from Home: the project keeps its status (Done stays Done) and gets it back when unhidden.
        // Printed or Works records a print: it closes any open question (#638).
        case 'works': return closedByPrint({...rest, ...settled, state: o.state === 'printing' ? o.state : 'confirmed', outcome: 'works'});
        case 'printed': return closedByPrint({...rest, ...settled, state: 'printed'});
        // Without a model, only the flags clear: a draft stays a draft.
        case 'not-printed': return {...rest, ...settled, ...(o.current ? {state: 'ready' as const} : {})};
        case 'needs-changes': return {...rest, outcome: 'needs-changes', ...(o.state === 'confirmed' ? {state: 'printed' as const} : {})};
      }
    });
    await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: ['status']}});
    return this.#emitChanged(updated);
  }


  /** A person's name wins over a title generator or a pass still finishing in the background. */
  rename(id: string, title: string): Promise<StmObject> {
    return this.#gate(id, async () => {
      const updated = await this.#deps.store.update(id, object => ({...object, title}));
      await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: ['title']}});
      return this.#emitChanged(updated);
    });
  }

  #starterAdding: Promise<unknown> = Promise.resolve();
  /** Curated assets only; this never copies an existing project or any of its activity. */
  addStarter(starterId: string): Promise<StmObject> {
    const next = this.#starterAdding.catch(() => undefined).then(async () => {
      const starter = this.#starter(starterId);
      if (!starter) throw new InvalidStateError('Choose one of the starter projects.');
      const existing = (await this.#deps.store.list({snapshots: true})).find(o => o.starterId === starterId);
      // A starter waiting only for Downloads access goes on by itself once macOS allows it (Codex on #372). A starter
      // project made before its kit rule gets the designer's kit when the starter is added again: cache, then
      // Downloads, then one worker pass.
      if (existing && await this.#staleKit(existing, starter)) return this.#refetchStarter(existing.id, starter);
      if (existing) return await this.#resumeDownloads(existing) ?? this.get(existing.id);
      const store = this.#deps.store;
      const created = await this.#newProject(starter.instructions, 'published');
      try {
        const credit = {url: starter.url, designer: starter.designer, site: starter.site, title: starter.title, licence: starter.licence};
        await store.update(created.id, o => ({...o, starterId, title: starter.title, credit}));
        // Ready to go: the same published-model pass a pasted link runs gets the designer's own files with the
        // person's own MakerWorld sign-in. Never bundled: the MakerWorld Standard Digital File License doesn't allow
        // re-hosting.
        try { return await this.start(created.id); }
        catch (error) {
          console.error(`starter ${starterId}: no download pass for project ${created.id}: ${this.#publicText(error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 400)}`);
          // No worker to download with (AI is off, or its settings are unavailable): the project stays, and the person
          // adds the designer's files, as a pasted link asks when they can't be fetched.
          const ask = {id: randomUUID(), type: 'file' as const, kind: 'file' as const, question: starterFileQuestion(starter),
            url: starter.url, modelName: starter.title, site: starter.site, accepts: ['3mf' as const],
            answers: ['file' as const], status: 'open' as const, askedAtMs: Date.now()};
          return this.#emitChanged(await store.update(created.id, o => ({...o, state: 'needs-closeup', ask})));
        }
      } catch (error) { await store.remove(created.id); throw error; }
    });
    this.#starterAdding = next;
    return next;
  }

  #resolveNewDestination(destinationId?: string): string | undefined {
    if (destinationId === undefined) return undefined;
    const catalog = this.#deps.printerCatalog;
    if (!catalog) return destinationId;
    const chosen = catalog.canonical(destinationId);
    if (
      !chosen ||
      (catalog.placeholder && chosen === 'current') ||
      !catalog.destinations.some(destination => destination.id === chosen) ||
      !catalog.resolve(chosen)
    )
      throw new InvalidStateError('Unknown printer.');
    return chosen;
  }

  /** Duplicates use their source's printer. Only a fresh project starts with a choice from current reports. */
  #newProject(instructions?: string, kind?: 'fit' | 'copy' | 'published', fit?: Fit, destinationId?: string) {
    return this.#deps.store.create(instructions, kind, fit, destinationId ?? this.#deps.printers?.newProjectDestination?.());
  }

  async create(instructions?: string, kind?: 'fit' | 'copy' | 'published', url?: string, fit?: Fit, destinationId?: string) {
    const link = url ? publishedLink(url) : undefined;
    if (url && !link) throw new InvalidStateError('Choose a published model page.');
    if (kind === 'published' && !link) throw new InvalidStateError('Add the published model’s link.');
    const chosen = this.#resolveNewDestination(destinationId);
    // How the size is settled belongs to a fit with words; anything else has none to keep.
    const created = await this.#newProject(instructions, link ? 'published' : kind, !link && kind === 'fit' && instructions?.trim() ? fit : undefined, chosen);
    return this.#emitChanged(link ? await this.#deps.store.update(created.id, o => ({...o, credit: {url: link.url, site: link.site}})) : created);
  }
  async list(options?: {incremental: boolean}) {
    const stored = await this.#deps.store.list({snapshots:true});
    if (options && !this.#closed && process.platform === 'darwin' && this.#deps.drawPicture && stored.length)
      this.#galleryChanges ??= new GalleryChanges(this.#deps.store.root);
    const now = performance.now();
    return Promise.all(stored.map(async record => {
      const inspect = this.#galleryChanges?.needsCheck(record, !!options?.incremental, now) ?? true;
      const object = this.named(await this.#read(record, inspect));
      // A project waiting only for Downloads access resumes once macOS allows it.
      if (object.state === 'needs-closeup')
        void this.#resumeDownloads(object).catch(error => console.error(`project ${object.id}: couldn’t resume after Downloads access: ${error instanceof Error ? error.message : String(error)}`));
      if (!object.title && object.state !== 'new') this.#title(object, {backfill: true});
      if (object.current && isMultipart(object)) void this.#askOwnSettings(object);
      // Dynamic projections (a monitor, printer name or estimated finish)
      // still run every time, as do full reads and the regular repair pass.
      if (inspect) {
        const dir = this.dir(object.id);
        this.#pictures.ensure(object, dir);
        this.#versionPictures.ensure(object, dir);
      }
      return object;
    }));
  }

  /**
   * Answers per file and destination this run, so a plate switch back restores one: the MCP's own_process, or
   * `unsupported` when that MCP can't answer (the sheet then says to update it). `#ownSettingsAsking` shares a question
   * in flight, so an estimate waits for the same one.
   */
  readonly #ownSettingsAsked = new Map<string, boolean | 'unsupported'>();
  readonly #ownSettingsAsking = new Map<string, Promise<void>>();
  /** The model file's identity for these answers: a new pass writes a new current/model.3mf under the same name. */
  async #ownSettingsKey(object: StmObject, destinationId: string | undefined): Promise<{key: string; file: string; modelPath: string; destinationId: string | undefined} | undefined> {
    const current = object.current;
    if (!current || !isMultipart(object) || object.publishedSelection?.sliced) return undefined;
    const modelPath = join(this.#deps.store.dir(object.id), current.model);
    const file = await stat(modelPath).catch(() => undefined);
    if (!file) return undefined;
    // The running MCP's version too: after an update (Settings → Printers) its answer is asked for again.
    const server = destinationId ? this.#deps.printers?.capabilities(destinationId)?.server?.version ?? null : null;
    const identity = [object.id, current.model, file.mtimeMs, file.size, destinationId ?? null,
      printerIdentity(this.#deps.printerCatalog, destinationId ?? 'current'), designProcessIdentity(current), object.publishedSelection?.plateIndex, this.#processTarget(destinationId).nozzleDiameterMm];
    return {key: JSON.stringify([...identity, server]), file: JSON.stringify(identity), modelPath, destinationId};
  }
  /**
   * Whose answer `current.ownSettings` is: the printer and its MCP's running version (`current@1.1.65`). An updated MCP
   * may decide differently, so its answer is asked for again.
   */
  #ownSettingsFor(destinationId: string | undefined, object:StmObject): string {
    const version = destinationId ? this.#deps.printers?.capabilities(destinationId)?.server?.version : undefined;
    const key = `${destinationId ?? 'current'}${version ? `@${version}` : ''}`;
    if (!object.current?.designSlices?.length) return key;
    const target = this.#processTarget(destinationId);
    return key + '/' + createHash('sha256').update(JSON.stringify([
      printerIdentity(this.#deps.printerCatalog,destinationId ?? 'current'),target.model,target.nozzleDiameterMm ?? advertisedSliceDiameter((destinationId
        ? this.#deps.print?.destinations?.get(destinationId) : this.#deps.print?.services)?.runner.session),
      object.publishedSelection?.plateIndex ?? 0,designProcessIdentity(object.current),
    ])).digest('hex');
  }
  /** That printer's MCP can't say whether this project's 3MF prints with its own settings: an older MCP to update. */
  async #ownSettingsUnsupported(object: StmObject, destinationId: string | undefined): Promise<boolean> {
    const asked = await this.#ownSettingsKey(object, destinationId);
    return !!asked && this.#ownSettingsAsked.get(asked.key) === 'unsupported';
  }
  /**
   * The MCP said this file prints with its own settings on that printer: kept on `current` for the project's printer,
   * or this run's answer for another printer the sheet slices for.
   */
  async #ownSettingsOn(object: StmObject, destinationId: string | undefined): Promise<boolean> {
    if (object.current?.ownSettingsFor === this.#ownSettingsFor(destinationId, object)) return object.current.ownSettings === true;
    const asked = await this.#ownSettingsKey(object, destinationId);
    return !!asked && this.#ownSettingsAsked.get(asked.key) === true;
  }
  /**
   * Asks the project's printer MCP whether its current 3MF prints with the settings it carries (a designer's
   * project) and keeps the answer on `current.ownSettings`, for that file and printer only. Once per file per run; a
   * failed call is asked again later, and an MCP that can't answer leaves it absent. Never throws.
   */
  #askOwnSettings(object: StmObject, destinationId = this.#destinationId(object)): Promise<void> {
    if (this.#closed) return Promise.resolve();
    const current = object.current;
    if (current?.ownSettings !== undefined && current.ownSettingsFor === this.#ownSettingsFor(destinationId, object)) return Promise.resolve();
    return (async () => {
      const asked = await this.#ownSettingsKey(object, destinationId);
      if (!asked) return;
      const {key, file, modelPath} = asked;
      const pending = this.#ownSettingsAsking.get(key);
      if (pending) return pending;
      if (this.#closed) return;
      const asking = this.#background.run(signal => this.#ownSettingsAnswer(object, key, file, modelPath, destinationId, signal))
        .finally(() => this.#ownSettingsAsking.delete(key));
      this.#ownSettingsAsking.set(key, asking);
      return asking;
    })();
  }
  async #ownSettingsAnswer(object: StmObject, key: string, file: string, modelPath: string, destinationId: string | undefined, signal: AbortSignal): Promise<void> {
    const services = destinationId ? this.#deps.print?.destinations?.get(destinationId) : this.#deps.print?.services;
    const ask = services?.runner.ownProcess;
    if (!ask) return;
    try {
      if (await this.#monitoring(destinationId) || signal.aborted) return;
      let own = this.#ownSettingsAsked.get(key);
      if (own === undefined) {
        const printerKey = printerIdentity(this.#deps.printerCatalog, destinationId ?? 'current');
        const modelHash = object.current?.designSlices?.length ? await fileSha256(modelPath) : '';
        const defaults = designedProcess(object, {modelHash, printerKey,
          selection:await this.#effectiveProcessTarget(object,destinationId,services.selection,undefined,signal)});
        own = await ask.call(services.runner, {modelPath, ...(services.selection ? {selection: services.selection} : {}),
          ...(Object.keys(defaults).length ? {slicer: defaults} : {}), signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)])});
        if (signal.aborted) return;
        this.#ownSettingsAsked.set(key, own);
        // Connecting for the question can tell the directory the MCP's version: the answer is that version's too.
        const after = await this.#ownSettingsKey(object, destinationId);
        if (after && after.file === file) this.#ownSettingsAsked.set(after.key, own);
      }
      // Kept on the project only for its own printer; another printer's answer stays this run's (`#ownSettingsOn`).
      if (own === 'unsupported' || destinationId !== this.#destinationId(object)) return;
      // The answer is for the file that was asked about: a pass that replaced it since gets its own question.
      const now = await this.#ownSettingsKey(await this.#deps.store.get(object.id), destinationId);
      if (signal.aborted || now?.file !== file) return;
      let changed = false;
      const answer = own;
      const updated = await this.#deps.store.update(object.id, o => {
        if (!o.current || o.current.model !== object.current!.model || this.#destinationId(o) !== destinationId
            || this.#ownSettingsFor(destinationId, o) !== this.#ownSettingsFor(destinationId, object)
            || (o.current.ownSettings === answer && o.current.ownSettingsFor === this.#ownSettingsFor(destinationId, object))) return o;
        changed = true;
        return {...o, current: {...o.current, ownSettings: answer, ownSettingsFor: this.#ownSettingsFor(destinationId, object)}};
      });
      if (!changed) return;
      await this.#emit({id: randomUUID(), type: 'project.updated', projectId: object.id, data: {keys: ['current']}});
      this.#changed(updated);
    } catch { /* a failed call leaves it unknown; the next list or estimate asks again */ }
  }
  async get(id: string): Promise<StmObject> {
    return this.named(await this.#read(await this.#deps.store.get(id),true,true));
  }

  /** Lightweight stat-pinned snapshot for media routes: avoids full `#read()` / design-check verification per asset. */
  snapshotForMedia(id: string): Promise<StmObject> {
    return this.#deps.store.snapshot(id);
  }

  /**
   * A project as every reader sees it: its print's printer is named as the catalog names it now (U9: "An address is never
   * part of a printer's name"). An older build stored "Printer at <address>" in the print's snapshot; that snapshot stays
   * as it was on disk and is only read this way.
   */
  named(object: StmObject): StmObject {
    object = this.#settingsForPrinter(object, this.#destinationId(object));
    // A snapshot from before names were stored has none to correct.
    const rename = <T extends {destination?: {id: string; name: string}}>(record: T): T => {
      const destination = record.destination;
      if (typeof destination?.name !== 'string') return record;
      const name = this.#printerName(destination.id, destination.name);
      return name === destination.name ? record : {...record, destination: {...destination, name}};
    };
    // Every kept attempt (#616) carries the same snapshot as the last print, so it is read the same way.
    const print = object.print ? rename(object.print) : undefined, prints = object.prints?.map(rename);
    return print === object.print && (prints ?? []).every((p, i) => p === object.prints![i]) ? object : {...object, ...(print ? {print} : {}), ...(prints ? {prints} : {})};
  }

  /**
   * A printer name kept from an earlier print (a snapshot, an event's words): a person's own name stays; one the companion
   * made reads as that printer's listed name now (its MCP's model, when nobody named it), else "Your printer".
   */
  #printerName(destinationId: string | undefined, name: string): string {
    if (!isGeneratedName(name)) return name;
    // Read from what is already known, as the printer list shows it: a project read never asks a printer.
    const id = destinationId === undefined ? undefined : this.#deps.printerCatalog?.canonical(destinationId) ?? destinationId;
    const listed = id === undefined ? undefined : this.#deps.printers?.nameOf(id) ?? this.#deps.printerCatalog?.destinations.find(item => item.id === id)?.name;
    if (listed && id && this.#deps.printerCatalog?.namedByUser?.(id)) return listed;
    return listed && !listed.startsWith('Printer at ') ? listed : UNNAMED_PRINTER;
  }

  // A library upgraded before page IDs can already have versionsV1. Derive the
  // displayed ID from the same revision lookup as Estimate, including a first
  // stopped pass with no saved versions. Store snapshots are immutable and
  // replaced on write, so a gallery poll need not re-read every stopped model.
  readonly #legacyPages = new WeakMap<StmObject, StmObject>();
  async #withPage(stored: StmObject): Promise<StmObject> {
    const current = stored.current;
    if (!current || recordedDesign(stored) || stored.kind === 'published' ||
        (!stored.versions?.length && (!lastDesignPass(stored.passes)?.status || keptFile(stored)))) return stored;
    const frozen = Object.isFrozen(stored);
    if (frozen) {
      const cached = this.#legacyPages.get(stored);
      if (cached) return cached;
    }
    const bytes = await readModelFile(join(this.dir(stored.id), current.model)).catch(() => undefined);
    const id = bytes && (await this.#revision(stored, bytes))?.id;
    if (!id) return stored;
    const projected: StmObject = {...stored, pageDesign: {id, model: current.model}};
    if (frozen) {
      Object.freeze(projected.pageDesign);
      Object.freeze(projected);
      this.#legacyPages.set(stored, projected);
    }
    return projected;
  }

  readonly #verifiedChecks = new Map<string, boolean>();
  readonly #verifiedSnapshots = new WeakMap<StmObject, StmObject>();
  readonly #liveProjections = new WeakMap<StmObject, StmObject>();
  async #verifiedDesignChecks(object: StmObject, inspect = true): Promise<StmObject> {
    const frozen = Object.isFrozen(object);
    if (!inspect && frozen) {
      const cached = this.#verifiedSnapshots.get(object);
      if (cached !== undefined) return cached;
    }
    const dir = this.dir(object.id);
    let current = object.current;
    if (current?.designChecks) {
      const verified = await verifyStoredDesignChecks(dir, current, this.#verifiedChecks, `${object.id}:current`);
      if (!verified) current = (({designChecks: _checks, ...rest}) => rest)(current);
    }
    let versions = object.versions;
    if (versions?.some(v => v.result.designChecks)) {
      let changed = false;
      const checked = await Promise.all(versions.map(async v => {
        if (!v.result.designChecks) return v;
        const verified = await verifyStoredDesignChecks(dir, v.result, this.#verifiedChecks, `${object.id}:${v.id}`);
        if (verified) return v;
        changed = true;
        const {designChecks: _checks, ...rest} = v.result;
        return {...v, result: rest};
      }));
      if (changed) versions = checked;
    }
    const result = current === object.current && versions === object.versions
      ? object
      : {...object, ...(current ? {current} : {}), ...(versions ? {versions} : {})};
    if (frozen) {
      if (result !== object) Object.freeze(result);
      this.#verifiedSnapshots.set(object, result);
    }
    return result;
  }

  async #read(stored: StmObject, inspect = true, opened=false): Promise<StmObject> {
    // A printed project's question is closed (#638), also one stored open before that rule: the service and every client agree.
    const scanned = inspect || stored.scan || stored.scanFiles ? await this.#scanFiles(stored) : stored;
    let object = closedByPrint(await this.#mergedMeshes(scanned));
    if(inspect)await this.#together.inspect(object,opened);
    object=this.#together.presenting(object);
    if (object.state === 'touching-up') object = await this.#freshEstimate(object);
    object = await this.#withPage(object);
    if (hasDesignChecks(object)) object = await this.#verifiedDesignChecks(object, inspect);
    if (!object.print) return object;
    // A watched print reads its monitor's last report instead of asking the printer again.
    const statusOf = (report: Pick<PrintReport, 'state' | 'job' | 'observedAt'>) => {
      const active = ['preparing', 'printing', 'paused'].includes(report.state);
      return {state: BAMBU_TO_STATUS[report.state] ?? 'UNKNOWN',
        ...(report.job?.name ? {job: report.job.name.slice(0, 160)} : {}), checkedAtMs: Date.parse(report.observedAt) || Date.now(),
        ...(active && report.job?.progress !== undefined ? {percent: report.job.progress} : {}),
        ...(active && report.job?.remainingSec !== undefined ? {remainingMinutes: Math.round(report.job.remainingSec / 60)} : {})};
    };
    // Overlay fresh in-memory monitor telemetry for active prints without requiring a disk write on every tick.
    if (object.state === 'printing' && object.print.printId) {
      const active = this.#monitors.get(object.print.printId)?.latest;
      if (active) {
        const live = active.live ?? object.print.live;
        return {...object, print: {...object.print, monitor: active.monitor,
          ...(live ? {live, printerStatus: statusOf(live)} : {})}};
      }
    }
    if (object.print.live) {
      // Preserve a frozen identity for immutable snapshots so local-control's WeakMap fingerprint cache hits on printed projects.
      if (Object.isFrozen(object) && Number.isFinite(Date.parse(object.print.live.observedAt))) {
        let projected = this.#liveProjections.get(object);
        if (!projected) {
          projected = Object.freeze({...object, print: Object.freeze({...object.print, printerStatus: Object.freeze(statusOf(object.print.live))})});
          this.#liveProjections.set(object, projected);
        }
        return projected;
      }
      return {...object, print: {...object.print, printerStatus: statusOf(object.print.live)}};
    }
    // Live printer status belongs only to an actively printing project; finished projects never inherit a later job's report.
    if (object.state !== 'printing') return object;
    // A print recorded against a destination that has since become a duplicate reads through its winner.
    const recorded = object.print.destination?.id;
    const destinationId = recorded === undefined ? undefined : this.#deps.printerCatalog?.canonical(recorded) ?? recorded;
    // The printer's last counterpart_print_progress report, as the printer list and the monitor read it:
    // a project read never asks the printer itself.
    const report = destinationId ? this.#deps.printers?.lastReport(destinationId) : undefined;
    if (report) object = {...object, print: {...object.print!, printerStatus: statusOf(report)}};
    // The estimate a print shows is the one the MCP read from its sliced file at print time (saved with the print).
    return object;
  }
  dir(id: string) { return this.#deps.store.dir(id); }

  async passActivity(id: string, index: number): Promise<TouchupActivity[]> {
    if (!Number.isSafeInteger(index) || index < 0) throw new ObjectNotFoundError();
    const pass = (await this.get(id)).passes[index];
    if (!pass) throw new ObjectNotFoundError();
    const lines = pass.activity ?? [];
    const last = lines.at(-1);
    const text = displayedStop(last?.text, pass);
    return last && text && text !== last.text ? [...lines.slice(0, -1), {...last, text}] : lines;
  }

  get defaultPrinterAvailable() { return !!this.#deps.printerCatalog?.setDefault; }

  async setDefaultPrinter(destinationId: string) {
    this.admitSetup();
    const catalog = this.#deps.printerCatalog;
    if (!catalog?.setDefault) throw new InvalidStateError('This computer can’t save a default printer.');
    const listed = catalog.canonical(destinationId);
    if (listed) {
      const identity = printerIdentity(catalog, listed);
      await this.#requirePrintableDestination(listed);
      if (catalog.canonical(destinationId) !== listed || printerIdentity(catalog, listed) !== identity)
        throw new InvalidStateError('That printer changed. Choose the printer again.');
    }
    let saved: boolean;
    try { saved = await catalog.setDefault(destinationId); }
    catch { throw new InvalidStateError('Couldn’t save the default printer. Try again.'); }
    if (!saved) throw new InvalidStateError('That printer is no longer available. Choose another printer.');
    for (const id of [...this.#prewarms.keys()]) this.#cancelPrewarm(id);
    await this.#emit({id: randomUUID(), type: 'settings.changed', data: {keys: ['defaultPrinter']}});
    return this.printers();
  }

  printers(): {defaultDestinationId?: string; destinations: PublicDestination[]} {
    // Metadata reads also come from status/event refreshes with no camera on screen.
    if (this.#deps.printers) return this.#deps.printers.list();
    const catalog = this.#deps.printerCatalog;
    return {defaultDestinationId: catalog?.defaultDestinationId, destinations: catalog?.destinations.map(({id, aliases, name, backend, model, address, source, origin, mcps, folder}) =>
      ({id, ...(aliases ? {aliases} : {}), name, backend, ...(model ? {model} : {}), ...(address ? {address} : {}), source, ...(origin ? {origin} : {}), ...(mcps ? {mcps} : {}), ...(folder ? {folder} : {})})) ?? []};
  }

  /** The listed destination an object's choice stands for now (a duplicate resolves to its winner). */
  #destinationId(object: StmObject): string | undefined {
    const catalog = this.#deps.printerCatalog;
    const chosen = object.printerDestinationId ?? catalog?.defaultDestinationId;
    return chosen === undefined ? undefined : catalog?.canonical(chosen) ?? chosen;
  }

  #savedColourPrinter(object: StmObject) {
    const catalog = this.#deps.printerCatalog;
    if (object.colourPrinterKey) return object.colourPrinterKey;
    // When 'current' is only an installation target, the first listed printer can change on removal.
    // A pre-upgrade tray with no project printer or stable identity has no safe owner in that catalog.
    if (catalog?.placeholder && !object.printerDestinationId) return undefined;
    const bootstrap = catalog?.destinations.length
      ? catalog.destinations.find(destination => destination.source === 'current')?.id ?? 'current'
      : catalog?.defaultDestinationId ?? 'current';
    return printerIdentity(catalog, object.printerDestinationId ?? bootstrap);
  }

  /** Keep saved colours on disk, but expose and use them only on the printer where they were chosen. */
  #settingsForPrinter(object: StmObject, target: string | undefined): StmObject {
    const defaults = object.preferences?.printDefaults;
    if (!defaults?.colour || !target) return object;
    const catalog = this.#deps.printerCatalog;
    const saved = this.#savedColourPrinter(object);
    if (saved === printerIdentity(catalog, target)) return object;
    const {colour: _colour, ...settings} = defaults;
    return {...object, preferences: {...object.preferences, printDefaults: settings}};
  }

  /** Saved defaults are intentional; a historical spool belongs only to its recorded printer. */
  #resolvedPrintDefaults(object: StmObject): PrintSettings | undefined {
    if (object.preferences?.printDefaults !== undefined) return object.preferences.printDefaults;
    const previous = object.print?.settings;
    if (!previous) return undefined;
    const recorded = object.print?.destinationId ?? object.print?.destination?.id;
    const previousPrinter = recorded === undefined ? undefined : this.#deps.printerCatalog?.canonical(recorded) ?? recorded;
    // Layer pauses belong to that print of that model, never to defaults.
    const {pauseBeforeLayers: _pauses, ...settings} = previous;
    if (previousPrinter !== undefined && previousPrinter === this.#destinationId(object)) return settings;
    const {colour: _colour, ...defaults} = settings;
    return defaults;
  }

  /** The selectable spools alone. With none, the MCP's refusal is thrown. */
  async filaments(id: string): Promise<FilamentChoice[]> {
    const {filaments, problem} = await this.filamentMenu(id);
    if (problem) throw new InvalidStateError(problem);
    return filaments;
  }

  /** The MCP chooses the default. A proposed spool and a slot selected by the person are distinct. */
  async filamentMenu(id: string): Promise<FilamentMenu> {
    const object = await this.get(id);
    const target = this.#destinationId(object);
    const feed = await this.#filamentFeed(target);
    const last=await this.#previewForSheet(object,target);
    if (feed === 'single' || feed === 'none') return {filaments: [],...(last && !last.selected.length?{resume:last.controls}:{})};
    if (feed !== 'ams') throw new InvalidStateError('Filament choices are unavailable. Check the printer connection and try again.');
    const preferredMaterial = target ? this.#deps.print?.destinations?.get(target)?.selection?.material : undefined;
    const saved = defaultsForJob(this.#settingsForPrinter(object, target));
    const recorded = object.print?.destinationId ?? object.print?.destination?.id;
    const lastPrinter = recorded && (this.#deps.printerCatalog?.canonical(recorded) ?? recorded);
    const designMaterial = !isMultipart(object) ? await this.#designMaterial(object) : undefined;
    const explicitSaved = !!(saved?.colour && ('material' in saved.colour || 'external' in saved.colour || 'amsSlot' in saved.colour));
    // A previous send is only a hint on that exact design, plate and printer.
    // A new revision is a new intent, even if both models use the same file name.
    const sameDesign = object.print?.versionId
      ? object.print.versionId === (await this.#pageDesign(object))?.id
      : !recordedDesign(object) && !object.versions?.length;
    const previousCandidate = (!saved || object.historicalFeed) && sameDesign && lastPrinter && lastPrinter === target
      && answersLastPrint(object) ? object.print?.spoolDecision?.chosen : undefined;
    const lastSlot=last && !last.version && last.selected.length===1 ? last.selected[0] : undefined;
    const previous = lastSlot ? chosenIdentity(lastSlot) :
      previousCandidate && (!designMaterial || sameMaterialFamily(previousCandidate.material, designMaterial))
        ? previousCandidate : undefined;
    // The override whose preview succeeded takes priority over the design suggestion
    // and over an older print. Never treat a historical slot number as a spool.
    const {proposal, destinationId} = await this.#proposal(object, {filaments: [],
      single: singleRequest(preferredMaterial, lastSlot ? undefined : saved?.colour,
        explicitSaved || lastSlot ? undefined : designMaterial), ...(previous ? {chosen:[previous]} : {})}, {destinationId:target});
    const pick = proposal.single!;
    if (!last && !explicitSaved && !isMultipart(object) && !object.specimen && !object.publishedSelection?.sliced) {
      const recovered=await this.#legacyChoice(object, target, proposal.trays, saved).catch(()=>undefined);
      if(recovered){
        const {slot,controls}=recovered;
        return {resume:controls,filaments:proposal.trays.map(tray=>{
          const {profile:_profile,nozzle:_nozzle,...choice}=ObjectService.#choice(tray,destinationId);
          return {...choice,...(slot===tray.slot?{suggested:true,suggestion:'This spool was used in your last preview.'}:{})};
        }), ...ObjectService.#blocked(proposal,destinationId)};
      }
    }
    const problemCode = proposal.problems[0]?.code;
    const problem = proposal.problems[0]?.message ?? (pick.needsChoice ? pick.note : undefined);
    let spareNotice: string | undefined;
    if (problem && (problemCode === 'material-not-loaded' || problemCode === 'no-spools') && !explicitSaved && designMaterial) {
      const matched = matchLibrarySpares(designMaterial, this.#deps.settings ? await this.spareFilaments() : []);
      if (matched.kind === 'unique') {
        spareNotice = `Load required before printing: ${spareDisplayName(matched.spool)} is in your Filament Library (not loaded on the printer). Preview uses its profile; load it onto a compatible feed or choose a loaded spool to print.`;
      } else if (matched.kind === 'ambiguous') {
        spareNotice = `Multiple Filament Library spools match “${designMaterial}” (${matched.spools.map(spareDisplayName).join(', ')}). Choose the exact spool in Print settings or load one on the printer.`;
      }
    }
    // A rejected saved spool can still leave alternatives for the person to choose.
    const blocking = proposal.trays.length || spareNotice ? undefined : problem;
    if (blocking && !proposal.unavailable?.length) throw new InvalidStateError(blocking);
    const resumed=last && lastSlot && !problem && pick.selectedSlot===lastSlot.slot && stillAvailable(last,proposal.trays);
    const suggested = !problem && (!previous || pick.selectedSlot === previous.slot) && (!lastSlot || resumed)
      ? pick.selectedSlot : undefined;
    // Losing the historical suggestion simply leaves the picker unset. It's not
    // a warning about a different spool the person then chooses on this sheet.
    // Estimate and Print always recheck the actual selection and keep their errors.
    const obsoleteHint = previous && problemCode === 'spool-changed' && proposal.trays.length > 0;
    const notice = spareNotice ?? (!blocking && !obsoleteHint && problem ? problem : undefined);
    return {filaments: proposal.trays.map(tray => {
      const {profile: _profile, nozzle: _nozzle, ...choice} = ObjectService.#choice(tray, destinationId);
      return {...choice, ...(tray.slot === suggested ? {suggested:true, suggestion:pick.note} : {})};
    }), ...(resumed?{resume:last.controls}:{}), ...(notice ? {notice} : {}), ...ObjectService.#blocked(proposal, destinationId, blocking)};
  }

  /**
   * The current 3MF's filaments for the selected plate, and only those, as the printer MCP lists them, overlaid with
   * what the design pass declared (a designed 3MF carries filaments but no colours); the project's declared filament
   * count (slice_stl takes one profile per declared filament); and a version of the model bytes and that answer.
   * Declared colours follow the whole project's filament order. An incomplete list can fill in a uniquely identified
   * filament.
   */
  async #modelData(object: StmObject, override?: {destinationId?: string}): Promise<{filaments: ModelFilament[]; slots: number; version: string; slicedProject?: FilamentProposalInput['slicedProject']}> {
    const bytes = isMultipart(object) && object.current ? await this.#modelBytes(object).catch(() => Buffer.alloc(0)) : Buffer.alloc(0);
    const plateIndex = object.publishedSelection?.plateIndex ?? 0;
    const listed = bytes.length ? await this.#plateFilaments(object, bytes, override) : undefined;
    const plate = listed?.plates.find(item => item.index === plateIndex);
    // `#plateSettled` chooses among the plates a file has. One that still isn't there never becomes another one unsaid.
    if (listed?.plates.length && !plate)
      throw new InvalidStateError('Your printer service doesn’t find this model’s chosen plate in its file, so nothing was sliced or sent. Check for an update in Settings → Printers, then open Print again.');
    // The design, the plate, the MCP's answer and the declared colours are part of the version: choices made for one
    // plate (or before a redesign that left a byte-identical 3MF) must not validate.
    const design = bytes.length ? await this.#revision(object, bytes) : undefined;
    const version = createHash('sha256').update(bytes)
      .update(`|plate:${plateIndex}|filaments:${JSON.stringify(plate?.filaments ?? [])}|declared:${JSON.stringify(object.current?.filaments ?? [])}${design ? `|design:${design.id}` : ''}`).digest('hex');
    const fromFile: ModelFilament[] = (plate?.filaments ?? []).map(({filamentId: _id, ...filament}) => filament);
    const declared = object.current?.filaments ?? [];
    // The filaments the design prints with. One a pass made has all its plates', whichever is chosen and whether or not
    // there is a choice: a 3MF that keeps no filament settings (both MCPs write and read one) says how many nowhere else.
    const generated = madeByPass(object);
    const {count: slots, lookup} = listed && generated ? designFilaments(declared, listed)
      : declaredFilaments(declared, fromFile, listed?.projectFilaments?.length ?? 0);
    if (object.current?.arrangedPlate) {
      // A 3MF reader may name only the first of several objects sharing
      // an extruder. Show the whole group, matched by index, never by title.
      if (!slots || slots !== declared.length || slots !== fromFile.length ||
          fromFile.some((entry,i) => entry.index !== i + 1))
        throw new InvalidStateError('The plate’s colour groups no longer match its models. Recreate it with Print Together.');
      return {filaments:fromFile.map((entry,i) => ({...entry, name:declared[i]!.name ?? entry.name})),slots,version};
    }
    if (!fromFile.length) return {filaments: [], slots: 0, version};
    // A generated single-filament multi-object 3MF (kept as a 3MF for per-object Skip Object)
    // still inherits its declared PURPOSE material when the 3MF itself omitted materials=[...].
    const singleDesignMaterial = generated && !plate?.sliced && fromFile.length === 1 && !fromFile[0]!.material
      ? await this.#declaredDesignMaterial(object)
      : undefined;
    const filaments = fromFile.map(filament => {
      const declaredEntry = lookup(filament.name, filament.index);
      // Use the same colour as the part mesh for a generated design. A sliced file keeps its own settings.
      const colour = generated && !plate?.sliced ? declaredEntry?.colour ?? filament.colour : filament.colour ?? declaredEntry?.colour;
      const material = filament.material ?? declaredEntry?.material ?? singleDesignMaterial;
      return {index: filament.index,
        ...((filament.name ?? declaredEntry?.name) ? {name: filament.name ?? declaredEntry!.name} : {}),
        ...(colour ? {colour} : {}),
        ...(material ? {material} : {})};
    });
    return {filaments, slots, version, ...(object.publishedSelection?.sliced ? {slicedProject:{bytes, plateIndex}} : {})};
  }

  /**
   * The model's plates with their filaments from the MCP the project prints with (`list_3mf_plates`, no pictures).
   * Undefined when there is no printer MCP to ask; an MCP that lists no filaments per plate is one to update.
   */
  async #plateFilaments(object: StmObject, bytes: Buffer, override?: {destinationId?: string},
      job?: {runner: NonNullable<ObjectServiceDeps['print']>['services']['runner']; signal?: AbortSignal}): Promise<McpModelPlates | undefined> {
    const destinationId = override ? override.destinationId : this.#destinationId(object);
    const services = destinationId ? this.#deps.print?.destinations?.get(destinationId) : this.#deps.print?.services;
    const runner = job?.runner ?? services?.runner;
    if (!runner?.modelPlates || !object.current) return undefined;
    // The session's generation is in the key: after an Update or Move the new MCP is asked again. It is read before
    // the call, so a reply from the old process can only fill the old generation's entry, and isn't kept at all
    // when a restart happened meanwhile.
    const generation = runner.session?.generation ?? 0;
    const key = `${destinationId ?? ''}|${runner.backend}|${generation}|${createHash('sha256').update(bytes).digest('hex')}`;
    const kept = this.#listedPlates.get(key);
    if (kept) return kept;
    const modelPath = join(this.#deps.store.dir(object.id), object.current.model);
    let pending = this.#listingPlates.get(key);
    if (!pending) {
      const timeout = AbortSignal.timeout(60_000);
      pending = (async () => {
        let listed: McpModelPlates;
        try { listed = await runner.modelPlates!({modelPath, thumbnails: false, signal: timeout}); }
        catch (error) {
          if (error instanceof PrinterMcpError && error.code === 'plates-unsupported') throw new McpUpdateNeeded(plateFilamentsUnavailable(runner.backend));
          throw new InvalidStateError('Couldn’t read this model’s plates. Check your printer service in Settings → Printers and try again.');
        }
        if (listed.plates.some(plate => !plate.filaments)) throw new McpUpdateNeeded(plateFilamentsUnavailable(runner.backend));
        // A pass can replace the file while the MCP reads it: what it read must be the bytes this is kept for.
        const unchanged = await readModelFile(modelPath).then(now => now.equals(bytes), () => false);
        if (unchanged && (runner.session?.generation ?? 0) === generation) this.#listedPlates.set(key, listed);
        if (this.#listedPlates.size > 32) this.#listedPlates.delete(this.#listedPlates.keys().next().value!);
        return listed;
      })();
      this.#listingPlates.set(key, pending);
      const clear = () => { if (this.#listingPlates.get(key) === pending) this.#listingPlates.delete(key); };
      void pending.then(clear, clear);
    }
    const signal = job?.signal;
    if (!signal) return pending;
    if (signal.aborted) throw signal.reason;
    return await new Promise<McpModelPlates>((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, {once: true});
      pending!.then(
        value => { signal.removeEventListener('abort', onAbort); resolve(value); },
        error => { signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  }

  /** Whether this object's printer reports AMS trays at all. */
  #amsAvailable(object: StmObject, override?: {destinationId?: string}): boolean {
    const destinationId = override ? override.destinationId : this.#destinationId(object);
    const services = destinationId ? this.#deps.print?.destinations?.get(destinationId) : this.#deps.print?.services;
    const capabilities = destinationId ? this.#deps.printers?.capabilities(destinationId) : undefined;
    return !!services?.runner.filaments && !capabilities?.statusOnly && capabilities?.filaments === 'ams';
  }

  /**
   * The printer MCP's spool proposal for this model (`counterpart_propose_filaments`), read from the printer the
   * print goes to. The companion keeps no colour matching of its own.
   */
  async #proposal(object: StmObject, input: FilamentProposalInput, override?: {destinationId?: string}): Promise<{proposal: FilamentProposal; destinationId: string}> {
    const destinationId = override ? override.destinationId : this.#destinationId(object);
    const services = destinationId ? this.#deps.print?.destinations?.get(destinationId) : this.#deps.print?.services;
    if (!services) throw new InvalidStateError('Filament choices are unavailable for this printer. Open the model in your slicer to choose a material.');
    if (!services.runner.proposeFilaments) throw new McpUpdateNeeded(filamentProposalUnavailable(services.runner.backend));
    let value: unknown;
    // Use the same label snapshot for the proposal and profile menu. The MCP
    // resolves library display matches against live stock. No measured data or
    // custom slicer settings cross this boundary until a profile is chosen.
    const labels = !input.sliced && !input.slicedProject && (input.filaments.length || input.single)
      ? await this.#deps.settings?.spares() : undefined;
    try { value = await services.runner.proposeFilaments(labels?.length
      ? {...input, libraryLabels:labels.map(libraryLabel)} : input); }
    catch (error) {
      if (error instanceof PrinterMcpError && error.code === 'filament-proposal-unavailable') throw new McpUpdateNeeded(filamentProposalUnavailable(services.runner.backend));
      if (error instanceof PrinterMcpError && error.detail) {
        const route = services.runner.session?.config ?? (destinationId && this.#deps.printerCatalog?.resolve(destinationId));
        const detail = publicTouchupText(error.detail, route ? route.process.env : undefined);
        if (detail) throw new InvalidStateError(this.#publicText(detail));
      }
      throw new InvalidStateError('Couldn’t read the printer’s filament. Check its connection and try again.');
    }
    const proposal = readFilamentProposal(value);
    if (!proposal || (input.single && !proposal.single)) throw new McpUpdateNeeded(filamentProposalUnavailable(services.runner.backend));
    if (conflictingSpools(proposal))
      throw new ConflictingSpoolsError(proposal.problems[0]?.message ?? 'The printer service reported conflicting spools. Refresh the loaded spools and try again.');
    await this.#libraryProfiles(proposal,services.runner,labels);
    return {proposal, destinationId: destinationId ?? 'default'};
  }

  /** What the sheet shows of the spools this printer can't use, and the refusal when that leaves nothing to choose. */
  static #blocked({unavailable}: FilamentProposal, destinationId: string, problem?: string): BlockedSpools {
    return {...(unavailable ? {unavailable: unavailable.map(tray => ({...tray, destinationId}))} : {}), ...(problem ? {problem} : {})};
  }

  /** A spool from the MCP's proposal, as the print sheet and the dispatch recheck read it. */
  static #choice(tray: ProposalTray, destinationId: string): LiveFilament {
    // The MCP's own colour and opacity, unchanged: the sheet sends it back as the spool's identity.
    return {slot: tray.slot, colour: tray.colour, ...(tray.opacity ? {opacity: tray.opacity} : {}), material: tray.material, filamentId: tray.filamentId,
      ...(tray[checkedLibrary] ? {compatibleLibraryIds:tray.compatibleLibraryIds, [checkedLibrary]:tray[checkedLibrary]} : {}),
      destinationId, name: tray.name, label: tray.label, feed: tray.feed, ...(tray.profile ? {profile: tray.profile} : {}),
      ...(tray.manualFeedNote ? {manualFeedNote: tray.manualFeedNote} : {}),
      ...(tray.nozzle ? {nozzle:tray.nozzle} : {})};
  }

  /** The print sheet's colour rows for a multi-part model: its filaments, the loaded spools, and the MCP's proposal for each. */
  async colourMapping(id: string): Promise<ColourMapping> {
    return this.#colourMapping(id);
  }
  async #colourMapping(id: string, opts?: {readOnly?: boolean}): Promise<ColourMapping> {
    // Its rows, and the model version its choices carry, are the settled plate's: the estimate and Print read the same one.
    const object = opts?.readOnly ? await this.get(id) : await this.#plateSettled(id);
    const target = {destinationId: this.#destinationId(object)};
    if (await this.#monitoring(target.destinationId)) return {filaments: [], trays: []};
    const {filaments: model, version, slicedProject} = await this.#modelData(object, target);
    if (!this.#amsAvailable(object, target) && object.current?.arrangedPlate)
      throw new InvalidStateError('Choose a printer that can map this plate’s spools.');
    if (!model.length || !this.#amsAvailable(object, target)) return {filaments: [], trays: []};
    const sliced = !!object.publishedSelection?.sliced;
    const last=await this.#previewForSheet(object,target.destinationId);
    const choices=last?.version===version && last?.selected.length===model.length ?
      last.selected.map((tray,i)=>chosenIdentity(tray,model[i]!.index)) : undefined;
    const plate={filaments:model.map(proposalFilament),sliced,...(slicedProject && {slicedProject})};
    const attempt = await this.#proposal(object, {...plate,...(choices?{chosen:choices}:{})}, target);
    // A previous preview is a suggestion. If its spools disappeared, ask the printer
    // for the plate's current choices or actual refusal. Never retry an explicit print.
    const stale = !!choices && attempt.proposal.problems.some(p=>p.code==='spool-changed');
    const {proposal, destinationId} = stale ? await this.#proposal(object, plate, target) : attempt;
    const resumed=!stale && last && choices && !proposal.problems.length && stillAvailable(last,proposal.trays) &&
      choices.every(choice=>proposal.mapping?.some(row=>row.index===choice.index && row.slot===choice.slot));
    // No choices can repair an empty menu or a missing required material
    // in an already-sliced project. Keep the printer's explanation for Retry,
    // beside the blocked spools when the MCP lists them.
    const blocking = !proposal.trays.length ? proposal.problems[0]?.message : proposal.proposal.some(row => row.verdict === 'none')
      ? proposal.problems.find(problem => problem.code !== 'choices-incomplete')?.message : undefined;
    if (blocking && !proposal.unavailable?.length) throw new InvalidStateError(blocking);
    const rows = new Map(proposal.proposal.map(row => [row.index, row]));
    return {
      ...(resumed?{resume:last.controls}:{}),
      filaments: model.map((filament,i) => {
        const row = rows.get(filament.index);
        if (resumed && choices?.[i]?.slot!==row?.slot)
          return {...filament,slot:choices![i]!.slot,note:'From the last preview.'};
        const note = row?.note ?? proposal.problems.find(problem => problem.code === 'choices-incomplete' && problem.index === filament.index)?.message;
        return {...filament, ...(row ? {
          ...(row.slot !== undefined ? {slot: row.slot} : {}),
          ...(row.distance !== undefined ? {distance: row.distance} : {}),
          ...(row.materialMismatch ? {materialMismatch: true} : {}),
          ...(row.verdict === 'no-colour' ? {guessed: true} : {}),
          verdict: row.verdict, ...(note ? {note} : {}),
        } : {})};
      }),
      // The MCP lists only spools it can use for this model: for an unsliced one, those it can slice with.
      trays: proposal.trays.map(tray => { const {profile: _profile, nozzle: _nozzle, ...choice} = ObjectService.#choice(tray, destinationId); return choice; }),
      ...(proposal.mixedFeeds ? {mixedFeeds:true} : {}),
      modelVersion: version,
      ...ObjectService.#blocked(proposal, destinationId, blocking),
    };
  }

  /**
   * A multi-part 3MF's spools as the MCP's selection and slicing options: the sheet's choices, checked by the
   * MCP against what is loaded now, or the MCP's proposal. Undefined when the model's filaments can't be read,
   * or (with no explicit choices) when the printer's filament can't be read: the MCP's own defaults then apply.
   */
  async #multipartColour(object: StmObject, options: PrintOptions, selection: PrinterSelection | undefined,
      _backend: PrinterHandoffConfig['backend'], destinationOverride?: {destinationId?: string}): Promise<JobColour | undefined> {
    const {filaments: model, slots, version, slicedProject} = await this.#modelData(object, destinationOverride);
    // Explicit choices are validated even when this model's filaments can't be read:
    // falling back to the MCP's defaults would silently drop the person's spools.
    if (options.filaments && (options.filamentsModelVersion !== version || !model.length))
      throw new InvalidStateError(options.filamentsModelVersion
        ? 'The model changed since you chose its spools. Reopen the print sheet and check the colours.'
        : 'These spool choices carry no model version. Reopen the print sheet and choose the spools again.');
    if (!model.length) return undefined;
    // A printer that reports no AMS has one spool for every part: the MCP's own selection prints it, as before.
    if (!options.filaments && !this.#amsAvailable(object, destinationOverride)) {
      if (object.current?.arrangedPlate) throw new InvalidStateError('Choose a printer that can map this plate’s spools.');
      return undefined;
    }
    if (options.filaments && options.filaments.length !== model.length)
      throw new InvalidStateError('Choose a spool for every colour in this model, then try again.');
    const sliced = !!object.publishedSelection?.sliced;
    const plate = {filaments: model.map(proposalFilament), sliced, ...(slicedProject && {slicedProject})};
    let result: {proposal: FilamentProposal; destinationId: string};
    try {
      result = await this.#proposal(object, {...plate,
        ...(options.filaments ? {chosen: options.filaments.map((choice, i) => chosenIdentity(choice, model[i]!.index))} : {})},
        destinationOverride);
    } catch (error) {
      // An MCP without the proposal asks for its update, chosen spools or not: never a silent fallback to its defaults.
      // A proposal for a sliced plate can refuse the file itself. Never lose that result on a default choice.
      if (sliced || object.current?.arrangedPlate || options.filaments || error instanceof McpUpdateNeeded || error instanceof ConflictingSpoolsError) throw error;
      return undefined;
    }
    const {proposal, destinationId} = result;
    if (options.filaments?.some(choice => choice.destinationId !== destinationId))
      throw new InvalidStateError('A chosen filament changed. Choose the current spools and try again.');
    const [problem] = proposal.problems;
    // The MCP's refusal, in its words: the companion never decides which of its problems may be ignored.
    if (problem) throw new InvalidStateError(problem.message);
    if (!proposal.mapping) {
      if (object.current?.arrangedPlate) throw new InvalidStateError('Choose a spool for every colour on this plate.');
      // The MCP's own selection could take a spool it just listed as blocked.
      if (proposal.unavailable?.length) throw new InvalidStateError('Choose a spool for every colour in this model, then try again.');
      return undefined;
    }
    const trays = new Map(proposal.trays.map(tray => [tray.slot, ObjectService.#choice(tray, destinationId)]));
    const byIndex = new Map(proposal.mapping.flatMap(entry => trays.has(entry.slot) ? [[entry.index, trays.get(entry.slot)!] as const] : []));
    const first = byIndex.get(model[0]!.index);
    if (!first || byIndex.size !== proposal.mapping.length || trays.size !== proposal.trays.length ||
        proposal.mapping.some(entry => entry.index > slots) || model.some(filament => !byIndex.has(filament.index)))
      throw new InvalidStateError('The printer service returned an incomplete spool mapping. Reopen the print sheet and try again.');
    // Slicing takes one profile per declared filament, used or not; the printer is sent a tray only for the filaments
    // this plate prints and -1 for the rest, as Bambu Studio sends it (the MCP's to apply).
    const at = (index: number) => byIndex.get(index) ?? first;
    const loading = model.flatMap(({index}, i) => {
      const tray = at(index);
      checkLoading(tray, options.filaments?.[i], !!options.sliceSha256);
      return tray.manualFeedNote ? [{index, note:tray.manualFeedNote}] : [];
    });
    const amsMapping = Array.from({length: slots}, (_, i) => byIndex.get(i + 1)?.slot ?? -1);
    const feeds = new Map(proposal.trays.map(tray => [tray.slot, tray.feed]));
    // Stick to the same printer and the same proposal contract at every check.
    // A display inventory can be cached and uses different ids for some feeds.
    const identities = [...byIndex].sort(([a],[b]) => a-b).map(([index, tray]) => expectedSpool(tray, index));
    const chosen = model.map(({index}) => chosenIdentity(at(index), index));
    const recheck = async () => {
      const fresh = await this.#proposal(object, {...plate, chosen}, destinationOverride);
      const current = fresh.proposal;
      const checked = new Map(current.trays.map(t => [t.slot, t]));
      const mapped = new Map(current.mapping?.map(row => [row.index, row.slot]));
      if (fresh.destinationId !== destinationId || current.problems.length || checked.size !== current.trays.length ||
          current.sliceDiameter !== proposal.sliceDiameter || current.processDiameter !== proposal.processDiameter ||
          mapped.size !== current.mapping?.length || mapped.size !== byIndex.size || identities.some(previous => {
            const tray = checked.get(previous.slot), expected = at(previous.index);
            return mapped.get(previous.index) !== previous.slot || !tray || tray.colour.toUpperCase() !== previous.colour.toUpperCase()
              || tray.material !== previous.material || tray.filamentId !== previous.filamentId || tray.feed !== expected.feed
              || tray.manualFeedNote !== expected.manualFeedNote
              || (!sliced && (!tray.sliceable || tray.profile !== expected.profile ||
                tray.nozzle?.diameter !== expected.nozzle?.diameter || tray.nozzle?.flow !== expected.nozzle?.flow));
          })) throw new InvalidStateError('A chosen spool or profile changed before printing started. Nothing was sent. Reopen the print sheet and check the colours.');
    };
    const multipart = {processDiameter:proposal.processDiameter, modelTrays:model.map(({index})=>at(index)), identities, recheck, ...(loading.length ? {loading} : {}), spools:spools(model.map(({index}) => spool(at(index), index)))};
    const mapped: PrinterSelection = {...selection,
      useAms: model.some(filament => feeds.get(at(filament.index).slot) === 'ams'),
      amsMapping, amsSlots: undefined, autoMatchAms: false};
    if (sliced) return {selection: mapped, multipart};
    const ordered = Array.from({length: slots}, (_, i) => at(i + 1));
    if (ordered.some(tray => !tray.profile))
      throw new InvalidStateError('A chosen spool has no slicing profile on this Mac. Choose another spool.');
    const filamentNozzles = ordered.flatMap(tray => tray.nozzle ? [tray.nozzle] : []);
    if (filamentNozzles.length && filamentNozzles.length !== slots)
      throw new InvalidStateError('A selected nozzle could not be read. Reload the printer’s spools.');
    if (proposal.sliceDiameter !== undefined) mapped.nozzleDiameterMm = proposal.sliceDiameter;

    let customFilaments: (ReturnType<typeof toCustomFilamentSpec> | null)[] | undefined;
    let customRecheck: (() => Promise<void>) | undefined;
    if (options.libraryFilamentIds?.some(Boolean)) {
      if (options.libraryFilamentIds.length !== model.length)
        throw new InvalidStateError('Custom filament profiles must match the model’s colours.');
      const resolvedBySlot = new Map<number, {id: string; fingerprint: string; spec: ReturnType<typeof toCustomFilamentSpec>}>();
      for (let i = 0; i < model.length; i++) {
        const libId = options.libraryFilamentIds[i];
        if (!libId) continue;
        const libSpool = await this.#resolveLibrarySpool(libId);
        const liveTray = at(model[i]!.index);
        assertLibraryCompatibleWithLoaded(libSpool, liveTray.material, liveTray);
        resolvedBySlot.set(model[i]!.index, {id: libId, fingerprint: libraryFilamentFingerprint(libSpool), spec: toCustomFilamentSpec(libSpool,liveTray)});
      }
      customFilaments = Array.from({length: slots}, (_, i) => resolvedBySlot.get(i + 1)?.spec ?? null);
      customRecheck = async () => {
        for (const [idx, expected] of resolvedBySlot) {
          const currentSpool = await this.#resolveLibrarySpool(expected.id);
          assertLibraryCompatibleWithLoaded(currentSpool, at(idx).material, at(idx));
          if (libraryFilamentFingerprint(currentSpool) !== expected.fingerprint)
            throw new InvalidStateError('A Filament Library profile changed after previewing. Reopen Print and check the preview.');
        }
      };
    }
    const finalMultipart = customRecheck
      ? {...multipart, recheck: async () => { await multipart.recheck(); await customRecheck!(); }}
      : multipart;
    return {selection: mapped, multipart: finalMultipart, slicer: {
      ...(filamentNozzles.length ? {filamentNozzles} : {}),
      loadFilaments: ordered.map(tray => tray.profile!).join(';'),
      ...(customFilaments ? {customFilaments} : {}),
      filamentColours: ordered.map(tray => slicerColour(tray.colour)).join(';'),
    }};
  }

  selectPrinter(id: string, destinationId: string): Promise<StmObject> {
    this.#cancelPrewarm(id);
    return this.#gate(id, async () => {
      const object = await this.get(id), catalog = this.#deps.printerCatalog;
      if (object.state === 'touching-up' || object.state === 'printing') throw new InvalidStateError('Wait until the current step finishes before changing printers.');
      const chosen = catalog?.canonical(destinationId);
      if (!chosen || !catalog?.destinations.some(destination => destination.id === chosen) || !catalog.resolve(chosen))
        throw new InvalidStateError('That printer is no longer available. Choose another printer.');
      const updated = await this.#deps.store.update(id, o => {
        const moved = this.#destinationId(o) !== chosen;
        const owner = this.#savedColourPrinter(o);
        const {colour, ...defaults} = o.preferences?.printDefaults ?? {};
        return {...o, printerDestinationId: chosen, ...(colour && (moved || !owner)
          ? {colourPrinterKey: undefined, historicalFeed: undefined, preferences: {...o.preferences, printDefaults: defaults}}
          : colour ? {colourPrinterKey: owner} : {}), ...(moved ? forgetOwnSettings(o) : {})};
      });
      return this.#emitChanged(this.#settingsForPrinter(updated, chosen));
    });
  }

  /** An unsent draft may change; once a pass starts its original request is part of the history. */
  updateDraft(id: string, patch: {instructions?: string; kind?: 'fit' | 'copy'; fit?: Fit | null}): Promise<StmObject> {
    return this.#gate(id, async () => {
      const object = await this.get(id);
      if (object.state !== 'new') throw new InvalidStateError('The description cannot change after work starts. Send a correction instead.');
      if (patch.kind !== undefined && object.kind === 'published')
        throw new InvalidStateError('A published model project can’t become a copy or a new design. Start a new project instead.');
      return this.#emitChanged(await this.#deps.store.update(id, current => {
        const next = {...current,
          ...(patch.instructions !== undefined ? {instructions: patch.instructions.trim() || undefined} : {}),
          ...(patch.kind !== undefined ? {kind: patch.kind} : {}),
          ...(patch.fit !== undefined ? {fit: patch.fit ?? undefined} : {})};
        // A draft that stops being a fit keeps no fit choice.
        return next.kind === 'fit' ? next : {...next, fit: undefined};
      }));
    });
  }
  updateInstructions(id: string, instructions: string): Promise<StmObject> {
    return this.updateDraft(id, {instructions});
  }

  /** Phone uploads currently executing (`inFlight`) and debounced UI/event receiving state (`#receiving`). */
  readonly #receivingInFlight = new Map<string, number>();
  readonly #receiving = new Set<string>();
  readonly #receivingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Whether a phone upload for any project is actively in flight right now (for relaunch gating). */
  receivingAny(): boolean { return this.#receivingInFlight.size > 0; }
  receiving(id: string): boolean { return this.#receiving.has(id); }
  #clearReceivingDebounce(id: string): void {
    const timer = this.#receivingTimers.get(id);
    if (timer) { clearTimeout(timer); this.#receivingTimers.delete(id); }
  }
  /**
   * Counts one phone upload while its body arrives and is stored. The companion keeps no other trace of an upload in
   * progress (bodies are read whole before a file is written), so this is how the Mac tells a send from a draft.
   * Debounces the `1 -> 0` drop so rapid sequential photo uploads stay steady without emitting two events per photo.
   */
  async receive<T>(id: string, work: () => Promise<T>): Promise<T> {
    if (this.#deps.printGate?.restarting()) throw new InvalidStateError('Counterpart is restarting. Send the scan again in a moment.');
    const before = this.#receivingInFlight.get(id) ?? 0;
    this.#receivingInFlight.set(id, before + 1);
    this.#clearReceivingDebounce(id);
    const wasReceiving = this.#receiving.has(id);
    this.#receiving.add(id);
    try {
      if (!wasReceiving) await this.#draftChanged(id);
      return await work();
    }
    finally {
      const left = (this.#receivingInFlight.get(id) ?? 1) - 1;
      if (left > 0) this.#receivingInFlight.set(id, left);
      else {
        this.#receivingInFlight.delete(id);
        const debounceMs = this.#deps.receiveDebounceMs ?? 2000;
        if (this.#closed || debounceMs <= 0) {
          this.#receiving.delete(id);
          await this.#draftChanged(id);
        } else {
          const timer = setTimeout(() => {
            this.#receivingTimers.delete(id);
            if (this.#closed || (this.#receivingInFlight.get(id) ?? 0) > 0) return;
            this.#receiving.delete(id);
            void this.#draftChanged(id).catch(() => undefined);
          }, debounceMs);
          timer.unref?.();
          this.#receivingTimers.set(id, timer);
        }
      }
    }
  }
  /** Refresh draft controls when a transfer begins or ends, including a resumed walk-around. */
  async #draftChanged(id: string): Promise<void> {
    const object = await this.#deps.store.snapshot(id).catch(() => undefined);
    if (object?.state === 'new' && (!hasFiles(object) || (object.captureDeclared && (object.capture?.length ?? 0) < object.captureDeclared.images.length)))
      await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: ['receiving']}});
  }

  /** `preview`: the phone's own on-device model, kept as a preview of a capture, never mistaken for a full scan. */
  addScan(id: string, name: string, bytes: Buffer, options: {preview?: boolean} = {}, sender?: string): Promise<StmObject> {
    return this.#gate(id, () => this.#addScan(id, name, bytes, options, sender));
  }
  async #addScan(id: string, name: string, bytes: Buffer, options: {preview?: boolean} = {}, sender?: string): Promise<StmObject> {
    const object = await this.get(id);
    requireCaptureSender(object, sender);
    if (object.state !== 'new') throw new InvalidStateError('The scan can only be added before the touch-up starts.');
    await this.#deps.store.addFile(id, 'scan', name, bytes);
    return this.#emitChanged(await this.#deps.store.update(id, o => ({...o, scan: name, ...(options.preview ? {scanSource: 'phone-preview' as const} : {})})));
  }

  /**
   * A walk-around's every image, named before the phone sends any of them (`source: 'object-capture'`). Until a start
   * with the same manifest or an explicitly confirmed partial start, no pass runs. Frames outside the list are refused.
   */
  declareCapture(id: string, value: unknown, sender?: string): Promise<StmObject> {
    return this.#gate(id, async () => {
      const manifest = parseCaptureManifest(value);
      if (manifest.source !== 'object-capture') throw new InvalidCaptureManifestError();
      if (!this.objectCaptureImages) throw new InvalidStateError(SCANS_NEED_A_MAC);
      const object = await this.get(id);
      // A send resumed after its start already went through (the reply was lost) changes nothing.
      if (object.state !== 'new' && object.captureCompletion?.source === 'object-capture'
          && JSON.stringify([...(object.capture ?? [])].sort()) === JSON.stringify(manifest.images)) return object;
      // A project asking for photos with no model yet takes one too (#825): it started from its words while the scan was on the phone.
      if (!takesScan(object)) throw new InvalidStateError('The scan can only be added before the touch-up starts.');
      const run = captureRun(value);
      const current = object.captureDeclared;
      // A resuming phone can skip frames already here. Two runs use the
      // same file names, so a different run must start with an empty set.
      if (current && ((current.deviceId && current.deviceId !== sender) || run !== current.run
          || JSON.stringify(manifest.images) !== JSON.stringify(current.images))) {
        if (object.scan || await this.#captureArriving(object)) throw new InvalidStateError(NOT_THIS_SCAN);
        await this.#dropCapture(id);
      }
      return this.#emitChanged(await this.#deps.store.update(id, o => ({...o, captureDeclared: {source: 'object-capture' as const, images: manifest.images, ...(run ? {run} : {}), ...(sender ? {deviceId: sender} : {}), atMs: this.#now()}})));
    });
  }

  /**
   * A walk-around taken off before its touch-up starts: the declared list and every frame of it that came are dropped,
   * so the project designs from its words, or a newer scan arrives clean. The phone skips frames the Mac already has by
   * name, and every run names them alike (0000.heic…), so a newer scan must never meet an older one's frames.
   * Only the walk-around named (review of #819): its run, or, declared by a phone before runs were named, its exact
   * list. Another device's newer one is refused, and capture data nobody declared (an in-hand or Android scan still
   * arriving) is never touched.
   */
  forgetCapture(id: string, identity: unknown, sender?: string): Promise<StmObject> {
    return this.#gate(id, async () => {
      if (!this.objectCaptureImages) throw new InvalidStateError(SCANS_NEED_A_MAC);
      const named = forgetIdentity(identity);
      const object = await this.get(id);
      requireCaptureSender(object, sender);
      if (!takesScan(object) || object.scan) throw new InvalidStateError('The scan can only be changed before the touch-up starts.');
      const declared = object.captureDeclared;
      if (!declared) return object;
      if (declared.run ? declared.run !== named.run : JSON.stringify(declared.images) !== JSON.stringify(named.images)) {
        throw new InvalidStateError(NOT_THIS_SCAN);
      }
      return this.#emitChanged(await this.#dropCapture(id));
    });
  }

  /**
   * A declared walk-around and everything of it that came: its list, frames, depth, camera and completion. A pass would
   * otherwise refuse while it is declared (`#requireCaptureCompletion`) or rebuild from whatever frames are left. Used by
   * a forget, and by an answer once the scan has stopped coming (review of #831, F2).
   */
  async #dropCapture(id: string): Promise<StmObject> {
    await rm(join(this.dir(id), 'capture'), {recursive: true, force: true});
    await clearReconstructionInputs(this.dir(id));
    return this.#deps.store.update(id, o => ({...o, captureDeclared: undefined, capture: undefined,
      captureDepth: undefined, captureCamera: undefined, captureCompletion: undefined, reconstructionReview: undefined}));
  }

  #now(): number { return this.#deps.now?.() ?? Date.now(); }

  /** Called inside the project gate. Give legacy partial scans one full lease, once. */
  async #captureArriving(object: StmObject): Promise<boolean> {
    const current = object.captureDeclared;
    if (!current) return false;
    const now = this.#now();
    if (current.atMs !== undefined) return now - current.atMs < CAPTURE_LEASE_MS;
    if (!object.capture?.length) return false;
    await this.#deps.store.update(object.id, o => o.captureDeclared
      ? {...o, captureDeclared: {...o.captureDeclared, atMs: o.captureDeclared.atMs ?? now}} : o);
    return true;
  }

  /** One photo of a handheld scan (the object turned in front of a still phone). */
  addCapturePhoto(id: string, name: string, bytes: Buffer, sender?: string): Promise<StmObject> {
    return this.#gate(id, async () => {
      const object = await this.get(id);
      requireCaptureSender(object, sender);
      if (!takesScan(object) || object.scan) throw new InvalidStateError('The scan can only be added before the touch-up starts.');
      if (object.captureDeclared && !object.captureDeclared.images.includes(name)) throw new InvalidStateError("That photo isn't part of this scan. Resume sending it from the phone that recorded it.");
      // Replacing capture photos invalidates camera metadata bound to the old bytes.
      if (object.captureCamera) {
        await clearReconstructionInputs(this.dir(id));
        await this.#deps.store.update(id, o => ({...o, captureCamera: undefined, reconstructionReview: undefined}));
      }
      if (object.captureCompletion) await this.#deps.store.update(id, o => ({...o, captureCompletion: undefined}));
      await this.#deps.store.addFile(id, 'capture', name, bytes);
      return this.#emitChanged(await this.#deps.store.update(id, o => {
        const capture = o.capture ?? [];
        return {...o, capture: capture.includes(name) ? capture : [...capture, name], captureCompletion: undefined,
          ...(o.captureDeclared ? {captureDeclared: {...o.captureDeclared, atMs: this.#now()}} : {})};
      }));
    });
  }

  /**
   * capture-camera v1 for the saved capture photos (Android ARCore centres and
   * intrinsics). Only before start; every frame is bound to the exact saved
   * bytes, and the frame set must be exactly the captured set.
   */
  addCaptureCamera(id: string, value: unknown, sender?: string): Promise<StmObject> {
    return this.#gate(id, async () => {
      const object = await this.get(id);
      requireCaptureSender(object, sender);
      if (!takesScan(object) || object.scan) throw new InvalidStateError('Camera information can only be added before the touch-up starts.');
      const camera = await validateCaptureCamera(value, join(this.dir(id), 'capture'), object.capture ?? []);
      // Store exactly what was validated; the digest binds those bytes to the completion.
      const stored = Buffer.from(JSON.stringify(camera, null, 2) + '\n', 'utf8');
      await writeCaptureCamera(this.dir(id), camera);
      // Review R5: the camera file is the scan still arriving, so it renews the lease as a frame does.
      return this.#emitChanged(await this.#deps.store.update(id, o => ({...o,
        captureCamera: {sha256: captureCameraDigest(stored), frameCount: camera.frames.length},
        captureCompletion: undefined,
        ...(o.captureDeclared ? {captureDeclared: {...o.captureDeclared, atMs: this.#now()}} : {})})));
    });
  }

  /** A lossless depth payload paired with a numbered RGB frame; retries retain the same identity. */
  addCaptureDepth(id: string, name: string, bytes: Buffer, sender?: string): Promise<StmObject> {
    return this.#gate(id, async () => {
      if (!/^[0-9]{4}\.depth\.plist$/.test(name) || bytes.length < 8 || bytes.subarray(0, 8).toString('ascii') !== 'bplist00')
        throw new Error('Invalid file name');
      const object = await this.get(id);
      requireCaptureSender(object, sender);
      if (!takesScan(object) || object.scan) throw new InvalidStateError('Depth can only be added before reconstruction starts.');
      if (object.captureCompletion) await this.#deps.store.update(id, o => ({...o, captureCompletion: undefined}));
      await this.#deps.store.addFile(id, 'capture', name, bytes);
      return this.#emitChanged(await this.#deps.store.update(id, o => ({...o,
        captureDepth: o.captureDepth?.includes(name) ? o.captureDepth : [...(o.captureDepth ?? []), name],
        captureCompletion: undefined,
        ...(o.captureDeclared ? {captureDeclared: {...o.captureDeclared, atMs: this.#now()}} : {}),
      })));
    });
  }

  /** Photos are welcome at any time; one added while a pass runs is used by the next pass ("late photos"). */
  addPhoto(id: string, name: string, bytes: Buffer, forMessage = false): Promise<StmObject> {
    return this.addPhotoReceipt(id, name, bytes, forMessage).then(receipt => receipt.object);
  }
  /** Like `addPhoto`, also returning the allocated filename (which may be renamed if distinct bytes collide with an existing photo). */
  addPhotoReceipt(id: string, name: string, bytes: Buffer, forMessage = false): Promise<{object: StmObject; photoName: string}> {
    return this.#addPhotoReceipt(id, name, bytes, forMessage, {waitForBring: true, deduplicate: true, normalizeName: false});
  }
  async #addPhotoReceipt(
    id: string,
    name: string,
    bytes: Buffer,
    forMessage: boolean,
    opts: {waitForBring: boolean; deduplicate: boolean; normalizeName: boolean},
  ): Promise<{object: StmObject; photoName: string}> {
    if (opts.waitForBring) await this.#bringing.get(id)?.catch(() => undefined);
    const allocation = await this.#photoAllocGate(id, async (): Promise<{matched: {object: StmObject; photoName: string}} | {targetName: string}> => {
      // Snapshot reservations *before* reading `object.json` so an in-flight upload that commits and releases its
      // reservation while `this.get(id)` is pending can never be missed by a stale snapshot.
      const reservedBefore = [...(this.#reservedPhotoNames.get(id) ?? [])];
      const current = await this.get(id);
      if (opts.deduplicate) {
        const nameLower = name.toLowerCase();
        const hasExact = current.photos.some(p => p.toLowerCase() === nameLower);
        const normalized = photoName(name, []);
        const ext = extname(normalized).toLowerCase();
        const baseStem = basename(normalized, extname(normalized)).toLowerCase();
        const rawExt = extname(name).toLowerCase();
        const rawStem = basename(name, extname(name)).toLowerCase();
        const requestEvidence = !forMessage && (((current.state === 'new' || (current.state === 'touching-up' && !current.scan)) && current.passes.length === 0) || (current.state === 'failed' && !current.current));
        const pending = new Set(current.pendingPhotos ?? []);
        // Check exact match, and only check collision-renamed siblings (`normalized`, `stem-N.ext`) when the original
        // filename already exists so long suffixed names never match an unrelated truncated photo.
        const candidates = current.photos.filter(p => {
          if (requestEvidence && pending.has(p)) return false;
          const pLower = p.toLowerCase();
          if (pLower === nameLower) return true;
          if (!hasExact) return false;
          if (pLower === normalized.toLowerCase()) return true;
          const pExt = extname(pLower);
          const pStem = basename(pLower, pExt);
          return (pExt === ext && pStem.startsWith(`${baseStem}-`) && /^[0-9]+$/.test(pStem.slice(baseStem.length + 1)))
            || (pExt === rawExt && pStem.startsWith(`${rawStem}-`) && /^[0-9]+$/.test(pStem.slice(rawStem.length + 1)));
        });
        for (const candidate of candidates) {
          const prior = await readFile(join(this.dir(id), 'photos', candidate)).catch(() => undefined);
          if (prior && prior.equals(bytes)) return {matched: {object: current, photoName: candidate}};
        }
      }
      let reserved = this.#reservedPhotoNames.get(id);
      if (!reserved) { reserved = new Set(); this.#reservedPhotoNames.set(id, reserved); }
      const taken = [...current.photos, ...reservedBefore, ...reserved];
      const targetName = opts.normalizeName || taken.some(p => p.toLowerCase() === name.toLowerCase())
        ? photoName(name, taken)
        : name;
      reserved.add(targetName.toLowerCase());
      return {targetName};
    });
    if ('matched' in allocation) return allocation.matched;
    const {targetName} = allocation;
    const reservedKey = targetName.toLowerCase();
    try {
      await this.#deps.store.addFile(id, 'photos', targetName, bytes);
      const updated = await this.#emitChanged(await this.#deps.store.update(id, o => {
        if (o.photos.includes(targetName)) return o;
        // With no model after an initial failure, or while a seeded scan is still being brought over before pass 1,
        // non-message uploads count as initial request evidence. Preserve message ownership even after failure.
        const requestEvidence = !forMessage && (((o.state === 'new' || (o.state === 'touching-up' && !o.scan)) && o.passes.length === 0) || (o.state === 'failed' && !o.current));
        return {...o, photos: [...o.photos, targetName], ...(requestEvidence
          ? {requestPhotos: [...(o.requestPhotos ?? []), targetName]}
          : {pendingPhotos: [...(o.pendingPhotos ?? []), targetName]})};
      }));
      return {object: updated, photoName: targetName};
    } finally {
      const reserved = this.#reservedPhotoNames.get(id);
      if (reserved) {
        reserved.delete(reservedKey);
        if (reserved.size === 0) this.#reservedPhotoNames.delete(id);
      }
    }
  }

  /**
   * Copies a file on this Mac into the object (the Mac app's New Project and drop targets).
   * The control socket can't carry file bytes, so the companion reads the path itself.
   */
  addFile(id: string, kind: 'photos' | 'scan' | 'model', path: string, forMessage = false): Promise<StmObject> {
    // One at a time per object, so two files with the same name can't take the same slot.
    return this.addFileReceipt(id, kind, path, forMessage).then(receipt => receipt.object);
  }
  /** The exact name assigned to this upload, independent of other pending evidence. */
  addFileReceipt(id: string, kind: 'photos' | 'scan' | 'model', path: string, forMessage = false): Promise<{object: StmObject; photoName?: string}> {
    return this.#gate(id, () => this.#addFileReceipt(id, kind, path, forMessage));
  }
  async #addFileReceipt(id: string, kind: 'photos' | 'scan' | 'model', path: string, forMessage = false): Promise<{object: StmObject; photoName?: string}> {
    const rule = FILE_KINDS[kind];
    if (!isAbsolute(path) || path.includes('\0')) throw new InvalidFileError('Choose a file on this Mac.');
    const extension = extname(path).toLowerCase();
    if (!(rule.extensions as readonly string[]).includes(extension)) throw new InvalidFileError(`That isn't ${rule.words}.`);
    let bytes: Buffer;
    const handle = await open(path, 'r').catch(() => { throw new ObjectNotFoundError(); });
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new InvalidFileError(`That isn't ${rule.words}.`);
      if (info.size > rule.limit) throw new InvalidFileError(`That file is larger than ${rule.limit / 1024 / 1024} MB.`);
      if (info.size === 0) throw new InvalidFileError('That file is empty.');
      bytes = await handle.readFile();
    } finally { await handle.close(); }
    if (bytes.length > rule.limit || !looksLike(extension, bytes.subarray(0, 84))) throw new InvalidFileError(`That isn't ${rule.words}.`);
    if (kind === 'model') return {object: await this.#addModelFile(id, basename(path), bytes)};
    if (kind === 'scan') return {object: await this.#addScan(id, `scan${extension}`, bytes)};
    return this.#addPhotoReceipt(id, basename(path), bytes, forMessage, {waitForBring: false, deduplicate: false, normalizeName: true});
  }

  #requireUploadIdle(id: string): void {
    if ((this.#receivingInFlight.get(id) ?? 0) > 0) throw new InvalidStateError('Wait for the upload to pause or finish before skipping remaining photos.');
    this.#clearReceivingDebounce(id);
    this.#receiving.delete(id);
  }

  /** Normal starts still require every declared frame. Only an explicit confirmation can seal a subset. */
  start(id: string, captureManifest?: unknown, sender?: string, options: StartOptions = {}): Promise<StmObject> {
    return this.#gate(id, async () => {
      if (options.allowIncompleteCapture !== true) return this.#start(id, captureManifest, sender, options.reasoningEffort);
      if (captureManifest !== undefined) throw new InvalidCaptureManifestError();
      this.#requireUploadIdle(id);
      const object = await this.get(id), declared = object.captureDeclared, images = object.capture ?? [];
      if (object.state !== 'new' || !declared || images.length >= declared.images.length)
        throw new InvalidStateError('Only a draft with missing scan photos can start this way. Refresh the project.');
      // A local control request has no device id. A phone must own the declaration as for a full start.
      if (sender !== undefined) requireCaptureSender(object, sender);
      if (!this.objectCaptureImages) throw new InvalidStateError(SCANS_NEED_A_MAC);
      if (images.length < 20)
        throw new InvalidStateError(`Only ${images.length} of ${declared.images.length} photos arrived. At least 20 photos are needed. Retry the upload from your phone.`);
      const expected = options.expectedCapture;
      if (expected && (expected.received !== images.length || expected.total !== declared.images.length || expected.run !== declared.run))
        throw new InvalidStateError('The scan changed. Refresh the project and check the photo count before starting.');
      const allowed = new Set(declared.images), received = new Set(images);
      if (declared.source !== 'object-capture' || allowed.size !== declared.images.length
          || received.size !== images.length || images.some(name => !allowed.has(name))
          || object.captureDepth?.length || object.captureCamera || object.reconstructionReview
          || passKind(object) === 'published' || object.scanFrom || (object.scan && object.scanSource !== 'phone-preview'))
        throw new InvalidStateError(CAPTURE_PENDING);
      // Object Capture reads the directory itself. An orphaned file must never join the confirmed set.
      const files = await readdir(join(this.dir(id), 'capture'), {withFileTypes: true}).catch(() => []);
      const inputs = await reconstructionInputs(this.dir(id));
      if (inputs.cameraMetadata || inputs.objectRegion || inputs.measurement
          || files.length !== images.length || files.some(file => !file.isFile() || !received.has(file.name)))
        throw new InvalidStateError(CAPTURE_PENDING);
      const partialCapture = {version: 1 as const, source: declared.source, depthRequired: false, frameCount: images.length,
        sha256: captureDigest(object, false, false, false, declared.source), completedAtMs: this.#now()};
      // Validate the candidate through the usual pass checks. Commit it only together with the running state.
      return this.#pass({...object, captureDeclared: undefined, captureCompletion: partialCapture}, {partialCapture, ...(options.reasoningEffort ? {reasoningEffort: options.reasoningEffort} : {})});
    });
  }
  async #start(id: string, captureManifest?: unknown, sender?: string, reasoningEffort?: ReasoningEffort): Promise<StmObject> {
    let object = await this.get(id);
    // Made from another project's scan whose files never all came (a failure, or a restart halfway): Try Again brings them.
    if (object.scanFrom && !object.scan && (object.state === 'failed' || object.state === 'new') && captureManifest === undefined) {
      const waiting = await this.#deps.store.update(id, o => ({...o, state: 'touching-up', failure: undefined, progress: bringingScan(object.scanFrom!.title)}));
      this.#changed(waiting);
      // After this start's own turn: the copy runs in this project's gate, like the first one.
      const bring = this.#gate(id, () => this.#bringScan(id, {reasoningEffort})).catch(() => undefined);
      this.#bringing.set(id, bring);
      void bring.finally(() => { if (this.#bringing.get(id) === bring) this.#bringing.delete(id); });
      return waiting;
    }
    // A declared walk-around starts only with its own manifest, once every image is here. None of it here yet: the
    // scan is still on the phone, so say that rather than asking to resume a send (#791).
    if (captureManifest === undefined && object.captureDeclared) {
      throw new InvalidStateError((object.capture ?? []).length === 0 ? scanStillOnPhone(object.captureDeclared.images.length) : CAPTURE_PENDING);
    }
    if (captureManifest !== undefined) {
      requireCaptureSender(object, sender);
      const manifest = parseCaptureManifest(captureManifest);
      if (manifest.source === 'object-capture' && !this.objectCaptureImages) throw new InvalidStateError(SCANS_NEED_A_MAC);
      if (object.captureDeclared && (manifest.source !== object.captureDeclared.source
          || JSON.stringify(manifest.images) !== JSON.stringify([...object.captureDeclared.images].sort()))) throw new InvalidStateError(CAPTURE_PENDING);
      const images = [...(object.capture ?? [])].sort(), depths = [...(object.captureDepth ?? [])].sort();
      const expectedDepth = manifest.depthRequired ? manifest.images.map(name => name.replace('.heic', '.depth.plist')) : [];
      if (JSON.stringify(images) !== JSON.stringify(manifest.images) || JSON.stringify(depths) !== JSON.stringify(expectedDepth))
        throw new InvalidStateError(CAPTURE_PENDING);
      if (manifest.cameraMetadataRequired && !object.captureCamera)
        throw new InvalidStateError(CAPTURE_CAMERA_PENDING);
      await this.#captureFilesPresent(object);
      const sha256 = captureDigest(object, manifest.depthRequired, manifest.cameraMetadataRequired, manifest.scaleQualificationRequired, manifest.source);
      const same = object.captureCompletion?.sha256 === sha256 && object.captureCompletion.depthRequired === manifest.depthRequired
        && !!object.captureCompletion.cameraMetadataRequired === !!manifest.cameraMetadataRequired
        && !!object.captureCompletion.scaleQualificationRequired === !!manifest.scaleQualificationRequired
        && object.captureCompletion.source === manifest.source;
      if (same && ['touching-up', 'needs-closeup', 'ready', 'printing', 'printed'].includes(object.state)) return object;
      if (!same) {
        // A project asking for photos with no model starts from them as a new one would (#825): rebuild, then its words.
        if (object.state !== 'failed' && !takesScan(object)) throw new InvalidStateError('Wait until the current step finishes.');
        object = await this.#deps.store.update(id, o => ({...o, captureCompletion: {
          version: 1, depthRequired: manifest.depthRequired,
          ...(manifest.cameraMetadataRequired ? {cameraMetadataRequired: true} : {}),
          ...(manifest.scaleQualificationRequired ? {scaleQualificationRequired: true} : {}),
          ...(manifest.source ? {source: manifest.source} : {}),
          frameCount: manifest.images.length, sha256, completedAtMs: Date.now(),
        }, captureDeclared: undefined,
        // The phone's own model came with its photos: a preview until this Mac rebuilds from them.
        ...(manifest.source === 'object-capture' && o.scan && o.scanSource !== 'mac' ? {scanSource: 'phone-preview' as const} : {})}));
      }
    }
    // Photos only show what something looks like; without a scan, the description says what to make.
    if (!object.scan && !object.capture?.length && !object.captureDepth?.length && !object.instructions?.trim() && !object.credit?.url && object.state === 'new')
      throw new InvalidStateError('Describe what to make, or add a scan.');
    // A designer's 3MF with no words prints as the designer made it: nothing to clean up, so no pass and no photos needed.
    if (designerAsIs(object) && (object.state === 'new' || object.state === 'failed')) return this.#keepDesignerFile(id, object);
    // A touch-up works from photos; a model with neither photos nor a request has nothing to go on. A scan brought over
    // from another project with no words is a copy of it: kept as it is, like a copy's scan sent on its own.
    if (object.scan && !object.scanFrom && !object.photos.length && !object.capture?.length && !object.instructions?.trim() && (object.state === 'new' || object.state === 'failed'))
      throw new InvalidStateError("Add photos of it, or describe what you'd like changed.");
    if (object.state === 'touching-up') return object;
    if (keptFile(object) && object.current && ['ready', 'needs-closeup'].includes(object.state)) return object;
    const waiting = !object.current && ['new', 'failed', 'needs-closeup'].includes(object.state);
    // A starter downloads its files at most once per computer. Its own cache needs no Downloads access, so it comes first.
    const starter = object.starterId && waiting ? this.#starter(object.starterId) : undefined;
    const cached = starter ? await this.#cachedKit(starter) : undefined;
    if (starter && cached) {
      console.error(`starter ${starter.id}: project ${id} uses the designer’s files already on this computer (cache), no download: ${cached.map(file => basename(file)).join(', ')}`);
      return this.#emitChanged(await this.#keepPublished(id, cached, {...(object.credit ? {credit: object.credit} : {})}));
    }
    // A published model whose Downloads macOS won't let the companion read: one sentence, never a silent new download.
    if (object.kind === 'published' && waiting && await folderAccess(this.#downloads()) === 'denied') return this.#downloadsDenied(id);
    // Then ~/Downloads, before any browser work.
    if (starter) {
      const found = await this.#starterOnDisk(starter);
      if (found) {
        console.error(`starter ${starter.id}: project ${id} uses the designer’s files already on this computer (${found.from}), no download: ${found.files.map(file => basename(file)).join(', ')}`);
        return this.#emitChanged(await this.#keepPublished(id, found.files, {...(object.credit ? {credit: object.credit} : {})}));
      }
    }
    const passOpts: PassOptions = reasoningEffort ? {reasoningEffort} : {};
    if (object.state === 'needs-closeup') return this.#pass(object, passOpts);
    // A walk-around whose rebuild failed is on the phone's preview: starting it again (no note) retries the rebuild.
    if (object.state === 'ready' && object.scanSource === 'phone-preview' && object.captureCompletion?.source === 'object-capture') return this.#pass(object, passOpts);
    if (object.state !== 'new' && object.state !== 'failed') throw new InvalidStateError('This object has already been touched up.');
    return this.#pass(object, passOpts);
  }

  /**
   * #641: a designer's 3MF sent with no words becomes the model as it came: kept the way a published file is (every
   * plate listed, sliced or not; the person picks when there are several), so it prints as the designer made it. No
   * pass runs (there is no scan to clean up) and no request is made up for one. It stays a copy: words sent later
   * start the designer-copy pass on this file as before (`designerFile`). Its summary says what happens next.
   */
  #keepDesignerFile(id: string, object: StmObject): Promise<StmObject> {
    return this.#keepPublished(id, [join(this.dir(id), 'scan', object.scan!)], {kind: 'copy', summary: DESIGNER_AS_IS});
  }

  async #captureFilesPresent(object: StmObject): Promise<void> {
    // Names came from the validated manifest or its bound completion marker, never a caller path.
    const names = [...(object.capture ?? []), ...(object.captureDepth ?? [])];
    for (let offset = 0; offset < names.length; offset += 32) {
      const present = await Promise.all(names.slice(offset, offset + 32).map(async name => {
        if (!/^[0-9]{4}\.(heic|jpe?g|png|depth\.plist)$/.test(name)) return false;
        const info = await stat(join(this.dir(object.id), 'capture', name)).catch(() => undefined);
        return info?.isFile() && info.size > 0;
      }));
      if (!present.every(Boolean)) throw new InvalidStateError(CAPTURE_PENDING);
    }
  }

  async #requireCaptureCompletion(object: StmObject): Promise<void> {
    if (object.captureDeclared) throw new InvalidStateError(CAPTURE_PENDING);   // declared, still arriving
    const complete = object.captureCompletion;
    if (!object.captureDepth?.length && !complete) return; // Previously recorded image-only captures.
    if (!complete || complete.version !== 1 || complete.frameCount !== object.capture?.length
        || (object.captureDepth?.length && !complete.depthRequired)
        || (complete.cameraMetadataRequired && !object.captureCamera)
        || complete.sha256 !== captureDigest(object, complete.depthRequired, complete.cameraMetadataRequired, complete.scaleQualificationRequired, complete.source)) throw new InvalidStateError(CAPTURE_PENDING);
    await this.#captureFilesPresent(object);
  }

  /** Asks for changes; `photos` are files on this Mac added first (the Mac app's drop target). */
  /** `messageId` is the client's own id for this note: asking again with it never records the note twice. */
  correct(id: string, note: string, photos: string[] = [], photoNames?: string[], messageId?: string, reasoningEffort?: ReasoningEffort): Promise<StmObject> { return this.#gate(id, () => this.#correct(id, note, photos, photoNames, messageId, reasoningEffort)); }

  /**
   * Where the scanned object sits in a fit part made before passes said (docs/protocols/seats.md): a short pass that
   * reports seats only and changes no geometry. An answer that comes with a model is refused, and the model stays.
   */
  locate(id: string,versionId?:string, refresh=false): Promise<StmObject> { return this.#gate(id, () => this.#locate(id,versionId,refresh)); }
  async #locate(id: string,versionId:string|undefined,refresh:boolean): Promise<StmObject> {
    const object = await this.get(id);
    if (object.state === 'touching-up' || object.state === 'printing') throw new InvalidStateError('Wait until the current step finishes.');
    if (!canLocate(object)) throw new InvalidStateError('Only a part made to fit a scanned object has a place for it.');
    // Seats are in the USDZ scan's frame, the one every stage draws (docs/protocols/seats.md); a handheld STL has its own.
    if (!/\.usdz$/i.test(object.scan ?? '')) throw new InvalidStateError('Your Mac can find where the object sits only in a scan from the phone (USDZ), for now.');
    const saved=versionId?object.versions?.find(v=>v.id===versionId):undefined;
    const result=versionId?saved?.result:object.current;
    if(!result)throw new InvalidStateError('This design is no longer available.');
    const prefix=versionId?'versions/'+versionId:'current';
    if(!result.assembly && !/\.stl$/i.test(result.model) && !result.installation?.inputSha256)
      throw new InvalidStateError('This design has no verified installed view. '+(result.togetherNotice??'Ask for a new design from this scan to see its pieces together.'));
    if(result.togetherNotice)throw new InvalidStateError(result.togetherNotice);
    if (!refresh && (result.assembly?result.assembly.seats:result.seats)?.length) throw new InvalidStateError('Your Mac already knows where the object sits in this part.');
    if(result.installation?.poses && !result.assembly)throw new InvalidStateError('The assembled view is being prepared.');
    const mesh=placementMesh(result,prefix);
    if(dirname(mesh)!==prefix || !/^(current|versions\/[a-f0-9-]+)\/(touched|use|model)\.stl$/i.test(mesh))
      throw new InvalidStateError('This design has no working preview.');
    const path=join(this.dir(id),mesh);
    const root=await realpath(this.dir(id));
    if(await realpath(path).catch(()=>undefined)!==join(root,mesh) ||
       dirname(result.model)!==prefix || await realpath(join(root,result.model)).catch(()=>undefined)!==join(root,result.model) ||
       !(await lstat(path).catch(()=>undefined))?.isFile())
      throw new InvalidStateError('This design has no working preview.');
    const sha256=await fileSha256(path).catch(()=>undefined);
    if(!sha256 || (result.assembly && result.assembly.sha256!==sha256) ||
      (saved && await fileSha256(join(this.dir(id),result.model)).catch(()=>undefined)!==saved.modelSha256))
      throw new InvalidStateError('The saved file has changed. Reopen the design to try again.');
    const scanPath=join(root,'scan',object.scan!);
    const modelSha256=await fileSha256(join(root,result.model));
    if(await realpath(scanPath).catch(()=>undefined)!==scanPath || (result.assembly?.modelSha256 && result.assembly.modelSha256!==modelSha256))
      throw new InvalidStateError('The source files for that design changed.');
    if(result.installation && (result.installation.source!==modelSha256 ||
        (!result.assembly && (result.installation.inputSha256??modelSha256)!==sha256)))
      throw new InvalidStateError('This layout has changed.');
    const scanSha256=await fileSha256(scanPath);
    const frame=result.assembly ? result.assembly.frame??'use' : 'model';
    return this.#pass(object,{trigger:'locate',locate:true,locateTarget:{mesh,sha256,versionId,scanSha256,modelSha256,frame}});
  }
  async #correct(id: string, note: string, photos: string[], photoNames?: string[], messageId?: string, reasoningEffort?: ReasoningEffort): Promise<StmObject> {
    let object = await this.get(id);
    // The same note arriving again (its first reply was lost, or the client queued it and sent it when the step
    // ended): it is already recorded and its pass has started or ended. Answer with the project as it is. A message
    // still held for a retry (its intent couldn't be checked) is not that: it goes on below.
    const recorded = messageId ? object.messages?.find(message => message.clientId === messageId) : undefined;
    if (recorded && recorded.id !== object.pendingMessageId) return object;
    if (object.state === 'touching-up' || object.state === 'printing') throw new InvalidStateError('Wait until the current step finishes.');
    if (!object.current && object.state !== 'failed') throw new InvalidStateError('There is no model to correct yet.');
    const imported: string[] = [];
    for (const path of photos) {
      const receipt = await this.#addFileReceipt(id, 'photos', path, true);
      object = receipt.object;
      if (receipt.photoName) imported.push(receipt.photoName);
    }
    const held = object.messages?.find(message => message.id === object.pendingMessageId && message.text === note.trim());
    // A retry owns its original evidence; later uploads belong to the next message unless explicitly selected.
    const attached = [...new Set([...(photoNames ?? held?.photos ?? object.pendingPhotos ?? []), ...imported])];
    object = await this.#message(object, note.trim(), attached, true, messageId);
    const message = object.messages!.find(item => item.id === object.pendingMessageId)!;
    // Photos can document a successful print too. They must not force a mesh-changing pass.
    if (object.current && !object.question && object.ask?.status !== 'open' && this.#deps.reportsCompletion) {
      // A check that couldn't run is not an answer: companion.log and the person both hear why.
      let unavailable: string | undefined;
      const intent = await this.#deps.reportsCompletion(note).catch((error: unknown) => {
        unavailable = error instanceof Error ? error.message : String(error);
        console.error(`completion check for ${id} could not run: ${unavailable}`);
        return 'unknown' as const;
      });
      if (intent === 'unknown') {
        this.#changed(object);
        await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: ['pendingFollowup']}});
        throw new InvalidStateError(unavailable === undefined
          ? "Your message is saved, but I couldn't tell whether it marks Done or asks for changes. Try sending it again, or set Status to Done."
          : `Your message is saved, but the AI couldn't check whether it marks Done or asks for changes (${completionCheckReason(unavailable)}). Try sending it again, or set Status to Done.`);
      }
      if (intent === 'works') {
        const previousStatus = projectStatus(object);
        await this.#deps.store.update(id, o => ({...o, pendingFollowup: undefined, pendingMessageId: undefined,
          completion: {messageId: message.id, note: message.text, atMs: message.atMs, previousStatus}}));
        return this.#setStatusNow(id, 'works');
      }
    }
    return this.#pass(object, {note: note.trim(), messageId: message.id, photos: message.photos,
      trigger: message.photos.length ? 'late-photos' : 'changes', ...(reasoningEffort ? {reasoningEffort} : {})});
  }

  /** Record only known attachment ownership. Retry of a held message keeps its identity and timestamp. */
  async #message(object: StmObject, text: string, photos: string[], reusePending = true, clientId?: string): Promise<StmObject> {
    if (photos.some(name => !object.photos.includes(name))) throw new InvalidFileError('That photo is not in this project.');
    return this.#deps.store.update(object.id, o => {
      const previous = reusePending ? o.messages?.find(item => item.id === o.pendingMessageId && item.text === text) : undefined;
      const message = previous ? {...previous, photos: [...new Set([...previous.photos, ...photos])], ...(clientId && !previous.clientId ? {clientId} : {})}
        : {id: randomUUID(), text, photos, atMs: Date.now(), ...(clientId ? {clientId} : {})};
      return {...o, messages: [...(o.messages ?? []).filter(item => item.id !== message.id), message],
        pendingFollowup: text, pendingMessageId: message.id,
        pendingPhotos: (o.pendingPhotos ?? []).filter(name => !photos.includes(name))};
    });
  }

  /** Answers the open Ask: with a photo (uploaded first), Best guess, or the person's own words. */
  answerCloseup(id: string, answer: AskAnswer): Promise<StmObject> { return this.#gate(id, () => this.#answerCloseup(id, answer)); }
  async #answerCloseup(id: string, answer: AskAnswer): Promise<StmObject> {
    // Claim the install before consuming the Ask or its photos. The admitted pass takes its own
    // counted reservation through worker cleanup; this one only covers the answer transaction.
    const object = await this.get(id);
    const release = this.#holdSoftware(this.#destinationId(object) ?? 'current');
    try { return await this.#reservedAnswerCloseup(object, answer); }
    finally { release(); }
  }

  async #reservedAnswerCloseup(object: StmObject, answer: AskAnswer): Promise<StmObject> {
    const id = object.id;
    if (object.state !== 'needs-closeup') throw new InvalidStateError('No close-up was asked for.');
    // A reconstructed mesh requires its dedicated review before any design choice.
    if (object.reconstructionReview) throw new InvalidStateError(RECONSTRUCTION_REVIEW_UPDATE);
    if (object.ask?.type === 'choice' || answer.decision) {
      if (object.ask?.status !== 'open' || object.ask.id !== answer.decision?.id || !object.ask.answers.includes('text'))
        throw new InvalidStateError('Answer the current question on the project.');
    }
    // A scan the question asked for is declared (#825). A lease, not a lock (review of #831, F2; review R3, R5): for ten
    // minutes from the declare or its newest frame or camera file the answer waits for it; after that it is dropped
    // (once the answer itself is known to be good) and the answer goes ahead, so no project waits for a scan nobody
    // will send. A declaration from before the lease has no time: with frames its ten minutes start now; without, it
    // goes at once, as before.
    if (await this.#captureArriving(object)) throw new InvalidStateError(CAPTURE_PENDING);
    // Carry on with what the asking pass was doing: a correction keeps its note and its model.
    // Only this answer's explicit attachments belong to it. Other pending photos may already
    // be reserved by a correction queued on either client; Best Guess and text claim none.
    const photos = [...new Set(answer.photoNames ?? [])];
    // Numbers for a sizes question: the ones it listed, accepted as asked or measured. They may come with words and a photo.
    let sizes: ReturnType<typeof answeredSizes> | undefined;
    if (answer.sizes !== undefined) {
      try { sizes = answeredSizes(askKind(object) === 'sizes' ? object.ask : undefined, answer.sizes, answer.measured); }
      catch (error) { if (error instanceof InvalidSizesError) throw new InvalidStateError(error.message); throw error; }
    }
    if (!photos.length && !answer.bestGuess && !answer.text?.trim() && !sizes) throw new InvalidStateError('Choose photos for this answer, answer in words, or use Best Guess. If you already chose photos, update Counterpart and try again.');
    if (photos.some(name => !object.photos.includes(name))) throw new InvalidStateError('That photo is not in this project.');
    // Review R3: only a good answer drops the stopped scan; a refused one leaves it as it was.
    if (object.captureDeclared) object = await this.#dropCapture(id);
    const asked = lastDesignPass(object.passes)?.note;
    const said = answer.text?.trim() ? `Answer to "${object.ask?.question ?? object.question?.closeup ?? 'your question'}": ${answer.text.trim()}` : undefined;
    const parts = [asked, sizes ? sizesNote(sizes) : undefined, said, answer.bestGuess && !asked?.includes(BEST_GUESS_NOTE) ? BEST_GUESS_NOTE : undefined].filter(Boolean);
    // The person's numbers stay with the project, a fit or not, so every later pass designs to them too. They are
    // merged by label into what was checked before; New's own fit choice and overall sizes are kept, and a size New
    // measured under the same label takes the newer number.
    if (object.ask) await this.#deps.store.update(id, o => {
      if (!o.ask) return o;
      const fit = sizes ? withCheckedSizes(o, sizes) : o.fit;
      return {...o, ask: {...o.ask, status: 'answered', ...(answer.decision?.option ? {choices: [answer.decision.option]} : {})}, ...(sizes ? {checkedSizes: mergeCheckedSizes(o.checkedSizes, sizes)} : {}), ...(fit ? {fit} : {})};
    });
    const shown = answer.text?.trim() ?? (sizes ? sizesMessage(sizes) : answer.bestGuess ? 'Use your best guess.' : '');
    const updated = await this.#message(await this.get(id), shown, photos, false);
    const message = updated.messages!.find(item => item.id === updated.pendingMessageId)!;
    return this.#pass(updated, {...(parts.length ? {note: parts.join('\n')} : {}), messageId: message.id, photos: message.photos, trigger: 'ask-answer'});
  }

  /** Cancels an active or queued design pass and returns the project cleanly to idle. Never touches a physical print. */
  cancelPass(id: string): Promise<StmObject> { return this.#gate(id, () => this.#cancelPass(id)); }
  async #cancelPass(id: string): Promise<StmObject> {
    const object = await this.get(id);
    if (object.state === 'printing' || (this.#running.has(id) && !this.#passIds.has(id)))
      throw new InvalidStateError('Wait until the current print finishes.');
    const running = this.#passIds.has(id) ? this.#running.get(id) : undefined;
    if (running || this.#passIds.has(id)) {
      this.#cancelledPasses.add(id);
      try {
        this.#controllers.get(id)?.abort();
        await running?.catch(() => undefined);
      } finally {
        this.#cancelledPasses.delete(id);
      }
      return this.get(id);
    }
    if (object.state !== 'touching-up') return object;
    const open = [...object.passes].reverse().find(pass => pass.endedAtMs === undefined);
    return this.#finishCancelled(id, open?.startedAtMs);
  }

  /**
   * Deletes the object and its files. Aborts an active or queued design pass first; never stops a physical print.
   * `by` is who asked: the phone's device id, or `mac` for the Mac app. The `project.deleted` event records it.
   */
  delete(id: string, by?: string): Promise<void> { return this.#gate(id, () => this.#delete(id, by)); }
  async #delete(id: string, by?: string): Promise<void> {
    this.#cancelPrewarm(id, true);
    const object = await this.get(id);
    if (object.state === 'printing' || (this.#running.has(id) && !this.#passIds.has(id)))
      throw new InvalidStateError('Wait until the current step finishes.');
    const running = this.#passIds.has(id) ? this.#running.get(id) : undefined;
    this.#deleting.add(id);
    try {
      if (running || this.#passIds.has(id)) {
        this.#cancelledPasses.add(id);
        this.#controllers.get(id)?.abort();
        await running?.catch(() => undefined);
      }
      this.#partsWanted.delete(id);
      await this.#deps.store.remove(id);
      this.#together.forget(id);
      this.#pictures.forget(id);
      this.#versionPictures.forget(id);
      await this.#emit({id: randomUUID(), type: 'project.deleted', projectId: id, ...(by ? {data: {by: by.slice(0, 128)}} : {}),
        detail: {title: projectTitle(object)}});
    } finally {
      this.#cancelledPasses.delete(id);
      this.#deleting.delete(id);
    }
  }

  /** Select any retained plate, including after printing another one. Shares the print operation gate. */
  selectPlate(id: string, fileIndex: number, plateIndex: number): Promise<StmObject> {
    this.#cancelPrewarm(id);
    return this.#gate(id, async () => {
      const object = await this.get(id);
      if (object.state === 'printing' || object.state === 'touching-up') throw new InvalidStateError('Wait until the current step finishes.');
      // An uncertain send stays on its own plate (plateProgress keeps it "unknown"); the others stay choosable.
      if (!Number.isSafeInteger(fileIndex) || !Number.isSafeInteger(plateIndex) || !projectPlates(object).some(p => p.fileIndex === fileIndex && p.plateIndex === plateIndex))
        throw new InvalidStateError('Choose a plate in this model.');
      const updated = await this.#emitChanged(await this.#deps.store.update(id, o => selectingPlate(o, fileIndex, plateIndex)));
      // #691: another file's parts are its own, made after the choice is saved (#874 P1-1); another plate of the same
      // file keeps them (each part names its plate).
      if (updated.current?.model !== object.current?.model) this.#queueSelectedParts(updated);
      return updated;
    });
  }

  async #printCapabilities(destinationId?: string) {
    const directory = this.#deps.printers;
    if (!destinationId || !directory) return undefined;
    const current = directory.capabilities(destinationId);
    if (current?.statusOnly || current?.contract) return current;
    return await directory.capabilitiesForPrint?.(destinationId) ?? current;
  }

  async #filamentFeed(destinationId?: string) {
    const capabilities = await this.#printCapabilities(destinationId);
    if (capabilities?.statusOnly) return 'none';
    if (capabilities?.missing?.includes('filaments')) {
      // A missing tool requires an update. The selected service only supplies its display name.
      const configured = this.#deps.print;
      const backend = (destinationId && configured?.destinations?.get(destinationId)?.runner.backend)
        || this.#deps.printerCatalog?.resolve(destinationId ?? '')?.backend || configured?.services?.runner.backend;
      if (backend) throw new McpUpdateNeeded(filamentProposalUnavailable(backend));
      throw new InvalidStateError('Check the printer selection and try again.');
    }
    if (!capabilities?.contract && destinationId && this.#deps.printers)
      throw new InvalidStateError('Filament choices are unavailable. Check the printer connection and try again.');
    return capabilities?.filaments;
  }

  async #monitoring(destinationId?: string): Promise<boolean> {
    return (await this.#printCapabilities(destinationId))?.statusOnly === true;
  }

  // Check before asking about plates or using a kept preview, including on a cold session.
  async #requirePrintableDestination(destinationId?: string) {
    if (await this.#monitoring(destinationId)) throw new InvalidStateError(STATUS_ONLY_MESSAGE);
  }

  /** What one of this project's kept code designs declares and how the engine judged it. */
  #standing(id: string, design: SavedDesign | undefined) { return codeStanding(design && isCodeDesign(design) ? absoluteDesign(this.dir(id), design) : undefined); }

  /**
   * Whether two declarations for the 3MF on the page (`bytes`) give every part the same colour and material. When only a
   * label differs, the same mapping as the print sheet determines whether that label selects a part. Without a list we
   * cannot prove the old assignment still holds.
   */
  async #sameColours(object: StmObject, bytes: Buffer | undefined, then: DeclaredFilaments, now: DeclaredFilaments): Promise<boolean> {
    if (sameFilaments(then, now)) return true;
    if (!bytes || !now?.length || !sameFilaments(then, now, true)) return false;
    const listed = await this.#plateFilaments(object, bytes).catch(() => undefined);
    return !!listed?.plates.length && designFilaments(now, listed).byIndex;
  }

  /** The newest kept design that is the model on the page: its bytes, its colours, what it declares, and draft or finished. */
  async #keptDesign(object: StmObject, bytes: Buffer): Promise<DesignVersion | undefined> {
    const current = object.current;
    if (!current || !object.versions?.length) return undefined;
    const modelSha256 = createHash('sha256').update(bytes).digest('hex'), now = await this.#standing(object.id, current.design);
    for (const version of [...object.versions].reverse()) {
      const {draft, filaments, design} = version.result;
      if (viewIdentity(version.result) !== viewIdentity(current)) continue;
      if (designProcessIdentity(version.result) !== designProcessIdentity(current)) continue;
      if (version.modelSha256 !== modelSha256 || !draft !== !current.draft || version.result.designChecks?.id !== current.designChecks?.id) continue;
      if (!await this.#sameColours(object, bytes, filaments, current.filaments)) continue;
      const then = await this.#standing(object.id, design);
      if (!redeclared(then, now) && !rejudged(then, now)) return version;
    }
    return undefined;
  }

  /**
   * The design these bytes, the model on the page, are: the kept one recorded with them, or found to be the same. One not
   * kept yet goes by the id it will be kept under, so a preview of it still counts once its first print keeps it. A
   * published file is no design: its bytes and plate are all there is to it.
   */
  async #revision(object: StmObject, bytes: Buffer): Promise<PageDesign | undefined> {
    if (object.kind === 'published' || !object.current) return undefined;
    const modelSha256 = createHash('sha256').update(bytes).digest('hex'), recorded = recordedDesign(object);
    const saved = object.versions?.find(v => v.id === recorded);
    // A capped pass chose this id before the sheet opened. Regaining a connection
    // to a printer can fill in part names but cannot change which design is shown.
    if (recorded && !saved) return {id: recorded};
    // An unchanged pass may re-export the same model with a different file header.
    // Match only the bytes the pass saved. The slice recipe still binds their exact hash.
    if (saved && (saved.modelSha256 === modelSha256 || object.pageDesign?.reexportSha256 === modelSha256))
      return {id: saved.id, version: saved};
    const version = await this.#keptDesign(object, bytes);
    if (version) return {id: version.id, version};
    // Saved before the page's design was recorded, or put here without a pass: the same id each time it is asked.
    for (let n = 0; ; n++) {
      const id = designId(object.id, n ? `current ${n}` : 'current', modelSha256);
      if (!object.versions?.some(v => v.id === id)) return {id};
    }
  }

  /**
   * The design a person sees on the page, which is what they answer about and what a pass starts from. A pass that said it
   * changed nothing left the same design even when it wrote the file again, so what it recorded stands whatever the bytes.
   */
  async #pageDesign(object: StmObject): Promise<PageDesign | undefined> {
    const {current, versions} = object, newest = versions?.at(-1), last = object.passes.filter(pass => pass.status && pass.trigger !== 'locate').at(-1);
    // Before it was recorded, only a pass that stopped could leave another design than the newest.
    const finished = !last || last.status === 'done' || last.status === 'unchanged';
    const saved = recordedDesign(object), recorded = versions?.find(v => v.id === saved)
      ?? (!current || object.kind === 'published' || (!saved && !keptFile(object) && finished) ? newest : undefined);
    if (recorded) return {id: recorded.id, version: recorded};
    const bytes = current && await readModelFile(join(this.dir(object.id), current.model)).catch(() => undefined);
    return (bytes && await this.#revision(object, bytes)) ?? (newest && {id: newest.id, version: newest});
  }

  /** Records which design is on the page, with what was said of its plates and, once kept, its copy. */
  async #onPage(object: StmObject, revision: string, kept?: DesignVersion): Promise<void> {
    // A legacy page may have been identified for display only.
    if (recordedDesign(object) === revision && !kept && recordedDesign(await this.#deps.store.get(object.id)) === revision) return;
    const file = await readModelFile(join(this.dir(object.id), object.current!.model)).catch(() => undefined);
    const sha256 = file && createHash('sha256').update(file).digest('hex');
    await this.#deps.store.update(object.id, o => {
      // A new design after earlier ones hasn't been shown to work: like a finished pass's, it drops the project's answer
      // (the earlier designs keep theirs). The first design kept here is the model the answer was given about.
      const {outcome, ...rest} = o, first = kept && !o.versions?.length;
      const next = {...(kept && !first ? rest : o), ...(sha256 && !keptFile(o) ? progressOf(o, revision, sha256) : {}), pageDesign: {id: revision, model: o.current!.model},
        ...(kept ? {versions: [...(o.versions ?? []), first && outcome ? {...kept, outcome} : kept]} : {})};
      return {...next, ...lastPrintOf(next)};
    }, {keepUpdatedAt: true});
  }

  /** The design on the page, kept from here on: it is printing, or has an answer, and neither is ever another design's. */
  async #keep(object: StmObject, {id, version}: PageDesign): Promise<DesignVersion> {
    const design = version ?? await sealVersion(object, this.dir(object.id), object.current!, {id, endedAtMs: Date.now()});
    await this.#onPage(object, id, version ? undefined : design);
    return design;
  }

  /** Prints the current model through the user's printer MCP. */
  print(id: string, options: PrintOptions = {}): Promise<StmObject> { return this.#gate(id, () => this.#print(id, options)); }
  async #print(id: string, options: PrintOptions): Promise<StmObject> {
    this.#cancelPrewarm(id);
    const object = await this.#plateSettled(id);
    const catalog = this.#deps.printerCatalog;
    const destinationId = this.#destinationId(object);
    const route = destinationId ?? 'current';
    const identity = printerIdentity(catalog, route);
    const changed = () => new InvalidStateError('The printer changed since the preview. Open Print and check the printer again.');
    const verifyPrinter = () => {
      if (this.#destinationId(object) !== destinationId || printerIdentity(catalog, route) !== identity
          || (options.expectedDestinationId !== undefined && options.expectedDestinationId !== route)) throw changed();
    };
    verifyPrinter();
    await this.#requirePrintableDestination(destinationId);
    if (options.expectedPlate && !projectPlates(object).some(p => p.selected && p.id === options.expectedPlate))
      throw new InvalidStateError('The selected plate changed. Open Print again for the plate you want.');
    // A 3MF owns its filament assignments; the sheets do not offer a single-spool override.
    // Keep the saved preference for other models, but do not silently apply it here.
    // Layer pauses come only from this request (the sheet shows them): a saved default never adds a hidden stop.
    options = printOptions(this.#settingsForPrinter(object, destinationId), options, await this.#ownSettingsOn(object, destinationId));
    verifyPrinter();
    if (!object.current) throw new InvalidStateError('There is no model to print yet.');
    if (object.ask?.status === 'open' && object.ask.type === 'choice') throw new InvalidStateError(object.ask.answers.includes('text') ? 'Answer the design question before printing.' : 'Choose the model’s file and plate before printing.');
    this.#publishedSettings(object, options);
    if (object.state === 'touching-up' || object.state === 'printing') throw new InvalidStateError('Wait until the current step finishes.');
    const verifyCheck = (current: StmObject) => {
      const check = printCheckId(current);
      if (check && !options.checked) throw new InvalidStateError("The printer may already be printing this. Check the printer, then print again if it isn't.");
      if (check !== options.printCheckId)
        throw new InvalidStateError('The last send changed. Open Print again and check the printer before retrying.');
    };
    verifyCheck(object);
    const configured = this.#deps.print;
    if (!configured || !this.printerListed()) throw new InvalidStateError(NO_PRINTER);
    const destination = catalog?.destinations.find(item => item.id === destinationId);
    const config = destinationId ? catalog?.resolve(destinationId) : undefined;
    if (destinationId && (!destination || !config)) throw new InvalidStateError('That printer is no longer available. Choose another printer.');
    const services = destinationId ? configured.destinations?.get(destinationId) : configured.services;
    if (!services || (config && services.runner.backend !== config.backend)) throw new InvalidStateError('Printing is not set up for this printer.');
    const gated = destination?.id ?? destinationId ?? 'current';
    if (this.#deps.printGate?.updating(gated)) throw new InvalidStateError(new PrinterUpdatingError().message);
    // Keep the exact route and identity for this dispatch and every later confirmation.
    const printing = {...configured, services};
    const printDestination = destination ? {id: destination.id, name: destination.name} : undefined;
    const {store: bundles, relay, runner} = printing.services;
    const {model: stl, modelHash, recipe} = await this.#sliceRecipe(id, object, options, services.selection, runner.backend, {destinationId});
    verifyPrinter();
    const {selected, overrides, sliced, multipart, single} = recipe;
    // Slicing and confirmation can take minutes: re-read the spools at dispatch, so a spool
    // swapped in between can't silently take the mapping.
    const checkSpools = single?.recheck ?? multipart?.recheck;
    const recheckTrays = destinationId || checkSpools ? async () => {
      verifyPrinter();
      if (destinationId && configured.destinations?.get(destinationId) !== services) throw changed();
      await checkSpools?.();
      verifyPrinter();
    } : undefined;
    const capabilities = destinationId ? this.#deps.printers?.capabilities(destinationId) : undefined;
    if (capabilities && (('quality' in overrides && !capabilities.quality) || ('strength' in overrides && !capabilities.strength)
        || (overrides.repetitions !== undefined && overrides.repetitions > 1 && !capabilities.copies)
        || (overrides.pauseAtLayers?.length && !capabilities.layerPauses)))
      throw new InvalidStateError(settingsUnsupported(runner.backend, options));
    // Keep the choice the person sent, scoped to this printer. An automatic proposal is recorded separately.
    const savedColour = options.colour;
    const settings: PrintSettings = {...(options.quality ? {quality: options.quality} : {}), ...(options.strength ? {strength: options.strength} : {}),
      ...(savedColour ? {colour: savedColour} : {}), ...(options.copies !== undefined ? {copies: options.copies} : {}),
      ...(options.pauseBeforeLayers?.length ? {pauseBeforeLayers: options.pauseBeforeLayers} : {})};
    // What prints is what the sheet showed: the estimate's own sliced file, never a fresh slice nobody saw. The shown
    // file for this model and these settings: a correction or a changed setting since the sheet finds none.
    const page = await this.#revision(object, stl);
    if (options.designId !== undefined && page?.id !== options.designId)
      throw new InvalidStateError('The model or its print settings changed since the preview. Open Print again to see what will print.');
    const configuredSlicer = this.#configuredSlicer(destinationId);
    const printRecipeId = recipeKey(route + '/' + identity, recipe, modelHash, page?.id, configuredSlicer);
    const shown = options.sliceSha256 ? await this.#shownSlice(id, options.sliceSha256, printRecipeId) : undefined;
    if (!shown) throw new InvalidStateError(options.sliceSha256 && await this.#shownSlice(id, options.sliceSha256)
      ? 'The model or its print settings changed since the preview. Open Print again to see what will print.'
      : 'Open Print to see what will print, then print it from there.');
    // The slicer's cache is disposable. The input fingerprint and inspected
    // artifact are the receipt. An I/O failure is not a settings change.
    if (!object.publishedSelection?.sliced && (runner.resolveRecipe || runner.lookupEstimate)) {
      const signal=AbortSignal.timeout(90_000);
      let valid=false;
      try {
        const proof=shown.shape.sliceRecipe;
        if (proof) {
          const server=destinationId ? this.#deps.printers?.capabilities(destinationId)?.server?.version ?? null : null;
          valid=shown.backend===runner.backend && shown.serverVersion===server &&
            await this.#verifyRecipe(runner,object,stl,recipe,proof,printRecipeId,options.sliceSha256!,signal);
        } else {
          // A pre-receipt MCP can still locate an exact file. Very old
          // versions can't do that: allow only the preview made this session.
          const match=await this.#lookupInRunner(runner,object,stl,recipe,signal);
          if (match) valid=match.sliced.sha256===options.sliceSha256;
          else if (this.#sessionSlices.has([id,options.sliceSha256,printRecipeId].join(':'))) {
            const tool=runner.session ? runner.session.hasTool('slice_stl') && runner.session.getTool('slice_stl')
              : (await runner.discover?.(signal))?.tools.find(t=>t.name==='slice_stl');
            valid=!!tool && !Object.hasOwn((tool.inputSchema as {properties?:Record<string,unknown>}).properties??{},'cache_only');
          }
        }
      } catch (error) {
        if(error instanceof PrinterMcpError && !error.incomplete && error.detail)throw new SlicerRefusedError(error.detail);
        throw new InvalidStateError('Couldn’t check the saved slice with the printer service. Try again. Nothing was sent.');
      }
      if (!valid) throw new InvalidStateError('The slicer profile or settings changed since the preview. Open Print again to see what will print.');
    }
    // Older clients send only the file hash. Two printers can produce byte-identical files.
    if (shown.shape.destinationId !== route) throw changed();
    if (options.expectedDestinationId === undefined && catalog) {
      const known = await previewIdentifiesPrinter(this.#deps.store.dir(id), options.sliceSha256!, identity);
      if (known === 'needs-printer')
        throw new InvalidStateError('This preview does not identify the printer. Update Counterpart on this device and open Print again.');
      if (!known) throw changed();
    }
    verifyPrinter();
    if (!shown.shape.previewed) throw new InvalidStateError(shown.shape.previewSupported ? NOTHING_TO_PREVIEW : previewUnavailable(runner.backend));
    const ask = await this.#legacyColourDesign(object) ? LEGACY_COLOUR_ASK : undefined;
    const manifest = await bundles.create({...(object.kind === 'published' || isMultipart(object) ? {model: {bytes: stl, format: isMultipart(object) ? '3mf' as const : 'stl' as const, ...(madeByPass(object) ? {origin: 'pass' as const} : {})}} : {stl}), prompt: '', backend: runner.backend, ...(selected ? {selection:selected} : {})});
    const printId = randomUUID();
    const plate = selectedPlateIdentity(object);
    // Every print names the design whose bytes it slices (#616): the kept design holding exactly these bytes, in these
    // colours and declared as this one is (a pass that stopped at a limit can leave the same bytes in others). A designed
    // project's model that no design holds (made before designs were kept, a path that doesn't seal, or a checkpoint a
    // pass kept when it stopped at a limit or failed) is sealed now as its own design, so this print can't be orphaned
    // or credited to the design before it.
    const design = page ? await this.#keep(object, page) : object.versions?.at(-1);
    const print = {bundleId: manifest.id, printId, ...(shown.shape.insertPlan?{insertPlan:shown.shape.insertPlan}:{}), ...(single ? {spoolDecision:single.decision} : {}), ...(design ? {versionId: design.id} : {}), ...(plate ? {plate} : {}), ...(printDestination ? {destination: printDestination, destinationId: printDestination.id} : {}),
      ...(Object.keys(settings).length ? {settings} : {})};
    // Held from here until the dispatch ends, so the printer's MCP isn't updated under it.
    let release: () => void = () => undefined;
    verifyPrinter();
    try { release = this.#deps.printGate?.hold(gated) ?? release; }
    catch (error) { throw error instanceof PrinterUpdatingError ? new InvalidStateError(error.message) : error; }
    // The part keeps the colour it was last printed in until this print is known to have been sent.
    const started = await this.#deps.store.update(id, o => {
      verifyCheck(o);
      return {...o, plateProgress: plateChecked(retainedPlateProgress(o), plate), state: 'printing', progress: 'Connecting to your printer service…',
        print: {...print, ...(o.print?.spools?.length ? {spools: o.print.spools} : {})}, printConfirmation: undefined, failure: undefined};
    })
      .catch(error => { release(); throw error; });
    // Only this print's questions: other prints share the relay.
    const unsubscribe = relay.subscribe(pending => {
      if (pending.bundleId === manifest.id) void this.#confirm(id, pending, printing).catch(() => { relay.respond(pending.id, {action: 'cancel'}); });
    });
    const controller = new AbortController();
    this.#controllers.set(id, controller);
    const messages: Record<PrintProgress['phase'], string> = {
      connecting:'Connecting to your printer service…', orienting:'Orienting the model for printing…', slicing:'Slicing the model…',
      inspecting:'Checking the sliced print file…', 'slice-ready':'Sliced file saved.', 'checking-printer':'Checking the printer…',
      'requesting-print':'Requesting print. Waiting for the printer service…', accepted:'Print request accepted.',
    };
    const eventBase = {projectId: id, printId, ...(printDestination ? {destinationId: printDestination.id, printerName: printDestination.name} : {})};
    // The MCP's upload progress (counterpart/1 stage "upload", bytes of total) shows as a percentage. Only the
    // first one is logged and announced (print.preparing); later ones send the silent project.updated, which
    // clients reload on (never a notification, events/words.ts), at most every 2 s and at 100%.
    let sendingShown = false;
    let lastLogged: string | undefined;
    let refreshedAtMs = 0;
    const onProgress = async (update: PrintProgress) => {
      const upload = update.mcp?.stage === 'upload' && update.mcp.total ? sendingWords(update.mcp.progress, update.mcp.total) : undefined;
      const message = upload ?? messages[update.phase];
      const logMessage = upload === undefined ? message : SENDING;
      // A handoff can report the same stage repeatedly while waiting for the printer.
      const logged = upload === undefined ? lastLogged !== logMessage : !sendingShown;
      if (logged) lastLogged = logMessage;
      if (upload !== undefined) sendingShown = true;
      this.#changed(await this.#deps.store.update(id, o => o.print?.bundleId !== manifest.id || o.state !== 'printing' ? o : ({...o,
        progress:message, print:{...o.print, ...(update.phase === 'slice-ready' ? {sliced:true} : {}),
          ...(update.estimate ? {estimate:update.estimate} : {}),
          ...(logged ? {events:[...(o.print.events ?? []), {atMs:Date.now(), message:logMessage}].slice(-20)} : {})},
      })));
      if (update.phase !== 'accepted' && logged) await this.#emit({id: randomUUID(), type: 'print.preparing', ...eventBase, data: {stage: logMessage.replace(/…$/, '')}});
      else if (upload !== undefined && (Date.now() - refreshedAtMs >= UPLOAD_REFRESH_MS || update.mcp!.progress >= update.mcp!.total!)) {
        refreshedAtMs = Date.now();
        await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: ['progress']}});
      }
      if (logged && upload !== undefined) refreshedAtMs = Date.now();
    };
    if (recheckTrays) this.#dispatchRechecks.set(id, recheckTrays);
    // The MCP verifies the chosen spool before dispatch and at confirmation. Keep the verified
    // colour, even if a later inventory update arrives while the app waits for acceptance.
    const sentSpools = single?.tray ? spools([spool(single.tray)]) : multipart?.spools;
    // Bind the same identities through the printer service's own preflight, including after any confirmation.
    const expectedSpools = single?.tray ? [expectedSpool(single.tray)] : multipart?.identities;
    // Print Again slices again; the printer MCP reuses its own identical slice.
    const work = runner.runBundle(bundles, manifest.id, {print: true, signal: controller.signal, onProgress,
      ...(expectedSpools?.length ? {expectedSpools} : {}),
      presliced: {bytes: shown.bytes, extension: shown.extension, ...(shown.slicerWarning ? {slicerWarning: shown.slicerWarning} : {})}, expectedSha256: options.sliceSha256!,
      ...(recheckTrays ? {beforePrint:recheckTrays} : {}), ...(Object.keys(sliced).length ? {slicer: sliced} : {}), ...(ask ? {ask} : {})})
      .then(async outcome => this.#dispatched(id, manifest.id, printDestination?.id ?? destinationId, (outcome as {result?: {dispatch?: {jobName?: string; taskId?: string; fileBase?: string}}} | undefined)?.result?.dispatch, sentSpools),
        async error => {
          const status = (await bundles.read(manifest.id).catch(() => undefined))?.status;
          // The printer took the job: it is printing, whatever went wrong afterwards (as the phone's print route does).
          if (error instanceof DispatchedPrintError) return this.#dispatched(id, manifest.id, printDestination?.id ?? destinationId, undefined, sentSpools);
          // It may have reached the printer: never send it again by itself. The phone is told the project changed
          // (it reads the failure), never that the printer didn't start it. A record that can't be read is missing
          // evidence, never evidence that nothing was sent, and no record overrules the call's own dispatch-uncertain (#784).
          if (status === undefined || status === 'uncertain' || (error instanceof PrinterMcpError && error.code === 'dispatch-uncertain')) {
            const unclear = await this.#deps.store.update(id, o => ({...o, state: 'failed', printConfirmation: undefined, progress: undefined, failure: error instanceof PrinterMcpError && error.detail ? `Printer service: ${error.detail} Counterpart could not confirm a print start. Check the printer before trying again.` : UNCERTAIN, print: {...o.print!, uncertain: true}}));
            await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: ['print']}});
            return unclear;
          }
          if (status === 'printed') return this.#dispatched(id, manifest.id, printDestination?.id ?? destinationId, undefined, sentSpools);
          if (this.#cancelledPrints.has(id) && !this.#recheckFailures.has(id)) return this.#deps.store.update(id, o => ({...o, state: 'ready', progress: undefined, printConfirmation: undefined, failure: undefined}));
          // Refused before anything reached the printer (review item 23): the phone hears it, with the reason.
          const refused = async (state: 'failed' | 'ready', failure: string) => {
            const updated = await this.#deps.store.update(id, o => ({...o, state, progress: undefined, printConfirmation: undefined, failure}));
            await this.#emit({id: randomUUID(), type: 'print.not-started', ...eventBase, detail: {reason: failure}});
            return updated;
          };
          // A spool changed under the waiting question: a safety-check refusal like the
          // dispatch one, so it ends the Live Activity instead of cancelling quietly.
          const recheckFailure = this.#recheckFailures.get(id);
          if (recheckFailure) return refused('failed', recheckFailure);
          // The relay's own expiry and ours share expiresAtMs, and a Node timer can fire a millisecond before
          // Date.now() reaches it: an unanswered question (still in #confirmations) at its deadline timed out.
          if (this.#expiredConfirmations.has(id) || (this.#confirmations.get(id)?.pending.expiresAtMs ?? Infinity) <= Date.now() + CONFIRMATION_EXPIRY_SLACK_MS)
            return refused('failed', 'Printer confirmation timed out; no print was sent. Press Print to try again.');
          // The person answered Print's own question: nothing was sliced or sent. "Make it again" starts that pass once this print ends.
          if (error instanceof PrinterMcpError && error.code === 'print-choice') {
            if (error.detail === 'remake') this.#remakes.add(id);
            return refused('ready', error.detail === 'remake' ? 'Not printed. Making it again in colour.' : 'Not printed.');
          }
          if (error instanceof PrinterMcpError && error.code === 'printer-status-only') return refused('ready', STATUS_ONLY_MESSAGE);
          if (error instanceof PrinterMcpError && error.code === 'print-settings-unsupported') return refused('ready', settingsUnsupported(runner.backend, {...options, supports: sliced.enableSupport !== undefined, processIntent: !!sliced.processIntent || !!recipe.designNote}));
          return refused('failed', error instanceof PrinterMcpError && error.detail ? error.detail : error instanceof Error ? error.message : String(error));
        })
      .then(o => this.#changed(o))
      .finally(() => {
        release();
        unsubscribe(); this.#running.delete(id); this.#controllers.delete(id);
        clearTimeout(this.#confirmations.get(id)?.timer); this.#confirmations.delete(id);
        this.#dispatchRechecks.delete(id);
        this.#recheckFailures.delete(id);
        this.#cancelledPrints.delete(id);
        this.#expiredConfirmations.delete(id);
        if (this.#remakes.delete(id)) void this.correct(id, REMAKE_IN_COLOUR).catch(async error => this.#changed(await this.#deps.store.update(id, o =>
          ({...o, failure: `Couldn't start making it again: ${error instanceof Error ? error.message : String(error)}`}))));
      });
    this.#running.set(id, work);
    return this.#emitChanged(started);
  }

  /**
   * Resolves an unloaded on-hand Filament Library spare for preview/slicing only, verifying strand gauge
   * against the printer's nozzle hardware and failing closed on print dispatch so nothing can ever
   * print to an unknown, unloaded, or mismatched physical slot.
   */
  #unloadedSpareColour(
    libSpool: SpareFilament,
    proposal: FilamentProposal,
    selection: PrinterSelection | undefined,
    preview: boolean,
  ): JobColour {
    const label = spareDisplayName(libSpool);
    const strandMm = spareStrandMm(libSpool);
    const is285 = strandMm > 2.5;
    const perToolNozzles = proposal.trays.map(t => t.nozzle).filter((n): n is NonNullable<ProposalTray['nozzle']> => !!n);
    let nozzle: ProposalTray['nozzle'] | undefined;
    if (perToolNozzles.length) {
      nozzle = is285
        ? perToolNozzles.find(n => n.flow === 'tpu285')
        : perToolNozzles.find(n => n.flow !== 'tpu285');
      if (!nozzle) {
        throw new InvalidStateError(is285
          ? `“${label}” is a 2.85 mm filament and requires a dedicated 2.85 mm (TPU285) hotend.`
          : `“${label}” is a 1.75 mm filament and has no compatible 1.75 mm hotend available on this printer.`);
      }
    } else if (is285) {
      throw new InvalidStateError(`“${label}” is a 2.85 mm filament and cannot be sliced for a 1.75 mm extruder.`);
    }
    if (!preview) {
      throw new InvalidStateError(
        `Load required: “${label}” is in your Filament Library (not loaded on the printer). Load it onto a compatible feed and refresh spools, or choose a loaded spool before printing.`,
      );
    }
    const {material: _material, useAms: _useAms, amsSlots: _slots, amsMapping: _mapping, autoMatchAms: _auto, ...printer} = selection ?? {};
    const customSpec = toCustomFilamentSpec(libSpool);
    const note = `Load required before printing: ${label} is in your Filament Library (not loaded on the printer). Preview uses its profile; load it onto a compatible feed or choose a loaded spool before printing.`;
    return {
      selection: {...printer, material: customSpec.material, ...(nozzle ? {nozzleDiameterMm: nozzle.diameter} : {})},
      slicer: {
        customFilaments: [customSpec],
        ...(nozzle ? {filamentNozzles: [nozzle]} : {}),
        ...(customSpec.colour ? {filamentColours: slicerColour(customSpec.colour)} : {}),
      },
      single: {
        decision: {reason: 'on-hand-spare', note},
        loadRequired: true,
        recheck: async () => {
          throw new InvalidStateError(
            `Load required: “${label}” is not loaded on the printer. Load it onto a compatible feed and refresh spools, or choose a loaded spool before printing.`,
          );
        },
      },
    };
  }

  /** Route each type of model to the MCP. It owns selection, mapping, profiles and refusal text. */
  async #colour(id: string, options: PrintOptions, selection: PrinterSelection | undefined, backend: PrinterHandoffConfig['backend'],
      destination?: {destinationId?: string}, preview = false): Promise<JobColour> {
    const object = await this.get(id);
    if (options.filaments?.length && !isMultipart(object))
      throw new InvalidStateError('The model changed since you chose its spools. Reopen the print sheet and check the colours.');
    if (isMultipart(object)) {
      const multipart = await this.#multipartColour(object, options, selection, backend, destination);
      if (multipart) return multipart;
      if (options.filament || (options.colour && !('auto' in options.colour)))
        throw new InvalidStateError('This file has its own colours. Reopen Print and choose its spools.');
      return selection ? {selection} : {};
    }
    const destinationId = destination ? destination.destinationId : this.#destinationId(object);
    const colour = options.colour, choice = options.filament;
    const feed = await this.#filamentFeed(destinationId);
    const designMaterial = await this.#designMaterial(object);
    const explicitColour = !!(colour && ('material' in colour || 'external' in colour || 'amsSlot' in colour));
    const explicitOverride = !!(choice || explicitColour || options.libraryFilamentId);
    // A destination without a feed (for example a file export) supplies no live spool choices,
    // but can still compile an explicit Filament Library profile if the person chose one.
    if (!choice && !colour && (!feed || feed === 'none')) {
      if (!options.libraryFilamentId) {
        if (designMaterial) return {selection: {...selection, material: designMaterial}};
        return selection ? {selection} : {};
      }
      const libSpool = await this.#resolveLibrarySpool(options.libraryFilamentId);
      const spec = toCustomFilamentSpec(libSpool);
      return {
        selection: {...selection, material: spec.material},
        slicer: {customFilaments: [spec], ...(spec.colour ? {filamentColours: slicerColour(spec.colour)} : {})},
      };
    }
    if (choice && choice.destinationId !== (destinationId ?? 'default'))
      throw new InvalidStateError('The chosen filament changed. Choose a current spool and try again.');
    const single = singleRequest(selection?.material, colour, explicitOverride ? undefined : designMaterial);
    const update = () => new McpUpdateNeeded(filamentProposalUnavailable(backend));
    let lastProposal: FilamentProposal | undefined;
    const query = async (chosen?: FilamentChoice) => {
      const {proposal, destinationId: target} = await this.#proposal(object, {single, filaments: [],
        ...(chosen ? {chosen: [chosenIdentity(chosen)]} : {})}, destinationId ? {destinationId} : {});
      lastProposal = proposal;
      const answer = proposal.single!;
      if (proposal.problems.length || answer.needsChoice)
        throw new InvalidStateError(proposal.problems[0]?.message ?? answer.note);
      if (answer.useSlicerDefault) {
        // Only the printer service can authorize an unqualified, fixed-feed preset.
        if (feed !== 'single' || chosen || Object.keys(single).length || answer.selection || answer.profile
            || answer.colour || answer.spoolId !== undefined || answer.selectedSlot !== undefined || proposal.trays.length)
          throw update();
        return {...answer, tray:undefined};
      }
      const tray = proposal.trays.find(t => t.slot === answer.selectedSlot);
      if (!answer.selection || !answer.profile || (chosen && chosen.slot !== answer.selectedSlot)
          || (feed === 'ams' && !tray)
          || (answer.selectedSlot !== undefined && (!tray || !tray.sliceable || answer.profile !== tray.profile
            || answer.selection.amsSlots?.[0] !== tray.slot || answer.selection.autoMatchAms !== false))) throw update();
      return {...answer, tray:tray && ObjectService.#choice(tray, target)};
    };
    let plan: Awaited<ReturnType<typeof query>>;
    try {
      plan = await query(choice);
    } catch (error) {
      const code = lastProposal?.problems[0]?.code;
      const unloadedCode = code === 'material-not-loaded' || code === 'no-spools';
      if (error instanceof InvalidStateError && lastProposal && unloadedCode) {
        if (!choice && !explicitColour && options.libraryFilamentId) {
          const libSpool = await this.#resolveLibrarySpool(options.libraryFilamentId);
          return this.#unloadedSpareColour(libSpool, lastProposal, selection, preview);
        }
        if (!explicitOverride && designMaterial) {
          const matched = matchLibrarySpares(designMaterial, this.#deps.settings ? await this.spareFilaments() : []);
          if (matched.kind === 'ambiguous') {
            throw new InvalidStateError(
              `Multiple Filament Library spools match “${designMaterial}” (${matched.spools.map(spareDisplayName).join(', ')}). Choose the exact spool in Print settings or load one on the printer.`,
            );
          }
          if (matched.kind === 'unique') {
            return this.#unloadedSpareColour(matched.spool, lastProposal, selection, preview);
          }
        }
      }
      throw error;
    }
    checkLoading(plan.tray, choice, !!options.sliceSha256);
    const {proposedSlot, selectedSlot, reason, note} = plan;
    const recheck = async () => {
      // Re-submit the complete spool identity, even for a default picked by the service.
      // A fixed feed has no tray. The job must still refer to the same material and profile.
      const now = await query(plan.tray);
      if (now.profile !== plan.profile || now.selection?.material !== plan.selection?.material
          || now.tray?.manualFeedNote !== plan.tray?.manualFeedNote
          || now.tray?.nozzle?.diameter !== plan.tray?.nozzle?.diameter || now.tray?.nozzle?.flow !== plan.tray?.nozzle?.flow
          || now.colour !== plan.colour || now.selection?.useAms !== plan.selection?.useAms
          || now.spoolId !== plan.spoolId || now.useSlicerDefault !== plan.useSlicerDefault
          || now.selectedSlot !== plan.selectedSlot)
        throw new InvalidStateError('The filament or its slicing profile changed. Reopen Print and check the preview.');
    };
    const {material: _material, useAms: _useAms, amsSlots: _slots, amsMapping: _mapping, autoMatchAms: _auto, ...printer} = selection ?? {};
    const nozzle = plan.tray?.nozzle;
    let customSpec: ReturnType<typeof toCustomFilamentSpec> | undefined;
    let fullRecheck = recheck;
    if (options.libraryFilamentId) {
      const libSpool = await this.#resolveLibrarySpool(options.libraryFilamentId);
      const liveMaterial = plan.tray?.material ?? plan.selection?.material;
      const checked = plan.tray ?? (liveMaterial ? (await checkLibraryProfiles(
        (destinationId ? this.#deps.print?.destinations?.get(destinationId) : this.#deps.print?.services)?.runner,
        [{material:liveMaterial}], [libSpool]))[0] : undefined);
      if (liveMaterial) assertLibraryCompatibleWithLoaded(libSpool, liveMaterial, checked);
      customSpec = toCustomFilamentSpec(libSpool,checked);
      const expectedFingerprint = libraryFilamentFingerprint(libSpool);
      fullRecheck = async () => {
        await recheck();
        const freshSpool = await this.#resolveLibrarySpool(options.libraryFilamentId!);
        if (liveMaterial) assertLibraryCompatibleWithLoaded(freshSpool, liveMaterial, checked);
        if (libraryFilamentFingerprint(freshSpool) !== expectedFingerprint)
          throw new InvalidStateError('The chosen Filament Library profile changed after previewing. Reopen Print and check the preview.');
      };
    }
    const slicerFields: PrinterSlicer = {
      ...(plan.profile ? {loadFilaments: plan.profile} : {}),
      ...(customSpec ? {customFilaments: [customSpec]} : {}),
      ...(nozzle ? {filamentNozzles: [nozzle]} : {}),
      ...(customSpec?.colour ? {filamentColours: slicerColour(customSpec.colour)} : plan.colour ? {filamentColours: slicerColour(plan.colour)} : {}),
    };
    return {selection:{...printer, ...plan.selection, ...(customSpec && !plan.selection ? {material: customSpec.material} : {}), ...(nozzle ? {nozzleDiameterMm:nozzle.diameter} : {})},
      ...(Object.keys(slicerFields).length ? {slicer: slicerFields} : {}),
      single:{decision:{proposedSlot,selectedSlot,reason,note,
        ...(choice && plan.tray ? {chosen:chosenIdentity(plan.tray)} : {})}, ...(plan.tray ? {tray:plan.tray} : {}),
        spoolId:plan.spoolId, useSlicerDefault:plan.useSlicerDefault, recheck: fullRecheck}};
  }

  /**
   * The printer MCP accepted the print. "Printed" now means printed: when the destination can report this job, the
   * object stays `printing` and the monitor sets `printed` when the job finishes. A destination that can't report
   * jobs (an older mcp-3D-printer-server) ends here, as before.
   */
  /**
   * `sent`: the spools the print went out with, read from the printer MCP at dispatch; undefined when the MCP chose
   * (`auto`) or the trays couldn't be read, so the colour comes from the printer's own report of this print, else neutral.
   */
  async #dispatched(id: string, bundleId: string, destinationId: string | undefined, dispatch: {jobName?: string; taskId?: string; fileBase?: string} | undefined,
      sent?: PrintSpool[]): Promise<StmObject> {
    const session = destinationId ? this.#deps.printers?.session(destinationId) : undefined;
    // The route is the MCP's own setting; it says whether this print went to Bambu Connect.
    const route = session ? await readPrintRoute(session).catch(() => undefined) : undefined;
    const reports = !!session && session.hasTool('counterpart_print_progress');
    const identified = !!(dispatch?.jobName || dispatch?.taskId);
    // Bambu Connect only opens the job on the Mac: the person presses Print there.
    const bambuConnect = route?.mode === 'bambu_connect';
    // Some routes (Bambu's pre-sliced .gcode.3mf, X2D native, BambuNetwork) return no identity: a job
    // named after our file within the start window is adopted; otherwise the print ends "sent".
    const watchable = !!session && reports && !bambuConnect && (identified || !!dispatch?.fileBase);
    const dispatchedAt = new Date().toISOString();
    if (!watchable || !session) {
      // No evidence, no "printed". The printer has it; Counterpart can't follow it. Sent to a printer Counterpart
      // can't follow records the print: it closes any open question (#638).
      const sentObject = await this.#deps.store.update(id, o => o.print?.bundleId !== bundleId ? o : closedByPrint({...o, state: 'sent', progress: undefined, printConfirmation: undefined,
        failure: undefined, print: {...o.print, spools: sent, dispatchedAt, uncertain: true, ...(dispatch?.jobName ? {jobName: dispatch.jobName} : {}), ...(dispatch?.taskId ? {taskId: dispatch.taskId} : {}),
          ...(bambuConnect ? {sentVia: 'bambu-connect' as const} : {})}}));
      if (sentObject.print?.printId) await this.#emit({id: randomUUID(), type: 'print.sent', projectId: id, printId: sentObject.print.printId,
        ...(sentObject.print.destination ? {destinationId: sentObject.print.destination.id, printerName: sentObject.print.destination.name} : {}), ...(bambuConnect ? {detail: {message: 'bambu-connect'}} : {})});
      return sentObject;
    }
    const updated = await this.#deps.store.update(id, o => o.print?.bundleId !== bundleId ? o : ({...o, state: 'printing', progress: undefined, printConfirmation: undefined,
      print: {...o.print, spools: sent, dispatchedAt, ...(dispatch?.jobName ? {jobName: dispatch.jobName} : {}), ...(dispatch?.taskId ? {taskId: dispatch.taskId} : {}),
        ...(!identified && dispatch?.fileBase ? {fileBase: dispatch.fileBase} : {}),
        monitor: {phase: 'starting', startedAt: dispatchedAt, milestonesSent: [], firstLayerSent: false}}}));
    this.#watch(updated, session);
    return updated;
  }

  /** Starts (or, after a restart, resumes) the monitor of a dispatched print. */
  #watch(object: StmObject, session: PrinterSession): void {
    const print = object.print;
    // One monitor per print, not per project: the last print's may still be sending its final frame.
    if (!print?.printId || !print.dispatchedAt || !print.monitor || print.monitor.phase === 'ended' || this.#monitors.has(print.printId) || this.#closed) return;
    const id = object.id, printId = print.printId, destinationId = print.destinationId ?? print.destination?.id ?? 'current';
    const printerName = this.#printerName(destinationId, print.destination?.name ?? UNNAMED_PRINTER);
    const target: MonitorTarget = {projectId: id, printId, destinationId, printerName, dispatchedAtMs: Date.parse(print.dispatchedAt),
      ...(print.taskId ? {taskId: print.taskId} : {}), ...(print.jobName ? {jobName: print.jobName} : {}), ...(print.fileBase ? {fileBase: print.fileBase} : {}),
      ...(print.estimate ? {estimate: print.estimate} : {})};
    const ours = (o: StmObject) => o.print?.printId === printId;
    const controller = new AbortController();
    const release = session.hold();
    const runner = new PrintMonitorRunner(target, {
      ...(this.#deps.monitorClock ? {clock: this.#deps.monitorClock} : {}),
      read: async signal => {
        try {
          const report = await readPrintReport(session, {signal, failFast: true});
          this.#deps.printers?.record(destinationId, report);
          return report;
        } catch (error) { this.#deps.printers?.record(destinationId, undefined, true); throw error; }
      },
      frame: async (eventId, signal) => {
        const frame = await this.#frame(destinationId, session, signal);
        if (!frame) return undefined;
        const relative = join('prints', printId, 'frames', `${eventId}.jpg`);
        await mkdir(join(this.dir(id), 'prints', printId, 'frames'), {recursive: true});
        await writeFile(join(this.dir(id), relative), frame.bytes, {mode: 0o600});
        return relative;
      },
      keepFrame: async (eventId, jpeg) => {
        const relative = join('prints', printId, 'frames', `${eventId}.jpg`);
        await mkdir(join(this.dir(id), 'prints', printId, 'frames'), {recursive: true});
        await writeFile(join(this.dir(id), relative), jpeg, {mode: 0o600});
        return relative;
      },
      // #630: the MCP asks for a look at a saved frame; the person's own Claude login judges it. No worker: no check.
      check: async (assessment, signal) => {
        const worker = this.#deps.modelAccess?.claudeWorker();
        return worker ? checkPrintFrame(session, assessment, claudeVisionJudge(worker), signal) : 'no-worker';
      },
      milestones: () => milestonesFor(this.#deps.settings?.current().milestones ?? '50'),
      adopted: async jobName => { this.#changed(await this.#deps.store.update(id, o => ours(o) ? {...o, print: {...o.print!, jobName}} : o)); },
      save: async (monitor, live, options) => {
        const entry = this.#monitors.get(printId);
        if (entry) entry.latest = {monitor, ...(live ? {live} : {})};
        if (options?.persist === false) {
          if (entry) entry.dirty = true;
          return;
        }
        if (entry) entry.dirty = false;
        const colour = live?.activeFilament?.color;
        const phaseChanged = entry ? entry.persistedPhase !== monitor.phase : true;
        const colourChanged = entry ? entry.persistedColour !== colour : true;
        if (entry) { entry.persistedPhase = monitor.phase; entry.persistedColour = colour; }
        const updated = await this.#deps.store.update(id, o => ours(o) ? {...o, print: {...o.print!, monitor, ...(live ? {live} : {})}} : o);
        // Routine watching-phase telemetry checkpoints do not change picture inputs: avoid queueing picture checks every tick.
        if (phaseChanged || colourChanged || monitor.phase !== 'watching') this.#changed(updated);
        else this.#deps.onChange?.(updated);
      },
      end: async (end, report) => {
        const entry = this.#monitors.get(printId);
        if (entry) { entry.dirty = false; entry.latest = undefined; }
        this.#changed(await this.#deps.store.update(id, o => ours(o) ? this.#ended(o, end, report) : o));
      },
      emit: async draft => {
        const fixed = draft.type === 'print.milestone' && draft.data?.progress !== 50 ? `${draft.data?.progress}% done.` : printLogLine(draft.type, draft.data, draft.detail?.reason);
        if (fixed) this.#changed(await this.#deps.store.update(id, o => {
          if (!ours(o)) return o;
          const events = o.print!.events ?? [];
          // Nov 3: Bambu Handy resumed a pick Counterpart couldn't; "Printing again." read as if Counterpart had.
          const line = draft.type === 'print.resumed' && !resumedHere(events) ? RESUMED_ELSEWHERE : fixed;
          return {...o, print: {...o.print!, events: [...events, {atMs: Date.now(), message: line}].slice(-20)}};
        }));
        await this.#emit(draft);
      },
    }, print.monitor, print.live);
    const done = runner.run(controller.signal).catch(() => undefined).then(() => undefined).finally(() => {
      release();
      if (this.#monitors.get(printId)?.runner === runner) this.#monitors.delete(printId);
    });
    this.#monitors.set(printId, {id, runner, controller, done, dirty: false, persistedPhase: print.monitor.phase, persistedColour: print.live?.activeFilament?.color});
  }

  /** The object after its print's monitor ended. */
  #ended(o: StmObject, end: MonitorEnd, report: PrintReport | undefined): StmObject {
    const base = {...o, progress: undefined, printConfirmation: undefined};
    // The problem that stopped it: an error over a warning, in the printer's own words.
    const stopped = report?.problems.find(problem => problem.severity === 'fatal' || problem.severity === 'error') ?? report?.problems[0];
    const context = {title: projectTitle(o), printer: o.print?.destination?.name ?? 'Your printer', ...(stopped ? {problem: stopped} : {})};
    switch (end) {
      // A Done project printed again is still Done: the part is known to work. A new print after changes asks "Did it
      // fit?" again: needs-changes ends with it (KAN-217).
      case 'done': {
        const {outcome, ...rest} = base;
        // A finished print closes any open question (#638).
        return closedByPrint(outcome === 'works' ? {...base, state: 'confirmed', failure: undefined} : {...rest, state: 'printed', failure: undefined});
      }
      case 'cancelled': return {...base, state: o.outcome === 'works' ? 'confirmed' : 'ready', failure: undefined};
      case 'not-started': return {...base, state: 'failed', failure: printEndFailure('not-started', context), print: {...o.print!, uncertain: undefined}};
      case 'replaced': return {...base, state: 'failed', failure: printEndFailure('replaced', context)};
      case 'sent': return closedByPrint({...base, state: 'sent', failure: undefined, print: {...o.print!, uncertain: true}});
      case 'failed': return {...base, state: 'failed', failure: printEndFailure('failed', context)};
    }
  }

  /** After a restart: resume watching dispatched prints; a print still being prepared was interrupted. */
  async resume(): Promise<void> {
    const objects = await this.#deps.store.list({snapshots:true});
    await this.#resumeParts(objects);
    for(const object of objects)this.#together.ensure(object,true);
    for (let object of objects) {
      // A closed/reopened app interrupted a non-session code pass: if a verified in-root CAD checkpoint already
      // landed on disk before shutdown, mark that interrupted pass retryable without launching an automatic retry.
      if (object.state === 'failed') {
        const last = lastDesignPass(object.passes);
        if (last && last.status === 'interrupted' && !last.resumable && last.dir
            && (!last.engine || last.engine === 'code') && failedPass(object) === last.startedAtMs
            && await latestCodeCheckpoint(this.dir(object.id), last.dir, isValidStl).catch(() => undefined)) {
          object = await this.#emitChanged(await this.#deps.store.update(object.id, o => ({
            ...o,
            passes: o.passes.map(p => {
              if (p.startedAtMs !== last.startedAtMs) return p;
              const {sessionId: _sid, sessionCwd: _scwd, ...withoutSession} = p;
              return {...withoutSession, resumable: true};
            }),
          })));
        }
      }
      // A printer's question lives only as long as the process that asked it: none survives a restart.
      if (object.printConfirmation) object = await this.#emitChanged(await this.#deps.store.update(object.id, o => ({...o, printConfirmation: undefined})));
      if (object.state !== 'printing' || !object.print) continue;
      const monitor = object.print.monitor;
      const destinationId = object.print.destinationId ?? object.print.destination?.id;
      const session = destinationId ? this.#deps.printers?.session(destinationId) : undefined;
      if (monitor && monitor.phase !== 'ended' && session) {
        await session.connect({failFast: true}).catch(() => undefined);
        this.#watch(object, session);
        continue;
      }
      if (monitor && monitor.phase !== 'ended') continue; // Its printer isn't configured now: leave it as it was.
      const services = destinationId ? this.#deps.print?.destinations?.get(destinationId) : this.#deps.print?.services;
      const status = (await services?.store.read(object.print.bundleId).catch(() => undefined))?.status;
      // A destination that is gone or a record that can't be read is missing evidence, never evidence that nothing was
      // sent; a print already marked uncertain stays uncertain (#784).
      const reached = status === undefined || status === 'uncertain' || status === 'printed' || object.print.uncertain === true;
      this.#changed(await this.#deps.store.update(object.id, o => ({...o, state: 'failed', progress: undefined, printConfirmation: undefined,
        failure: reached ? UNCERTAIN : 'interrupted when your Mac restarted the app', ...(reached ? {print: {...o.print!, uncertain: true}} : {})})));
    }
  }

  async #emit(draft: EventDraft): Promise<void> {
    if (draft.printerName) draft = {...draft, printerName: this.#printerName(draft.destinationId, draft.printerName)};
    if (draft.projectId && draft.type.startsWith('print.') &&
        !['print.confirm', 'print.paused', 'print.failed', 'print.not-started', 'print.unreachable', 'print.sent', 'print.check'].includes(draft.type)) {
      const object = await this.#deps.store.snapshot(draft.projectId).catch(() => undefined);
      if (object?.preferences?.notifications === 'problems') draft = {...draft, notify: 'none'};
    }
    await this.#deps.events?.emit(draft).catch(() => undefined);
  }

  async #frame(destinationId: string, session: PrinterSession, signal?: AbortSignal): Promise<CameraFrame | undefined> {
    const camera = this.#deps.camera;
    if (!camera || signal?.aborted) return undefined;
    return camera.frame(destinationId, session, {model: session.config.selection?.model}).catch(() => undefined);
  }

  /** A print is being prepared or monitored on this printer, so its MCP isn't updated now. */
  async printerBusy(destinationId: string): Promise<boolean> {
    const canonical = this.#deps.printerCatalog?.canonical(destinationId) ?? destinationId;
    for (const object of await this.#deps.store.list({snapshots: true})) {
      if (object.state !== 'printing') continue;
      const target = object.print?.destinationId ?? object.print?.destination?.id ?? this.#destinationId(object);
      if (target && (this.#deps.printerCatalog?.canonical(target) ?? target) === canonical) return true;
    }
    return false;
  }

  /** Reading a project does not imply that someone is watching its printer camera. */
  async view(id: string): Promise<StmObject> { return this.get(id); }

  /** The camera of the project's printer (the one printing it, else its chosen one). */
  async camera(id: string, options: {size?: CameraSize} = {}): Promise<CameraFrame> {
    const object = await this.get(id);
    const destinationId = object.state === 'printing' ? object.print?.destinationId ?? object.print?.destination?.id ?? this.#destinationId(object) : this.#destinationId(object);
    if (!destinationId) throw new CameraUnavailableError('no-camera');
    return this.printerCamera(destinationId, options);
  }
  async cameraStream(id: string, options: {size?: CameraSize; signal: AbortSignal}): Promise<AsyncGenerator<CameraFrame>> {
    const object = await this.get(id);
    const destinationId = object.state === 'printing' ? object.print?.destinationId ?? object.print?.destination?.id ?? this.#destinationId(object) : this.#destinationId(object);
    if (!destinationId) throw new CameraUnavailableError('no-camera');
    return this.printerCameraStream(destinationId, options);
  }
  async printerCameraStream(destinationId: string, options: {size?: CameraSize; signal: AbortSignal}): Promise<AsyncGenerator<CameraFrame>> {
    const session = this.#deps.printers?.session(destinationId), camera = this.#deps.camera;
    if (!session || !camera) throw new CameraUnavailableError('no-camera');
    return camera.watch(this.#deps.printerCatalog?.canonical(destinationId) ?? destinationId, session, {model: session.config.selection?.model, ...options});
  }
  /**
   * Settings -> Printers: how the destination's MCP reaches the printer (local network or Bambu
   * Cloud), and changing it. The MCP keeps the setting; Counterpart holds no copy. Undefined when
   * the destination has no such choice (mcp-3D-printer-server, older bambu-printer-mcp).
   */
  async printRoute(destinationId: string, route?: PrintRoute['route'], options: {setup?: boolean} = {}): Promise<PrintRoute | undefined> {
    const session = this.#deps.printers?.session(destinationId);
    if (!session) throw new ObjectNotFoundError();
    const canonical = this.#deps.printerCatalog?.canonical(destinationId) ?? destinationId;
    const destination = this.#deps.printerCatalog?.destinations.find(item => item.id === canonical);
    const ids = [...new Set([destinationId, canonical, ...(destination?.mcps?.map(item => item.destinationId) ?? [])])];
    const gate = this.#deps.printGate;
    const busy = () => new InvalidStateError('This printer is printing or preparing work. Change its connection when that finishes.');
    // Reserve before any await: a new dispatch cannot enter between the check and the MCP mutation.
    if (route && gate && !gate.beginUpdate(ids)) throw busy();
    try {
      if (route && (await this.printerBusy(destinationId) || await this.#deps.printers?.printing(destinationId))) {
        throw busy();
      }
      await session.connect();
      if (!session.hasTool('counterpart_print_route')) return undefined;
      if (!route) return await readPrintRoute(session);
      try {
        const saved = await setPrintRoute(session, route, {setup: options.setup === true});
        this.#deps.printers?.invalidateReport(canonical);
        return saved;
      } catch (error) {
        if (error instanceof PrinterMcpError) throw new InvalidStateError(error.message);
        throw error;
      }
    } finally {
      if (route) gate?.endUpdate(ids);
    }
  }

  async printerCamera(destinationId: string, options: {size?: CameraSize} = {}): Promise<CameraFrame> {
    const session = this.#deps.printers?.session(destinationId), camera = this.#deps.camera;
    if (!session || !camera) throw new CameraUnavailableError('no-camera');
    return camera.frame(this.#deps.printerCatalog?.canonical(destinationId) ?? destinationId, session, {model: session.config.selection?.model, view: true, ...options});
  }

  /** Pause, resume or stop this project's print, through the destination's mutex. */
  /**
   * Not under the object's gate: the printer MCP may ask its own confirmation
   * during the call, and answering it goes through that gate. A second control while
   * one still waits is refused, never queued behind its question (the app's request
   * would end long before a queued control could run).
   */
  async control(id: string, action: 'pause' | 'resume' | 'cancel'): Promise<StmObject> {
    if (this.#closed) throw new InvalidStateError('Counterpart is shutting down on this Mac.');
    if (this.#controlling.has(id)) throw new InvalidStateError('The printer is still answering the last Pause, Resume or Stop. Answer its question or wait, then try again.');
    this.#controlling.add(id);
    try { return await this.#control(id, action); } finally { this.#controlling.delete(id); }
  }
  async #control(id: string, action: 'pause' | 'resume' | 'cancel'): Promise<StmObject> {
    const object = await this.get(id);
    const print = object.print;
    if (object.state !== 'printing' || !print?.dispatchedAt || !print.monitor || print.monitor.phase === 'ended')
      throw new InvalidStateError(action === 'cancel' ? 'Nothing of this project is printing.' : `There is no print to ${action}.`);
    const destinationId = print.destinationId ?? print.destination?.id ?? 'current';
    const session = this.#deps.printers?.session(destinationId);
    const services = this.#deps.print?.destinations?.get(this.#deps.printerCatalog?.canonical(destinationId) ?? destinationId) ?? this.#deps.print?.services;
    const tool = {pause: 'pause_print', resume: 'resume_print', cancel: 'cancel_print'}[action];
    if (!session || !services) throw new InvalidStateError('That printer is no longer available.');
    await session.connect({failFast: true}).catch(() => undefined);
    if (!session.hasTool(tool)) throw new InvalidStateError(`Update ${packageLabel(session.backend)} in Settings → Printers to ${action === 'cancel' ? 'stop' : action} prints from Counterpart.`);
    // The printer MCP's own confirmation, if it asks, is relayed like Print's.
    const printing = {...this.#deps.print!, services};
    const unsubscribe = services.relay.subscribe(pending => {
      if (pending.bundleId === print.bundleId) void this.#confirm(id, pending, printing).catch(() => { services.relay.respond(pending.id, {action: 'cancel'}); });
    });
    const target = {...(print.taskId ? {taskId: print.taskId} : {}), ...(print.jobName ? {jobName: print.jobName} : {})};
    let notOurs = false;
    try {
      const properties = (session.getTool(tool).inputSchema as {properties?: Record<string, unknown>}).properties;
      // The server controls a print over the connection it printed with (its own route setting).
      const args = Object.fromEntries(Object.entries(routeArgs(session.config)).filter(([key, value]) => value !== undefined && (!properties || Object.hasOwn(properties, key))));
      await session.exclusive(async () => {
        // The printer's controls act on whatever it is printing now: make sure that is still this project.
        const report = await readPrintReport(session, {failFast: true});
        if (matchJob(target, report) !== 'ours' || !['preparing', 'printing', 'paused'].includes(report.state)) { notOurs = true; return; }
        // The MCP may ask a person first (a Resume it can't verify does): wait as long as that question stays open.
        const result = await session.call(tool, args, {held: true, elicitationContext: {bundleId: print.bundleId},
          timeoutMs: timeoutsFor(session.config).elicitationMs + 120_000});
        if (result.isError) throw new PrinterMcpError('tool-failed', undefined, (result.content ?? []).flatMap(item => item.type === 'text' ? [item.text] : []).join(' ').trim().slice(0, 300) || undefined);
      });
    } catch (error) {
      const detail = error instanceof PrinterMcpError ? error.detail : undefined;
      const message = detail ? `The printer didn't ${action === 'cancel' ? 'stop' : action}: ${detail}` : `The printer didn't ${action === 'cancel' ? 'stop' : action}. Check it, then try again.`;
      // Kept, not only shown: the project's activity and companion.log say what was refused and why.
      console.error(`print control ${action} refused for ${id}: ${message}${detail ? '' : ` (${error instanceof Error ? error.message : String(error)})`}`);
      // A question this control asked ends with it: never leave it on the project, where it hides the controls.
      await this.#deps.store.update(id, o => o.print ? {...o, printConfirmation: undefined, print: {...o.print, events: [...(o.print.events ?? []), {atMs: Date.now(), message: message.slice(0, 400)}].slice(-20)}} : o)
        .then(updated => this.#changed(updated)).catch(() => undefined);
      throw new InvalidStateError(message);
    } finally {
      unsubscribe();
      clearTimeout(this.#confirmations.get(id)?.timer); this.#confirmations.delete(id);
    }
    if (notOurs) throw new InvalidStateError(`The printer isn't printing ${projectTitle(object)} any more, so nothing was sent.`);
    const line = {pause: 'Pause sent.', resume: 'Resume sent.', cancel: 'Stop sent.'}[action];
    return this.#emitChanged(await this.#deps.store.update(id, o => ({...o, printConfirmation: undefined,
      ...(o.print ? {print: {...o.print, events: [...(o.print.events ?? []), {atMs: Date.now(), message: line}].slice(-20)}} : {})})));
  }

  /**
   * A design made in several colours before Counterpart kept each colour as its own part (#293): its model is the
   * merged STL, while the pass that made that STL also left a 3MF whose parts print on different filaments or
   * colours. Only that pass counts (matched by the STL's bytes), so a later one-colour redesign never asks, and an
   * assembly of parts on one filament is an ordinary one-colour model. Nothing is adopted or changed here.
   */
  async #legacyColourDesign(object: StmObject): Promise<boolean> {
    if (!object.current || isMultipart(object) || object.kind === 'published') return false;
    const current = await readFile(join(this.#deps.store.dir(object.id), object.current.model)).catch(() => undefined);
    if (!current) return false;
    const digest = createHash('sha256').update(current).digest('hex');
    for (const pass of [...object.passes].reverse()) {
      if (!pass.dir) continue;
      const out = join(isAbsolute(pass.dir) ? pass.dir : join(this.#deps.store.dir(object.id), pass.dir), 'out');
      const made = await readFile(join(out, 'touched.stl')).catch(() => undefined);
      if (!made || createHash('sha256').update(made).digest('hex') !== digest) continue;
      for (const name of await readdir(out).catch(() => [] as string[])) {
        if (extname(name).toLowerCase() !== '.3mf') continue;
        const info = await stat(join(out, name)).catch(() => undefined);
        if (!info?.isFile() || info.size > 64 * 1024 * 1024) continue;
        // Which filaments its parts print with is the MCP's to say (list_3mf_plates); without one, no ask.
        const services = this.#destinationId(object) ? this.#deps.print?.destinations?.get(this.#destinationId(object)!) : this.#deps.print?.services;
        const listed = await services?.runner.modelPlates?.({modelPath: join(out, name), thumbnails: false, signal: AbortSignal.timeout(60_000)}).catch(() => undefined);
        const filaments = listed?.plates.flatMap(plate => plate.filaments ?? []) ?? [];
        if (new Set(filaments.map(filament => filament.index)).size > 1
          || new Set(filaments.flatMap(filament => filament.colour ? [filament.colour] : [])).size > 1) return true;
      }
      return false;
    }
    return false;
  }

  // An empty array means the MCP checked this original and found no geometry. An absent key is
  // work that has never finished. Switching to either must preserve every other file's meshes.
  #queueSelectedParts(object: StmObject) {
    const model = object.current?.model, checked = object.partsChecked;
    if (!model?.toLowerCase().endsWith('.3mf') || object.current?.parts || (checked?.model === model && checked.byFile?.[checked.sha256])) return;
    void this.#queueParts(object.id, model);
  }

  /** Part meshes being made (#691), newest request per project, and the jobs running with their stops (tests wait on them). */
  readonly #partsWanted = new Map<string, symbol>();
  readonly #partsRunning = new Set<Promise<void>>();
  readonly #partsStops = new Set<AbortController>();
  /** Waits until every part-mesh job has landed or given up (tests). */
  async partsMeshed(): Promise<void> { while (this.#partsRunning.size) await Promise.allSettled([...this.#partsRunning]); }

  /**
   * #691, #874 P1-1: a model's parts are made out of band, after the model is kept and the project is ready, so a slow
   * printer MCP never holds a pass's end or a plate choice. The newest request for a project wins; its parts land only
   * while that model is still the project's (same path, same bytes), with an update event so clients redraw. A 3MF
   * design also gives parts to a matching sealed design that has none yet. A failed upgrade leaves
   * the existing meshes alone. A job stopped by close() lands nothing and the next start retries it.
   */
  #queueParts(id: string, model: string, declared?: {name?: string; colour?: string}[], preserveOnFailure = false): Promise<void> {
    const token = Symbol(model), stop = new AbortController();
    this.#partsWanted.set(id, token);
    this.#partsStops.add(stop);
    const newest = () => this.#partsWanted.get(id) === token;
    const said = (error: unknown) => console.error(`project ${id}: couldn’t keep this design’s parts in their colours, so it shows as one piece: ${error instanceof Error ? error.message : String(error)}`);
    const job = (async () => {
      let built: BuiltParts | undefined, check: PartsCheck | undefined;
      try {
        const existing = await this.#deps.store.get(id).catch(() => undefined);
        if (!newest() || this.#closed || existing?.current?.model !== model) return;
        if (existing.partsChecked?.byFile && existing.partsChecked.model === model && (existing.files?.receipts?.length ?? 0) > 1) {
          await this.#otherFileParts(id, model, stop.signal, newest);
          return;
        }
        const files = keptFile(existing) ? existing.files?.receipts : undefined;
        const selected = files?.find(file => file.path === model);
        try {
          // A mixed kit can start with an STL. Only its 3MF neighbours need the part-mesh tool.
          if (selected?.format === 'stl' && files?.some(file => file.format === '3mf'))
            check = {sha256: selected.sha256, outcome: 'none'};
          else ({built, check} = await this.#buildParts(id, model, declared, stop.signal));
        }
        catch (error) {
          // A stopped job checked nothing: the next start asks again.
          if (stop.signal.aborted || this.#closed) return;
          said(error);
          if (error instanceof PartsFailure)
            check = files && files.length > 1 ? {...error.check, byFile: {}} : error.check;
        }
        // An older project can already draw the selected file. Keep that copy if an upgrade is offline.
        if (!newest() || this.#closed || (preserveOnFailure && !built)) return;
        await this.#gate(id, () => this.#landParts(id, model, built, newest, check));
        // A sliced-only file can lack geometry. Its neighbours can still be drawn.
        if (check && check.outcome !== 'unlisted' && newest() && !this.#closed)
          await this.#otherFileParts(id, model, stop.signal, newest, check.sha256);
      } finally {
        if (built) await rm(built.folder, {recursive: true, force: true});
        if (newest()) this.#partsWanted.delete(id);
        this.#partsStops.delete(stop);
      }
    })().catch(error => { if (!this.#closed) said(error); });
    const running = job.finally(() => this.#partsRunning.delete(running));
    this.#partsRunning.add(running);
    return running;
  }

  /**
   * #874 re-check P2-2: at start, the part-mesh work a stopped companion left: its folders under `current/` are swept,
   * and a 3MF design with no parts is meshed again, one project at a time in the background, never during a pass or a
   * print (only where the printer MCP lists the tool: the job asks it and lands nothing otherwise).
   */
  async #resumeParts(objects: StmObject[]): Promise<void> {
    const again: StmObject[] = [];
    const installs = new Map<string, string | undefined>();
    for (const object of objects) {
      const current = join(this.dir(object.id), 'current');
      for (const name of await readdir(current).catch(() => [] as string[]))
        if (/^\.parts-(?:mcp|next|old)-/.test(name)) await rm(join(current, name), {recursive: true, force: true});
      if (!object.current || object.state === 'touching-up' || object.state === 'printing') continue;
      if (!object.current.model.toLowerCase().endsWith('.3mf') &&
          !(keptFile(object) && object.files?.receipts?.some(file => file.format === '3mf'))) continue;
      // Older companions dropped single-part imports and retained only the chosen file when several came together.
      const upgrade = keptFile(object) && !object.partsChecked?.byFile
        && (!object.current.parts || (object.files?.receipts?.length ?? 0) > 1);
      // #874: only a design that changed, was never checked (an interrupted job, one from before the marker), met an MCP
      // without the tool (a cheap question, no meshing), or met another MCP version than the one now known.
      const checked = object.partsChecked, destination = this.#destinationId(object);
      // On a kit one file can be finished while another is missing. Check the
      // directory once. Only a missing mesh or a changed software version needs an MCP call.
      if (checked?.byFile && (object.files?.receipts?.length ?? 0) > 1) {
        const present = new Set(await readdir(join(current, 'parts')).catch(() => [] as string[]));
        const originals = object.files!.receipts!.filter(file => file.format === '3mf');
        if (originals.some(file => {
          const parts = checked.byFile![file.sha256];
          return !parts || parts.some(part => !present.has(basename(part.mesh)));
        })) { again.push(object); continue; }
        if (originals.every(file => checked.byFile![file.sha256]!.length)) continue;
      } else if (!upgrade && object.current.parts) continue;
      if (destination && !installs.has(destination))
        installs.set(destination, this.#deps.printers?.capabilities(destination)?.server?.version ?? this.#deps.printers?.installedVersion?.(destination));
      const known = destination ? installs.get(destination) : undefined;
      const differentServer = known !== undefined && known !== checked?.server;
      const sha256 = checked?.model === object.current.model
        ? await readFile(join(this.dir(object.id), object.current.model)).then(bytes => createHash('sha256').update(bytes).digest('hex'), () => undefined) : undefined;
      if (upgrade || !checked || checked.model !== object.current.model || checked.sha256 !== sha256 || checked.outcome === 'unlisted'
        || checked.outcome === 'retry' || differentServer) again.push(object);
    }
    void (async () => {
      for (const object of again) {
        if (this.#closed) return;
        await this.#queueParts(object.id, object.current!.model, object.current!.filaments, !!object.current!.parts);
      }
    })();
  }

  /**
   * #691: a 3MF model's parts, each meshed by the printer MCP into its own STL in the 3MF's build frame (counterpart/1
   * `counterpart_part_meshes`), copied into a folder of their own beside `current/parts` (never into it: clients keep
   * reading the old ones until the swap), with the MCP's id, the name, the colour and the plate. The colour is the one
   * the pass declared for that filament, as the print sheet reads it, else the 3MF's own. All of a
   * file's parts or none. A pass's one-part result already has an STL. An imported 3MF needs its mesh even for one part:
   * a part the MCP skipped, a mesh over 64 MiB or 256 MiB in all, any other model, an MCP without the tool, or a
   * failure leaves no parts, and a skip or failure is logged. Counterpart meshes nothing itself.
   */
  async #buildParts(id: string, model: string, declared?: {name?: string; colour?: string}[], stop?: AbortSignal): Promise<{built?: BuiltParts; check?: PartsCheck}> {
    if (!model.toLowerCase().endsWith('.3mf')) return {};
    const object = await this.#deps.store.get(id).catch(() => undefined);
    if (!object) return {};
    const dir = this.dir(id), destination = this.#destinationId(object);
    const runner = (destination ? this.#deps.print?.destinations?.get(destination) : undefined)?.runner ?? this.#deps.print?.services.runner;
    if (!runner?.modelParts) return {};
    const bytes = await readModelFile(join(dir, model)).catch(() => undefined);
    if (!bytes) return {};
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    let server = destination ? this.#deps.printers?.capabilities(destination)?.server?.version
      ?? this.#deps.printers?.installedVersion?.(destination) : undefined;
    const imported = keptFile(object);
    const checked = (outcome: PartsCheck['outcome']): PartsCheck => ({
      sha256, outcome, ...(server ? {server} : {}),
      ...(imported && (outcome === 'unlisted' || (object.files?.receipts?.length ?? 0) < 2) ? {byFile: {}} : {}),
    });
    const staging = join(dir, 'current', `.parts-mcp-${randomUUID()}`), folder = join(dir, 'current', `.parts-next-${randomUUID()}`);
    try {
      stop?.throwIfAborted();
      // A deleted project must stay deleted while the MCP is working. Only create direct children of a live folder.
      await mkdir(join(dir, 'current'), {mode: 0o700}).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; });
      await mkdir(staging, {mode: 0o700});
      const listed = await runner.modelParts({modelPath: join(dir, model), outputDir: staging,
        signal: stop ? AbortSignal.any([AbortSignal.timeout(120_000), stop]) : AbortSignal.timeout(120_000)})
        .catch(error => { throw new PartsFailure(error, checked('retry')); });
      stop?.throwIfAborted();
      if (!listed) return {check: checked('unlisted')};
      // The tool can answer before the first capabilities probe, or after an MCP upgrade.
      server = listed.server || server;
      if (listed.skipped.length) throw new Error(`the printer service couldn’t mesh ${listed.skipped.slice(0, 3).join(', ')}${listed.skipped.length > 3 ? ` and ${listed.skipped.length - 3} more` : ''}`);
      // #874 P2-3: sizes before any read, all or nothing.
      if (!listed.parts.length || (!imported && listed.parts.length === 1)) return {check: checked('none')};
      let total = 0;
      const sizes: number[] = [];
      for (const part of listed.parts) {
        const info = await lstat(part.stlPath);
        if (!info.isFile()) throw new Error(`the mesh of part ${part.name ?? part.id} isn’t a file`);
        if (info.size > PART_MESH_LIMIT) throw new Error(`the mesh of part ${part.name ?? part.id} is over ${PART_MESH_LIMIT / MiB} MB`);
        sizes.push(info.size);
        if ((total += info.size) > PART_MESHES_LIMIT) throw new Error(`its part meshes are over ${PART_MESHES_LIMIT / MiB} MB in all`);
      }
      // The colours come from the plates, as the print sheet's do. The meshes alone can't show a filament that prints only
      // walls. An MCP that can't list them leaves the meshes' own numbers; a failed answer is asked for again, never guessed.
      // An earlier design of these bytes still waiting for its parts needs them for its own colours, but never holds up this one.
      const earlier = object.versions?.some(version => awaitsParts(version, sha256) && version.result.filaments?.length);
      let unread = false;
      const plates = (declared?.length || earlier) && object.current?.model === model
        ? await this.#plateFilaments(object, bytes, undefined, {runner, ...(stop ? {signal: stop} : {})}).catch(error => {
          if (error instanceof McpUpdateNeeded) return undefined;
          if (declared?.length) throw new PartsFailure(error, checked('retry'));
          unread = true;
          return undefined;
        }) : undefined;
      stop?.throwIfAborted();
      const coloured = (filaments: DeclaredFilaments = []): ModelParts => {
        const {lookup} = plates ? designFilaments(filaments, plates)
          : declaredFilaments(filaments, listed.parts.map(({name, filament}) => ({name, index: filament})), 0);
        return listed.parts.map((part, index) => {
          const colour = lookup(part.name, part.filament)?.colour ?? part.colour;
          return {id: part.id, ...(part.name ? {name: part.name} : {}), ...(colour ? {colour} : {}), ...(part.filament !== undefined ? {filament: part.filament} : {}), ...(part.plate !== undefined ? {plate: part.plate} : {}),
            ...(part.painted ? {painted: true} : {}), mesh: join('current', 'parts', `part-${index + 1}.stl`)};
        });
      };
      const parts = coloured(declared);
      await mkdir(folder, {mode: 0o700});
      for (const [index, part] of listed.parts.entries()) {
        stop?.throwIfAborted();
        // Snapshot through one bounded, no-follow handle, then validate those exact bytes in our private folder.
        const mesh = await readModelFile(part.stlPath);
        if (mesh.length !== sizes[index]) throw new Error('a part changed size while it was being copied');
        const target = join(folder, basename(parts[index]!.mesh));
        await writeFile(target, mesh, {mode: 0o600, flag: 'wx'});
        if (!await isValidStl(target)) throw new Error(`the mesh of part ${part.name ?? part.id} isn’t a complete STL`);
      }
      return {built: {folder, sha256, parts, bytes: total, declaredIn: filaments => unread && filaments?.length ? undefined : coloured(filaments)}, check: checked('parts')};
    } catch (error) {
      await rm(folder, {recursive: true, force: true});
      if (stop?.aborted || error instanceof PartsFailure) throw error;
      throw new PartsFailure(error, checked('none'));
    } finally { await rm(staging, {recursive: true, force: true}); }
  }

  /** #882: the selected file lands first. Ask for the others in the background. Only a completed check is
   * marked, so an interruption never leaves the other plates permanently without meshes. */
  async #otherFileParts(id: string, model: string, signal: AbortSignal, newest: () => boolean, justTried?: string): Promise<void> {
    const object = await this.#deps.store.get(id).catch(() => undefined);
    const files = object?.files?.receipts, checked = object?.partsChecked;
    if (!object || !keptFile(object) || !files || files.length < 2 || object.current?.model !== model || checked?.model !== model) return;
    const dir = this.dir(id), folder = join(dir, 'current', 'parts');
    const live = () => newest() && !signal.aborted && !this.#closed;
    const destination = this.#destinationId(object);
    let server = (destination && (this.#deps.printers?.capabilities(destination)?.server?.version
      ?? this.#deps.printers?.installedVersion?.(destination))) || checked.server;
    const byFile = {...checked.byFile};
    const names = new Set(await readdir(folder).catch(() => [] as string[]));
    const incomplete = new Map<string, {mesh:string; dev:number; ino:number; size:number}[]>();
    let count = 0, total = 0;
    for (const [hash, parts] of Object.entries(byFile)) {
      // Keep the old record until its replacement lands. A different file
      // may finish first or a failed read may need another try next launch.
      const found = [];
      for (const {mesh} of parts) {
        if (!/^current\/parts\/part-\d+\.stl$/.test(mesh)) continue;
        const info = await lstat(join(dir, mesh)).catch(() => undefined);
        if (info?.isFile()) found.push({mesh,dev:info.dev,ino:info.ino,size:info.size});
      }
      if (found.length !== parts.length || (!parts.length && server !== checked.server && hash !== justTried)) {
        incomplete.set(hash, found);
        // Expired empty entries have no bytes to retain. A partial
        // upgrade must leave them eligible for retry on the next start.
        if (!parts.length) delete byFile[hash];
      } else {
        count += found.length;
        for (const file of found) total += file.size;
      }
    }
    const attempted = new Set(justTried ? [justTried] : []);
    for (const file of files) {
      if (!live()) return;
      const hash = file.sha256;
      if (file.format !== '3mf' || attempted.has(hash) || (byFile[hash] && !incomplete.has(hash)) || count >= 256 || total >= PART_MESHES_LIMIT) continue;
      attempted.add(hash);
      const extra = await this.#buildParts(id, file.path, undefined, signal).catch(() => undefined);
      if (extra?.check?.outcome === 'unlisted') break; // One missing tool covers every file.
      if (!extra?.check || extra.check.sha256 !== hash) {
        if (extra?.built) await rm(extra.built.folder, {recursive: true, force: true});
        continue;
      }
      const other = extra.built;
      try {
        if (other && (count + other.parts.length > 256 || total + other.bytes > PART_MESHES_LIMIT)) continue;
        server = extra.check.server ?? server;
        // Commit one original at a time. A later cancellation or plate
        // switch must leave every file already moved onto disk reachable.
        await this.#gate(id, async () => {
          if (!live()) return;
          const current = await this.#deps.store.get(id);
          if (current.current?.model !== model || current.partsChecked?.sha256 !== checked.sha256) return;
          if (createHash('sha256').update(await readModelFile(join(dir, file.path))).digest('hex') !== hash) return;
          const staged: string[] = [], parts: ModelParts = [];
          try {
            if (other) {
              await mkdir(folder, {mode: 0o700}).catch(error => { if (error.code !== 'EEXIST') throw error; });
              if (!(await lstat(folder)).isDirectory()) return;
              let index = 0;
              for (const part of other.parts) {
                let name: string;
                do { name = 'part-' + (++index) + '.stl'; } while (names.has(name));
                const mesh = join('current', 'parts', name);
                await copyFile(join(other.folder, basename(part.mesh)), join(dir, mesh), fsConstants.COPYFILE_EXCL);
                staged.push(join(dir, mesh));
                names.add(name);
                parts.push({...part, mesh});
              }
            }
            if (!live()) return;
            byFile[hash] = parts;
            const selected = byFile[checked.sha256];
            const outcome = selected?.length ? 'parts' : selected ? 'none' : 'retry';
            const updated = await this.#deps.store.update(id, o => ({...o,
              current: {...o.current!, parts: selected?.length ? selected : undefined},
              partsChecked: {...o.partsChecked!, outcome, server, byFile: {...byFile}}}), {keepUpdatedAt: true});
            staged.length = 0;
            // Only retire a file we previously published, after the new
            // record is durable and only if nobody replaced it meanwhile.
            for (const old of incomplete.get(hash) ?? []) {
              if (Object.values(byFile).some(list => list.some(p => p.mesh === old.mesh))) continue;
              const target = join(dir, old.mesh);
              const info = await lstat(target).catch(() => undefined);
              if (info?.isFile() && info.dev === old.dev && info.ino === old.ino)
                await rm(target, {force:true}).catch(() => undefined);
            }
            count += parts.length;
            total += other?.bytes ?? 0;
            this.#changed(updated);
            await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: ['current']}});
          } finally {
            for (const path of staged) await rm(path, {force: true});
          }
        });
      } finally { if (other) await rm(other.folder, {recursive: true, force: true}); }
    }
  }

  /**
   * Lands a part-mesh job inside the project's gate: only for the newest request and while `model` is still the
   * project's model with the same bytes. The parts folder is swapped in whole; with no parts, the old folder goes.
   */
  async #landParts(id: string, model: string, built: BuiltParts | undefined, newest: () => boolean, check?: PartsCheck): Promise<void> {
    if (!newest()) return;
    const store = this.#deps.store, dir = this.dir(id), object = await store.get(id).catch(() => undefined);
    if (!object?.current || object.current.model !== model) return;
    if (built && createHash('sha256').update(await readFile(join(dir, model)).catch(() => Buffer.alloc(0))).digest('hex') !== built.sha256) return;
    const target = join(dir, 'current', 'parts');
    if (check && keptFile(object) && (object.files?.receipts?.length ?? 0) > 1 && check.outcome !== 'unlisted') {
      check = {...check, byFile: check.byFile ?? {[check.sha256]: built?.parts ?? []}};
    }
    const write = (versions: Record<string, ModelParts> = {}) => store.update(id, o => {
      if (o.current?.model !== model) return o;
      const {parts: _old, ...rest} = o.current;
      return {...o, current: built ? {...rest, parts: built.parts} : rest, partsChecked: check ? {model, ...check} : undefined,
        ...(Object.keys(versions).length ? {versions: o.versions?.map(v => versions[v.id] ? {...v, result: {...v.result, parts: versions[v.id]}} : v)} : {})};
    }, {keepUpdatedAt: true});
    // #874 re-check P3-1: no window where the record and the folder disagree. No parts: the record first, then the folder.
    if (!built) {
      const updated = await write();
      await rm(target, {recursive: true, force: true});
      if (!object.current.parts && !object.partsChecked?.byFile) return;
      // #858: parts that go are drawn away (the part picture, and its sealed design's) like parts that come.
      this.#changed(updated);
      await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: ['current']}});
      return;
    }
    // A sealed design of the same bytes, sealed before its parts came, gets its own copy of them, made before the swap, in
    // the colours it was declared in: the project can have come back to these bytes with others since.
    const versions: Record<string, ModelParts> = {};
    for (const version of object.versions ?? []) {
      const parts = awaitsParts(version, built.sha256) ? built.declaredIn(version.result.filaments) : undefined;
      if (!parts) continue;
      const folder = join(dir, 'versions', version.id, 'parts'), temp = `${folder}.sealing`;
      await rm(temp, {recursive: true, force: true});
      await mkdir(temp, {recursive: true});
      for (const part of parts) await copyFile(join(built.folder, basename(part.mesh)), join(temp, basename(part.mesh)));
      await rm(folder, {recursive: true, force: true});
      await rename(temp, folder);
      versions[version.id] = parts.map(part => ({...part, mesh: join('versions', version.id, 'parts', basename(part.mesh))}));
    }
    // Then the swap and the record, back to back; the old folder goes after.
    const old = join(dir, 'current', `.parts-old-${randomUUID()}`);
    await rename(target, old).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
    await rename(built.folder, target);
    const updated = await write(versions);
    await rm(old, {recursive: true, force: true});
    // #858 (the DAD replay): the part picture, and the sealed design's, are drawn again part by part in their colours.
    this.#changed(updated);
    await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: ['current', ...(Object.keys(versions).length ? ['versions'] : [])]}});
  }

  async #modelBytes(object: StmObject): Promise<Buffer> {
    const path = object.current!.model;
    const bytes = await readModelFile(join(this.dir(object.id), path));
    const receipt = object.files?.receipts?.find(file => file.path === path);
    if (receipt && (receipt.byteLength !== bytes.length || receipt.sha256 !== createHash('sha256').update(bytes).digest('hex')))
      throw new InvalidFileError('The saved original changed. Share the designer’s file again before printing.');
    // A design's plates are only those of the file they came with.
    if (!receipt && object.current!.plateFile && object.current!.plateFile.sha256 !== createHash('sha256').update(bytes).digest('hex'))
      throw new InvalidFileError('This design’s saved file changed. Ask for a change to make it again before printing.');
    return bytes;
  }

  #publishedSettings(object: StmObject, options: {quality?: string; strength?: string; copies?: number}) {
    if (object.publishedSelection?.sliced && ((options.quality && options.quality !== 'standard') || (options.strength && options.strength !== 'standard') || (options.copies ?? 1) !== 1))
      throw new InvalidStateError('This file is already sliced. Share the designer’s editable 3MF to change quality, strength or copies.');
  }

  #selectionOrder = 0;
  readonly #selectionWrites = new Map<string, number>();

  #previewScope(object:StmObject, route:string, modelHash:string, designId?:string) {
    return previewScope({route,identity:printerIdentity(this.#deps.printerCatalog,route),modelHash,designId,
      plateIndex:object.publishedSelection?.plateIndex ?? 0, fileIndex:object.publishedSelection?.fileIndex,
      defaults:defaultsForJob(this.#settingsForPrinter(object,route)),
      process:object.current?.designSlices?.length ? designProcessIdentity(object.current)
        : designedProcess(object,{modelHash,printerKey:printerIdentity(this.#deps.printerCatalog,route)})});
  }

  async #profileHashes(settings:PreviewSettings):Promise<Record<string,string>> {
    const ids=[settings.libraryFilamentId,...(settings.libraryFilamentIds??[])].filter((id):id is string=>!!id);
    if (!ids.length) return {};
    const spools=await this.spareFilaments();
    return Object.fromEntries(spools.filter(s=>ids.includes(s.id)).map(s=>[s.id,libraryFilamentFingerprint(s)]));
  }

  /** Before print-sheet receipts, the only record of a previewed spool was
   * its complete recipe digest. Recover a control hint only for a verified
   * file and an exact live match. Never grant it a current slicer fingerprint.
   * A fresh proposal, printer and input checks still run on estimate and Print.
   */
  async #legacyChoice(object:StmObject, target:string|undefined, trays:ProposalTray[], saved?:PrintSettings) {
    const route=target??'current';
    const directory=join(this.#deps.store.dir(object.id),'slices','shown');
    if(!object.current || !trays.length)return;
    const names=(await readdir(directory).catch(()=>[] as string[]))
      .filter(name=>/^[a-f0-9]{64}\.[a-f0-9]{64}\.json$/.test(name));
    if(!names.length || names.length>MAX_SHOWN_RECIPES*2)return;
    const service=target?this.#deps.print?.destinations?.get(target):this.#deps.print?.services;
    const old=await Promise.all(names.map(async name=>{
      const file=join(directory,name);
      const meta=await lstat(file);
      if(!meta.isFile() || meta.size>8192)return;
      const record=JSON.parse(await readFile(file,'utf8')) as StoredShownSlice;
      const [sha,recipe]=name.split('.');
      if(record.estimate || record.backend || record.shape?.sliceRecipe || record.shape?.destinationId!==route ||
        !record.shape.previewed || record.shape.recipe!==recipe || !/^\.(?:3mf|gcode)$/.test(record.extension))return;
      const artifact=await lstat(join(directory,sha+record.extension));
      if(artifact.isFile()&&artifact.size)return {sha:sha!,recipe:recipe!,time:artifact.mtimeMs};
    }).map(p=>p.catch(()=>undefined)));
    const records=old.filter((v):v is NonNullable<typeof v>=>!!v).sort((a,b)=>b.time-a.time);
    if(!records.length)return;
    const model=await this.#modelBytes(object), design=await this.#revision(object,model);
    const digest=createHash('sha256').update(model).digest('hex');
    const printerKey=printerIdentity(this.#deps.printerCatalog,route);
    const path=route+'/'+printerKey;
    const slicer=this.#configuredSlicer(target);
    const {material:_material,useAms:_useAms,amsSlots:_slots,amsMapping:_map,autoMatchAms:_auto,...printer}=service?.selection??{};
    const ids=new Set(records.map(r=>r.recipe));
    const found=new Map<string,{slot:number;controls:PreviewSettings}>();
    // Reproduce the old single-feed serialization from the live, resolved
    // proposal. Do not use slot/colour alone or synthesize a profile.
    for (const row of trays.slice(0,64)) {
      if(!row.sliceable || !row.profile || row.manualFeedNote)continue;
      const tray=ObjectService.#choice(row,target??'default'), nozzle=row.nozzle;
      const selected={...printer,material:row.material,useAms:row.feed==='ams',amsSlots:[row.slot],autoMatchAms:false,
        ...(nozzle?{nozzleDiameterMm:nozzle.diameter}:{}),...(object.publishedSelection?{plateIndex:object.publishedSelection.plateIndex}:{})};
      const fields={loadFilaments:row.profile,filamentColours:slicerColour(tray.colour),...(nozzle?{filamentNozzles:[nozzle]}:{})};
      for(const copies of new Set([undefined,1,saved?.copies])) for(const quality of PrintQualitySchema.options) for(const strength of PrintStrengthSchema.options) {
        const opts={quality,strength,...(copies?{copies}:{})};
        const overrides=sliceOverrides(opts);
        const sliced={...fields,...designedProcess(object,{modelHash:digest,printerKey,selection:this.#processTarget(target,selected)},overrides),...overrides};
        const key=recipeKey(path,{selected,sliced,single:{tray}},digest,design?.id,slicer);
        if(ids.has(key))found.set(key,{slot:row.slot,controls:previewSettings(opts)});
      }
    }
    for(const entry of records) {
      const match=found.get(entry.recipe);
      if(match && (await this.#shownSlice(object.id,entry.sha,entry.recipe))?.shape.previewed)return match;
    }
  }

  async #previewForSheet(object:StmObject, target?:string):Promise<PreviewSelection|undefined> {
    if (!object.current) return undefined;
    const directory=this.#deps.store.dir(object.id);
    if (!await stat(join(directory,'print-sheet')).catch(()=>undefined)) return undefined;
    const model=await this.#modelBytes(object);
    const design=await this.#revision(object,model);
    const scope=this.#previewScope(object,target??'current',createHash('sha256').update(model).digest('hex'),design?.id);
    const found=await readSelection(directory,scope);
    if (!found) return undefined;
    const current=await this.#profileHashes(found.controls);
    const expected=[found.controls.libraryFilamentId,...(found.controls.libraryFilamentIds??[])];
    if (expected.some(id=>id && (!current[id] || current[id]!==found.profiles[id]))) return undefined;
    return found;
  }

  async #notePreview(id:string, order:number, selection:PreviewSelection) {
    await this.#gate(id,async()=>{
      const key=id+'/'+selection.scope;
      if ((this.#selectionWrites.get(key)??0)>order) return;
      await rememberSelection(this.#deps.store.dir(id),selection);
      this.#selectionWrites.delete(key);
      this.#selectionWrites.set(key,order);
      if(this.#selectionWrites.size>1024)this.#selectionWrites.delete(this.#selectionWrites.keys().next().value!);
    });
  }

  readonly #estimates2 = new Map<string, Promise<StoredSliceEstimate>>();
  /** Requests numbered as they arrive, the newest per project, printer and client sheet, and each running slice's stop. */
  #estimateSequence = 0;
  readonly #estimateLatest = new Map<string, {sequence: number; key: string}>();
  readonly #estimateSlices = new Map<string, AbortController>();
  /** Active client slots waiting on each in-flight estimate key: a shared slice is never aborted while another client still waits on it. */
  readonly #estimateWaiters = new Map<string, Set<string>>();
  /** Best-effort background preview warm-ups started when a new design becomes Ready (cancelable on revision/delete/close). */
  readonly #prewarms = new Map<string, ReadyPreview>();
  readonly #warming = new Set<Promise<void>>();
  /** Slices produced freshly in this companion process (used only to avoid breaking older MCPs without cache_only). */
  readonly #sessionSlices = new Set<string>();

  #processTarget(destinationId: string | undefined, selected?: PrinterSelection): PrinterSelection {
    const catalog = this.#deps.printerCatalog;
    const config = destinationId ? catalog?.resolve(destinationId) : this.#deps.handoff;
    const model = catalog?.destinations.find(item => item.id === destinationId)?.model;
    return {...(model ? {model} : {}), ...config?.selection, ...selected};
  }

  /** Use the MCP's actual process default only to identify a saved design
   * slice. It says nothing about the physical tool installed on the machine. */
  async #effectiveProcessTarget(object: StmObject, destinationId?:string, selected?:PrinterSelection, processDiameter?:PrinterSelection['nozzleDiameterMm'], signal?:AbortSignal) {
    const target=this.#processTarget(destinationId,selected);
    if (processDiameter !== undefined) return {...target,nozzleDiameterMm:processDiameter};
    if (target.nozzleDiameterMm !== undefined || !object.current?.designSlices?.some(entry=>entry.machine?.nozzleDiameterMm !== undefined)) return target;
    const services=destinationId ? this.#deps.print?.destinations?.get(destinationId) : this.#deps.print?.services;
    const runner=services?.runner;
    if (!runner) return target;
    const diameter=runner.defaultSliceDiameter
      ? await runner.defaultSliceDiameter(signal)
      : advertisedSliceDiameter(runner.session);
    return diameter === undefined ? target : {...target,nozzleDiameterMm:diameter};
  }

  #configuredSlicer(destinationId: string | undefined): PrinterSlicer | undefined {
    return destinationId ? this.#deps.printerCatalog?.resolve(destinationId)?.slicer : this.#deps.handoff?.slicer;
  }

  #rememberSessionSlice(id: string, sha256: string, recipeId: string) {
    this.#sessionSlices.add(`${id}:${sha256}:${recipeId}`);
    if (this.#sessionSlices.size > 128) this.#sessionSlices.delete(this.#sessionSlices.values().next().value!);
  }

  /** The same materialized model and slicer inputs for inspecting the backend's
   * effective recipe and recovering a saved artifact from the backend. */
  async #withRecipeInputs<T>(object:StmObject, model:Buffer, recipe:SliceInputs, signal:AbortSignal,
      run:(input:Parameters<NonNullable<PrintHandoffServices['runner']['estimate']>>[0])=>Promise<T>) {
    const work=await mkdtemp(join(tmpdir(), 'counterpart-lookup-'));
    try {
      const stlPath=join(work,object.current!.model.toLowerCase().endsWith('.3mf')?'model.3mf':'model.stl');
      await writeFile(stlPath,model);
      signal.throwIfAborted();
      return await run({stlPath,...(recipe.selected?{selection:recipe.selected}:{}),
        ...(Object.keys(recipe.sliced).length?{slicer:recipe.sliced}:{}),signal});
    } finally {await rm(work,{recursive:true,force:true});}
  }

  async #lookupInRunner(runner:PrintHandoffServices['runner'],object:StmObject,model:Buffer,recipe:SliceInputs,signal:AbortSignal) {
    if (!runner.lookupEstimate) return undefined;
    return this.#withRecipeInputs(object,model,recipe,signal,input=>runner.lookupEstimate!(input));
  }

  async #verifyRecipe(runner:PrintHandoffServices['runner'],object:StmObject,model:Buffer,recipe:SliceInputs,
    proof:ResolvedSliceRecipe,recipeId:string,hash:string,signal:AbortSignal) {
    if (!runner.resolveRecipe ||
        (proof.scope==='session' && !this.#sessionSlices.has([object.id,hash,recipeId].join(':')))) return false;
    const now=await this.#withRecipeInputs(object,model,recipe,signal,input=>runner.resolveRecipe!(input));
    return !!now && now.scope===proof.scope && now.sha256===proof.sha256;
  }

  async #verifiedOnDisk(id:string, prepared:{
    services:{runner:PrintHandoffServices['runner']};object:StmObject;model:Buffer;recipe:SliceInputs;
    recipeId:string;route:string;backend:PrinterHandoffConfig['backend'];server:string|null
  },signal:AbortSignal,expectedSha256?:string) {
    const {services:{runner},object,model,recipe,recipeId,route,backend,server}=prepared;
    if (!runner.resolveRecipe || object.publishedSelection?.sliced) return undefined;
    return this.#cachedShownEstimate(id,recipeId,{route,backend,serverVersion:server,expectedSha256,includeWarm:true,
      verify:(proof,hash)=>this.#verifyRecipe(runner,object,model,recipe,proof,recipeId,hash,signal)});
  }

  /** Read the design pass's declared material, including pre-library project receipts. */
  async #declaredDesignMaterial(object: StmObject): Promise<string | undefined> {
    if (object.current?.material) return object.current.material;
    const design = object.current?.design;
    const receiptPath = design && isCodeDesign(design) ? design.result : undefined;
    if (!receiptPath) return undefined;
    try {
      const raw = await readFile(join(this.#deps.store.dir(object.id), receiptPath), 'utf8');
      return declaredMaterial(JSON.parse(raw) as {purpose?: unknown});
    } catch {
      return undefined;
    }
  }

  async #designMaterial(object: StmObject): Promise<string | undefined> {
    if (isMultipart(object)) return undefined;
    return this.#declaredDesignMaterial(object);
  }

  /**
   * The sliced file a print sheet showed (its estimate and preview), kept so Print sends exactly it
   * (`<project>/slices/shown/<sha256>`), with one record per recipe (`<sha256>.<recipe>.json`): two recipes can slice
   * to the same bytes, such as an already-sliced 3MF for two printers. `shape` is what the sheet chose.
   */
  async #keepShownSlice(id: string, file: {bytes: Buffer; extension: string; sha256: string; slicerWarning?: string}, shape: ShownSliceShape, identity: string, legacyRecipe: string,
      cache?: {backend: PrinterHandoffConfig['backend']; serverVersion: string | null; plateIndex?: number; estimate: StoredSliceEstimate}): Promise<string> {
    const directory = join(this.#deps.store.dir(id), 'slices', 'shown');
    await mkdir(directory, {recursive: true});
    await bindPreview(this.#deps.store.dir(id), file.sha256, identity, legacyRecipe);
    const extension = /^\.(3mf|gcode)$/i.test(file.extension) ? file.extension.toLowerCase() : '.3mf';
    const plateIndex = cache?.plateIndex ?? shape.plateIndex ?? 0;
    const record: StoredShownSlice = {
      extension, shape: {...shape, plateIndex}, plateIndex,
      ...(file.slicerWarning ? {slicerWarning: file.slicerWarning} : {}),
      ...(cache ? {backend: cache.backend, serverVersion: cache.serverVersion, estimate: cache.estimate} : {}),
    };
    await writeFile(join(directory, `${file.sha256}${extension}`), file.bytes, {mode: 0o600});
    const recordPath = join(directory, `${file.sha256}.${shape.recipe}.json`);
    const tempPath = join(directory, `.${randomUUID()}.tmp`);
    try {
      await writeFile(tempPath, JSON.stringify(record), {mode: 0o600, flag: 'wx'});
      await rename(tempPath, recordPath);
    } finally {
      await rm(tempPath, {force: true}).catch(() => undefined);
    }
    // LRU eviction: always keep at least the most recently used slice per plate, plus up to MAX_SHOWN_RECIPES overall.
    const entries = (await readdir(directory).catch(() => [] as string[])).filter(name => name.endsWith('.json'));
    if (entries.length > MAX_SHOWN_RECIPES) {
      const meta = await Promise.all(entries.map(async name => {
        const full = join(directory, name);
        const [st, parsed] = await Promise.all([
          stat(full).catch(() => undefined),
          readFile(full, 'utf8').then(text => JSON.parse(text) as StoredShownSlice, () => undefined),
        ]);
        const plate = parsed?.plateIndex ?? parsed?.shape?.plateIndex ?? 0;
        return {name, at: st?.mtimeMs ?? 0, plate};
      }));
      const byRecent = [...meta].sort((a, b) => b.at - a.at);
      const keep = new Set<string>();
      const seenPlates = new Set<number>();
      for (const item of byRecent) {
        if (!seenPlates.has(item.plate)) {
          seenPlates.add(item.plate);
          keep.add(item.name);
        }
      }
      for (const item of byRecent) {
        if (keep.size >= Math.max(MAX_SHOWN_RECIPES, seenPlates.size)) break;
        keep.add(item.name);
      }
      for (const item of byRecent) {
        if (!keep.has(item.name)) await rm(join(directory, item.name), {force: true});
      }
      const left = await readdir(directory).catch(() => [] as string[]);
      const named = new Set(left.filter(name => name.endsWith('.json')).map(name => name.slice(0, 64)));
      for (const other of left) if (!other.startsWith('.') && !named.has(other.slice(0, 64))) await rm(join(directory, other), {force: true});
    }
    return file.sha256;
  }
  /**
   * Stores an unobserved background-warmed slice separately from `slices/shown/` so it is reusable by PrintSheet
   * without ever being accepted as shown by Print or polluting `preview-printers.json`.
   */
  async #keepWarmSlice(id: string, file: {bytes: Buffer; extension: string; sha256: string; slicerWarning?: string}, shape: ShownSliceShape,
      cache?: {backend: PrinterHandoffConfig['backend']; serverVersion: string | null; plateIndex?: number; estimate: StoredSliceEstimate}): Promise<string> {
    const directory = join(this.#deps.store.dir(id), 'slices', 'warm');
    await mkdir(directory, {recursive: true});
    const extension = /^\.(3mf|gcode)$/i.test(file.extension) ? file.extension.toLowerCase() : '.3mf';
    const plateIndex = cache?.plateIndex ?? shape.plateIndex ?? 0;
    const record: StoredShownSlice = {
      extension, shape: {...shape, plateIndex}, plateIndex,
      ...(file.slicerWarning ? {slicerWarning: file.slicerWarning} : {}),
      ...(cache ? {backend: cache.backend, serverVersion: cache.serverVersion, estimate: cache.estimate} : {}),
    };
    await writeFile(join(directory, `${file.sha256}${extension}`), file.bytes, {mode: 0o600});
    const recordPath = join(directory, `${file.sha256}.${shape.recipe}.json`);
    const tempPath = join(directory, `.${randomUUID()}.tmp`);
    try {
      await writeFile(tempPath, JSON.stringify(record), {mode: 0o600, flag: 'wx'});
      await rename(tempPath, recordPath);
    } finally {
      await rm(tempPath, {force: true}).catch(() => undefined);
    }
    const entries = (await readdir(directory).catch(() => [] as string[])).filter(name => name.endsWith('.json'));
    if (entries.length > 4) {
      const meta = await Promise.all(entries.map(async name => ({
        name, at: (await stat(join(directory, name)).catch(() => undefined))?.mtimeMs ?? 0,
      })));
      for (const item of meta.sort((a, b) => b.at - a.at).slice(4)) {
        await rm(join(directory, item.name), {force: true});
      }
      const left = await readdir(directory).catch(() => [] as string[]);
      const named = new Set(left.filter(name => name.endsWith('.json')).map(name => name.slice(0, 64)));
      for (const other of left) if (!other.startsWith('.') && !named.has(other.slice(0, 64))) await rm(join(directory, other), {force: true});
    }
    return file.sha256;
  }
  async #hasWarmSlice(id: string, sha256: string, recipe: string): Promise<boolean> {
    if (!/^[0-9a-f]{64}$/.test(sha256) || !/^[0-9a-f]{64}$/.test(recipe)) return false;
    const directory = join(this.#deps.store.dir(id), 'slices', 'warm');
    const record = await readFile(join(directory, `${sha256}.${recipe}.json`), 'utf8').then(text => JSON.parse(text) as StoredShownSlice, () => undefined);
    if (!record || !/^\.(3mf|gcode)$/.test(record.extension)) return false;
    const bytes = await readFile(join(directory, `${sha256}${record.extension}`)).catch(() => undefined);
    return !!bytes && createHash('sha256').update(bytes).digest('hex') === sha256;
  }
  /** Promotes a background-warmed slice from `slices/warm/` into `slices/shown/` once a visible print sheet observes it. */
  async #promoteWarmSlice(id: string, sha256: string, recipe: string, identity: string, legacyRecipe: string): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(sha256) || !/^[0-9a-f]{64}$/.test(recipe)) return;
    if (await this.#shownSlice(id, sha256, recipe)) return;
    await this.#gate(id, async () => {
      if (await this.#shownSlice(id, sha256, recipe)) return;
      const directory = join(this.#deps.store.dir(id), 'slices', 'warm');
      const recordPath = join(directory, `${sha256}.${recipe}.json`);
      const record = await readFile(recordPath, 'utf8').then(text => JSON.parse(text) as StoredShownSlice, () => undefined);
      if (!record || !/^\.(3mf|gcode)$/.test(record.extension)) return;
      const bytes = await readFile(join(directory, `${sha256}${record.extension}`)).catch(() => undefined);
      if (!bytes || createHash('sha256').update(bytes).digest('hex') !== sha256) return;
      await this.#keepShownSlice(
        id,
        {bytes, extension: record.extension, sha256, ...(record.slicerWarning ? {slicerWarning: record.slicerWarning} : {})},
        record.shape,
        identity,
        legacyRecipe,
        record.estimate && record.backend ? {backend: record.backend, serverVersion: record.serverVersion ?? null, plateIndex: record.plateIndex, estimate: record.estimate} : undefined,
      );
    });
  }
  /** The shown file and its record for `recipe`; without a recipe, any record of that file. */
  async #shownSlice(id: string, sha256: string, recipe?: string): Promise<{bytes: Buffer; extension: string; shape: ShownSliceShape; backend?: PrinterHandoffConfig['backend']; serverVersion?:string|null; slicerWarning?: string} | undefined> {
    if (!/^[0-9a-f]{64}$/.test(sha256) || (recipe !== undefined && !/^[0-9a-f]{64}$/.test(recipe))) return undefined;
    const directory = join(this.#deps.store.dir(id), 'slices', 'shown');
    const name = recipe ? `${sha256}.${recipe}.json`
      : (await readdir(directory).catch(() => [] as string[])).find(entry => entry.startsWith(`${sha256}.`) && entry.endsWith('.json'));
    if (!name) return undefined;
    const recordPath = join(directory, name);
    const record = await readFile(recordPath, 'utf8').then(text => JSON.parse(text) as StoredShownSlice, () => undefined);
    if (!record || !/^\.(3mf|gcode)$/.test(record.extension)) return undefined;
    const bytes = await readFile(join(directory, `${sha256}${record.extension}`)).catch(() => undefined);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== sha256) return undefined;
    const now = new Date();
    await utimes(recordPath, now, now).catch(() => undefined);
    return {bytes, extension: record.extension, shape: record.shape, backend:record.backend, serverVersion:record.serverVersion, ...(record.slicerWarning ? {slicerWarning: record.slicerWarning} : {})};
  }
  /**
   * A verified shown (or optionally background-warmed) slice already on disk for this exact recipe, route, backend and MCP server version.
   * Re-hashes the stored artifact bytes so a corrupted or mismatched file is never reused, and updates LRU mtime.
   */
  async #cachedShownEstimate(id: string, recipeId: string, provenance: {route: string; backend: PrinterHandoffConfig['backend']; serverVersion: string | null; expectedSha256?: string; includeWarm?: boolean; verify?:(proof:ResolvedSliceRecipe,sha256:string)=>Promise<boolean>}): Promise<StoredSliceEstimate | undefined> {
    if (!/^[0-9a-f]{64}$/.test(recipeId)) return undefined;
    const dirs = provenance.includeWarm
      ? [join(this.#deps.store.dir(id), 'slices', 'shown'), join(this.#deps.store.dir(id), 'slices', 'warm')]
      : [join(this.#deps.store.dir(id), 'slices', 'shown')];
    const suffix = `.${recipeId}.json`;
    for (const directory of dirs) {
      const matches = (await readdir(directory).catch(() => [] as string[]))
        .filter(entry => entry.length === 64 + suffix.length && entry.endsWith(suffix) && /^[0-9a-f]{64}$/.test(entry.slice(0, 64)));
      for (const name of matches) {
        const sha256 = name.slice(0, 64);
        if (provenance.expectedSha256 && sha256 !== provenance.expectedSha256) continue;
        const recordPath = join(directory, name);
        const record = await readFile(recordPath, 'utf8').then(text => JSON.parse(text) as StoredShownSlice, () => undefined);
        if (!record || !/^\.(3mf|gcode)$/.test(record.extension)) continue;
        if (record.shape?.recipe !== recipeId || record.shape.destinationId !== provenance.route) continue;
        if (record.backend !== provenance.backend || record.serverVersion !== provenance.serverVersion) continue;
        const stored = record.estimate;
        if (!stored || typeof stored !== 'object' || stored.sliceSha256 !== sha256) continue;
        if (stored.preview !== undefined && stored.preview.sha256 !== sha256) continue;
        if (record.shape.insertPlan !== undefined && !stored.insertPlan) continue;
        if (provenance.verify && (!record.shape.sliceRecipe || !await provenance.verify(record.shape.sliceRecipe,sha256))) continue;
        const bytes = await readFile(join(directory, `${sha256}${record.extension}`)).catch(() => undefined);
        if (!bytes || createHash('sha256').update(bytes).digest('hex') !== sha256) continue;
        const now = new Date();
        await utimes(recordPath, now, now).catch(() => undefined);
        return stored;
      }
    }
    return undefined;
  }
  /**
   * A kept 3MF's plates and their pictures from the default printer's MCP (`list_3mf_plates`). Undefined when no
   * printer MCP is there to ask; an MCP without the tool throws its Update sentence (PrinterMcpError `plates-unsupported`).
   */
  async #mcpPlates(dir: string, relative: string, sha256: string, options: {needed?: boolean; destinationId?: string} = {}): Promise<ModelFileInfo['plates'] | undefined> {
    // The printer the project prints on (the catalog's default for a new file), through the MCP it uses now.
    const destinationId = options.destinationId ?? this.#deps.printerCatalog?.defaultDestinationId;
    const canonical = destinationId === undefined ? undefined : this.#deps.printerCatalog?.canonical(destinationId) ?? destinationId;
    const runner = (canonical ? this.#deps.print?.destinations?.get(canonical) : undefined)?.runner ?? this.#deps.print?.services?.runner;
    if (!runner?.modelPlates) return undefined;
    let listed;
    try { listed = await runner.modelPlates({modelPath: join(dir, relative), signal: AbortSignal.timeout(60_000)}); }
    catch (error) {
      // An MCP to update says so where the plates are needed (an estimate, a print); an import keeps the file and
      // lists its plates later, as it does with no printer to reach yet.
      if (options.needed && error instanceof PrinterMcpError && error.code === 'plates-unsupported') throw new InvalidStateError(error.detail ?? 'Update your printer service in Settings → Printers.');
      return undefined;
    }
    const plates: ModelFileInfo['plates'] = [];
    for (const plate of listed.plates) {
      let thumbnail: string | undefined;
      if (plate.thumbnail) {
        await mkdir(join(dir, 'renders'), {recursive: true});
        thumbnail = join('renders', `${sha256}-${plate.index}.png`);
        await writeFile(join(dir, thumbnail), plate.thumbnail, {mode: 0o600});
      }
      plates.push({index: plate.index, name: plate.name, objects: plate.objects, sliced: plate.sliced, ...(thumbnail ? {thumbnail} : {})});
    }
    return plates;
  }

  /** A project's 3MFs kept before a printer MCP could list their plates, listed now (or its Update sentence). */
  async #listPlates(id: string, destinationId?: string): Promise<void> {
    const object = await this.get(id);
    const pending = (object.files?.receipts ?? []).filter(receipt => receipt.platesListed === false);
    if (!pending.length) return;
    const dir = this.#deps.store.dir(id);
    const listed = new Map<string, ModelFileInfo['plates']>();
    for (const receipt of pending) {
      // Only the file being printed needs its plates now; another one stays pending if this MCP can't list it.
      const plates = await this.#mcpPlates(dir, receipt.path, receipt.sha256, {needed: receipt.path === object.current?.model, destinationId: destinationId ?? this.#destinationId(object)});
      if (plates) listed.set(receipt.sha256, plates);
    }
    if (!listed.size) return;
    this.#changed(await this.#deps.store.update(id, o => {
      const receipts = (o.files?.receipts ?? []).map(({platesListed, ...receipt}) => listed.has(receipt.sha256)
        ? {...receipt, plates: listed.get(receipt.sha256)!} : {...receipt, ...(platesListed === false ? {platesListed} : {})});
      // A design made from the file has its own plates and choice (`current.plateFile`): the original's never replace them.
      const selected = keptFile(o) && o.publishedSelection ? receipts[o.publishedSelection.fileIndex] : undefined;
      const plate = selected && listed.has(selected.sha256) ? (selected.plates.find(item => item.index === o.publishedSelection!.plateIndex) ?? selected.plates[0]) : undefined;
      return {...o, files: {...o.files!, receipts},
        ...(plate ? {publishedSelection: {fileIndex: o.publishedSelection!.fileIndex, plateIndex: plate.index, sliced: plate.sliced},
          current: {...o.current!, renders: plate.thumbnail ? [plate.thumbnail] : o.current!.renders}} : {})};
    }));
  }

  /**
   * The project with the plate it prints settled, before anything is coloured, sliced or sent. A design kept without its
   * plates (its receipt didn't say, or disagreed with its file) prints the first one, but an edit can leave a file whose
   * only plate keeps a later number. When the printer's MCP (`list_3mf_plates`) doesn't list the plate that would print,
   * the first it does list is chosen and kept with the design, bound to the bytes it was read from, so it is still the
   * one after a restart, on the sealed designs of those bytes too. A plate that is listed stays, with nothing to choose,
   * as before. A list that can't be read refuses.
   */
  async #plateSettled(id: string, target?: {destinationId?: string}): Promise<StmObject> {
    const object = await this.get(id), current = object.current;
    // A file with a receipt has its plates there. A pass or a print that is running owns the model until it ends.
    if (!current || !isMultipart(object) || current.plateFile || object.files?.receipts?.some(file => file.path === current.model)
        || (keptFile(object) && object.publishedSelection) || object.state === 'touching-up' || object.state === 'printing') return object;
    const destinationId = target ? target.destinationId : this.#destinationId(object);
    if (await this.#monitoring(destinationId) || this.#deps.printGate?.updating(destinationId ?? 'current')) return object;
    const bytes = await this.#modelBytes(object).catch(() => undefined);
    const listed = bytes && await this.#plateFilaments(object, bytes, {destinationId});
    if (!bytes || !listed?.plates.length || listed.plates.some(plate => plate.index === (object.publishedSelection?.plateIndex ?? 0))) return object;
    const plateFile = {sha256: createHash('sha256').update(bytes).digest('hex'),
      plates: listed.plates.map(({index, name, objects, sliced}) => ({index, name, objects, sliced}))};
    const publishedSelection = {fileIndex: 0, plateIndex: plateFile.plates[0]!.index, sliced: plateFile.plates[0]!.sliced};
    // Only for the file the MCP read: a pass that ran since has its own, and a file changed on disk isn't this one.
    if (!await readModelFile(join(this.dir(id), current.model)).then(again => again.equals(bytes), () => false)) return this.get(id);
    const pass = object.passes.at(-1)?.startedAtMs;
    this.#changed(await this.#deps.store.update(id, o => o.current?.model !== current.model || o.current.plateFile || o.state !== object.state
        || o.passes.at(-1)?.startedAtMs !== pass || o.publishedSelection?.plateIndex !== object.publishedSelection?.plateIndex ? o
      : {...o, publishedSelection, ...(keptFile(o) ? {} : {current: {...o.current, plateFile},
        ...(o.versions ? {versions: o.versions.map(v => v.modelSha256 === plateFile.sha256 && !v.result.plateFile ? {...v, result: {...v.result, plateFile}} : v)} : {})})},
      {keepUpdatedAt: true}));
    return this.get(id);
  }

  /** Resolves the exact recipe, model hash, design revision and cache key shared by `estimate` and `cachedEstimate`. */
  async #prepareEstimate(id: string, request: PrintOptions & {destinationId?: string; clientId?: string} = {}, opts?: {readOnly?: boolean}) {
    const order=++this.#selectionOrder;
    // Whether the file prints with its own settings on the printer this slice is for is settled first, so this slice's
    // defaults are the ones Print uses (`printOptions`): an answer arriving later would change Print's recipe.
    const {destinationId: requested, clientId, ...choices} = request;
    // A 3MF kept before there was a printer MCP gets its plates first, from the MCP of the printer this estimate is for.
    const catalog = this.#deps.printerCatalog;
    const destinationId = requested ? catalog?.canonical(requested) : this.#destinationId(await this.get(id));
    if (requested && !destinationId) throw new InvalidStateError('That printer is no longer available. Choose another printer.');
    const route = destinationId ?? 'current';
    const identity = printerIdentity(catalog, route);
    await this.#requirePrintableDestination(destinationId);
    if (!opts?.readOnly) await this.#listPlates(id, destinationId);
    const before = opts?.readOnly ? await this.get(id) : await this.#plateSettled(id, {destinationId});
    await this.#askOwnSettings(before, destinationId);
    const object = await this.get(id);
    // The estimate slices exactly what Print would (`#sliceRecipe`): its file is the one Print sends.
    const options = printOptions(this.#settingsForPrinter(object, destinationId), choices, await this.#ownSettingsOn(object, destinationId));
    if (!object.current) throw new InvalidStateError('There is no model to print yet.');
    this.#publishedSettings(object, options);
    if (!this.#deps.print || !this.printerListed()) throw new InvalidStateError(NO_PRINTER);
    if ((!requested && this.#destinationId(object) !== destinationId) || printerIdentity(catalog, route) !== identity)
      throw new InvalidStateError('The printer changed. Open Print again.');
    const services = destinationId ? this.#deps.print?.destinations?.get(destinationId) : this.#deps.print?.services;
    if (!services?.runner.estimate) throw new InvalidStateError('Estimates are unavailable for this printer.');
    const quality = options.quality ?? 'standard', strength = options.strength ?? 'standard';
    const copies = options.copies && options.copies > 1 ? options.copies : undefined;
    const {model, modelHash, recipe} = await this.#sliceRecipe(id, object, options, services.selection, services.runner.backend, destinationId ? {destinationId} : undefined, {preview: true});
    const {overrides} = recipe;
    const capabilities = destinationId ? this.#deps.printers?.capabilities(destinationId) : undefined;
    if (capabilities && (('quality' in overrides && !capabilities.quality) || ('strength' in overrides && !capabilities.strength)
        || (copies && !capabilities.copies) || (overrides.pauseAtLayers?.length && !capabilities.layerPauses)))
      throw new InvalidStateError(settingsUnsupported(services.runner.backend, {quality, strength, ...(copies ? {copies} : {}), ...(options.pauseBeforeLayers?.length ? {pauseBeforeLayers: options.pauseBeforeLayers} : {})}));
    const design = await this.#revision(object, model);
    const configuredSlicer = this.#configuredSlicer(destinationId);
    const recipeId = recipeKey(route + '/' + identity, recipe, modelHash, design?.id, configuredSlicer);
    const legacyRecipe = recipeKey(route, recipe, modelHash, undefined, configuredSlicer);
    const plateIndex = recipe.selected?.plateIndex ?? object.publishedSelection?.plateIndex ?? 0;
    const backend = services.runner.backend;
    // The installed MCP's version and backend too: an update or backend switch can change what it slices and previews.
    const server = destinationId ? this.#deps.printers?.capabilities(destinationId)?.server?.version ?? null : null;
    const key = JSON.stringify([id, modelHash, recipeId, backend, server]);
    const controls=previewSettings(options);
    // Native clients send a spool identity without feeder metadata. Keep the printer's
    // validated choices in model order, including manual feed notices, across restarts.
    const selected=recipe.multipart?.modelTrays.map((tray,i)=>previewSlot(tray,i+1))
      ?? (recipe.single?.tray ? [previewSlot(recipe.single.tray,1)] : []);
    const selection=recipe.single?.loadRequired || (recipe.multipart && !options.filaments) ? undefined : {
      scope:this.#previewScope(object,route,modelHash,design?.id),recipe:recipeId,controls,selected,
      ...(options.filamentsModelVersion?{version:options.filamentsModelVersion}:{}),profiles:await this.#profileHashes(controls),
    };
    return {catalog, destinationId, requested, clientId, route, identity, object, services, quality, strength, copies, recipe, model, modelHash, design, recipeId, legacyRecipe, plateIndex, backend, server, key, order, selection};
  }

  async #persistRunnerEstimate(
    id: string,
    prepared: {destinationId?: string; route: string; identity: string; quality: NonNullable<PrintOptions['quality']>; strength: NonNullable<PrintOptions['strength']>; copies?: number; design?: {id: string}; recipeId: string; legacyRecipe: string; plateIndex: number; backend: PrinterHandoffConfig['backend']; server: string | null},
    raw: Awaited<ReturnType<NonNullable<PrintHandoffServices['runner']['estimate']>>>,
    unshown = false,
  ): Promise<StoredSliceEstimate> {
    const {estimate, settings, slicerWarning, processNote, insertPlan, engineeringNote, sliced: slicedFile, preview, previewSupported} = raw;
    const built: StoredSliceEstimate = {
      destinationId: prepared.destinationId ?? 'current',
      quality: prepared.quality,
      strength: prepared.strength,
      ...(prepared.copies ? {copies: prepared.copies} : {}),
      ...(estimate?.seconds !== undefined ? {seconds: estimate.seconds} : {}),
      ...(estimate?.grams !== undefined ? {grams: estimate.grams} : {}),
      ...(settings.layers !== undefined ? {layers: settings.layers} : {}),
      ...(settings.layerHeightMm !== undefined ? {layerHeightMm: settings.layerHeightMm} : {}),
      ...(settings.infillPercent !== undefined ? {infillPercent: settings.infillPercent} : {}),
      ...(settings.wallLoops !== undefined ? {wallLoops: settings.wallLoops} : {}),
      ...(insertPlan ? {insertPlan} : {}),
      ...(slicerWarning ? {slicerWarning} : {}),
      ...(processNote ? {processNote} : {}),
      ...(engineeringNote ? {engineeringNote} : {}),
      ...(prepared.design ? {designId: prepared.design.id} : {}),
      ...(slicedFile ? {sliceSha256: slicedFile.sha256} : {}),
      ...(preview ? {preview} : {}),
      slicedAt: new Date().toISOString(),
    };
    if (slicedFile) {
      const shape = {recipe: prepared.recipeId, ...(raw.sliceRecipe?{sliceRecipe:raw.sliceRecipe}:{}), plateIndex: prepared.plateIndex, ...(insertPlan ? {insertPlan} : {}), destinationId: prepared.route, previewed: !!preview, previewSupported: previewSupported !== false};
      const cache = {backend: prepared.backend, serverVersion: prepared.server, plateIndex: prepared.plateIndex, estimate: built};
      built.sliceSha256 = await this.#gate(id, () => unshown
        ? this.#keepWarmSlice(id, slicedFile, shape, cache)
        : this.#keepShownSlice(id, slicedFile, shape, prepared.identity, prepared.legacyRecipe, cache));
      this.#rememberSessionSlice(id, built.sliceSha256, prepared.recipeId);
    }
    return built;
  }

  async #formatEstimate(prepared: {
    order:number;
    selection:Omit<PreviewSelection,'slice'>|undefined;
    catalog: PrinterCatalog | undefined;
    destinationId: string | undefined;
    requested: string | undefined;
    route: string;
    identity: string;
    recipeId: string;
    legacyRecipe: string;
    object: StmObject;
    services: {runner: {backend: PrinterHandoffConfig['backend']}};
    recipe: {single?: JobColour['single']; designNote?:string};
  }, cached: StoredSliceEstimate, background = false): Promise<PrintEstimate> {
    // An MCP that can't say whether this file prints with its own settings: the person updates it (AGENTS.md).
    const update = await this.#ownSettingsUnsupported(prepared.object, prepared.destinationId) ? {ownSettingsUpdate: ownSettingsUnavailable(prepared.services.runner.backend)} : {};
    const {engineeringNote, ...estimate} = cached;
    // The receipt stays tied to the cached slice. Reading a note or
    // toggling Engineering never changes that file or requests approval.
    const showDetails = engineeringNote && (prepared.object.specimen ||
      (await this.#deps.settings?.lab?.().catch(() => undefined))?.enabled);
    const processNote = [prepared.recipe.designNote, estimate.processNote,
      showDetails && !estimate.processNote?.includes(engineeringNote) ? engineeringNote : undefined,
    ].filter(Boolean).join(' ');
    if ((!prepared.requested && this.#destinationId(prepared.object) !== prepared.destinationId) || printerIdentity(prepared.catalog, prepared.route) !== prepared.identity)
      throw new InvalidStateError('The printer changed. Open Print again.');
    // Only a visible print sheet promotes a background-warmed slice to shown
    // and records a user preview selection.
    if (!background && estimate.sliceSha256) {
      await this.#promoteWarmSlice(prepared.object.id, estimate.sliceSha256, prepared.recipeId, prepared.identity, prepared.legacyRecipe);
    }
    // Remember only a successful, visible preview, never an in-flight request,
    // a failed attempt or a cached lookup miss. This must not edit the project.
    if (!background && prepared.selection && estimate.sliceSha256 && estimate.preview?.sha256===estimate.sliceSha256) {
      await this.#notePreview(prepared.object.id,prepared.order,{...prepared.selection,slice:estimate.sliceSha256}).catch(() => {
        // This preference is optional. The immutable file still has its own checked receipt.
        console.error('Could not save the last preview settings for project ' + prepared.object.id);
      });
    }
    return {...structuredClone(estimate), ...update, ...(processNote ? {processNote} : {}), ...(prepared.recipe.single ? {spoolNote: prepared.recipe.single.decision.note} : {})};
  }

  /**
   * Checks whether a verified slice already exists (or is currently running) for this exact model, plate, printer,
   * spools, settings, profiles, and slicer binary without ever invoking the slicer.
   * Verify persisted bytes against a freshly resolved backend recipe. On an older
   * backend or a first open, ask for a matching saved slice without starting one.
   */
  async cachedEstimate(id: string, request: PrintOptions & {destinationId?: string; clientId?: string} = {}): Promise<CachedEstimateResult> {
    const prepared = await this.#prepareEstimate(id, request);
    const {key, recipeId, route, backend, server, services, object, model, recipe} = prepared;
    if (this.#estimateSlices.has(key)) return {status: 'running', estimate: null};
    const verified=await this.#verifiedOnDisk(id,prepared,AbortSignal.timeout(45_000));
    if (verified) return {status:'hit',estimate:await this.#formatEstimate(prepared,verified)};
    if (services.runner.lookupEstimate) {
      const lookedUp = await this.#lookupInRunner(services.runner, object, model, recipe, AbortSignal.timeout(45_000));
      if (!lookedUp) {
        if (!this.#estimateSlices.has(key)) this.#estimates2.delete(key);
        return {status: 'miss', estimate: null};
      }
      const existing = await this.#cachedShownEstimate(id, recipeId, {route, backend, serverVersion: server, expectedSha256: lookedUp.sliced.sha256, includeWarm: true});
      const built = existing ?? await this.#persistRunnerEstimate(id, prepared, lookedUp);
      if (!this.#estimateSlices.has(key)) {
        this.#estimates2.set(key, Promise.resolve(built));
        if (this.#estimates2.size > 64) this.#estimates2.delete(this.#estimates2.keys().next().value!);
      }
      return {status: 'hit', estimate: await this.#formatEstimate(prepared, built)};
    }
    const running = this.#estimates2.get(key);
    if (running && !this.#estimateSlices.has(key)) {
      const kept = await running.catch(() => undefined);
      if (kept && (!kept.sliceSha256 || await this.#shownSlice(id, kept.sliceSha256, recipeId) || await this.#hasWarmSlice(id, kept.sliceSha256, recipeId))) {
        return {status: 'hit', estimate: await this.#formatEstimate(prepared, kept)};
      }
      if (kept?.sliceSha256 && this.#estimates2.get(key) === running) this.#estimates2.delete(key);
    }
    const onDisk = await this.#cachedShownEstimate(id, recipeId, {route, backend, serverVersion: server, includeWarm: true});
    if (!onDisk) return {status: 'miss', estimate: null};
    if (!this.#estimates2.has(key)) {
      this.#estimates2.set(key, Promise.resolve(onDisk));
      if (this.#estimates2.size > 64) this.#estimates2.delete(this.#estimates2.keys().next().value!);
    }
    return {status: 'hit', estimate: await this.#formatEstimate(prepared, onDisk)};
  }

  /** Cancels an in-flight background ready-preview warm-up without disrupting any live UI client that joined it. */
  #cancelPrewarm(id: string, forceAbort = false): void {
    const entry = this.#prewarms.get(id);
    if (!entry) return;
    entry.aborted = true;
    this.#prewarms.delete(id);
    const slot = JSON.stringify([id, entry.destinationId, entry.clientId]);
    const latest = this.#estimateLatest.get(slot);
    this.#estimateLatest.delete(slot);
    if (!latest) return;
    const waiters = this.#estimateWaiters.get(latest.key);
    waiters?.delete(slot);
    if (waiters?.size === 0) this.#estimateWaiters.delete(latest.key);
    if (forceAbort || !waiters || waiters.size === 0) {
      const stale = this.#estimateSlices.get(latest.key);
      if (stale) {
        stale.abort();
        this.#estimateSlices.delete(latest.key);
        this.#estimates2.delete(latest.key);
      }
    }
  }

  /** Whether a live non-background client currently has an active slice running for `id`. */
  #hasManualEstimate(id: string, excludeSlot?: string): boolean {
    const prefix = `[${JSON.stringify(id)},`;
    for (const key of this.#estimateSlices.keys()) {
      if (!key.startsWith(prefix)) continue;
      const waiters = this.#estimateWaiters.get(key);
      if (!waiters) continue;
      for (const slot of waiters) {
        if (slot !== excludeSlot) return true;
      }
    }
    return false;
  }

  /**
   * Warms the exact initial PrintSheet preview slice in the background right after a new design pass becomes Ready,
   * using the shared `estimate()` path so an immediate PrintSheet open joins the same in-flight slice or hits the
   * persisted receipt with zero duplicate slicing. Never guesses spools, never dispatches, never mutates project or
   * printer state, and bails cleanly whenever there is no unambiguous printer, intent, or live auto-match, or when
   * the model bytes changed on disk after the design was recorded.
   */
  #warmReadyEstimate(id: string, readyObject: StmObject, opts?: {waitFor?: Promise<void>}): void {
    if (this.#closed || this.#deleting.has(id) || readyObject.state !== 'ready' || !readyObject.current
        || readyObject.current.draft || readyObject.publishedSelection?.sliced === true
        || !this.#deps.print || !this.printerListed()) return;
    if ((readyObject.files?.receipts ?? []).some(receipt => receipt.platesListed === false)) return;
    const destinationId = this.#destinationId(readyObject);
    if (!destinationId) return;
    const services = this.#deps.print.destinations?.get(destinationId) ?? this.#deps.print.services;
    if (!services?.runner.estimate || this.#deps.printGate?.updating(destinationId)) return;
    const expectedDesignId = recordedDesign(readyObject);
    const expectedModel = readyObject.current.model;
    const expectedPlateIndex = readyObject.publishedSelection?.plateIndex;
    const recordedVersion = expectedDesignId ? readyObject.versions?.find(v => v.id === expectedDesignId) : readyObject.versions?.at(-1);
    const initialModelSha = readyObject.pageDesign?.reexportSha256 ?? recordedVersion?.modelSha256 ?? readyObject.current.plateFile?.sha256;
    this.#cancelPrewarm(id);
    const entry: ReadyPreview = {destinationId, clientId: randomUUID(), aborted: false, ...(initialModelSha ? {modelSha256: initialModelSha} : {})};
    this.#prewarms.set(id, entry);
    const stillValid = () => !entry.aborted && !this.#closed && !this.#deleting.has(id) && this.#prewarms.get(id) === entry;
    const modelMatches = async (obj: StmObject): Promise<boolean> => {
      if (!obj.current || obj.current.model !== expectedModel) return false;
      const sha = await fileSha256(join(this.dir(id), obj.current.model)).catch(() => undefined);
      if (!sha) return false;
      if (!entry.modelSha256) { entry.modelSha256 = sha; return true; }
      return sha === entry.modelSha256;
    };
    const done = (async () => {
      try {
        // Wait for any pass-triggered parts meshing to finish first so it populates `#listedPlates` once
        // and we never race on `modelPlates` or read a file replaced mid-read.
        if (opts?.waitFor) await opts.waitFor.catch(() => undefined);
        if (!stillValid() || this.#hasManualEstimate(id)) return;
        const current = await this.get(id).catch(() => undefined);
        if (!stillValid() || !current || current.state !== 'ready' || !current.current || current.current.draft
            || recordedDesign(current) !== expectedDesignId || this.#destinationId(current) !== destinationId
            || current.publishedSelection?.plateIndex !== expectedPlateIndex) return;
        if (!await modelMatches(current)) return;
        if (await this.#monitoring(destinationId) || !stillValid() || this.#hasManualEstimate(id)) return;
        let request: (PrintOptions & {destinationId?: string; clientId?: string}) | undefined;
        if (isMultipart(current)) {
          const mapping = await this.#colourMapping(id, {readOnly: true});
          if (!stillValid() || this.#hasManualEstimate(id)) return;
          // mixedFeeds means the MCP can use different feed types on one plate.
          // Only an unresolved choice or an actual manual step needs the operator.
          if (!mapping.filaments.length || !mapping.trays.length || mapping.problem) return;
          const traysBySlot = new Map(mapping.trays.map(t => [t.slot, t]));
          const matched: FilamentChoice[] = [];
          for (const row of mapping.filaments) {
            if (row.slot === undefined || row.guessed || row.materialMismatch || row.verdict === 'none') return;
            const tray = traysBySlot.get(row.slot);
            if (!tray || tray.manualFeedNote) return;
            matched.push(tray);
          }
          const resume = mapping.resume;
          request = {
            destinationId,
            filaments: matched,
            ...(mapping.modelVersion ? {filamentsModelVersion: mapping.modelVersion} : {}),
            ...(resume ? {
              quality: resume.quality,
              strength: resume.strength,
              ...(resume.copies !== undefined ? {copies: resume.copies} : {}),
              ...(resume.pauseBeforeLayers?.length ? {pauseBeforeLayers: resume.pauseBeforeLayers} : {}),
              ...(resume.libraryFilamentIds ? {libraryFilamentIds: resume.libraryFilamentIds} : {}),
            } : {}),
            clientId: entry.clientId,
          };
        } else {
          const hasIntent = !!(await this.#designMaterial(current).catch(() => undefined))
            || !!current.current?.designSlices?.length
            || !!current.current?.supports || !!current.current?.processIntent
            || !!this.#settingsForPrinter(current, destinationId);
          if (!hasIntent) return;
          const menu = await this.filamentMenu(id);
          if (!stillValid() || this.#hasManualEstimate(id)) return;
          if (menu.problem || menu.notice) return;
          if (!menu.filaments.length && menu.unavailable?.length) return;
          let suggested: FilamentChoice | undefined;
          if (menu.filaments.length > 0) {
            const picks = menu.filaments.filter(t => t.suggested === true);
            if (picks.length !== 1 || picks[0]!.manualFeedNote) return;
            suggested = picks[0];
          }
          const resume = menu.resume;
          request = {
            destinationId,
            ...(suggested ? {filament: suggested} : {}),
            ...(resume ? {
              quality: resume.quality,
              strength: resume.strength,
              ...(resume.copies !== undefined ? {copies: resume.copies} : {}),
              ...(resume.pauseBeforeLayers?.length ? {pauseBeforeLayers: resume.pauseBeforeLayers} : {}),
              ...(resume.libraryFilamentId ? {libraryFilamentId: resume.libraryFilamentId} : {}),
            } : {}),
            clientId: entry.clientId,
          };
        }
        const latest = await this.get(id).catch(() => undefined);
        if (!stillValid() || this.#hasManualEstimate(id) || !latest || latest.state !== 'ready' || !latest.current || latest.current.draft
            || recordedDesign(latest) !== expectedDesignId || this.#destinationId(latest) !== destinationId
            || latest.publishedSelection?.plateIndex !== expectedPlateIndex) return;
        if (!await modelMatches(latest)) return;
        // Every client sends the number it displays, including one. Match that
        // first sheet even if the printer profile would otherwise print more.
        if (this.#deps.printers?.capabilities(destinationId)?.copies) {
          request.copies ??= defaultsForJob(this.#settingsForPrinter(latest, destinationId))?.copies ?? 1;
        }
        await this.#estimate(id, request, entry);
      } catch {
        // Background warm-up is strictly best-effort; any error leaves the project Ready and lets PrintSheet run normally.
      } finally {
        if (this.#prewarms.get(id) === entry) this.#prewarms.delete(id);
        this.#estimateLatest.delete(JSON.stringify([id, destinationId, entry.clientId]));
      }
    })();
    this.#warming.add(done);
    void done.finally(() => this.#warming.delete(done));
  }

  /** Slices the current model with the print sheet's settings, exactly as Print would, and reads the estimate. Never prints. */
  async estimate(id: string, request: PrintOptions & {destinationId?: string; clientId?: string} = {}): Promise<PrintEstimate> {
    return this.#estimate(id,request);
  }

  async #estimate(id: string, request: PrintOptions & {destinationId?: string; clientId?: string}, background?: ReadyPreview): Promise<PrintEstimate> {
    // A real print sheet always takes priority over a background prewarm that hasn't even started slicing yet.
    if (!background) {
      const activePrewarm = this.#prewarms.get(id);
      if (activePrewarm && !activePrewarm.slicingKey) this.#cancelPrewarm(id);
    }
    // The order requests arrived in: the steps below ask the MCP several things, so they can reach the slice out of order.
    const sequence = ++this.#estimateSequence;
    const prepared = await this.#prepareEstimate(id, request, background ? {readOnly: true} : undefined);
    if (background) {
      // Preparation can yield while a new revision, file replacement or manual sheet starts.
      // A generated file can be reused, but only a visible sheet can record a user selection.
      if (background.aborted || this.#closed || this.#prewarms.get(id) !== background) throw new EstimateSupersededError();
      if (background.modelSha256 && prepared.modelHash !== background.modelSha256) throw new EstimateSupersededError();
      if (this.#hasManualEstimate(id)) throw new EstimateSupersededError();
      prepared.selection = undefined;
      background.slicingKey = prepared.key;
    }
    const {destinationId, clientId, route, object, services, quality, strength, recipe, model, recipeId, backend, server, key} = prepared;
    // Scoped per project, printer and client sheet: one window/device changing settings stops only its own older slice,
    // never another device's. Identical requests from any client share the running/cached estimate.
    const slot = JSON.stringify([id, destinationId ?? 'current', clientId ?? 'default']);
    const latest = this.#estimateLatest.get(slot);
    if (latest && latest.sequence > sequence && latest.key !== key) throw new EstimateSupersededError();
    if (!latest || latest.sequence < sequence) {
      // The stopped slice leaves the shared cache only if no other client/sheet is still waiting on it.
      if (latest && latest.key !== key) {
        const prevWaiters = this.#estimateWaiters.get(latest.key);
        prevWaiters?.delete(slot);
        if (prevWaiters?.size === 0) this.#estimateWaiters.delete(latest.key);
        if (!prevWaiters || prevWaiters.size === 0) {
          const stale = this.#estimateSlices.get(latest.key);
          if (stale) {
            stale.abort();
            this.#estimateSlices.delete(latest.key);
            this.#estimates2.delete(latest.key);
          }
        }
      }
      this.#estimateLatest.set(slot, {sequence, key});
      if (this.#estimateLatest.size > 64) this.#estimateLatest.delete(this.#estimateLatest.keys().next().value!);
    }
    let waiters = this.#estimateWaiters.get(key);
    if (!waiters) {
      waiters = new Set();
      this.#estimateWaiters.set(key, waiters);
    }
    waiters.add(slot);
    // Once a real print sheet arrives, detach any background prewarm: if it matches `key`, our waiter keeps
    // the in-flight slice alive so we join it; if it differs or hasn't started yet, it aborts immediately.
    if (!background) this.#cancelPrewarm(id);
    try {
    let running = this.#estimates2.get(key);
    // A kept estimate whose sliced file is gone (or invalidated by lookupEstimate) is replaced safely: recheck the map
    // after awaiting so concurrent callers coalesce onto the single replacement slice.
    if (running) {
      const wasInFlight = this.#estimateSlices.has(key);
      const kept = await running.catch(() => undefined);
      let invalid = false;
      if (kept?.sliceSha256 && !await this.#shownSlice(id, kept.sliceSha256, recipeId) && !await this.#hasWarmSlice(id, kept.sliceSha256, recipeId)) invalid = true;
      if (!invalid && !wasInFlight && kept?.sliceSha256 && services.runner.lookupEstimate) {
        const signal=AbortSignal.timeout(45_000);
        try {
          const saved=await this.#verifiedOnDisk(id,prepared,signal,kept.sliceSha256);
          if(!saved){
            const verified=await this.#lookupInRunner(services.runner,object,model,recipe,signal);
            if (!verified || verified.sliced.sha256 !== kept.sliceSha256) invalid = true;
          }
        } catch {
          // A failed cache probe invalidates the shortcut, never the user's
          // ability to request a fresh slice. Print always checks independently.
          invalid = true;
        }
      }
      if (invalid) {
        if (this.#estimates2.get(key) === running) this.#estimates2.delete(key);
        running = this.#estimates2.get(key);
      }
    }
    if (!running) {
      const runner = services.runner;
      const superseded = new AbortController();
      const timeout = AbortSignal.timeout(this.#deps.estimateTimeoutMs ?? ESTIMATE_TIMEOUT_MS);
      this.#estimateSlices.set(key, superseded);
      running = (async () => {
        let work: string | undefined;
        try {
          const signal = AbortSignal.any([superseded.signal, timeout]);
          signal.throwIfAborted();
          const lookupMiss=()=>{signal.throwIfAborted(); return undefined;};
          const saved=await this.#verifiedOnDisk(id,prepared,signal).catch(lookupMiss);
          if (saved) return saved;
          if (runner.lookupEstimate) {
            const lookedUp = await this.#lookupInRunner(runner, object, model, recipe, signal).catch(lookupMiss);
            if (lookedUp) {
              signal.throwIfAborted();
              const existing = await this.#cachedShownEstimate(id, recipeId, {route, backend, serverVersion: server, expectedSha256: lookedUp.sliced.sha256, includeWarm: true});
              const built = existing ?? await this.#persistRunnerEstimate(id, prepared, lookedUp, !!background);
              return built;
            }
          } else {
            // Legacy stub runner without lookupEstimate: check verified disk cache inside the shared promise.
            const onDisk = await this.#cachedShownEstimate(id, recipeId, {route, backend, serverVersion: server, includeWarm: true});
            if (onDisk) return onDisk;
          }
          work = await mkdtemp(join(tmpdir(), 'counterpart-estimate-'));
          const stlPath = join(work, object.current!.model.toLowerCase().endsWith('.3mf') ? 'model.3mf' : 'model.stl');
          await writeFile(stlPath, model);
          signal.throwIfAborted();
          const fresh = await runner.estimate!({stlPath,
            ...(recipe.selected ? {selection: recipe.selected} : {}), ...(Object.keys(recipe.sliced).length ? {slicer: recipe.sliced} : {}),
            signal});
          signal.throwIfAborted();
          const built = await this.#persistRunnerEstimate(id, prepared, fresh, !!background);
          return built;
        } catch (error) {
          // Which signal stopped it says why, in a sentence for the person; never the MCP client's own error text.
          if (superseded.signal.aborted) throw new EstimateSupersededError();
          if (timeout.aborted) throw new InvalidStateError('Slicing is taking longer than usual. Try again in a moment.');
          if (error instanceof PrinterMcpError && error.code === 'printer-status-only') throw new InvalidStateError(STATUS_ONLY_MESSAGE);
          throw error;
        } finally {
          if (this.#estimateSlices.get(key) === superseded) this.#estimateSlices.delete(key);
          if (work) await rm(work, {recursive: true, force: true}).catch(() => undefined);
        }
      })();
      this.#estimates2.set(key, running);
      // Failures aren't kept; a new model has a new key, so stale estimates are never served.
      running.catch(() => {
        if (this.#estimates2.get(key) === running) this.#estimates2.delete(key);
      });
      if (this.#estimates2.size > 64) this.#estimates2.delete(this.#estimates2.keys().next().value!);
    }
    // A cached preview can still have a new explanation, e.g. a proposed spool the person then chose.
    try {
      return await this.#formatEstimate(prepared, await running, !!background);
    }
    catch (error) {
      // Already a sentence for the person: a newer estimate replaced this one, or the slice ran out of time.
      if (error instanceof InvalidStateError) throw error;
      if (error instanceof PrinterMcpError && error.code === 'print-settings-unsupported') throw new InvalidStateError(settingsUnsupported(services.runner.backend, {quality, strength, processIntent: !!recipe.sliced.processIntent || !!recipe.designNote, supports: recipe.sliced.enableSupport !== undefined}));
      // A conclusive refusal or an unreadable verdict holds Print until a new slice succeeds.
      if (error instanceof PrinterMcpError && ['slicer-error', 'slicer-report-unavailable', 'copies-multiple-plates'].includes(error.code) && error.detail) throw new SlicerRefusedError(error.detail);
      // A call that never finished (the MCP stopped answering or its connection closed) carries the MCP client's own
      // error text: a person gets a sentence instead. A finished call's failure is the MCP's own answer.
      if (error instanceof PrinterMcpError && error.incomplete) throw new InvalidStateError('The printer service stopped answering before the slice finished. Try again in a moment.');
      throw new InvalidStateError(error instanceof PrinterMcpError && error.detail ? `Couldn't slice it for an estimate: ${error.detail}` : "Couldn't slice it for an estimate. Check the printer service, then try again.");
    }
    } finally {
      const active = this.#estimateWaiters.get(key);
      active?.delete(slot);
      if (active?.size === 0) this.#estimateWaiters.delete(key);
    }
  }


  answerPrintConfirmation(id: string, confirmationId: string, answer: unknown): Promise<StmObject> {
    return this.#gate(id, async () => {
      const confirmation = this.#confirmations.get(id);
      if (!confirmation || confirmation.pending.id !== confirmationId || !this.#pending(id, confirmationId)) {
        // Nothing waits for this answer any more: take the question off the project so its controls come back.
        this.#changed(await this.#deps.store.update(id, o => o.printConfirmation?.id === confirmationId ? {...o, printConfirmation: undefined} : o));
        throw new InvalidStateError('That printer confirmation is no longer waiting. Refresh the project.');
      }
      const question = printQuestion(confirmation.pending);
      if (!record(answer) || Object.keys(answer).some(key => !['action', 'content'].includes(key)))
        throw new InvalidStateError('Invalid printer confirmation answer.');
      let checked: ObjectPrintAnswer;
      if (answer.action === 'cancel' || answer.action === 'decline') {
        if (answer.content !== undefined) throw new InvalidStateError('Invalid printer confirmation answer.');
        checked = {action: answer.action};
      } else if (answer.action === 'accept' && question.supported) {
        // Checked field by field against the MCP's own schema before it ever reaches the MCP.
        checked = {action: 'accept', content: validateAnswer(question, answer.content)};
        // The question can wait minutes: re-read the chosen spools before this acceptance
        // is forwarded, and decline instead when one changed underneath it.
        const recheck = this.#dispatchRechecks.get(id);
        if (recheck) {
          try { await recheck(); }
          catch (error) {
            // Only a delivered decline makes this our refusal; an already-expired question
            // keeps its own timeout outcome in the dispatch handler.
            if (confirmation.printing.services.relay.respond(confirmationId, {action: 'decline'})) {
              this.#recheckFailures.set(id, error instanceof Error ? error.message : 'A chosen spool changed before printing started.');
              this.#cancelledPrints.add(id);
            // Guarded on the dispatch still running: if it settled (and cleaned up)
            // while the recheck waited, a late flag would poison the next print's reason.
            } else if (this.#running.has(id)) this.#expiredConfirmations.add(id);
            clearTimeout(confirmation.timer);
            this.#confirmations.delete(id);
            await this.#deps.store.update(id, o => o.printConfirmation?.id === confirmationId ? {...o, printConfirmation: undefined} : o);
            throw error;
          }
        }
      } else throw new InvalidStateError('This printer question cannot be approved here. Cancel it and use a supported confirmation form.');
      // Declining Print's own question cancels that print; declining a pause or stop question changes nothing else.
      if (checked.action !== 'accept' && this.#running.has(id)) this.#cancelledPrints.add(id);
      if (!confirmation.printing.services.relay.respond(confirmationId, checked)) {
        this.#cancelledPrints.delete(id);
        this.#changed(await this.#deps.store.update(id, o => o.printConfirmation?.id === confirmationId ? {...o, printConfirmation: undefined} : o));
        throw new InvalidStateError('That printer confirmation is no longer waiting. Refresh the project.');
      }
      clearTimeout(confirmation.timer);
      this.#confirmations.delete(id);
      return this.#emitChanged(await this.#deps.store.update(id, o => o.printConfirmation?.id === confirmationId
        ? {...o, printConfirmation: undefined} : o));
    });
  }

  #pending(id: string, confirmationId: string): boolean {
    const current = this.#confirmations.get(id);
    return current?.pending.id === confirmationId && current.pending.expiresAtMs > Date.now()
      && current.printing.services.relay.pending().some(item => item.id === confirmationId);
  }

  async #confirm(id: string, pending: PendingElicitation, printing: NonNullable<ObjectServiceDeps['print']>): Promise<void> {
    // Claim synchronously. The shared relay must never expose this question on an unchecked answer route.
    printing.services.relay.claim(pending.id);
    clearTimeout(this.#confirmations.get(id)?.timer);
    const timer = setTimeout(() => {
      void this.#gate(id, async () => {
        if (this.#confirmations.get(id)?.pending.id !== pending.id) return;
        this.#expiredConfirmations.add(id);
        printing.services.relay.respond(pending.id, {action: 'cancel'});
        this.#confirmations.delete(id);
        this.#changed(await this.#deps.store.update(id, o => o.printConfirmation?.id === pending.id
          ? {...o, printConfirmation: undefined} : o));
      }).catch(() => undefined);
    }, Math.max(0, pending.expiresAtMs - Date.now()));
    this.#confirmations.set(id, {pending, printing, timer});
    const asked = await this.#deps.store.update(id, o => this.#pending(id, pending.id)
      ? {...o, printConfirmation: printQuestion(pending)} : o);
    this.#changed(asked);
    if (asked.print?.printId) await this.#emit({id: randomUUID(), type: 'print.confirm', projectId: id, printId: asked.print.printId,
      ...(asked.print.destination ? {destinationId: asked.print.destination.id, printerName: asked.print.destination.name} : {}),
      data: {confirmationId: pending.id, expiresAt: new Date(pending.expiresAtMs).toISOString()}, detail: {message: pending.message.slice(0, 300)}});
  }

  /** Resolves when the object's current touch-up or print (if any) has finished. */
  async settled(id: string): Promise<StmObject> {
    return (await this.#running.get(id)) ?? this.get(id);
  }

  #holdSoftware(destination: string, ...related: string[]) {
    try { return this.#deps.printGate?.hold(destination, ...related) ?? (() => {}); }
    catch (error) { if (error instanceof PrinterUpdatingError) throw new InvalidStateError(error.message); throw error; }
  }

  async #pass(object: StmObject, opts: PassOptions): Promise<StmObject> {
    if (this.#deleting.has(object.id)) throw new InvalidStateError('This project is being deleted.');
    // Scope the software gate to the printer MCP this pass actually runs on so another MCP package can update without waiting.
    const destination = this.#destinationId(object);
    const release = this.#holdSoftware(destination ?? 'current');
    try { return await this.#reservedPass(object, opts, release, destination); }
    catch (error) { release(); throw error; }
  }

  async #reservedPass(object: StmObject, opts: PassOptions, release: () => void, destination?:string): Promise<StmObject> {
    if (!opts.locate) this.#cancelPrewarm(object.id);
    // Locate reads the already verified finished scan, never rebuilds a
    // capture. An old project may no longer have all its raw frames.
    if(!opts.locate)await this.#requireCaptureCompletion(object);
    const kind: PassKind = passKind(object);
    const touchup = this.#touchupAsked(object, opts.note, kind);
    // A scan nobody asked to change is kept as it is. A computer that can't do that never touches it up instead.
    if (!touchup && !this.#canKeepScan(object)) throw new InvalidStateError(
      object.captureCompletion?.source === 'object-capture' || object.scanSource === 'phone-preview' ? SCANS_NEED_A_MAC : KEEP_SCAN_UNAVAILABLE);
    // The AI worker only for passes that use it: a scan kept as it is works with AI off.
    const usesAI = touchup || kind === 'published';
    if (usesAI && this.#deps.requireModelAccess && !this.#deps.modelAccess) throw new InvalidStateError('AI settings are unavailable. Open AI Settings on your Mac and retry.');
    const worker = usesAI ? this.#deps.modelAccess?.projectWorker(opts.reasoningEffort) : undefined;
    const store = this.#deps.store, dir = store.dir(object.id);
    const fromCurrent = opts.note !== undefined && object.current !== undefined;
    // Keep the decision: once this pass makes a model, a copy with nothing scanned would otherwise read as a copy again.
    if (object.kind !== kind) object = opts.partialCapture ? {...object, kind} : await store.update(object.id, o => ({...o, kind}));
    // A capture is rebuilt into scan/scan.usdz on this Mac first, once: a handheld scan, or every photo of an iPhone
    // Object Capture session, whose phone-made model is only a preview until then. Its photos also show the touch-up the object.
    const objectCapture = object.captureCompletion?.source === 'object-capture';
    const build = kind !== 'published' && !fromCurrent && !opts.locate && (object.capture?.length ?? 0) > 0
      && (!object.scan || (objectCapture && object.scanSource === 'phone-preview'));
    const capturePhotos = (object.capture ?? []).map(name => join(dir, 'capture', name));
    // Preserve the original/prior context, but never let a later queued message's uploads influence this pass.
    // Keep explicit project photos (in upload order) ahead of scan capture frames so dozens of capture frames
    // never crowd out attached caliper/reference photos; if explicit photos themselves exceed the pass cap,
    // retain this pass's explicit attachments and evenly spread the remainder.
    const pending = new Set(object.pendingPhotos ?? []);
    const available = object.photos.filter(name => !pending.has(name));
    let selectedNames: string[];
    if (available.length <= PHOTOS_PER_PASS) {
      selectedNames = available;
    } else {
      const protectedSource = opts.photos?.length
        ? opts.photos
        : (!object.current && (object.requestPhotos?.length ?? 0) < available.length ? object.requestPhotos ?? [] : []);
      const mustKeep = new Set(protectedSource.filter(name => available.includes(name)));
      const kept = available.filter(name => mustKeep.has(name)).slice(0, PHOTOS_PER_PASS);
      const rest = available.filter(name => !mustKeep.has(name));
      const restPicked = new Set(spreadPick(rest, Math.max(0, PHOTOS_PER_PASS - kept.length)));
      const keepSet = new Set(kept);
      selectedNames = available.filter(name => keepSet.has(name) || restPicked.has(name));
    }
    const explicitPhotos = selectedNames.map(name => join(dir, 'photos', name));
    const remainingSlots = Math.max(0, PHOTOS_PER_PASS - explicitPhotos.length);
    const selectedPhotos = [...explicitPhotos, ...(remainingSlots > 0 ? spreadPick(capturePhotos, remainingSlots) : [])];
    const photos = opts.locate ? (await Promise.all(selectedPhotos.map(async p=>
      (await lstat(p).catch(()=>undefined))?.isFile() ? p : undefined))).filter((p):p is string=>!!p) : selectedPhotos;
    const startedAtMs = Date.now(), stateBefore = object.state;
    // A locate pass designs nothing: it says what it is doing (docs/protocols/seats.md).
    const passWords = (id: StageId, chosen: DesignEngine, passKindNow: PassKind) => opts.locate && id === 'working' ? 'Finding where the object sits' : stageWords(id, chosen, passKindNow);
    // Begin with the project's explicit choice or the native engine. The pass
    // updates the stage if a legacy project needs a different route.
    const plan: StageId[] = passPlan(build, touchup);
    const preferred = object.preferences?.designEngine;
    let engine: DesignEngine = preferred && preferred !== 'auto' ? preferred : 'code';
    let typical = await this.#typical(kind, engine);
    const first: PassStage = {id: plan[0]!, words: passWords(plan[0]!, engine, kind), startedAtMs, typicalSec: typical[plan[0]!]};
    // A question is open until it is answered or a pass takes its place. Which starts take its place is by what
    // started the pass (`SUPERSEDES_A_QUESTION`): after one of those nobody can answer the old question, and a
    // project that then finishes must not keep it "open". A locate takes nothing's place and leaves it as it was.
    const supersedes = SUPERSEDES_A_QUESTION.has(opts.trigger ?? 'new');
    const running = await store.update(object.id, o => {
      // Upload bodies can begin outside the gate while we verify files or wait for the store.
      if (opts.partialCapture) this.#requireUploadIdle(object.id);
      return {...o, state: 'touching-up', question: undefined, failure: undefined, pendingFollowup: undefined, pendingMessageId: undefined,
        ...(opts.partialCapture ? {kind, captureDeclared: undefined, captureCompletion: opts.partialCapture} : {}),
        ...(supersedes && o.ask?.status === 'open' ? {ask: {...o.ask, status: 'answered' as const}} : {}),
        // A locate pass changes nothing: Marked Done stays marked, and what it clears for the run comes back at its end.
        ...(o.completion && !opts.locate ? {completion: {...o.completion, undone: true}} : {}),
        ...(build ? {progress: 'Building the model from your photos.'} : {progress: undefined}),
        passes: [...o.passes, {startedAtMs, resumable: false, ...(opts.messageId ? {messageId: opts.messageId, photos: opts.photos ?? []} : {}), trigger: opts.trigger ?? 'new', stages: [first], estimate: passEstimate([first], plan, typical, startedAtMs),
          ...(opts.locate ? {before: locateSnapshot(o)} : {}),
          ...(opts.note ? {note: opts.note} : {})}]};
    });
    this.#changed(running);
    await this.#emit({id: randomUUID(), type: 'pass.started', projectId: object.id, data: {stage: first.words, estimateSec: passEstimate([first], plan, typical, startedAtMs).remainingSec}});
    // A published model's title is its own name, set when the file arrives.
    if (kind !== 'published') this.#title(running);
    const controller = new AbortController();
    this.#controllers.set(object.id, controller);
    this.#passIds.add(object.id);
    let writing = Promise.resolve();
    /**
     * Moves the pass to its next stage: closes the current one, records its real time, re-estimates, announces it.
     * `record: false` closes it unrecorded: a design stage that ended in a question or a failure says nothing about how
     * long a design takes (#859: seven of fifteen code-engine samples were 3–66 s questions, and the estimate read 4 min).
     */
    const stage = (id: StageId, nextEngine: DesignEngine = engine, record = true) => {
      writing = writing.then(async () => {
        if (this.#deleting.has(object.id) || this.#cancelledPasses.has(object.id)) return;
        const now = Date.now();
        if (nextEngine !== engine) { engine = nextEngine; typical = await this.#typical(kind, engine); }
        const latest = (await store.get(object.id)).passes.find(p => p.startedAtMs === startedAtMs);
        const previous = latest?.stages?.at(-1);
        if (previous?.id === id) {
          // The pass chose its engine after this stage began (the code engine is ready, say): say what it is doing.
          const words = passWords(id, engine, kind);
          if (previous.words !== words) {
            this.#changed(await store.update(object.id, o => ({...o, passes: o.passes.map(p => p.startedAtMs !== startedAtMs ? p : {...p, engine,
              stages: (p.stages ?? []).map((item, index, all) => index === all.length - 1 ? {...item, words, typicalSec: typical[id]} : item)})})));
            await this.#emit({id: randomUUID(), type: 'pass.stage', projectId: object.id, data: {stage: words, estimateSec: passEstimate(latest!.stages!, plan, typical, now).remainingSec}});
          }
          return;
        }
        // A locate pass's time says nothing about how long a design takes: it never feeds the estimates.
        if (previous && previous.endedAtMs === undefined && !opts.locate && record) void this.#deps.passTimings?.record(kind, engine, previous.id, (now - previous.startedAtMs) / 1000).catch(() => undefined);
        const next: PassStage = {id, words: passWords(id, engine, kind), startedAtMs: now, typicalSec: typical[id]};
        const stages = [...(latest?.stages ?? []).map(item => item.endedAtMs === undefined ? {...item, endedAtMs: now} : item), next];
        const estimate = passEstimate(stages, plan, typical, now);
        this.#changed(await store.update(object.id, o => ({...o, passes: o.passes.map(p => p.startedAtMs !== startedAtMs ? p : {...p, stages, estimate, engine})})));
        await this.#emit({id: randomUUID(), type: 'pass.stage', projectId: object.id, data: {stage: next.words, estimateSec: estimate.remainingSec}});
      }).catch(() => undefined);
    };
    const onProgress: NonNullable<TouchupInput['onProgress']> = progress => {
      if (this.#deleting.has(object.id) || this.#cancelledPasses.has(object.id)) return;
      const entries = this.#activity([], progress.activity ?? []);
      if (!entries.length && !progress.sessionId && !progress.passDir && progress.resumable === undefined) return;
      writing = writing.then(async () => {
        if (this.#deleting.has(object.id) || this.#cancelledPasses.has(object.id)) return;
        this.#changed(await store.update(object.id, o => ({...o,
          ...(entries.length ? {progress: entries.at(-1)!.kind === 'tool' ? toolProgress(entries.at(-1)!.text) : entries.at(-1)!.text} : {}),
          passes: o.passes.map(p => p.startedAtMs !== startedAtMs ? p : {...p, ...(progress.resumable !== undefined ? {resumable: progress.resumable} : {}), ...(progress.sessionId ? {sessionId: progress.sessionId} : {}), ...(progress.passDir ? {dir: progress.passDir} : {}), ...(progress.sessionCwd ? {sessionCwd: progress.sessionCwd} : {}), activity: this.#activity(p.activity, entries)}),
        })));
      });
      // The worker callback is synchronous; the pass awaits this chain before its final state.
      void writing.catch(() => undefined);
    };
    if (kind === 'published') {
      // Never the design pass. The worker gets the designer's own file, or the project asks for it.
      const published = (async () => {
        try { return await this.#getPublished(object, opts.note, photos, startedAtMs, controller.signal, onProgress, id => stage(id), worker); }
        finally { stage('saving'); await writing; }
      })()
        .then(result => this.#finishPublished(object.id, startedAtMs, result))
        .catch(error => this.#fail(object.id, startedAtMs, error))
        .finally(() => { release(); this.#running.delete(object.id); this.#controllers.delete(object.id); this.#passIds.delete(object.id); });
      this.#running.set(object.id, published);
      return running;
    }
    let retryCarry: {
      resume?: {sessionId: string; passDir: string; sessionCwd?: string; engine?: SavedEngine};
      checkpoint?: {passDir: string; engine?: SavedEngine; note?: string; trigger?: ObjectPass['trigger']};
    } | undefined;
    const work = (async () => {
      let scanName = object.scan, rebuilt: Rebuilt | undefined;
      if (build) { rebuilt = await this.#build(object.id, dir, controller.signal, objectCapture); scanName = rebuilt.scan; }
      // Never silently: the pass's Activity says the touch-up (or the model) starts from the phone's preview.
      if (rebuilt?.failed !== undefined) {
        const said = previewKept(rebuilt.failed);
        writing = writing.then(async () => { this.#changed(await store.update(object.id, o => ({...o, passes: o.passes.map(p => p.startedAtMs !== startedAtMs ? p
          : {...p, activity: this.#activity(p.activity, [{atMs: Date.now(), kind: 'message', text: said}])})}))); }).catch(() => undefined);
      }
      // Nothing asked for: the scan, rebuilt or as it came, becomes the model and waits for the person.
      if (!touchup && scanName) { stage('saving'); await writing; return this.#scanAsModel(object, scanName, startedAtMs, controller.signal, rebuilt); }
      // A copy of a designer's 3MF works on that 3MF every pass: the latest edit of it, then the designer's own
      // file to compare against. Its merged mesh has lost the designer's parts, colours and print settings.
      // A shared plate has independent objects and no merged STL. Edit the
      // latest plate itself, including on a duplicate or after a revision.
      const plate = object.current?.arrangedPlate ? object.current : undefined;
      const designer = plate?.model ?? designerFile(object, kind, scanName);
      // A multi-colour design is revised from its merged mesh; Fusion passes also get the parametric design.
      const currentMesh = object.current && isMultipart(object) && object.kind !== 'published' ? join('current', 'model.stl') : object.current?.model;
      const scan = opts.locate ? [join(dir, opts.locateTarget!.mesh), join(dir, 'scan', scanName!)]
        : designer
        ? [...new Set([fromCurrent && isMultipart(object) && !keptFile(object) ? object.current!.model : designer, designer])].map(path => join(dir, path))
        : fromCurrent ? [join(dir, currentMesh!)] : scanName ? [join(dir, 'scan', scanName)] : [];
      const previous = lastDesignPass(object.passes);
      const continued = worker?.browser !== false ? passResume(previous) : undefined;
      const resume = continued
        ? {...continued,
          ...(opts.photos?.length ? {photos: photos.filter(path => opts.photos!.includes(basename(path)))} : {})} : undefined;
      // Explicit Retry on a failed/stopped/interrupted non-session code pass: stage the previous verified CAD draft
      // script and parameters via copyDesign while keeping object.current and the user brief immutable. Never revive
      // after a new user correction/answer, a cancelled pass, or a different failedPass.
      const priorCheckpoint = !opts.locate && !resume && (opts.trigger ?? 'new') === 'new' && opts.note === undefined
        && stateBefore === 'failed' && previous && failedPass(object) === previous.startedAtMs
        && object.preferences?.designEngine !== 'fusion'
        ? passCheckpoint(previous) : undefined;
      const checkpointDesign = priorCheckpoint
        ? await latestCodeCheckpoint(dir, priorCheckpoint.passDir, isValidStl).catch(() => undefined) : undefined;
      if (!opts.locate && (opts.trigger ?? 'new') === 'new' && opts.note === undefined && stateBefore === 'failed') {
        if (continued) retryCarry = {resume: continued};
        else if (priorCheckpoint && checkpointDesign) retryCarry = {checkpoint: priorCheckpoint};
      }
      const effectiveNote = opts.note ?? (checkpointDesign && priorCheckpoint?.trigger === 'changes' ? priorCheckpoint.note : undefined);
      const retryFromCurrent = effectiveNote !== undefined && object.current !== undefined;
      const effectiveScan = retryFromCurrent && !fromCurrent
        ? (designer
          ? [...new Set([isMultipart(object) && !keptFile(object) ? object.current!.model : designer, designer])].map(path => join(dir, path))
          : [join(dir, currentMesh!)])
        : scan;
      if (this.#destinationId(object) !== destination)
        throw new InvalidStateError('The printer chosen for this design changed. Choose a printer and try again.');
      const handoff = this.#handoff(object);
      const designPrinterKey = printerIdentity(this.#deps.printerCatalog, destination ?? 'current');
      const settings = this.#deps.settings;
      const located = opts.locateTarget?.versionId ? object.versions?.find(v=>v.id===opts.locateTarget?.versionId)?.result : object.current;
      const previousSeats=located?.assembly ? located.assembly.seats : located?.seats;
      const registered=opts.locateTarget && located?.placement;
      const sameReference=registered && registered.scanSha256===opts.locateTarget?.scanSha256 &&
        registered.modelSha256===opts.locateTarget?.modelSha256 && registered.meshSha256===opts.locateTarget?.sha256 &&
        registered.frame===opts.locateTarget?.frame;
      const seededDesign = checkpointDesign
        ? {design: checkpointDesign}
        : retryFromCurrent && !opts.locate && object.current?.design
          ? designInput(dir, object.current.engine, object.current.design) : {};
      const input: TouchupInput = {worker, ...(resume && !opts.locate ? {resume} : {}), root: join(dir, 'passes'), objectId: 'pass', scan: effectiveScan, photos, currentModel: retryFromCurrent && !designer, handoff, claudePath: this.#deps.claudePath,
        ...(!opts.locate && settings?.lab ? {readTools:async ()=>{
          const selected = this.#destinationId(object);
          if (!selected) return [];
          const key=printerIdentity(this.#deps.printerCatalog,selected);
          return toolingFor(await settings.lab(),key).map(({id:_,...item})=>item);
        }} : {}),
        ...(!opts.locate && settings?.spares ? {readSpares: async () => {
          const saved = await settings.spares();
          const destination = this.#destinationId(object);
          const lab = destination && settings.lab ? await settings.lab().catch(()=>undefined) : undefined;
          return designSpares(saved,lab,destination ? printerIdentity(this.#deps.printerCatalog,destination) : undefined);
        }} : {}),
        ...(opts.locate ? {locate: true,...(located?.installation && !located.assembly?{installation:located.installation}:{}), ...(located?.summary ? {summary: located.summary} : {})} : {}),
        // A change restates where the scanned object sits (docs/protocols/seats.md).
        ...(previousSeats?.length && (opts.locate ? sameReference : retryFromCurrent)
          ? {seats:previousSeats,seatFrame:located?.assembly ? located.assembly.frame ?? 'use' as const : 'model' as const} : {}),
        ...(designer ? {designerCopy: true} : {}),
        kind, ...(object.preferences?.designEngine && object.preferences.designEngine !== 'auto' ? {preferredEngine: object.preferences.designEngine} : {}), onStage: (id, chosen) => stage(id, chosen),
        ...seededDesign,
        ...(workerRequest(object) ? {instructions: workerRequest(object)!} : {}),
        ...(effectiveNote !== undefined ? {note: effectiveNote, ...(object.current?.summary ? {summary: object.current.summary} : {})} : {})};
      let result: Awaited<ReturnType<ObjectServiceDeps['runTouchup']>> | undefined;
      try {
        if (controller.signal.aborted) throw Object.assign(new Error('cancelled'), {name: 'AbortError'});
        result = await this.#deps.runTouchup({...input, signal: controller.signal, onProgress});
        if (plate && result.model) {
          const runner = destination ? this.#deps.print?.destinations?.get(destination)?.runner : undefined;
          await checkPlateEdit(runner, join(dir, plate.model), result.parts, plate.filaments?.length ?? 0, controller.signal);
        }
        return result.designSlices?.length ? {...result, designPrinterKey} : result;
      }
      finally { stage('saving', engine, result !== undefined && designed(result)); await writing; }
    })()
      .then(result => opts.locate ? this.#finishLocate(object.id, startedAtMs, result, stateBefore, opts.locateTarget!) : this.#finish(object.id, startedAtMs, result, kind, retryCarry))
      .catch(error => opts.locate ? this.#finishLocate(object.id, startedAtMs, {error}, stateBefore, opts.locateTarget!)
        : error instanceof ReconstructionReviewNeeded
          ? this.#finishReconstructionReview(object.id, startedAtMs, error)
          : this.#fail(object.id, startedAtMs, error, retryCarry))
      .finally(() => { release(); this.#running.delete(object.id); this.#controllers.delete(object.id); this.#passIds.delete(object.id); });
    this.#running.set(object.id, work);
    return running;
  }

  /** Runs the published-model worker for the project's link (or the one in a correction). */
  async #getPublished(object: StmObject, note: string | undefined, photos: string[], startedAtMs: number, signal: AbortSignal,
    onProgress: NonNullable<TouchupInput['onProgress']>, stage: (id: StageId) => void, worker?: import('../touchup/runner.js').ProjectWorker): Promise<PublishedResult> {
    const link = publishedLink(note) ?? publishedLink(object.instructions) ?? (object.credit ? {url: object.credit.url, site: object.credit.site ?? new URL(object.credit.url).hostname} : undefined);
    if (!link) return {status: 'needs_file'};
    // A starter's files already kept on this computer are never downloaded again: the worker gets only what's missing.
    const starter = object.starterId ? this.#starter(object.starterId) : undefined;
    const kept = starter ? await this.#keptStarterFiles(starter) : [];
    const keptNote = kept.length ? `Already on this computer, so don't download these again: ${kept.map(file => basename(file.path)).join(', ')}. Download only the other file${starter!.files - kept.length === 1 ? '' : 's'}.` : undefined;
    const request = [object.instructions?.trim(), note?.trim(), keptNote].filter(Boolean).join('\n\n');
    const run = this.#deps.runPublished ?? (input => defaultRunPublished(input));
    return run({worker, root: join(this.dir(object.id), 'passes'), photos, request, link, claudePath: this.#deps.claudePath,
      startedAtMs, signal, onProgress, onStage: stage});
  }

  /** Keeps the designer's file as published (original and current), credits the designer, or asks for the file. */
  async #finishPublished(id: string, startedAtMs: number, result: PublishedResult): Promise<StmObject> {
    if (this.#deleting.has(id)) return await this.#deps.store.get(id).catch(() => ({id} as StmObject));
    if (!this.#closed && this.#cancelledPasses.has(id)) return this.#finishCancelled(id, startedAtMs);
    const store = this.#deps.store, now = Date.now();
    const endPass = (o: StmObject, status: 'done' | 'needs_file' | 'failed', summary?: string) =>
      withPassEnded(o.passes, startedAtMs, status === 'failed' ? {status, resumable: false} : {status}, now, summary ? {summary: this.#publicText(summary)} : {});
    const credit = result.model ? {url: result.model.url, site: result.model.site, title: result.model.title, ...(result.model.designer ? {designer: result.model.designer} : {}),
      ...(result.model.licence ? {licence: result.model.licence} : {})} : undefined;
    // A starter whose files reached ~/Downloads while the pass ran is ready, whatever the worker concluded. step 2.2:
    // a matching download is used at once.
    if (result.status !== 'downloaded' && !(result.status === 'failed' && result.run?.stopReason === 'cancelled')) {
      const object = await store.get(id), starter = object.starterId ? this.#starter(object.starterId) : undefined;
      const files = starter ? await this.#starterFiles(starter, result.arrived ?? []) : [];
      const kit = starter ? this.#kit(starter, files, 'arrived')?.files : undefined;
      if (starter && kit) {
        console.error(`published pass: project ${id} took the designer’s ${kit.length} file${kit.length === 1 ? '' : 's'} from Downloads (the worker reported ${result.status}): ${kit.map(file => basename(file)).join(', ')}`);
        return this.#keepPublished(id, kit, {startedAtMs, now, ...(result.model ? {model: result.model} : {}), ...(credit ? {credit} : {})});
      }
      // Even part of a kit is kept (only the catalog's own files, when it pins them), so a later pass never downloads it again.
      if (starter) await this.#cacheStarter(starter, files.filter(file => !starter.sha256?.length || starter.sha256.includes(file.sha256)).map(file => file.path));
    }
    // Downloads refused mid-pass: the same one sentence, not a failure that a Try Again would turn into another download.
    if (result.status !== 'downloaded' && result.downloadsDenied) { this.#logPublished(id, startedAtMs, result); return this.#downloadsDenied(id, startedAtMs); }
    // Every published pass that doesn't bring the file back logs why, with what finds its transcript.
    if (result.status !== 'downloaded') this.#logPublished(id, startedAtMs, result);
    if (result.status === 'failed') {
      const message = this.#publicText(result.reason);
      const updated = await store.update(id, o => ({...o, state: 'failed', failure: message, progress: undefined, ...(credit ? {credit} : {}), passes: endPass(o, 'failed', message)}));
      await this.#emit({id: randomUUID(), type: 'pass.failed', projectId: id, detail: {reason: message}});
      return this.#emitChanged(updated);
    }
    if (result.status === 'needs_file') {
      const object = await store.get(id);
      if (object.starterId && result.browser !== false) {
        // A starter has nothing for the person to choose or download by hand: one sentence and Try Again.
        // With no browser to download with (Linux, no Chrome extension), it asks for the files as any link does.
        // Only a site that showed the worker signed out asks for a sign-in, once, on the page it left open in Chrome
        // (Chrome keeps it). Any other miss says what the worker saw: a server error is not a sign-in.
        const site = object.credit?.site ?? 'MakerWorld';
        const seen = result.summary ? this.#publicText(result.summary).replace(/\s+/g, ' ').trim().slice(0, 400) : '';
        const message = result.reason === 'not_signed_in'
          ? `Counterpart couldn’t download the designer’s files because ${site} isn’t signed in. Sign in to ${site} on the page Counterpart left open in your browser, then try again.`
          : `Counterpart couldn’t download the designer’s files from ${site}.${seen ? ` ${seen}` : ''} Try again.`;
        const updated = await store.update(id, o => ({...o, state: 'failed', failure: message, progress: undefined, ask: undefined, passes: endPass(o, 'failed', message)}));
        await this.#emit({id: randomUUID(), type: 'pass.failed', projectId: id, detail: {reason: message}});
        return this.#emitChanged(updated);
      }
      const site = result.model?.site ?? object.credit?.site ?? publishedLink(object.instructions)?.site;
      const url = result.model?.url ?? object.credit?.url ?? publishedLink(object.instructions)?.url;
      const modelName = result.model?.title ?? object.credit?.title;
      // A starter asks for its print profile's 3MF (the designer's plates) and names the button; any other link takes a 3MF or STL.
      const starter = object.starterId ? this.#starter(object.starterId) : undefined;
      const ask = {id: randomUUID(), type: 'file' as const, kind: 'file' as const, question: (starter ? starterFileQuestion(starter) : `Download ${modelName ?? 'the model'} from ${site ?? 'its page'} and share it here.`).slice(0, 300),
        ...(url ? {url} : {}), ...(modelName ? {modelName} : {}), ...(site ? {site} : {}), accepts: starter ? ['3mf' as const] : ['3mf' as const, 'stl' as const],
        ...(result.candidate ? {candidate: {path: result.candidate, name: basename(result.candidate)}} : {}),
        answers: ['file' as const], status: 'open' as const, askedAtMs: now};
      const updated = await store.update(id, o => ({...o, state: 'needs-closeup', progress: undefined, ask, question: undefined, kind: 'published' as const,
        ...(!o.title && result.model ? {title: result.model.title} : {}), ...(credit ? {credit} : {}), passes: endPass(o, 'needs_file', result.summary)}));
      await this.#emit({id: randomUUID(), type: 'pass.ask', projectId: id, data: {askId: ask.id}, detail: {question: ask.question}});
      return this.#emitChanged(updated);
    }
    const summary = [result.summary, result.profile ? `Profile: ${result.profile}.` : undefined].filter(Boolean).join(' ');
    // A starter's worker may have downloaded only what was missing (Codex on #369): its kept part comes with it.
    const object = await store.get(id), starter = object.starterId ? this.#starter(object.starterId) : undefined;
    let files = result.files;
    if (starter) {
      const all = await this.#starterFiles(starter, result.files);
      const kit = this.#kit(starter, all)?.files;
      files = kit ?? [...new Set([...all.map(file => file.path), ...result.files])];
    }
    return this.#keepPublished(id, files, {startedAtMs, now, ...(result.model ? {model: result.model} : {}), ...(summary ? {summary} : {}), ...(credit ? {credit} : {})});
  }

  /** The designer's own files among `files`: metadata names the catalog's designer, one per sha256 (repeat clicks copy). */
  async #starterDownloads(starter: StarterProject, files: string[]): Promise<{path: string; sha256: string; plates: number}[]> {
    const picked: {path: string; sha256: string; plates: number}[] = [];
    for (const path of files) {
      // Only the print profile's 3MF has the designer's plates; a raw-model STL never stands in for it.
      if (extname(path).toLowerCase() !== '.3mf') continue;
      try {
        const metadata = inspectModelFile(await readModelFile(path), '3mf');
        if (metadata.designer !== starter.designer || picked.some(file => file.sha256 === metadata.sha256)) continue;
        picked.push({path, sha256: metadata.sha256, plates: Math.max(1, metadata.plates.length)});
      } catch { /* not a model this starter can use */ }
    }
    return picked;
  }
  /**
   * The complete kit among a starter's files, or nothing: every one of the catalog's pinned files when it pins them
   * (two calipers of other lengths never stand in for the caliper and its gauge), else the catalog's file and plate
   * counts (the rig's full kit has six plates, never a part of it). When none of the files is a pinned one, the
   * designer has republished: the designer's files make the kit by those counts, so a hash change never means a
   * download on every tap (parent, Nov 6: "at most once per computer"). Part of the pinned kit with another file is no kit.
   */
  #kit(starter: StarterProject, files: {path: string; sha256: string; plates: number}[], republished: 'chosen' | 'arrived' = 'chosen'): {files: string[]; republished?: true} | undefined {
    const pins = starter.sha256 ?? [];
    if (pins.length) {
      const kit = pins.map(sha256 => files.find(file => file.sha256 === sha256));
      if (kit.every(Boolean)) return {files: kit.map(file => file!.path)};
      if (files.some(file => pins.includes(file.sha256))) return undefined;
      // A republished set counts only when it was chosen, by the worker that names its downloads or by the person: files
      // that merely arrived can't tell two caliper variants from the caliper and its gauge (Codex on #372).
      if (republished === 'arrived') return undefined;
    }
    const plates = files.reduce((sum, file) => sum + file.plates, 0);
    if (files.length < starter.files || plates < (starter.plates ?? 0)) return undefined;
    return {files: files.map(file => file.path), ...(pins.length ? {republished: true as const} : {})};
  }

  /** Cached files still valid for `starter`: when the catalog pins hashes, only matching pins are reused so obsolete fragments never enter kit assembly. */
  async #keptStarterFiles(starter: StarterProject) {
    const kept = await this.#starterDownloads(starter, await this.#modelFiles(this.#starterCacheDir(starter), 1));
    return starter.sha256?.length ? kept.filter(file => starter.sha256!.includes(file.sha256)) : kept;
  }

  /**
   * A starter's files on hand to make up its kit with `extra`: what its cache keeps, and, when the catalog pins its files,
   * any pinned one in ~/Downloads however long it has been there (its sha256 proves what it is). Codex on #369.
   */
  async #starterFiles(starter: StarterProject, extra: string[]) {
    const kept = (await this.#keptStarterFiles(starter)).map(file => file.path);
    const pinned = starter.sha256?.length ? (await this.#starterDownloads(starter, await this.#modelFiles(this.#downloads(), 0)))
      .filter(file => starter.sha256!.includes(file.sha256)).map(file => file.path) : [];
    return this.#starterDownloads(starter, [...kept, ...pinned, ...extra]);
  }
  #starter(id: string) { return (this.#deps.starter ?? bundledStarter)(id); }
  /** Whether a starter project's kept files aren't its current kit: non-3MF, too few files/plates, partial pin match, or an obsolete republished kit. */
  async #staleKit(object: StmObject, starter: StarterProject): Promise<boolean> {
    const receipts = object.files?.receipts;
    if (!receipts?.length || !['ready', 'failed', 'printed', 'confirmed'].includes(object.state) || object.print?.uncertain) return false;
    const plates = receipts.reduce((sum, receipt) => sum + receipt.plates.length, 0);
    // Plates the printer MCP hasn't listed yet are unknown, not missing (Codex on #372): only listed plates are counted.
    const unlisted = receipts.some(receipt => receipt.platesListed === false);
    if (receipts.some(receipt => extname(receipt.name).toLowerCase() !== '.3mf')
      || receipts.length < starter.files
      || (!unlisted && plates < (starter.plates ?? 0))) return true;
    const pins = starter.sha256 ?? [];
    if (!pins.length) return false;
    if (pins.every(sha256 => receipts.some(receipt => receipt.sha256 === sha256))) return false;
    if (receipts.some(receipt => pins.includes(receipt.sha256))) return true;
    // Zero matching pins: valid only if recorded in kit.json as a republished kit for the current catalog pins.
    const root = this.#starterCacheDir(starter);
    const kit = await readFile(join(root, 'kit.json'), 'utf8').then(text => JSON.parse(text) as {sha256?: unknown; republished?: unknown; catalog?: unknown}).catch(() => undefined);
    if (kit?.republished !== true || !Array.isArray(kit.catalog) || !Array.isArray(kit.sha256)) return true;
    const recordedCatalog = kit.catalog.filter((value): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value));
    const recordedKit = kit.sha256.filter((value): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value));
    if ([...recordedCatalog].sort().join() !== [...pins].sort().join()) return true;
    return !recordedKit.length || !recordedKit.every(sha256 => receipts.some(receipt => receipt.sha256 === sha256));
  }
  /** The designer's kit replaces a starter project's wrong files; the project, its id and messages stay. */
  #refetchStarter(id: string, starter: StarterProject): Promise<StmObject> {
    // Inside the project's gate, with its state read again there: a print, a correction or a pass that started since
    // the tap is never overwritten (Codex on #372).
    return this.#gate(id, async () => {
      const before = await this.#deps.store.get(id);
      if (this.#running.has(id) || !(await this.#staleKit(before, starter))) return this.get(id);
      console.error(`starter ${before.starterId}: project ${id} holds ${(before.files?.receipts ?? []).map(receipt => `${receipt.name} (${receipt.plates.length} plates)`).join(', ')}, not the designer’s kit; getting the kit`);
      const credit = {url: starter.url, designer: starter.designer, site: starter.site, title: starter.title, licence: starter.licence};
      await this.#deps.store.update(id, o => ({...o, state: 'new', title: starter.title, instructions: starter.instructions, credit,
        current: undefined, pageDesign: undefined, files: undefined, publishedSelection: undefined, ask: undefined, question: undefined,
        failure: undefined, progress: undefined, print: undefined, printConfirmation: undefined}));
      try { return await this.#start(id); }
      catch (error) {
        console.error(`starter ${starter.id}: no download pass for project ${id}: ${this.#publicText(error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 400)}`);
        const ask = {id: randomUUID(), type: 'file' as const, kind: 'file' as const, question: starterFileQuestion(starter),
          url: starter.url, modelName: starter.title, site: starter.site, accepts: ['3mf' as const],
          answers: ['file' as const], status: 'open' as const, askedAtMs: Date.now()};
        return this.#emitChanged(await this.#deps.store.update(id, o => ({...o, state: 'needs-closeup', ask})));
      }
    });
  }
  #downloads() { return this.#deps.downloads ?? join(homedir(), 'Downloads'); }
  #downloadsDeniedLogged = false;
  /** Starts again a project whose only open question is the Downloads-access one, once macOS allows the folder. */
  async #resumeDownloads(object: StmObject): Promise<StmObject | undefined> {
    if (object.state !== 'needs-closeup' || object.ask?.status !== 'open' || object.ask.type !== 'file' || object.current) return undefined;
    // The ask says why it is open. One saved before `reason` existed is told by its sentence, as it was then.
    if (object.ask.reason !== 'downloads-access' && (object.ask.reason !== undefined || object.ask.kind !== undefined || object.ask.question !== downloadsDeniedQuestion(!!object.starterId))) return undefined;
    if (await folderAccess(this.#downloads()) !== 'ok') return undefined;
    console.error(`project ${object.id}: Downloads is readable now; going on`);
    return this.start(object.id);
  }
  /**
   * macOS privacy keeps ~/Downloads from the companion: the project asks once, in one sentence, for the permission or the
   * file itself (a dropped 3MF needs no Downloads access), and starts no download (parent, Nov 6).
   */
  async #downloadsDenied(id: string, startedAtMs?: number): Promise<StmObject> {
    const store = this.#deps.store, object = await store.get(id), now = Date.now();
    const starter = object.starterId ? this.#starter(object.starterId) : undefined;
    if (!this.#downloadsDeniedLogged) { this.#downloadsDeniedLogged = true; console.error(`published project ${id}: macOS refused the companion ${this.#downloads()} (EPERM); asking for access or the file instead of downloading`); }
    const ask = {id: randomUUID(), type: 'file' as const, kind: 'file' as const, reason: 'downloads-access' as const, question: downloadsDeniedQuestion(!!starter),
      ...(object.credit?.url ? {url: object.credit.url} : {}), ...(object.credit?.title ? {modelName: object.credit.title} : {}), ...(object.credit?.site ? {site: object.credit.site} : {}),
      accepts: starter ? ['3mf' as const] : ['3mf' as const, 'stl' as const], answers: ['file' as const], status: 'open' as const, askedAtMs: now};
    const updated = await store.update(id, o => ({...o, state: 'needs-closeup', progress: undefined, failure: undefined, question: undefined, ask,
      ...(startedAtMs === undefined ? {} : {passes: withPassEnded(o.passes, startedAtMs, {status: 'needs_file'}, now)})}));
    await this.#emit({id: randomUUID(), type: 'pass.ask', projectId: id, data: {askId: ask.id}, detail: {question: ask.question}});
    return this.#emitChanged(updated);
  }
  #starterCacheDir(starter: StarterProject) {
    return join(this.#deps.starterCache ?? join(dirname(this.#deps.store.root), 'starters'), starterModelId(starter));
  }
  /** Model files in a folder, `depth` levels down (the cache keeps each file in a folder named by its sha256). */
  async #modelFiles(folder: string, depth: number): Promise<string[]> {
    const out: string[] = [];
    for (const entry of await readdir(folder, {withFileTypes: true}).catch(() => [])) {
      if (entry.name.startsWith('.')) continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory() && depth > 0) out.push(...await this.#modelFiles(path, depth - 1));
      else if (entry.isFile() && /\.(3mf|stl)$/i.test(entry.name)) out.push(path);
    }
    return out.sort();
  }
  /** The kit a starter's project accepted, as kept in its cache (kit.json names each file by sha256), when all of it is there. */
  async #cachedKit(starter: StarterProject): Promise<string[] | undefined> {
    const root = this.#starterCacheDir(starter);
    const kit = await readFile(join(root, 'kit.json'), 'utf8').then(text => JSON.parse(text) as {sha256?: unknown; republished?: unknown; catalog?: unknown}).catch(() => undefined);
    const wanted = Array.isArray(kit?.sha256) ? kit.sha256.filter((value): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)) : [];
    if (!wanted.length) return undefined;
    const pins = starter.sha256 ?? [];
    if (pins.length) {
      if (kit?.republished === true) {
        const recordedCatalog = Array.isArray(kit.catalog)
          ? kit.catalog.filter((value): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value))
          : undefined;
        if (!recordedCatalog || [...recordedCatalog].sort().join() !== [...pins].sort().join()) return undefined;
      } else if (!pins.every(sha256 => wanted.includes(sha256))) {
        return undefined;
      }
    }
    const files = await this.#starterDownloads(starter, await this.#modelFiles(root, 1));
    const found = wanted.map(sha256 => files.find(file => file.sha256 === sha256));
    return found.every(Boolean) ? found.map(file => file!.path) : undefined;
  }
  /**
   * Everything a starter needs that is already on this computer: the kit kept in its cache first, then ~/Downloads,
   * where only the catalog's pinned files count (a starter with none pinned isn't looked for there).
   */
  async #starterOnDisk(starter: StarterProject): Promise<{files: string[]; from: 'cache' | 'Downloads'} | undefined> {
    // ('Downloads' when any of it comes from there or from the cache's kept fragments.)
    const cached = await this.#cachedKit(starter);
    if (cached) return {files: cached, from: 'cache'};
    if (!starter.sha256?.length) {
      // A one-file starter with a plate count is its own proof: the designer's 3MF with exactly that many plates.
      // Several files, like the caliper and its gauge, need pins: two variants can't be told from the pair.
      if (starter.files !== 1 || !starter.plates) return undefined;
      const files = (await this.#starterDownloads(starter, await this.#modelFiles(this.#downloads(), 0))).filter(file => file.plates === starter.plates);
      if (!files.length) return undefined;
      const newest = (await Promise.all(files.map(async file => ({file, atMs: (await stat(file.path)).mtimeMs})))).sort((a, b) => b.atMs - a.atMs)[0]!.file;
      return {files: [newest.path], from: 'Downloads'};
    }
    // Pinned files, wherever they are kept: the cache's fragments and ~/Downloads together (Codex on #369).
    // Only the pinned kit itself, before any pass: a republished set is learned from a pass, then kept.
    const kit = this.#kit(starter, await this.#starterFiles(starter, []));
    return kit && !kit.republished ? {files: kit.files, from: 'Downloads'} : undefined;
  }
  /** Keeps a starter's designer files once per computer (and, with `kit`, which of them make it ready), so Try Again and a second tap never download them again. */
  async #cacheStarter(starter: StarterProject, files: string[], kit?: {sha256: string[]; republished?: boolean}) {
    const root = this.#starterCacheDir(starter);
    for (const file of files) {
      try {
        const bytes = await readModelFile(file);
        const sha256 = inspectModelFile(bytes, extname(file).toLowerCase() === '.stl' ? 'stl' : '3mf').sha256;
        const folder = join(root, sha256), target = join(folder, basename(file).replace(/^[0-9a-f]{64}-/, ''));
        if (await stat(target).then(() => true, () => false)) continue;
        await mkdir(folder, {recursive: true, mode: 0o700});
        const temporary = join(folder, `.incoming-${randomUUID()}`);
        await writeFile(temporary, bytes, {flag: 'wx', mode: 0o600});
        await rename(temporary, target);
      } catch (error) {
        console.error(`starter ${starter.id}: couldn’t keep ${basename(file)} in its cache: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (kit?.sha256.length) {
      const prior = await readFile(join(root, 'kit.json'), 'utf8').then(text => JSON.parse(text) as {sha256?: string[]; republished?: boolean; catalog?: string[]}).catch(() => undefined);
      const recorded = prior?.sha256 ?? [];
      const catalogPins = starter.sha256?.length ? [...starter.sha256] : undefined;
      const sameKit = [...recorded].sort().join() === [...kit.sha256].sort().join()
        && Boolean(prior?.republished) === Boolean(kit.republished)
        && [...(prior?.catalog ?? [])].sort().join() === [...(catalogPins ?? [])].sort().join();
      if (sameKit) return;
      // Logged once, when the kit is first recorded: later taps use it without a pass.
      if (kit.republished) console.error(`starter ${starter.id}: the designer’s files differ from the catalog’s pinned sha256 (republished?); kept as its kit: ${kit.sha256.join(', ')} (catalog: ${(starter.sha256 ?? []).join(', ')})`);
      const temporary = join(root, `.kit-${randomUUID()}`);
      try { await mkdir(root, {recursive: true, mode: 0o700}); await writeFile(temporary, JSON.stringify({sha256: kit.sha256, ...(kit.republished ? {republished: true} : {}), ...(catalogPins ? {catalog: catalogPins} : {})}), {mode: 0o600}); await rename(temporary, join(root, 'kit.json')); }
      catch (error) { await rm(temporary, {force: true}); console.error(`starter ${starter.id}: couldn’t record its kit: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  /** One companion-log line per published pass that ended without the file: the real cause, never only the sentence shown. */
  #logPublished(id: string, startedAtMs: number, result: Exclude<PublishedResult, {status: 'downloaded'}>) {
    const run = result.run;
    const facts = [`project ${id}`, `pass ${new Date(startedAtMs).toISOString()}`, `status ${result.status}`,
      ...(result.status === 'needs_file' ? [`reason ${result.reason ?? 'unknown'}`, `browser ${result.browser === false ? 'none' : 'chrome'}`] : []),
      ...(run ? [`tool calls ${run.toolCalls}`, `${run.seconds} s`, `exit ${run.exitCode ?? 'none'}`, ...(run.stopReason ? [`stopped: ${run.stopReason}`] : []),
        ...(run.sessionId ? [`worker session ${run.sessionId}`] : [])] : [])];
    const said = result.status === 'failed' ? result.reason : result.summary ?? '(no summary)';
    console.error(`published pass did not get the file: ${facts.join(', ')}: ${this.#publicText(said).replace(/\s+/g, ' ').slice(0, 600)}`);
  }

  /** The designer's file becomes the project's model, exactly as published: original/<name> and current/model.<ext>. */
  async #keepPublished(id: string, files: string[], info: {startedAtMs?: number; now?: number; model?: PublishedModel; summary?: string; credit?: StmObject['credit']; kind?: 'copy'}): Promise<StmObject> {
    const store = this.#deps.store, dir = store.dir(id), now = info.now ?? Date.now();
    const object = await store.get(id);
    // Every starter file passes here (a worker's download, a pickup, the cache, the person's file): a starter is its
    // print profile's 3MF, never the raw model. Other published models keep their STL (R24-002).
    const starterHere = object.starterId ? this.#starter(object.starterId) : undefined;
    if (starterHere) {
      const raw = files.filter(file => extname(file).toLowerCase() !== '.3mf');
      if (raw.length) console.error(`starter ${starterHere.id}: project ${id} left out the raw model, not the print profile: ${raw.map(file => basename(file)).join(', ')}`);
      files = files.filter(file => extname(file).toLowerCase() === '.3mf');
      if (!files.length) throw new InvalidFileError(starterRawModel(starterHere));
    }
    const originals = [...(object.files?.original ?? [])];
    const receipts = [...(object.files?.receipts ?? [])];
    await mkdir(join(dir, 'original'), {recursive: true});
    for (const file of files) {
      const bytes = await readModelFile(file);
      const format = extname(file).toLowerCase() === '.stl' ? 'stl' : '3mf';
      let metadata: ModelFileInfo;
      try { metadata = inspectModelFile(bytes, format); } catch (error) { throw new InvalidFileError(error instanceof Error ? error.message : 'That model could not be read.'); }
      if (receipts.some(receipt => receipt.sha256 === metadata.sha256)) continue;
      const name = `${metadata.sha256}-${basename(file).replace(/[^A-Za-z0-9._ ()-]/g, '_').slice(-120)}`;
      const relative = join('original', name);
      const existing = originals.includes(relative) ? await readModelFile(join(dir, relative)).catch(() => undefined) : undefined;
      if (!existing?.equals(bytes)) {
        const temporary = join(dir, 'original', `.incoming-${randomUUID()}`);
        await writeFile(temporary, bytes, {flag: 'wx', mode: 0o600});
        try { await rename(temporary, join(dir, relative)); } finally { await rm(temporary, {force: true}); }
      }
      if (!originals.includes(relative)) {
        // A 3MF's plates are the printer MCP's reading of it (list_3mf_plates), as Bambu Studio shows them. With no
        // printer MCP yet, they are listed when there is one (#listPlates).
        const plates = format === '3mf' ? await this.#mcpPlates(dir, relative, metadata.sha256) : [];
        originals.push(relative); receipts.push({...metadata, plates: plates ?? [], ...(format === '3mf' && !plates ? {platesListed: false} : {}),
          path: relative, name: basename(file), ...(info.credit ? {credit: {...info.credit, ...(metadata.designer ? {designer: metadata.designer} : {}), ...(metadata.licence ? {licence: metadata.licence} : {})}} : {})});
      }
    }
    const options = receipts.flatMap((file, fileIndex) => (file.plates.length ? file.plates : [{index: 0, name: 'Model', objects: [], sliced: false}])
      .map(plate => ({id: `${fileIndex}:${plate.index}`, label: `${file.name} · ${plate.name}`.slice(0, 120), ...(plate.objects.length ? {detail: plate.objects.join(', ').slice(0, 300)} : {}), ...(plate.thumbnail ? {thumbnail: plate.thumbnail} : {})})));
    const first = receipts[0]!;
    const firstPlate = first.plates[0];
    const summary = info.summary ? this.#publicText(info.summary) : undefined;
    const current = {model: first.path, renders: firstPlate?.thumbnail ? [firstPlate.thumbnail] : [], ...(summary ? {summary} : {})};
    const published = {original: originals, current: current.model, receipts};
    const credit = {...(first.credit ?? info.credit), ...(first.designer ? {designer: first.designer} : {}), ...(first.licence ? {licence: first.licence} : {})};
    // A starter keeps all its files and plates (the rig's six plates; the caliper's 150 mm and 220 mm plates), each printed
    // from the plate picker, so it is ready without a question. Any other published model asks which to print.
    const ask = options.length > 1 && !object.starterId ? {id: randomUUID(), type: 'choice' as const, kind: 'choice' as const, question: 'Which file and plate would you like to print?', options,
      multiple: false, answers: ['choice' as const], status: 'open' as const, askedAtMs: now} : undefined;
    const updated = await store.update(id, o => ({...o, ...(o.print ? {plateProgress: retainedPlateProgress(o)} : {}), print: undefined, printConfirmation: undefined, state: ask ? 'needs-closeup' : 'ready', progress: undefined, failure: undefined, kind: info.kind ?? 'published', current, pageDesign: undefined, files: published,
      partsChecked: undefined, publishedSelection: {fileIndex: 0, plateIndex: firstPlate?.index ?? 0, sliced: firstPlate?.sliced ?? false},
      ...(!o.title && (first.title || info.model?.title) ? {title: first.title ?? info.model!.title} : {}), ...(credit.url ? {credit: credit as NonNullable<StmObject['credit']>} : {}),
      ...(ask ? {ask} : o.ask?.status === 'open' ? {ask: {...o.ask, status: 'answered' as const}} : {}),
      passes: info.startedAtMs === undefined ? o.passes : withPassEnded(o.passes, info.startedAtMs, {status: 'done'}, now, summary ? {summary} : {})}));
    // #691: the designer's parts, each in its own colour, made after the project is ready.
    this.#queueParts(id, first.path);
    // The file gave no name: the person's words do.
    this.#title(updated);
    // A starter that is ready keeps the kit it accepted, once per computer: Try Again and a second tap never download it.
    const starter = object.starterId ? this.#starter(object.starterId) : undefined;
    // Only a whole kit (#kit) is recorded as one: a worker's or the person's partial or wrong set is kept as files, never replayed.
    if (starter && updated.state === 'ready') {
      const files = await this.#starterDownloads(starter, receipts.map(receipt => join(dir, receipt.path)));
      const kit = this.#kit(starter, files);
      await this.#cacheStarter(starter, files.map(file => file.path), kit ? {sha256: files.filter(file => kit.files.includes(file.path)).map(file => file.sha256), ...(kit.republished ? {republished: true} : {})} : undefined);
    }
    await this.#emit({id: randomUUID(), type: ask ? 'pass.ask' : 'pass.ready', projectId: id, ...(ask ? {data: {askId: ask.id}, detail: {question: ask.question}} : {})});
    return this.#emitChanged(updated);
  }

  /**
   * A `choice` Ask, answered (PR 7): the picked option ids are kept on the Ask, and the next pass goes on with them
   * (for a published model: the plate, the parts or the colours the person picked).
   */
  answerAsk(id: string, askId: string, choices: string[], text?: string): Promise<StmObject> {
    return this.#gate(id, async () => {
      const object = await this.get(id);
      // A normal choice must not approve a reconstruction review either.
      if (object.reconstructionReview) throw new InvalidStateError(RECONSTRUCTION_REVIEW_UPDATE);
      const ask = object.ask;
      if (!ask || ask.id !== askId || ask.status !== 'open' || ask.type !== 'choice') throw new InvalidStateError('That question has been answered or replaced. Look again.');
      if (ask.answers.includes('text')) {
        const label = choices.length === 1 ? ask.options?.find(option => option.id === choices[0])?.label : undefined;
        if (text === undefined ? !label : choices.length || !text.trim() || text.length > 2000)
          throw new InvalidStateError('Pick one option or write your own answer.');
        return this.#answerCloseup(id, {text: text?.trim() ?? label, decision: {id: ask.id, ...(label ? {option: choices[0]} : {})}});
      }
      if (text !== undefined) throw new InvalidStateError('Choose one of the listed options.');
      const known = new Set((ask.options ?? []).map(option => option.id));
      if (!choices.length || choices.some(choice => !known.has(choice)) || (!ask.multiple && choices.length > 1)) throw new InvalidStateError('Pick one of the choices.');
      if (keptFile(object) && object.files?.receipts) {
        const [fileIndex, plateIndex] = choices[0]!.split(':').map(Number);
        const file = object.files.receipts[fileIndex!];
        const plate = file?.plates.find(item => item.index === plateIndex);
        if (!file || (file.format === '3mf' && !plate && !(file.platesListed === false && plateIndex === 0))) throw new InvalidStateError('Choose a plate in this model.');
        const updated = await this.#deps.store.update(id, o => selectingPlate(o, fileIndex!, plateIndex!));
        if (file.path !== object.current?.model) this.#queueSelectedParts(updated);
        await this.#emit({id: randomUUID(), type: 'pass.ready', projectId: id});
        return this.#emitChanged(updated);
      }
      const labels = choices.map(choice => ask.options!.find(option => option.id === choice)!.label);
      const answered = await this.#deps.store.update(id, o => ({...o, ask: {...o.ask!, status: 'answered' as const, choices}}));
      this.#changed(answered);
      return this.#pass(answered, {note: `${ask.question} The person chose: ${labels.join(', ')}.`, trigger: 'ask-answer'});
    });
  }

  /** The current review's preview STL, as a project-relative path for the bounded file export. */
  async reconstructionPreview(id: string, reviewId: string): Promise<string> {
    const object = await this.snapshotForMedia(id);
    if (!object.reconstructionReview || object.reconstructionReview.id !== reviewId) throw new ObjectNotFoundError();
    return reconstructionPaths(this.dir(id)).previewStlRelative(reviewId);
  }

  /**
   * The explicit reconstruction answer: which part is the object, or how big
   * it is. Bound to the open review's id and hashes; the answer is stored
   * privately and the cached rebuild resumes. Original photos are retained.
   */
  answerReconstruction(id: string, reviewId: unknown, answerValue: unknown): Promise<StmObject> {
    return this.#gate(id, async () => {
      if (typeof reviewId !== 'string' || !/^[0-9a-f-]{36}$/i.test(reviewId)) throw new InvalidAnswerError('That question has been answered or replaced. Look again.');
      const parsed = ReconstructionAnswerSchema.safeParse(answerValue);
      if (!parsed.success) throw new InvalidAnswerError('That answer is not complete. Review the model and answer again.');
      const answer: ReconstructionAnswer = parsed.data;
      const object = await this.get(id);
      const review = object.reconstructionReview;
      if (!review || review.id !== reviewId || object.state !== 'needs-closeup')
        throw new InvalidAnswerError('That question has been answered or replaced. Look again.');
      if (answer.type !== review.kind)
        throw new InvalidAnswerError(review.kind === 'region'
          ? 'First choose which part of the model is the object.'
          : 'First say how big the object is.');
      const dir = this.dir(id);
      if (answer.type === 'region') {
        if (answer.previewMeshSha256 !== review.previewMeshSha256)
          throw new InvalidAnswerError('That answer was for an older preview. Look again and answer the current one.');
        const selection = answer.selection;
        if (selection.type === 'component' && review.components && selection.index >= review.components.length)
          throw new InvalidAnswerError('That piece is not in the current preview. Look again.');
        if (selection.type === 'crop') {
          const {min, max} = selection;
          const inverted = min.some((v, i) => !(v < max[i]!));
          const misses = min.some((v, i) => max[i]! < review.boundsMin[i]! || v > review.boundsMax[i]!);
          if (inverted || misses) throw new InvalidAnswerError('That selection does not cover any of the model. Try again.');
        }
        await writeObjectRegion(dir, {version: 1, kind: 'capture-object-region',
          previewMeshSha256: answer.previewMeshSha256, selection});
      } else {
        if (answer.meshSha256 !== review.meshSha256)
          throw new InvalidAnswerError('That measurement was for an older model. Look again and measure the current one.');
        await writeMeasurement(dir, {version: 1, kind: 'capture-measurement',
          meshSha256: answer.meshSha256, axis: answer.axis, extentMm: answer.extentMm});
      }
      await rm(reconstructionPaths(dir).previewStl(review.id), {force: true});
      const answered = await this.#deps.store.update(id, o => ({...o, reconstructionReview: undefined,
        ...(o.ask ? {ask: {...o.ask, status: 'answered' as const}} : {}), question: undefined}));
      this.#changed(answered);
      return this.#pass(answered, {trigger: 'ask-answer'});
    });
  }

  /** The file Ask, answered: the person shared the designer's file (phone upload or a path on this Mac). */
  addModelFile(id: string, name: string, bytes: Buffer): Promise<StmObject> { return this.#gate(id, () => this.#addModelFile(id, name, bytes)); }
  #addModelFile(id: string, name: string, bytes: Buffer): Promise<StmObject> {
    return (async () => {
      const object = await this.get(id);
      if (object.state === 'touching-up' || object.state === 'printing') throw new InvalidStateError('Wait until the current step finishes.');
      if (object.print?.uncertain) throw new InvalidStateError('Check the current print on your printer before adding files.');
      if (object.kind !== 'published') throw new InvalidStateError('Start a project with the model’s link before sharing its file.');
      // A starter is the designer's print profile: its raw model (an STL, or the zip of them) has lost the plates.
      const starter = object.starterId ? this.#starter(object.starterId) : undefined;
      if (starter && !/\.3mf$/i.test(name)) throw new InvalidStateError(starterRawModel(starter));
      if (!/\.(3mf|stl)$/i.test(name)) throw new InvalidStateError('Share the model as a 3MF or STL file.');
      if (/\.3mf$/i.test(name) ? !(bytes[0] === 0x50 && bytes[1] === 0x4b) : bytes.length < 84) throw new InvalidStateError("That file isn't a 3MF or STL model.");
      const folder = join(this.dir(id), 'incoming');
      await mkdir(folder, {recursive: true});
      const incoming = await mkdtemp(join(folder, 'model-'));
      const path = join(incoming, basename(name));
      await writeFile(path, bytes, {mode: 0o600});
      const credit = object.credit ?? (() => { const link = publishedLink(object.instructions); return link ? {url: link.url, site: link.site} : undefined; })();
      try { return await this.#keepPublished(id, [path], credit ? {credit} : {}); } finally { await rm(incoming, {recursive: true, force: true}); }
    })();
  }

  /**
   * Rebuilds a capture on this Mac, showing progress in words, and records it as the object's scan. An Object
   * Capture rebuild is written beside the phone's preview and replaces it only when it has finished; if Apple's
   * rebuild fails, the preview stays the scan and the result says so (`failed`). A cancelled rebuild is not a failure.
   */
  async #build(id: string, dir: string, signal: AbortSignal, objectCapture = false): Promise<Rebuilt> {
    const reconstruct = this.#deps.reconstruct ?? defaultReconstructRunner();
    const store = this.#deps.store;
    let shownAt = 0, pending: string | undefined, writing = Promise.resolve();
    const show = (words: string) => {
      pending = words;
      if (Date.now() - shownAt < 1000) return;   // at most one update a second
      shownAt = Date.now();
      writing = writing.then(async () => { this.#changed(await store.update(id, o => ({...o, progress: pending}))); }).catch(() => undefined);
    };
    await mkdir(join(dir, 'scan'), {recursive: true});
    // Qualification is keyed on the capture's own declaration, never on
    // whether camera metadata happens to be present.
    const before = await store.get(id);
    const scaleQualificationRequired = !!before.captureCompletion?.scaleQualificationRequired;
    const final = join(dir, 'scan', 'scan.usdz');
    const output = objectCapture ? join(dir, 'scan', `rebuilding-${randomUUID()}.usdz`) : final;
    let outcome: Awaited<ReturnType<Reconstruct>>;
    try {
      try {
        outcome = await reconstruct({photosDir: join(dir, 'capture'), output,
          masksDir: join(dir, 'capture-masks'), ...await reconstructionInputs(dir), ...(objectCapture ? {objectCapture: true} : {}),
          ...(scaleQualificationRequired ? {scaleQualificationRequired: true} : {}), signal, onProgress: show});
      } catch (error) {
        await writing;
        // Photos alone (a stopped scan sent as it was): there is no preview to keep, so when Apple simply couldn't build
        // from them and they were few, say that plainly. A specific reason (macOS 27, a missing builder) is kept.
        const sent = before.capture?.length ?? 0, message = error instanceof Error ? error.message : String(error);
        if (objectCapture && !signal.aborted && !before.scan && sent < ENOUGH_PHOTOS && message === RECONSTRUCTION_FAILED) throw new Error(tooFewPhotos(sent));
        if (!objectCapture || signal.aborted || !before.scan) throw error;
        const reason = this.#publicText(error instanceof Error ? error.message : String(error));
        console.error(`rebuild failed: project ${id} keeps the phone's preview: ${reason.replace(/\s+/g, ' ').slice(0, 300)}`);
        this.#changed(await store.update(id, o => ({...o, progress: undefined})));
        return {scan: before.scan, failed: reason};
      }
      await writing;
      if (outcome?.status === 'needs-review') {
        // Not a failure and not a scan: the pass ends as an Ask (see #finishReconstructionReview).
        const reviewId = randomUUID();
        await saveReviewPreview(dir, reviewId, outcome.review.previewStl);
        throw new ReconstructionReviewNeeded(outcome.review, reviewId);
      }
      if (objectCapture) {
        // The phone's preview is kept beside the rebuild, never thrown away.
        if (before.scan === 'scan.usdz' && await stat(final).then(() => true, () => false)) await rename(final, join(dir, 'scan', 'phone-preview.usdz'));
        await rename(output, final);
      }
    } finally {
      // A rebuild that failed, was cancelled or stopped for review leaves no half-written model behind.
      if (objectCapture) await rm(output, {force: true}).catch(() => undefined);
    }
    this.#changed(await store.update(id, o => ({...o, scan: 'scan.usdz', progress: undefined, reconstructionReview: undefined,
      ...(objectCapture ? {scanSource: 'mac' as const} : {})})));
    return {scan: 'scan.usdz', photos: before.capture?.length ?? 0, ...(outcome?.status === 'done' && outcome.inputs ? {inputs: outcome.inputs} : {})};
  }

  /**
   * A touch-up runs only when the person asked for one, by sending a request with the scan or asking for changes
   * later. A copy's scan sent on its own becomes the project's model as it is and waits for them; a designer's 3MF
   * sent on its own never gets here (`#keepDesignerFile`). Where this computer can't make that model's STL (no
   * `scanToStl`), the touch-up runs as before.
   */
  #touchupAsked(object: StmObject, note: string | undefined, kind: PassKind): boolean {
    if (kind !== 'copy' || note !== undefined || object.instructions?.trim()) return true;
    const scan = object.scan ?? ((object.capture?.length ?? 0) > 0 ? 'scan.usdz' : undefined);
    return !scan || !/\.(usdz|stl)$/i.test(scan);
  }

  /** This computer can make the kept scan's STL: an STL as it came, or anything with `scanToStl` (a Mac). A capture is rebuilt into a USDZ first. */
  #canKeepScan(object: StmObject): boolean {
    if (this.#deps.scanToStl) return true;
    const rebuilt = (object.capture?.length ?? 0) > 0 && (!object.scan || object.scanSource === 'phone-preview');
    return !rebuilt && /\.stl$/i.test(object.scan ?? '');
  }

  /** The scan kept as it is: its STL (millimetres) becomes the project's model, with a summary of where it came from. */
  async #scanAsModel(object: StmObject, scanName: string, startedAtMs: number, signal: AbortSignal, rebuilt?: Rebuilt): Promise<TouchupResult & {passDir: string}> {
    const dir = this.dir(object.id);
    const passDir = join(dir, 'passes', 'scan', new Date(startedAtMs).toISOString().replace(/[:.]/g, '-'));
    await mkdir(join(passDir, 'out'), {recursive: true});
    const model = join(passDir, 'out', 'model.stl'), scan = join(dir, 'scan', scanName);
    // Its picture is every layout's project picture until a touch-up draws its own (the photos are capture frames).
    const render = join(passDir, 'out', 'overview.png');
    // An Object Capture scan stood on something (a table, a plate, any platform); what Apple's masking kept of it goes.
    const removeSupport = object.captureCompletion?.source === 'object-capture';
    let supportRemoved = false;
    if (scanName.toLowerCase().endsWith('.stl')) await copyFile(scan, model);
    else supportRemoved = !!(await this.#deps.scanToStl!(scan, model, {render, signal, ...(removeSupport ? {removeSupport} : {})}))?.supportRemoved;
    const drawn = await stat(render).then(info => info.isFile() && info.size > 0, () => false);
    return {status: 'done', model, renders: drawn ? [render] : [], checkpoints: [], summary: scanSummary(rebuilt, object.scanSource, supportRemoved),
      stats: {seconds: Math.round((Date.now() - startedAtMs) / 1000), toolCalls: 0}, passDir};
  }

  /** A rebuild stopped for the person: needs-closeup with an Ask and the public review, never failed. */
  async #finishReconstructionReview(id: string, startedAtMs: number, needed: ReconstructionReviewNeeded): Promise<StmObject> {
    if (this.#deleting.has(id)) return await this.#deps.store.get(id).catch(() => ({id} as StmObject));
    if (!this.#closed && this.#cancelledPasses.has(id)) return this.#finishCancelled(id, startedAtMs);
    const store = this.#deps.store, now = Date.now();
    const review = publicReview(needed.reviewId, needed.review);
    const question = needed.review.kind === 'region'
      ? 'Which part of this model is the object you scanned? Check the preview, then confirm it or choose the right part.'
      : 'How big is the object? Measure one side of it and enter the size in millimetres.';
    // Named for what it asks; it is still answered through the reconstruction review's own route.
    const ask: NonNullable<StmObject['ask']> = {id: randomUUID(), question, type: 'choice', kind: needed.review.kind === 'region' ? 'region' : 'scale',
      answers: ['choice'], status: 'open', askedAtMs: now};
    const updated = await store.update(id, o => ({...o, state: 'needs-closeup', progress: undefined,
      failure: undefined, ask, reconstructionReview: review,
      question: {closeup: needed.review.kind === 'region' ? 'which part is the object' : 'how big the object is'},
      passes: withPassEnded(o.passes, startedAtMs, {status: 'needs_closeup'}, now,
        pass => ({question, activity: this.#activity(pass.activity, [{atMs: now, kind: 'message', text: question}])}))}));
    await this.#emit({id: randomUUID(), type: 'pass.ask', projectId: id, data: {askId: ask.id}, detail: {question}});
    return this.#emitChanged(updated);
  }

  /** A running pass's time left, recomputed at every read so it counts down (and never shows an expired estimate). */
  async #freshEstimate(object: StmObject): Promise<StmObject> {
    const pass = object.passes.at(-1);
    if (!pass?.stages?.length || pass.endedAtMs !== undefined) return object;
    const kind: PassKind = passKind(object);
    const typical = {...await this.#typical(kind, pass.engine ?? 'code')};
    const history = await this.#deps.passTimings?.samples?.(kind, pass.engine ?? 'code').catch(() => undefined);
    for (const stage of pass.stages) typical[stage.id] = stage.typicalSec;
    const plan = passPlan(pass.stages.some(stage => stage.id === 'building'),
      pass.stages.some(stage => stage.id === 'preparing' || stage.id === 'working') || this.#touchupAsked(object, pass.note, kind));
    const estimate = passEstimate(pass.stages, plan, typical, Date.now(), history);
    return {...object, passes: [...object.passes.slice(0, -1), {...pass, estimate}]};
  }

  async #typical(kind: PassKind, engine: SavedEngine) {
    return this.#deps.passTimings ? this.#deps.passTimings.typical(kind, engine).catch(() => STAGE_DEFAULTS(kind)) : STAGE_DEFAULTS(kind);
  }

  readonly #background = new WorkerLifetime();
  readonly #titling = new Set<string>();
  #backfills: Promise<unknown> = Promise.resolve();
  /**
   * A quick title for a request, if the project has none yet: at its first pass, when a model file arrives without
   * a name of its own, or (backfill) when an older project is listed. Tried once per project per run; backfills run one at a time. Never holds anything up.
   */
  #title(object: StmObject, options: {backfill?: boolean} = {}): void {
    // A model file's project is named by its source (the file's own title or its page's). Only once the file is
    // here and brought no name is it named from the person's words like any other project; before that, a generated
    // title would take the place the source's real name is about to fill.
    const titleFor = this.#deps.titleFor;
    if (this.#closed || object.title || !titleFor || this.#titling.has(object.id)) return;
    if (passKind(object) === 'published' && !object.current) return;
    // The title comes from the person's words, never from the brief below them.
    const request = fitRequest(object).typed;
    if (!request) return;
    this.#titling.add(object.id);
    const generate = () => this.#background.run(async signal => {
      const title = await titleFor(request, signal);
      if (signal.aborted) return;
      const clean = title?.replace(/[\u0000-\u001f\u007f"]/g, '').replace(/[.!]+$/, '').trim().slice(0, 40);
      if (clean) this.#changed(await this.#deps.store.update(object.id, o => o.title ? o : {...o, title: clean}));
    });
    if (!options.backfill) { void generate().catch(() => undefined); return; }
    this.#backfills = this.#backfills.then(async () => {
      if (this.#closed) return;
      const latest = await this.#deps.store.get(object.id);
      if (!latest.title && fitRequest(latest).typed === request) await generate();
    }).catch(() => undefined);
  }

  /** Marks a cancelled pass ended and returns the project cleanly to idle without overwriting its current model. */
  async #finishCancelled(id: string, startedAtMs?: number, opts?: {locateBefore?: StmObject['state']}): Promise<StmObject> {
    const now = Date.now();
    const updated = await this.#deps.store.update(id, o => {
      const target = startedAtMs ?? [...o.passes].reverse().find(pass => pass.endedAtMs === undefined)?.startedAtMs;
      const passes = target === undefined ? o.passes : withPassEnded(o.passes, target, {status: 'cancelled', resumable: false}, now,
        pass => ({activity: this.#activity(pass.activity, [{atMs: now, kind: 'message', text: 'Cancelled'}])}));
      if (opts?.locateBefore !== undefined && target !== undefined) {
        return {...restoreLocateFrom(o, target, opts.locateBefore), progress: undefined, passes};
      }
      const idle: StmObject['state'] = o.ask?.status === 'open' ? 'needs-closeup'
        : o.current ? (o.outcome === 'works' ? 'confirmed' : 'ready') : 'new';
      return {...o, state: idle, progress: undefined, failure: undefined, failedPass: undefined, passes};
    });
    await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: ['state', 'passes']}});
    return this.#emitChanged(updated);
  }

  async #finish(id: string, startedAtMs: number, result: TouchupResult & {designPrinterKey?: string; passDir: string; engine?: DesignEngine; note?: string}, kind: PassKind = 'copy',
    retryCarry?: {resume?: {sessionId: string; passDir: string; sessionCwd?: string; engine?: SavedEngine}; checkpoint?: {passDir: string; engine?: SavedEngine; note?: string; trigger?: ObjectPass['trigger']}}): Promise<StmObject> {
    if (this.#deleting.has(id)) return await this.#deps.store.get(id).catch(() => ({id} as StmObject));
    if (!this.#closed && this.#cancelledPasses.has(id)) return this.#finishCancelled(id, startedAtMs);
    const store = this.#deps.store, dir = store.dir(id);
    const interrupted = this.#closed && result.reason === 'cancelled';
    if (interrupted) {
      const live = (await store.get(id)).passes.find(p => p.startedAtMs === startedAtMs);
      result = {...result, reason: 'Interrupted when your computer stopped Counterpart.', resumable: live?.resumable === true && !!live.sessionId};
    }
    result = {...result,
      summary: result.summary === undefined ? undefined : this.#publicText(result.summary),
      reason: result.reason === undefined ? undefined : this.#publicText(result.reason),
      closeup: result.closeup === undefined ? undefined : this.#publicText(result.closeup)};
    let current: StmObject['current'] | undefined, seats: Seat[] | undefined, seatNote: string | undefined;
    const sameShape = result.status === 'unchanged';
    let assembly: NonNullable<StmObject['current']>['assembly'];
    // The design this pass started from, and the SHA-256 of its file. The very same bytes can still be another design.
    let page: PageDesign | undefined, pageSha256: string | undefined, made: string | undefined, reexportSha256: string | undefined;
    // #788: this pass's result was a draft (the code engine's last valid run, with no run it let the worker make final).
    const passDraft: NonNullable<StmObject['current']>['draft'] = result.model && result.draft
      ? (result.draft.reasons?.length ? {reasons: result.draft.reasons} : {}) : undefined;
    let backup: string | undefined;
    const backedUp: string[] = [];
    const promotedEntries: string[] = [];
    let promoted = false;
    let published = false;
    const createdVersions = new Set<string>();
    const rollbackPromotion = async () => {
      if (!promoted || published) return;
      const currentDir = join(dir, 'current');
      for (const entry of promotedEntries) {
        await rm(join(currentDir, entry), {recursive: true, force: true}).catch(() => undefined);
      }
      if (backup) {
        await mkdir(currentDir, {recursive: true}).catch(() => undefined);
        for (const entry of backedUp) {
          await rename(join(backup, entry), join(currentDir, entry)).catch(() => undefined);
        }
        await rm(backup, {recursive: true, force: true}).catch(() => undefined);
      }
      for (const vid of createdVersions) {
        await rm(join(dir, 'versions', vid), {recursive: true, force: true}).catch(() => undefined);
      }
    };
    let updated: StmObject;
    let state: StmObject['state'];
    let ask: StmObject['ask'];
    let changed = false;
    try {
    if (result.model) {
      // Read once, and checked before anything of the project's is touched: what is kept below is these bytes. A file that
      // is no longer the one whose plates were verified fails the pass, never a design that quietly prints its first plate.
      const partsBytes = result.parts ? await readModelFile(result.parts) : undefined;
      const partsSha256 = partsBytes ? createHash('sha256').update(partsBytes).digest('hex') : undefined;
      if (result.plateFile && result.plateFile.sha256 !== partsSha256)
        throw new InvalidFileError('This design’s file changed while Counterpart was saving it, so nothing from this pass was kept. Ask for it again.');
      // What is on the page now, read before it is replaced: a designer's kept file (original/) as much as a pass's own.
      const before = await store.get(id);
      const pageBytes = before.current && await readModelFile(join(dir, before.current.model)).catch(() => undefined);
      pageSha256 = pageBytes && createHash('sha256').update(pageBytes).digest('hex');
      page = await this.#pageDesign(before);
      const currentDir = join(dir, 'current'), rendersDir = join(currentDir, 'renders'), threeMF = join(currentDir, 'model.3mf');
      const engine = result.engine ?? 'code';
      // What this pass is compared with: the design it started from, as it was kept, or as it is when it wasn't yet.
      const from = page?.version ?? (page && before.current && pageSha256 ? {result: before.current, modelSha256: pageSha256} : undefined);
      // The file this project already had, written again: what was known and declared of it still holds.
      const sameFile = !!partsSha256 && pageSha256 === partsSha256, sameSealed = !!partsSha256 && from?.modelSha256 === partsSha256;
      // A pass that wrote the same file again and didn't say its plates, or its colours, leaves the ones already known.
      const known = sameFile ? before.current : sameSealed ? from.result : undefined;
      // A designer's file has its plates on its receipt. One first plate is no choice, as a design's own isn't.
      const listed = sameFile ? before.files?.receipts?.find(file => file.path === before.current!.model && file.sha256 === partsSha256)?.plates : undefined;
      const plateFile = result.plateFile ?? known?.plateFile ?? (listed && (listed.length > 1 || listed[0]?.index)
        ? {sha256: partsSha256!, plates: listed.map(({index, name, objects, sliced}) => ({index, name, objects, sliced}))} : undefined);
      // A plate made from separate projects keeps its own groups: a pass never declares those again.
      const arranged = !!result.parts && !!before.current?.arrangedPlate;
      let filaments = arranged ? before.current!.filaments : result.partColours?.length ? result.partColours : known?.filaments;
      // The colours aren't in the file, so the same bytes declared in others are another design (and so is a new purpose,
      // material or load, or another verdict of the engine). A part only called something else is not: it keeps its name.
      const sealedFilaments = sameSealed ? from.result.filaments : undefined;
      const recoloured = sameSealed && !!filaments?.length && !await this.#sameColours(before, sameFile ? partsBytes : undefined, sealedFilaments, filaments);
      if (!recoloured && sealedFilaments) filaments = sealedFilaments;
      const [sealedAs, madeAs] = await Promise.all([this.#standing(id, from?.result.design), codeStanding(result.design)]);
      const declaredAnew = redeclared(sealedAs, madeAs), judgedAnew = rejudged(sealedAs, madeAs);
      // Stage every replacement file (including design source and input manifest) before touching current/,
      // then move previous current/ entries into a sibling backup so any failure before store publication rolls back cleanly.
      const staging = join(dir, `.current-staging-${startedAtMs}-${randomUUID()}`);
      const renders: string[] = [];
      let sizeMm: [number, number, number] | undefined;
      let design: NonNullable<StmObject['current']>['design'];
      let designChecks: NonNullable<StmObject['current']>['designChecks'];
      try {
        await mkdir(join(staging, 'renders'), {recursive: true});
        const stagedModel = join(staging, 'model.stl');
        await copyFile(result.model, stagedModel);
        if (passKind(before) === 'fit' && before.scan) {
          const prior = before.current?.assembly;
          // The staged STL can itself restore a missing use.stl in the model
          // frame. Include a new source receipt only if its model is identical.
          const sameModel = prior && pageSha256 && prior.modelSha256 === pageSha256 &&
            (partsSha256 ?? await fileSha256(stagedModel)) === pageSha256;
          const sameInstallation = sameModel && before.current?.installation?.source===pageSha256 &&
            !!before.current?.installation?.poses;
          // An older engine may return the same printable bytes without
          // any installed geometry. A non-final pass cannot erase the
          // confirmed view or move it using seats from the bed frame.
          const retained = sameModel && passDraft && !madeAs.refused && !declaredAnew && !recoloured;
          const pose = result.assembly ?? (prior && ((sameModel && prior.frame==='model') ||
            retained || sameInstallation || (sameShape && !result.design && !before.current?.installation))
            ? {...prior, mesh:sameModel && prior.sha256 === pageSha256 ? stagedModel : join(dir,prior.mesh)} : undefined);
          if (pose) {
            const bytes = await readModelFile(pose.mesh).catch(() => undefined);
            if (bytes && createHash('sha256').update(bytes).digest('hex') === pose.sha256) {
              await writeFile(join(staging, 'use.stl'), bytes);
              const same = (sameModel || sameShape) && prior?.sha256===pose.sha256 ? prior : undefined;
              assembly = {mesh:'current/use.stl',sha256:pose.sha256,frame:same?.frame??'use',
                ...(same?.layoutChecked?{layoutChecked:true}:{}),
                ...(same?.groups?{groups:same.groups}:{}), ...(same?.subjects?{subjects:same.subjects}:{}),
                ...(same?.capture?{capture:same.capture}:{}), ...(same?.scanScale && !result.seats ? {scanScale:same.scanScale}:{})};
            } else seatNote = 'The assembled view changed while saving. Locate the scan again.';
          }
        }
        for (const render of result.renders) {
          await copyFile(render, join(staging, 'renders', basename(render)));
          renders.push(join('current', 'renders', basename(render)));
        }
        let passHandoff: PrinterHandoffConfig | undefined;
        try { passHandoff = this.#handoff(before); } catch { /* no printer configured */ }
        sizeMm = await this.#deps.stlInfo(stagedModel, passHandoff).catch(() => undefined);
        const stagedThreeMF = partsBytes ? join(staging, 'model.3mf') : undefined;
        if (partsBytes && stagedThreeMF) await writeFile(stagedThreeMF, partsBytes);
        let stagedFusionF3d = false, stagedFusionParams = false;
        if (engine === 'fusion' && result.design && !isCodeDesign(result.design)) {
          await copyFile(result.design.f3d, join(staging, 'design.f3d'));
          stagedFusionF3d = true;
          if (result.design.parameters) {
            stagedFusionParams = await copyFile(result.design.parameters, join(staging, 'parameters.json')).then(() => true, () => false);
          }
        }
        let stagedCode: CodeDesign | undefined;
        if (engine === 'code' && isCodeDesign(result.design)) {
          // The script and its parameters are the project's design source, as design.f3d is for Fusion.
          stagedCode = await copyDesign(result.design, join(staging, 'design'), join(currentDir, 'design'));
        }
        await mkdir(currentDir, {recursive: true});
        backup = join(dir, `.current-backup-${startedAtMs}-${randomUUID()}`);
        await mkdir(backup, {recursive: true});
        promoted = true;
        for (const entry of CURRENT_ENTRIES) {
          const existingPath = join(currentDir, entry);
          if (await lstat(existingPath).then(() => true, () => false)) {
            await rename(existingPath, join(backup, entry));
            backedUp.push(entry);
          }
        }
        await rename(join(staging, 'renders'), rendersDir);
        promotedEntries.push('renders');
        await rename(stagedModel, join(currentDir, 'model.stl'));
        promotedEntries.push('model.stl');
        if (assembly) {
          await rename(join(staging,'use.stl'), join(currentDir,'use.stl'));
          promotedEntries.push('use.stl');
        }
        if (stagedThreeMF) {
          await rename(stagedThreeMF, threeMF);
          promotedEntries.push('model.3mf');
        }
        if (stagedFusionF3d) {
          await rename(join(staging, 'design.f3d'), join(currentDir, 'design.f3d'));
          promotedEntries.push('design.f3d');
          if (stagedFusionParams) {
            await rename(join(staging, 'parameters.json'), join(currentDir, 'parameters.json'));
            promotedEntries.push('parameters.json');
          }
          design = {f3d: join('current', 'design.f3d'), ...(stagedFusionParams ? {parameters: join('current', 'parameters.json')} : {})};
        }
        if (stagedCode) {
          await rename(join(staging, 'design'), join(currentDir, 'design'));
          promotedEntries.push('design');
          design = relativeDesign(dir, stagedCode);
          designChecks = await readDesignChecks(stagedCode, join(currentDir, 'model.stl'), partsSha256);
        }
      } finally {
        await rm(staging, {recursive: true, force: true});
      }
      // A colour change alone does not move the scanned object inside the part.
      const checksChanged = !!from && from.result.designChecks?.id !== designChecks?.id;
      const edited = checksChanged || recoloured || declaredAnew || (sameShape && await colourFileChanged(from, result.parts ? threeMF : undefined));
      // #788: the MCP's reasons, as given (made safe to show by the runner). A pass that made another design is a draft
      // when its run is. One that left the mesh alone: a final run clears a draft (#790 (c)), a draft stays one, with this
      // pass's reasons when it brought any, and a finished design becomes one only when something else was declared, or the
      // engine now refuses it. A run that just wasn't marked final leaves it finished (the pass keeps the reasons, below).
      // A designer copy can start from a 3MF with no STL comparison, so a completed pass may still be identical.
      const unchangedFile = sameShape || (result.status === 'done' && sameSealed && sameFile);
      const madeSha256 = partsSha256 ?? await fileSha256(join(currentDir, 'model.stl'));
      let modelPlacement: NonNullable<StmObject['current']>['placement'];
      if (passKind(before) === 'fit' && before.scan) {
        const previous = before.current;
        const prior = assembly ? previous?.assembly?.seats : previous?.seats;
        const samePose = assembly ? previous?.assembly?.sha256 === assembly.sha256 &&
          (previous.assembly.frame ?? 'use') === (assembly.frame ?? 'use') &&
          previous.assembly.modelSha256 === madeSha256 : !previous?.assembly;
        // A plain model returned as changed needs fresh seats. A matching
        // assembly also proves the use frame for a re-exported 3MF.
        const reusable = samePose && (sameShape || (!!assembly && pageSha256 === madeSha256));
        // A worker without the installed mesh cannot place a scan in that
        // frame. Reuse only a placement for this exact part and capture.
        const supplied = assembly && installedPose(assembly) && !result.assembly ? undefined : result.seats;
        const partPath = join(dir, assembly?.mesh ?? 'current/model.stl');
        seats = carriedSeats(prior, seatNote ? undefined : supplied, reusable);
        let carried = !supplied?.length || !!seatNote;
        const problem = seats?.length ? (!carried ? referenceProblem(before,seats) : undefined) ??
          await this.#seatsProblem(before, seats, partPath) : undefined;
        if (problem) {
          seatNote = problem;
          seats = !carried && reusable && prior?.length && !await this.#seatsProblem(before, prior, partPath)
            ? prior : undefined;
          carried = true;
        }
        if (!assembly && !result.parts && seats?.length) {
          const scanSha256=await fileSha256(join(dir,'scan',before.scan)).catch(()=>undefined);
          const previous=before.current?.placement;
          if (!carried && scanSha256) {
            // An explicit placement can describe several bodies already in
            // their use locations. Connectivity alone cannot overrule it.
            modelPlacement={frame:'model',meshSha256:madeSha256,modelSha256:madeSha256,scanSha256,seats};
          } else if (previous) {
            if(previous.frame==='model' && previous.modelSha256===madeSha256 && previous.meshSha256===madeSha256 &&
              previous.scanSha256===scanSha256) modelPlacement=previous;
            else seats=undefined;
          }
        }
        if (assembly && seats?.length) {
          const scanSha256=await fileSha256(join(dir,'scan',before.scan)).catch(()=>undefined);
          if(carried && before.current?.assembly?.scanSha256 && before.current.assembly.scanSha256!==scanSha256)
            seats=undefined;
          assembly = {...assembly,seats,modelSha256:madeSha256,scanSha256,
            ...(carried && seats && previous?.assembly?.scanScale ? {scanScale:previous.assembly.scanScale}:{})};
          seats = undefined;
        }
      }
      // Decide version identity only after rejecting unusable placements.
      // Restoring a legacy preview is allowed. Replacing an existing view
      // cannot inherit a finished verdict from identical printable bytes.
      const previousView = viewIdentity(before.current ?? from?.result);
      const poseChanged = previousView !== viewIdentity({assembly,seats});
      const replacedPose = poseChanged && previousView !== undefined;
      const draft = !unchangedFile ? (result.status === 'done' || madeAs.refused ? passDraft : undefined)
        : result.finalRun ? undefined
        : passDraft && (before.current?.draft || edited || replacedPose || madeAs.refused) ? passDraft : before.current?.draft;
      const process = adoptProcess(result, madeSha256,
        sameShape && pageSha256 === madeSha256 ? before.current : undefined,
        !before.specimen && before.kind !== 'published' && engine === 'code');
      const processChanged = !!from && designProcessIdentity(from.result) !== designProcessIdentity(process);
      const distinct = !!from && (poseChanged || processChanged || checksChanged || recoloured || declaredAnew || (judgedAnew && (!!draft || !!result.finalRun)) || !!draft !== !!from.result.draft);
      if (sameShape && (edited || distinct)) result = {...result, status: 'done'};
      // A pass that said it changed nothing keeps the design it started from, even when its file was written again.
      const finished = result.status === 'done' || result.status === 'unchanged';
      const stays = result.status === 'unchanged' || (from?.modelSha256 === madeSha256 && !distinct && (finished || !judgedAnew));
      // #874 P2-7: the same file in the same colours keeps its parts listed (their files stay) until they're made again.
      const parts = sameFile && sameFilaments(before.current?.filaments, filaments) ? before.current?.parts : undefined;
      const summary = result.status === 'unchanged' ? result.summary ?? 'Nothing needed changing.'
        : result.status === 'capped' ? `${result.limit ? limitWords(result.limit) : result.reason ?? 'Stopped at a limit'}; this is the last saved version.${result.summary ? ' ' + result.summary : ''}`
        : result.summary;
      const material = result.material ?? (sameShape && !result.design ? before.current?.material : undefined);
      const bindShowcase = (source: NonNullable<typeof result.showcase>) => {
        const {heroRender, explodedRender, ...rest} = source;
        const hero = heroRender ? join('current', 'renders', basename(heroRender)) : undefined;
        const exploded = explodedRender ? join('current', 'renders', basename(explodedRender)) : undefined;
        return {
          ...rest,
          ...(hero && renders.includes(hero) ? {heroRender: hero} : {}),
          ...(exploded && renders.includes(exploded) ? {explodedRender: exploded} : {}),
        };
      };
      const showcase = result.showcase
        ? bindShowcase(result.showcase)
        : sameShape && !result.design && before.current?.showcase
          ? bindShowcase(before.current.showcase)
          : undefined;
      // An unchanged mesh can have different assumptions, evidence, or inputs. Keep the previous result intact.
      current = {model: join('current', result.parts ? 'model.3mf' : 'model.stl'), renders, ...(designChecks ? {designChecks} : {}), ...(sizeMm ? {sizeMm} : {}), ...(summary ? {summary} : {}),
        ...(arranged ? {arrangedPlate: true as const, filaments} : result.parts && filaments ? {filaments} : {}),
        ...(material ? {material} : {}),
        ...(showcase ? {showcase} : {}),
        ...(plateFile ? {plateFile} : {}), ...(parts ? {parts} : {}),
        ...(result.changes?.length ? {changes: result.changes} : {}), ...process, engine, ...(design ? {design} : {}),
        ...(before.current?.installation?.source===madeSha256 && !poseChanged &&
          (!result.assembly || assembly?.sha256===before.current.assembly?.sha256)
          ? {installation:before.current.installation}:{}),
        ...(assembly ? {assembly,...(assembly.seats?.length && assembly.scanSha256 ? {placement:{
          frame:assembly.frame??'use',meshSha256:assembly.sha256,modelSha256:madeSha256,scanSha256:assembly.scanSha256,seats:assembly.seats}}:{})}
          : seats?.length ? {seats,...(modelPlacement?{placement:modelPlacement}:{})} : {}), ...(draft ? {draft} : {})};
      // Which design that is. One this pass went back to is that design again: a finished pass only to the newest, as each
      // design it makes is a new one; one stopped at a limit, which makes none, to any it matches. Another goes by the id
      // it is kept under, now or when it first prints or has an answer.
      const kept = stays && page ? undefined : await this.#keptDesign({...before, current}, partsBytes ?? await readModelFile(join(dir, current.model)));
      const again = stays && page ? page.id : !finished || kept?.id === before.versions?.at(-1)?.id ? kept?.id : undefined;
      made = again ?? designId(id, startedAtMs, madeSha256);
      if (result.status === 'unchanged' && page?.version && page.version.modelSha256 !== madeSha256) reexportSha256 = madeSha256;
    }
    ask = result.status === 'needs_closeup' ? await this.#ask(id, result) : undefined;
    state = result.status === 'needs_closeup' ? 'needs-closeup'
      : current && (result.status === 'done' || result.status === 'unchanged') ? 'ready' : 'failed';
    // The worker's own verdict on continuing (runner.ts: only a limit or an exit without a final answer may), carried
    // by the endings that can continue; an answer or a question never does. If a session can't continue (or doesn't
    // exist), use a verified CAD checkpoint. Reading files or running diagnostics does not
    // supersede the last restorable design. Retain it until there is a newer one.
    let sessionResumable = result.resumable === true && !!result.sessionId;
    let hasCheckpoint = state === 'failed' && !sessionResumable && !!result.passDir && (!result.engine || result.engine === 'code')
      && !!(await latestCodeCheckpoint(dir, result.passDir, isValidStl).catch(() => undefined));
    let carriedSession: {sessionId: string; sessionCwd?: string; dir: string; engine?: SavedEngine} | undefined;
    let carriedCheckpoint: {dir: string; engine?: SavedEngine; note?: string; trigger?: ObjectPass['trigger']} | undefined;
    if (state === 'failed' && !sessionResumable && !hasCheckpoint && !result.model && !result.parts && retryCarry) {
      if (retryCarry.resume) {
        if (result.resumeUnavailable !== true) {
          carriedSession = {sessionId: retryCarry.resume.sessionId, ...(retryCarry.resume.sessionCwd ? {sessionCwd: retryCarry.resume.sessionCwd} : {}), dir: retryCarry.resume.passDir, ...(retryCarry.resume.engine ? {engine: retryCarry.resume.engine} : {})};
          sessionResumable = true;
        } else if (await latestCodeCheckpoint(dir, retryCarry.resume.passDir, isValidStl).catch(() => undefined)) {
          carriedCheckpoint = {dir: retryCarry.resume.passDir, ...(retryCarry.resume.engine ? {engine: retryCarry.resume.engine} : {})};
          hasCheckpoint = true;
        }
      } else if (retryCarry.checkpoint && await latestCodeCheckpoint(dir, retryCarry.checkpoint.passDir, isValidStl).catch(() => undefined)) {
        carriedCheckpoint = {dir: retryCarry.checkpoint.passDir, ...(retryCarry.checkpoint.engine ? {engine: retryCarry.checkpoint.engine} : {}), ...(retryCarry.checkpoint.note ? {note: retryCarry.checkpoint.note} : {}), ...(retryCarry.checkpoint.trigger ? {trigger: retryCarry.checkpoint.trigger} : {})};
        hasCheckpoint = true;
      }
    }
    const failure = result.status === 'capped'
      ? `${result.limit ? limitWords(result.limit) : `Stopped at the ${result.reason?.includes('time') ? 'time' : 'step'} limit`}.${stopHint(sessionResumable || hasCheckpoint)}`
      : result.reason ?? 'The touch-up stopped without a model.';
    const now = Date.now();
    const end: PassEnd = interrupted ? {status: 'interrupted', resumable: sessionResumable, ...(hasCheckpoint ? {checkpoint: true} : {}), ...(result.limit ? {limit: result.limit} : {})}
      : result.status === 'capped' || result.status === 'failed' ? {status: result.status, resumable: sessionResumable, ...(hasCheckpoint ? {checkpoint: true} : {}), ...(result.limit ? {limit: result.limit} : {})}
      : {status: result.status};
    // A changed model hasn't been shown to work yet: its first print asks "Did it fit?" again. A pass that
    // changed nothing leaves the outcome alone, and a Done project stays Done.
    const beforeSeal = await store.get(id);
    const pass = beforeSeal.passes.find(p => p.startedAtMs === startedAtMs);
    const finished = result.status === 'done' || result.status === 'unchanged';
    const version = !made || !finished ? undefined : beforeSeal.versions?.find(v => v.id === made)
      ?? await sealVersion(beforeSeal, dir, current!, {id: made, startedAtMs, endedAtMs: now, ...(pass?.note ? {note: pass.note} : {}), created: createdVersions});
    changed = !!version && !beforeSeal.versions?.some(v => v.id === version.id);
    // #788: a design sealed before (an unchanged pass, or a done pass whose model bytes match it and that declares and
    // judges it as before, which sealVersion returns as it was) stays the same design. A draft says this pass's reasons.
    const existing = version && !changed ? beforeSeal.versions?.find(v => v.id === version.id) : undefined;
    const syncedResult = existing && current && JSON.stringify(existing.result.draft) !== JSON.stringify(current.draft)
      ? (({draft: _draft, ...rest}) => current.draft ? {...rest, draft: current.draft} : rest)(existing.result) : undefined;
    // A newer MCP may identify plates in a file sealed without them. A project can return to
    // the same bytes several times. Each copy gets the verified plates and keeps its own history.
    const learned = current?.plateFile;
    const updateHistory = (o: StmObject) => {
      const versions = (o.versions ?? []).map(v => {
        const saved = v.id === existing?.id && syncedResult ? syncedResult : v.result;
        if (learned && learned.sha256 === v.modelSha256 && !saved.plateFile)
          return {...v, result: {...saved, plateFile: learned}};
        return saved === v.result ? v : {...v, result: saved};
      });
      // Kept only now, a design has the answer it was already given.
      if (version && changed) versions.push(o.outcome ? {...version, outcome: o.outcome} : version);
      return versions;
    };
    // The project's answer is about the design on the page: another one has its own, or none yet, and none on a plate that
    // hasn't printed. What printed and was said of each plate stays with the design it was of.
    const onPage = (o: StmObject): StmObject => {
      if (!current || !made) return o;
      const next: StmObject = {...o, ...(page && pageSha256 ? progressOf(o, page.id, pageSha256) : {}), current, pageDesign: {id: made, model: current.model, ...(reexportSha256 ? {reexportSha256} : {})},
        // A copy's new model is no longer the kept designer file: its plate selection (and sliced plate) went with it.
        // A design on several plates has its own: the one chosen before while its file is the same, else the first.
        ...(o.kind !== 'published' && (o.publishedSelection || current.plateFile) ? {publishedSelection: selectionAfterPass(o, current)} : {})};
      if (made === page?.id) return next;
      const {outcome: _outcome, ...rest} = {...next, ...lastPrintOf(next)}, chosen = projectPlates(rest).find(plate => plate.selected);
      const outcome = o.versions?.find(v => v.id === made)?.outcome;
      return outcome && (!chosen || chosen.completedAtMs !== undefined) ? {...rest, outcome} : rest;
    };
    updated = await store.update(id, before => { const o = onPage(before); return {...o,
      state: state === 'ready' && o.outcome === 'works' ? 'confirmed' : state, progress: undefined,
      ...(changed || syncedResult || learned ? {versions: updateHistory(o)} : {}),
      ...(!o.title && result.title ? {title: result.title} : {}),
      ...(o.kind ? {} : {kind}),
      ...(ask ? {ask} : {}),
      ...(state === 'needs-closeup' ? {question: {closeup: result.closeup ?? result.ask?.question ?? 'a part of the object'}} : {}),
      ...(state === 'failed' ? {failure, failedPass: startedAtMs} : {}),
      passes: withPassEnded(o.passes, startedAtMs, end, now, p => ({
        ...(carriedSession?.engine ? {engine: carriedSession.engine} : carriedCheckpoint?.engine ? {engine: carriedCheckpoint.engine} : result.engine ? {engine: result.engine} : {}), ...(result.note ? {engineNote: this.#publicText(result.note)} : {}),
        ...(carriedCheckpoint?.note ? {note: carriedCheckpoint.note} : {}), ...(carriedCheckpoint?.trigger ? {trigger: carriedCheckpoint.trigger} : {}),
        ...(state === 'failed' || seatNote ? {activity: this.#activity(p.activity, [...(seatNote ? [{atMs: Date.now(), kind: 'message' as const, text: seatNote}] : []),
          ...(state === 'failed' ? [{atMs: Date.now(), kind: 'message' as const, text: failure}] : [])])} : {}),
        ...(result.summary ? {summary: result.summary} : {}), ...(ask ? {question: ask.question} : {}), seconds: result.stats.seconds, toolCalls: result.stats.toolCalls,
        // #788: why this pass's result was a draft, kept also when the project's design stayed finished (unchanged).
        ...(passDraft ? {draft: passDraft} : {}),
        ...(carriedSession ? {sessionId: carriedSession.sessionId, ...(carriedSession.sessionCwd ? {sessionCwd: carriedSession.sessionCwd} : {})}
          : {...(result.sessionId ? {sessionId: result.sessionId} : {}), ...(result.sessionCwd ? {sessionCwd: result.sessionCwd} : {})}),
        checkpoints: result.checkpoints,
        ...(result.resume ? {resume: result.resume} : {}),
        ...(result.stats.costUsd !== undefined ? {costUsd: result.stats.costUsd} : {}),
        dir: carriedSession?.dir ?? carriedCheckpoint?.dir ?? result.passDir}))}; });
    published = true;
    if (backup) await rm(backup, {recursive: true, force: true}).catch(() => undefined);
    } catch (error) {
      await rollbackPromotion();
      throw error;
    }
    // #691, #874 P1-1: each part's own mesh and colour, made after the project is ready (a one-colour model clears them).
    // A pass that left the mesh alone keeps the parts it had when the printer service can't make them again.
    const partsJob = result.model && updated.current
      ? this.#queueParts(id, updated.current.model, result.parts ? updated.current.filaments : undefined, sameShape && !!updated.current.parts)
      : undefined;
    const saving = updated.passes.find(p => p.startedAtMs === startedAtMs)?.stages?.find(item => item.id === 'saving');
    if (saving?.endedAtMs !== undefined) void this.#deps.passTimings?.record(kind, result.engine ?? 'code', 'saving', (saving.endedAtMs - saving.startedAtMs) / 1000).catch(() => undefined);
    const size = sizeText(updated.current?.sizeMm);
    const printedBefore = changed && (updated.versions ?? []).slice(0, -1).some(v => v.printedAtMs !== undefined || updated.prints?.some(p => p.versionId === v.id && printedOut(p)));
    const draft = !!updated.current?.draft;
    if (state === 'ready') {
      await this.#emit({id: randomUUID(), type: 'pass.ready', projectId: id, ...(size || printedBefore || draft ? {detail: {...(size ? {size} : {}), ...(printedBefore ? {printedBefore} : {}), ...(draft ? {draft} : {})}} : {})});
      if (updated.current) this.#warmReadyEstimate(id, updated, {waitFor: partsJob});
    }
    else if (state === 'needs-closeup') await this.#emit({id: randomUUID(), type: 'pass.ask', projectId: id, ...(ask ? {data: {askId: ask.id}} : {}),
      detail: {question: ask?.question ?? `Can you take a close-up of ${result.closeup ?? 'a part of the object'}?`}});
    else await this.#emit({id: randomUUID(), type: 'pass.failed', projectId: id, detail: {reason: updated.failure ?? 'The touch-up stopped without a model.'}});
    return this.#emitChanged(updated);
  }

  /** The structured Ask: one question, the picture it is about (copied into asks/), and the answers allowed. */
  async #ask(id: string, result: TouchupResult & {passDir: string}): Promise<NonNullable<StmObject['ask']>> {
    const askId = randomUUID();
    const question = result.ask?.question ?? `Can you take a close-up of ${result.closeup ?? 'a part of the object'}?`;
    let photo: string | undefined;
    const name = result.ask?.photo;
    if (name && /\.(png|jpe?g)$/i.test(name)) {
      // Always asks/<id>.jpg (docs/protocols/objects-api.md): a PNG render is converted on the Mac.
      const target = join('asks', `${askId}.jpg`);
      for (const folder of ['photos', 'out']) {
        const source = join(result.passDir, folder, name);
        if (await mkdir(join(this.dir(id), 'asks'), {recursive: true}).then(() => askPicture(source, join(this.dir(id), target))).then(() => true, () => false)) { photo = target; break; }
      }
    }
    // Sizes to confirm or correct are their own kind: number fields, with words and a caliper photo beside them.
    // `type` is left absent, so a client from before kinds shows the question and takes the answer in words.
    // Checked against the contract here too: sizes that aren't whole never reach a client, and the question stands as words.
    const listed = AskSchema.shape.sizes.safeParse(result.ask?.sizes?.map((size, index) => ({id: `size-${index + 1}`, label: size.label, mm: size.mm, from: size.from,
      ...(size.product ? {product: size.product} : {}), ...(size.reference ? {reference: size.reference} : {})})));
    // A published number is kept only with the product it is for and where the maker published it (#622).
    const sizes = listed.success && listed.data?.every(size => size.from !== 'published' || (size.product && size.reference)) ? listed.data : undefined;
    const base = {id: askId, question: question.slice(0, 300), ...(photo ? {photo} : {}), ...(photo && result.ask?.region ? {region: result.ask.region} : {}),
      status: 'open' as const, askedAtMs: Date.now()};
    // A design decision resumes through the same transaction as a written answer, preserving the correction,
    // the question and the previous model. Never interpret an option as a file/plate index.
    if (!sizes?.length && result.ask?.options?.length) return AskSchema.parse({...base, kind: 'choice', type: 'choice',
      answers: ['choice', 'text'], multiple: false,
      options: result.ask.options.map((label, index) => ({id: 'answer-' + (index + 1), label}))});
    const ask: NonNullable<StmObject['ask']> = sizes?.length ? {...base, kind: 'sizes', sizes, answers: ['sizes', 'text', 'camera']}
      : {...base, kind: 'closeup', answers: ['camera', 'photos', 'best-guess', 'text']};
    return ask;
  }

  /**
   * A locate pass's ending (docs/protocols/seats.md): its seats join the current model when they make sense, and the
   * project goes back to where it was. Nothing else of it is kept: an answer that comes with a model is refused.
   */
  async #finishLocate(id: string, startedAtMs: number, outcome: (TouchupResult & {passDir?: string; engine?: DesignEngine}) | {error: unknown}, before: StmObject['state'], target:NonNullable<PassOptions['locateTarget']>): Promise<StmObject> {
    if (this.#deleting.has(id)) return await this.#deps.store.get(id).catch(() => ({id} as StmObject));
    if (!this.#closed && this.#cancelledPasses.has(id)) return this.#finishCancelled(id, startedAtMs, {locateBefore: before});
    const store = this.#deps.store, now = Date.now();
    let seats: Seat[] | undefined, reason: string | undefined;
    let placed:{sha256:string;poses:Seat[]}|undefined;
    if ('error' in outcome) reason = this.#closed ? 'Interrupted when your computer stopped Counterpart.' : this.#publicText(outcome.error instanceof Error ? outcome.error.message : String(outcome.error));
    else if (outcome.model || outcome.parts) reason = 'The Mac changed the model while it was only finding where the object sits, so nothing from this pass was kept. The model is unchanged.';
    else if (outcome.status !== 'done') reason = this.#publicText(outcome.reason ?? 'It couldn’t work out where the object sits.');
    else if (!outcome.seats?.length) reason = 'It didn’t say where the object sits.';
    else {
      const object = await store.get(id);
      const path=join(this.dir(id),target.mesh);
      const inspected=target.versionId?object.versions?.find(v=>v.id===target.versionId)?.result:object.current;
      if (await realpath(path).catch(()=>undefined)!==join(await realpath(this.dir(id)),target.mesh) ||
          await fileSha256(path).catch(()=>undefined)!==target.sha256 ||
          !inspected || !object.scan || placementMesh(inspected,target.versionId?'versions/'+target.versionId:'current')!==target.mesh ||
          (inspected.installation && !inspected.assembly && (inspected.installation.inputSha256??inspected.installation.source)!==target.sha256) ||
          await fileSha256(join(this.dir(id),inspected.model)).catch(()=>undefined)!==target.modelSha256 ||
          await fileSha256(join(this.dir(id),'scan',object.scan)).catch(()=>undefined)!==target.scanSha256) reason='That saved design changed while finding its placement.';
      else {
        const proof=inspected.placement;
        const prior=proof?.scanSha256===target.scanSha256 && proof.meshSha256===target.sha256 &&
          proof.modelSha256===target.modelSha256 && proof.frame===target.frame ? proof.seats[0]?.sizeReference : undefined;
        const ref=outcome.seats[0]?.sizeReference;
        if(prior && !ref)reason='This placement omitted the measured size of the scan. The existing view is unchanged.';
        else if(!prior || prior.label!==ref?.label || prior.measuredMm!==ref.measuredMm || prior.scanMm!==ref.scanMm)
          reason=referenceProblem(object,outcome.seats);
      }
      if(!reason && object.scan && inspected?.installation && !inspected.assembly) {
        const poses=outcome.componentPoses;
        const built=poses && poses.length===inspected.installation.parts.length
          ? await this.#together.components(object,path,target.sha256,poses,inspected.installation.parts).catch(()=>undefined) : undefined;
        if(!poses || !built?.display)reason='Counterpart could not verify where all the separate pieces attach. The print file is unchanged.';
        else {
          reason=seatsProblem(outcome.seats,stlBounds(built.display.bytes),await this.#scanBounds(join(this.dir(id),'scan',object.scan)));
          if(!reason)placed={sha256:built.display.sha256,poses};
        }
      } else if (!reason) reason = await this.#seatsProblem(object, outcome.seats, path);
      if (!reason) seats = outcome.seats;
    }
    const result = 'error' in outcome ? undefined : outcome;
    const summary = seats ? (result?.summary ? this.#publicText(result.summary) : undefined) : reason;
    // A user's selection can be the on-page copy or its own sealed
    // revision. Resolve both directions through the gallery's page lookup
    // and check the counterpart files before sharing the new placement.
    let peer:string|undefined;
    if(seats){
      const object=await this.#withPage(await store.get(id));
      const page=recordedDesign(object);
      const saved=object.versions?.find(v=>v.id===page);
      if(saved && (!target.versionId || target.versionId===page) &&
          saved.modelSha256===target.modelSha256 && object.current) {
        const copy=target.versionId?object.current:saved.result;
        const prefix=target.versionId?'current':'versions/'+page;
        const path=placementMesh(copy,prefix);
        const matches=async (rel:string,expected:string)=>{
          if(dirname(rel)!==prefix)return false;
          const file=join(this.dir(id),rel);
          return await realpath(file).catch(()=>undefined)===join(await realpath(this.dir(id)),rel) &&
            await fileSha256(file).catch(()=>undefined)===expected;
        };
        const sameFrame=(copy.assembly ? copy.assembly.frame??'use' : 'model')===target.frame &&
          (!copy.assembly || copy.assembly.sha256===target.sha256);
        const input=target.versionId?saved.result:object.current;
        const sameKit=!placed || (copy.installation && !copy.installation.poses &&
          copy.installation.source===target.modelSha256 && (copy.installation.inputSha256??copy.installation.source)===target.sha256 &&
          JSON.stringify(input.installation?.parts)===JSON.stringify(copy.installation.parts));
        if(sameFrame && sameKit && await matches(copy.model,target.modelSha256) && await matches(path,target.sha256))
          peer=target.versionId?'current':saved.id;
      }
    }
    const locate=(r:NonNullable<StmObject['current']>):NonNullable<StmObject['current']>=>({...r,placement:{
      frame:placed?'use':target.frame,meshSha256:placed?.sha256??target.sha256,
      scanSha256:target.scanSha256,modelSha256:target.modelSha256,seats:seats!},
      ...(placed && r.installation?{installation:{...r.installation,poses:placed.poses},seats:undefined}:r.assembly?
      {seats:target.frame==='model' && !seats?.[0]?.sizeReference ? seats : undefined,
        assembly:{...r.assembly,previousSeats:undefined,scanScale:seats?.[0]?.sizeReference?undefined:r.assembly.scanScale,
        seats,modelSha256:target.modelSha256,scanSha256:target.scanSha256,
        scene:undefined,sceneBytes:undefined,sceneSha256:undefined,recipe:undefined}}:{seats})});
    const updated = await store.update(id, o => ({...restoreLocateFrom(o, startedAtMs, before), progress: undefined,
      ...(seats && o.current && (!target.versionId || peer==='current')?{current:locate(o.current)}:{}),
      ...(seats && o.versions?{versions:o.versions.map(v=>v.id===target.versionId || v.id===peer
        ? {...v,result:locate(v.result)} : v)}:{}),
      // Closed through endPass like every pass; a locate pass never continues its session.
      passes: withPassEnded(o.passes, startedAtMs, seats ? {status: 'done'} : {status: this.#closed ? 'interrupted' : 'failed', resumable: false}, now, p => ({
        ...(result?.engine ? {engine: result.engine} : {}), ...(summary ? {summary} : {}),
        ...(reason ? {activity: this.#activity(p.activity, [{atMs: now, kind: 'message', text: reason}])} : {}),
        ...(result ? {seconds: result.stats.seconds, toolCalls: result.stats.toolCalls, ...(result.stats.costUsd !== undefined ? {costUsd: result.stats.costUsd} : {})} : {}),
        ...(result?.passDir ? {dir: result.passDir} : {})}))}));
    await this.#emit({id: randomUUID(), type: 'project.updated', projectId: id, data: {keys: [...(peer?['current','versions']:[target.versionId?'versions':'current']), 'passes']}});
    return this.#emitChanged(updated);
  }

  /** The companion's nonsense check on a worker's seats (docs/protocols/seats.md), in words for the pass's activity. */
  async #seatsProblem(object: StmObject, seats: Seat[], partPath: string): Promise<string | undefined> {
    const part = await stlFileBounds(partPath);
    const scan = object.scan ? await this.#scanBounds(join(this.dir(object.id), 'scan', object.scan)) : undefined;
    const problem = seatsProblem(seats, part, scan);
    return problem ? `Counterpart didn’t keep where the object sits: ${problem}` : undefined;
  }

  readonly #scanBoxes = new Map<string, Bounds | undefined>();
  /** The scan's box in the seat frame, once per scan file. */
  async #scanBounds(path: string): Promise<Bounds | undefined> {
    const info = await stat(path).catch(() => undefined);
    if (!info) return undefined;
    const key = `${path}#${info.mtimeMs}#${info.size}`;
    // A box that couldn't be read isn't remembered: the next check tries again (review of #853, P3-3).
    if (!this.#scanBoxes.has(key)) {
      const box = await (this.#deps.scanBounds ?? defaultScanBounds)(path).catch(() => undefined);
      if (box) this.#scanBoxes.set(key, box);
      return box;
    }
    return this.#scanBoxes.get(key);
  }

  async #fail(id: string, startedAtMs: number, error: unknown,
    retryCarry?: {resume?: {sessionId: string; passDir: string; sessionCwd?: string; engine?: SavedEngine}; checkpoint?: {passDir: string; engine?: SavedEngine; note?: string; trigger?: ObjectPass['trigger']}}): Promise<StmObject> {
    if (this.#deleting.has(id)) return await this.#deps.store.get(id).catch(() => ({id} as StmObject));
    if (!this.#closed && this.#cancelledPasses.has(id)) return this.#finishCancelled(id, startedAtMs);
    const message = this.#closed ? 'Interrupted when your computer stopped Counterpart.' : this.#publicText(error instanceof Error ? error.message : String(error));
    console.error(`pass failed: project ${id}, pass ${new Date(startedAtMs).toISOString()}: ${message.replace(/\s+/g, ' ').slice(0, 600)}`);
    const now = Date.now();
    // A pass that ends by throwing never continues its own CLI session (it may have thrown after a finished answer),
    // unless the app itself was stopping and the worker still had a live one. If a code pass (Claude or non-session)
    // already wrote a verified in-root CAD checkpoint before the launcher threw, Retry falls back to that checkpoint (#10).
    // If a Retry threw before making any progress, carry forward the earlier session or checkpoint (#4).
    const closed = this.#closed;
    const beforeFail = await this.#deps.store.get(id).catch(() => undefined);
    const failedRecord = beforeFail?.passes.find(p => p.startedAtMs === startedAtMs);
    let sessionResumable = closed && failedRecord?.resumable === true && !!failedRecord.sessionId;
    let hasCheckpoint = !sessionResumable && !!failedRecord?.dir && (!failedRecord.engine || failedRecord.engine === 'code')
      && !!(await latestCodeCheckpoint(this.dir(id), failedRecord.dir, isValidStl).catch(() => undefined));
    let carriedSession: {sessionId: string; sessionCwd?: string; dir: string; engine?: SavedEngine} | undefined;
    let carriedCheckpoint: {dir: string; engine?: SavedEngine; note?: string; trigger?: ObjectPass['trigger']} | undefined;
    if (!sessionResumable && !hasCheckpoint && retryCarry) {
      if (retryCarry.resume) {
        carriedSession = {sessionId: retryCarry.resume.sessionId, ...(retryCarry.resume.sessionCwd ? {sessionCwd: retryCarry.resume.sessionCwd} : {}), dir: retryCarry.resume.passDir, ...(retryCarry.resume.engine ? {engine: retryCarry.resume.engine} : {})};
        sessionResumable = true;
      } else if (retryCarry.checkpoint && await latestCodeCheckpoint(this.dir(id), retryCarry.checkpoint.passDir, isValidStl).catch(() => undefined)) {
        carriedCheckpoint = {dir: retryCarry.checkpoint.passDir, ...(retryCarry.checkpoint.engine ? {engine: retryCarry.checkpoint.engine} : {}), ...(retryCarry.checkpoint.note ? {note: retryCarry.checkpoint.note} : {}), ...(retryCarry.checkpoint.trigger ? {trigger: retryCarry.checkpoint.trigger} : {})};
        hasCheckpoint = true;
      }
    }
    const updated = await this.#deps.store.update(id, o => ({...o, state: 'failed', failure: message, failedPass: startedAtMs, progress: undefined,
      passes: withPassEnded(o.passes, startedAtMs, closed
        ? {status: 'interrupted', resumable: sessionResumable, ...(hasCheckpoint ? {checkpoint: true} : {})}
        : {status: 'failed', resumable: sessionResumable, ...(hasCheckpoint ? {checkpoint: true} : {})}, now,
        p => ({
          ...(carriedSession ? {sessionId: carriedSession.sessionId, ...(carriedSession.sessionCwd ? {sessionCwd: carriedSession.sessionCwd} : {}), dir: carriedSession.dir, ...(carriedSession.engine ? {engine: carriedSession.engine} : {})} : {}),
          ...(carriedCheckpoint ? {dir: carriedCheckpoint.dir, ...(carriedCheckpoint.engine ? {engine: carriedCheckpoint.engine} : {}), ...(carriedCheckpoint.note ? {note: carriedCheckpoint.note} : {}), ...(carriedCheckpoint.trigger ? {trigger: carriedCheckpoint.trigger} : {})} : {}),
          activity: this.#activity(p.activity, [{atMs: now, kind: 'message', text: message}]),
        }))}));
    await this.#emit({id: randomUUID(), type: 'pass.failed', projectId: id, detail: {reason: message}});
    return this.#emitChanged(updated);
  }

  #activity(previous: TouchupActivity[] = [], entries: TouchupActivity[]): TouchupActivity[] {
    const clean = entries.filter(entry => (entry.kind === 'message' || entry.kind === 'tool') && Number.isFinite(entry.atMs) && typeof entry.text === 'string')
      .map(entry => ({atMs: entry.atMs, kind: entry.kind, text: this.#publicText(entry.text)}))
      .filter(entry => entry.text.length > 0);
    return [...previous, ...clean].slice(-200);
  }

  /**
   * #827/#834: a printer is listed. With only the host's placeholder MCP config the catalog lists none, and everything
   * that would reach a printer's MCP (print, estimate, printer.check, the phone handoff route, `/v1/mcp`) says NO_PRINTER.
   */
  printerListed(): boolean { const catalog = this.#deps.printerCatalog; return catalog ? catalog.destinations.length > 0 : !!this.#deps.print; }
  #handoff(object:StmObject): PrinterHandoffConfig {
    const id = this.#destinationId(object);
    const catalog = this.#deps.printerCatalog;
    if (id && catalog?.destinations?.length) {
      const session = this.#deps.print?.destinations?.get(id)?.runner.session;
      const chosen = session?.config ?? catalog.resolve(id);
      if (chosen) return chosen;
      throw new InvalidStateError('The printer chosen for this design is no longer available. Choose another printer.');
    }
    if (object.printerDestinationId && catalog)
      throw new InvalidStateError('The printer chosen for this design is no longer available. Choose another printer.');
    const handoff = this.#deps.runningHandoff?.() ?? this.#deps.handoff;
    if (!handoff) throw new InvalidStateError(NO_SOFTWARE_FOR_DESIGN);
    return handoff;
  }
  #publicText(text: string): string { return publicTouchupText(text, {...process.env, ...(this.#deps.runningHandoff?.() ?? this.#deps.handoff)?.process.env}); }

  /**
   * The scan files a client may fetch, with their sizes (`scanFiles`): the scan, and the phone's own model kept
   * beside a Mac rebuild. Read from disk as the project is read, and written to it only when they change.
   */
  async #scanFiles(object: StmObject): Promise<StmObject> {
    const dir = join(this.dir(object.id), 'scan');
    const names = [...new Set([object.scan, 'phone-preview.usdz'])].filter((name): name is string => !!name && /^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/.test(name));
    const files: {name: string; bytes: number}[] = [];
    for (const name of names) {
      // Only a regular file in the project: a link out of it is never offered (and never exported).
      const info = await lstat(join(dir, name)).catch(() => undefined);
      if (info?.isFile()) files.push({name, bytes: info.size});
    }
    const value = files.length ? files : undefined;
    if (JSON.stringify(value) === JSON.stringify(object.scanFiles)) return object;
    return this.#deps.store.update(object.id, o => ({...o, scanFiles: value}), {keepUpdatedAt: true}).catch(() => ({...object, scanFiles: value}));
  }

  /**
   * #769 (review of #770): the merged mesh beside each multi-part design's 3MF, listed as `mergedMesh` on `current` and on
   * each sealed design's result only while the file is there. A client turns such a design in 3D only when it is listed;
   * otherwise it shows the design's picture. A designer's published 3MF has none. Read from disk as the project is read,
   * as `scanFiles` is, and written to it only when it changes.
   */
  async #mergedMeshes(object: StmObject): Promise<StmObject> {
    const dir = this.dir(object.id);
    const published = object.kind === 'published';
    // No sibling lookup or temporary maps for STL projects. Still remove
    // obsolete mergedMesh fields left by an earlier result.
    const needsCheck = (result: {model: string; mergedMesh?: string}) =>
      result.mergedMesh !== undefined || (!published && result.model?.toLowerCase().endsWith('.3mf'));
    if ((!object.current || !needsCheck(object.current)) && !object.versions?.some(v => needsCheck(v.result))) return object;
    const meshOf = async (model: string | undefined): Promise<string | undefined> => {
      if (!model || published || !model.toLowerCase().endsWith('.3mf') || !(model.startsWith('current/') || model.startsWith('versions/'))) return undefined;
      const path = `${model.slice(0, model.lastIndexOf('/'))}/model.stl`;
      // Only a regular file in the project: a link out of it is never offered (and never exported).
      const info = await lstat(join(dir, path)).catch(() => undefined);
      return info?.isFile() ? path : undefined;
    };
    const models = [...new Set([object.current?.model, ...(object.versions ?? []).map(v => v.result.model)].filter((m): m is string => !!m))];
    const meshes = new Map(await Promise.all(models.map(async m => [m, await meshOf(m)] as const)));
    const listed = <T extends {model: string; mergedMesh?: string}>(result: T): T => {
      const mesh = meshes.get(result.model);
      if (mesh === result.mergedMesh) return result;
      const {mergedMesh: _old, ...rest} = result;
      return (mesh ? {...rest, mergedMesh: mesh} : rest) as T;
    };
    const apply = (o: StmObject): StmObject => ({...o, ...(o.current ? {current: listed(o.current)} : {}), ...(o.versions ? {versions: o.versions.map(v => ({...v, result: listed(v.result)}))} : {})});
    const same = (object.current ? listed(object.current) === object.current : true) && (object.versions ?? []).every(v => listed(v.result) === v.result);
    if (same) return object;
    return this.#deps.store.update(object.id, apply, {keepUpdatedAt: true}).catch(() => apply(object));
  }

  async #emitChanged(object: StmObject): Promise<StmObject> {
    const clean = hasDesignChecks(object) ? await this.#verifiedDesignChecks(object) : object;
    this.#changed(clean);
    return clean;
  }

  #changed(object: StmObject, together = true): StmObject {
    if(together)this.#together.ensure(object);
    this.#deps.onChange?.(object);
    if (object.state !== 'touching-up') { this.#pictures.ensure(object, this.dir(object.id)); this.#versionPictures.ensure(object, this.dir(object.id)); }
    return object;
  }
}

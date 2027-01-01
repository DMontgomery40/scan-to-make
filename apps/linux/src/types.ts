export type Json =
  null | boolean | number | string | Json[] | { [key: string]: Json };
export interface Plate {
  id: string;
  fileIndex: number;
  plateIndex: number;
  name: string;
  fileName: string;
  thumbnail?: string;
  selected: boolean;
  sliced: boolean;
  status: string;
  completedAtMs?: number;
  /** Its last send may have reached the printer: printing it again asks "I checked the printer". */
  uncertain?: boolean;
}
/** A file's own plates, bound to its bytes: a design's (`current.plateFile`) or an imported original's (`files.receipts`). */
export interface PlateFile {
  sha256: string;
  name?: string;
  plates: { index: number; name: string; sliced?: boolean; thumbnail?: string }[];
}
export interface Field {
  name: string;
  title: string;
  description?: string;
  required: boolean;
  type?: string;
  enum?: string[];
  enumNames?: string[];
  default?: string | number | boolean;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  format?: string;
  items?: { type: string; enum?: string[] };
}
export interface Question {
  id: string;
  message: string;
  expiresAtMs: number;
  fields: Field[];
  supported: boolean;
  url?: string;
  mode?: string;
}
export interface RawQuestion {
  id: string;
  message: string;
  expiresAtMs: number;
  fields?: Field[];
  supported?: boolean;
  mode?: string;
  url?: string;
  requestedSchema?: unknown;
}
/** One size a question asks about, in millimetres. `id` is opaque; `label` says what to measure; `from` is where the
 *  computer's number came from, and a published one names its `product` and `reference` (#622). */
export interface AskSize {
  id: string;
  label: string;
  mm: number;
  from: "published" | "scan" | "estimate" | string;
  product?: string;
  reference?: string;
}
export interface Ask {
  id: string;
  question: string;
  /** closeup, file, choice, region, scale, sizes: what the project is waiting on the person for. */
  kind?: string;
  /** `sizes`: the sizes to confirm or correct, prefilled. */
  sizes?: AskSize[];
  photo?: string;
  region?: { x: number; y: number; width: number; height: number };
  answers: string[];
  type?: string;
  url?: string;
  options?: {
    id: string;
    label: string;
    detail?: string;
    thumbnail?: string;
  }[];
  multiple?: boolean;
  status: string;
}
export type Vec3 = [number, number, number];
export interface ReconstructionComponent {
  index: number;
  vertices: number;
  faces: number;
  share: number;
  boundsMin: Vec3;
  boundsMax: Vec3;
  extents: { x: number; y: number; z: number };
}
export interface ReconstructionReview {
  id: string;
  kind: "region" | "scale";
  preview: string;
  previewMeshSha256?: string;
  meshSha256?: string;
  boundsMin: Vec3;
  boundsMax: Vec3;
  extents: { x: number; y: number; z: number };
  scaleKnown: boolean;
  scaleMPerUnit?: number;
  suggestion?: {
    type: "anchor-region" | "component";
    reason: string;
    extents: { x: number; y: number; z: number };
    extentsM?: { x: number; y: number; z: number };
  };
  components?: ReconstructionComponent[];
}
export type ReconstructionSelection =
  | { type: "suggested" }
  | { type: "component"; index: number }
  | { type: "crop"; min: Vec3; max: Vec3 };
export type ReconstructionAnswer =
  | {
      type: "region";
      previewMeshSha256: string;
      selection: ReconstructionSelection;
    }
  | {
      type: "scale";
      meshSha256: string;
      axis: "x" | "y" | "z";
      extentMm: number;
    };
export interface Pass {
  startedAtMs: number;
  endedAtMs?: number;
  note?: string;
  /** Why the pass started; a note is the person's own words only for `changes` and `late-photos`. */
  trigger?: string;
  photos?: string[];
  summary?: string;
  status?: string;
  /** How it ended, in the companion's words; absent while it runs. */
  words?: string;
  activityCount?: number;
  stages?: { id: string; words: string; endedAtMs?: number }[];
}
export interface PrintOptions {
  quality?: string;
  strength?: string;
  copies?: number;
  pauseBeforeLayers?: number[];
  colour?: {
    auto?: boolean;
    amsSlot?: number;
    external?: boolean;
    material?: string;
  };
}
export interface ActiveFilament {
  slot?: string;
  label?: string;
  name?: string;
  nameSource?: "rfid" | "manual";
  material?: string;
  color?: string;
}

export type ScanSeat = {
  name?: string;
  replacesScan?: boolean;
  translationMm: number[];
  rotationDeg: number[];
  sizeReference?: { label: string; scanMm: number; measuredMm: number };
};

export interface ProjectShowcasePart {
  name: string;
  color?: string;
  material?: string;
  filament?: number;
  sizeMm?: number[];
  volumeCm3?: number;
}
export interface ProjectShowcase {
  partCount: number;
  parts: ProjectShowcasePart[];
  estimatedGrams?: number;
  gramsBasis?: string;
  hardware?: string[];
  mechanisms?: string[];
  tagline?: string;
  howItWorks?: string[];
  highlight?: { value: string; label: string };
  heroRender?: string;
  explodedRender?: string;
}

export interface Project {
  /**
   * Client-only (#691): how many times an event said this project's design files changed in place (`project.updated`
   * with keys `current` or `versions`). Parts remade after the project is ready keep their names, so the stage keys on it.
   */
  designRevision?: number;
  id: string;
  title: string;
  instructions?: string;
  directory?: string;
  createdAtMs: number;
  updatedAtMs: number;
  state: string;
  kind?: string;
  archived?: boolean;
  /** "works" or "needs-changes" from a companion that keeps the answer here rather than in `settings.status`. */
  outcome?: string;
  progress?: string;
  failure?: string;
  /** The stopped pass can be started again from where it left off. */
  canRetryCleanup?: boolean;
  pendingFollowup?: string;
  photos: string[];
  capture?: string[];
  captureDeclared?: { source: string; images: string[]; run?: string; canStartIncomplete?: boolean };
  requestPhotos?: string[];
  messages?: { id: string; text: string; atMs: number; photos: string[] }[];
  passes: Pass[];
  completion?: { note: string; atMs: number; undone?: boolean };
  current?: {
    /**
     * The design on the page: one of `versions`, not always the newest, or one not kept there yet (a pass stopped at its
     * limit). Two designs can be the very same file. Absent from an older companion, and until the design is recorded.
     */
    designId?: string;
    model: string;
    renders: string[];
    /** #769: the merged mesh beside a multi-part design's 3MF, listed by the computer only while the file is there. */
    mergedMesh?: string;
    /**
     * #788: a draft, never a finished design: the design engine's last valid run of a pass with no final run.
     * `reasons` are the printer MCP's own words, shown as given; none from an MCP before engine round 4.
     */
    draft?: { reasons?: string[] };
    /** What was checked about this design, in the checker's own words. Read it with `designChecks` (domain.ts), never as is. */
    designChecks?: DesignChecks;
    /** Studio showcase metadata, exploded "Inside" diagram, parts breakdown, hardware BOM, and "How it works" steps. */
    showcase?: ProjectShowcase;
    sizeMm?: number[];
    summary?: string;
    changes?: { tag: string; text: string }[];
    /** This 3MF prints with the settings it carries (a designer's project), as its printer's MCP says. */
    ownSettings?: boolean;
    togetherNotice?: string;
    versionPlacement?: boolean;
    placementLayout?: boolean;
    assembly?: { mesh: string; seats?: ScanSeat[];
      scene?: string; sceneBytes?: number; sceneSha256?: string };
    /** A fit's places for the scanned object (docs/protocols/seats.md). */
    seats?: ScanSeat[];
    /**
     * #691: each part of a multi-part design as the printer MCP meshed it (packages/contracts/fixtures/project-parts.json):
     * `mesh` a project path in the 3MF's build frame, `plate` 0-based (absent: on every plate), `filament` optional 1-based MCP filament index.
     */
    parts?: { id: string; name?: string; colour?: string; plate?: number; filament?: number; painted?: boolean; mesh: string }[];
    /** The plates of this `model`, for a design laid out on more than one (docs/protocols/objects-api.md). */
    plateFile?: PlateFile;
  };
  scan?: string;
  /** A designer's file and plate the person chose (the companion's `publishedSelection`). */
  publishedSelection?: { fileIndex?: number; plateIndex?: number; sliced?: boolean };
  /** The project whose scan this one was made from, with its title then ("Make something else from this scan"). */
  scanFrom?: { id: string; title: string };
  /** The project's picture: the object alone on the stage, drawn by the computer. */
  picture?: string;
  pictures?: { part?: string; scan?: string; together?: string; photo?: string };
  /** A picture the computer has not drawn, by role: drawing now, or failed (none is coming until what it shows changes). */
  pictureStates?: { part?: "drawing" | "failed"; scan?: "drawing" | "failed"; together?: "drawing" | "failed"; photo?: "drawing" | "failed" };
  files?: { original: string[]; current?: string; receipts?: PlateFile[] };
  plates?: Plate[];
  /** The send in doubt that Print asks about, on any state of the project. Print sends back the one the person checked. An older companion doesn't name it. */
  printCheckId?: string;
  ask?: Ask;
  reconstructionReview?: ReconstructionReview;
  question?: { closeup: string };
  /** `detail`: what a list row shows under its phase's heading, never the heading again. */
  status?: { text: string; phase: string; tint: string; detail?: string };
  printerDestinationId?: string;
  settings?: {
    status: string;
    archived: boolean;
    designEngine?: string;
    notifications?: string;
    printDefaults?: PrintOptions;
  };
  preferences?: { printDefaults?: PrintOptions };
  credit?: {
    url: string;
    designer?: string;
    site?: string;
    title?: string;
    licence?: string;
    thumbnail?: string;
  };
  printConfirmation?: RawQuestion;
  /** Sealed designs, oldest first (#616, contracts `DesignVersionSchema`); the newest is the last. Older companions omit it. */
  versions?: DesignVersion[];
  /** Every print, appended and never replaced, each naming the design it printed (contracts `PrintAttemptSchema`). */
  prints?: PrintAttempt[];
  /** The companion's line when it rebuilt earlier designs from this computer's records. */
  historyRestored?: string;
  /** What was asked and answered for the project this one was made from (#600, contracts `InheritedHistorySchema`). */
  inherited?: InheritedHistory;
  print?: {
    insertPlan?: PrintInsertPlan;
    uncertain?: boolean;
    /** Set once the file was sent to the printer. */
    dispatchedAt?: string;
    destinationId?: string;
    destination?: { id: string; name: string };
    settings?: PrintOptions;
    monitor?: { phase: string; endState?: string; unreachableSince?: string };
    live?: {
      observedAt: string;
      state: string;
      job?: {
        progress?: number;
        layer?: number;
        totalLayers?: number;
        remainingSec?: number;
        stage?: string;
      };
      problems: { code: string; message: string }[];
      activeFilament?: ActiveFilament;
    };
    events?: { atMs: number; message: string }[];
    /** The spools this print uses. */
    spools?: { index?: number; colour: string; material?: string; name?: string }[];
  };
}
/** One design's own checks: never its draft reasons, and never one plate's. */
export interface DesignChecks {
  /** 64 lowercase hex characters. */
  id: string;
  scope: "assembly" | "part";
  conditions: string[];
  findings: { name: string; status: "checked" | "issue" | "unresolved"; detail: string }[];
  limitations: string[];
}
/** One design a pass finished with, sealed under `versions/<id>/` and never edited (#616). */
export interface DesignVersion {
  id: string;
  sealedAtMs: number;
  /** The pass that sealed it (Activity's "This became the … design"). */
  passStartedAtMs?: number;
  note?: string;
  modelSha256: string;
  result: NonNullable<Project["current"]>;
  picture?: string;
  pictures?: Project["pictures"];
  pictureStates?: Project["pictureStates"];
  outcome?: "works" | "needs-changes" | string;
  printedAtMs?: number;
}
/** One print of one design (#616). */
export interface PrintAttempt {
  id: string;
  versionId?: string;
  startedAtMs: number;
  printId?: string;
  bundleId: string;
  destination?: { id: string; name: string };
  monitor?: { phase?: string; endState?: string; endedAt?: string };
  spools?: { index?: number; colour: string; material?: string; name?: string }[];
}
export interface InheritedHistory {
  from: { id: string; title: string };
  items: { at: number; who: "you" | "app" | string; text: string; from?: { id: string; title: string } }[];
}
export interface PrinterCatalog {
  defaultDestinationId?: string;
  destinations: Printer[];
}
export type FilamentOpacity = "opaque" | "translucent" | "clear";
export interface FilamentSlicerSettings {
  nozzleTempInitial?: number;
  nozzleTemp?: number;
  nozzleTempMin?: number;
  nozzleTempMax?: number;
  bedTempTexturedInitial?: number;
  bedTempTextured?: number;
  bedTempSmoothInitial?: number;
  bedTempSmooth?: number;
  bedTempCoolInitial?: number;
  bedTempCool?: number;
  bedTempSuperTackInitial?: number;
  bedTempSuperTack?: number;
  bedTempEngInitial?: number;
  bedTempEng?: number;
  chamberTemp?: number;
  softeningTemp?: number;
  flowRatio?: number;
  maxVolumetricSpeed?: number;
  pressureAdvance?: number | null;
  diameterMm?: number;
  density?: number;
  shrinkagePct?: number;
  costPerKg?: number;
  fanMinSpeed?: number;
  fanMaxSpeed?: number;
  noCoolingFirstLayers?: number;
  fullFanSpeedLayer?: number;
  slowDownLayerTime?: number;
  slowDownMinSpeed?: number;
  overhangFanSpeed?: number;
  auxFanSpeed?: number;
  exhaustFanSpeed?: number;
  retractionLength?: number | null;
  retractionSpeed?: number | null;
  zHop?: number | null;
  wipe?: boolean | null;
  wipeDistance?: number | null;
  dryingTemp?: number | null;
  dryingHours?: number | null;
  requiredNozzleHrc?: number | null;
}
export interface FilamentPreset {
  id: string;
  displayName: string;
  vendor: string;
  material: string;
  source: "user" | "system";
  inherits?: string;
  filamentId?: string;
  defaultColour?: string;
  defaultOpacity: FilamentOpacity;
  settings: FilamentSlicerSettings;
}
export interface FilamentCatalog {
  slicer?: string;
  model?: string;
  nozzleDiameter?: string;
  presets: FilamentPreset[];
  fallbackDefaults: Record<string, FilamentSlicerSettings>;
}
export interface SpareFilament {
  opacity?: FilamentOpacity;
  vendor?: string;
  finish?: string;
  basePreset?: string;
  filamentId?: string;
  settings?: FilamentSlicerSettings;
  notes?: string;
  source?: "manual" | "preset" | "slicer-import";
  id: string;
  material: string;
  colour: string;
  name?: string;
}
export type SpareFilamentForm = Omit<SpareFilament, "id"> & { id?: string };
export type SpareFilamentDraft = SpareFilamentForm;
export type SlotDeclaration = { destinationId: string } & (
  { external: true; nozzle?: "main" | "deputy" } | { amsId: number; trayId: number }
) &
  ({ libraryFilamentId: string } | { clear: true });

export interface PlateLayoutItem {
  id: string;
  updatedAtMs: number;
  filament: number;
}
export interface Printer {
  id: string;
  name: string;
  backend: string;
  model?: string;
  address?: string;
  state?: string;
  printAdvisory?: { code: string; message: string };
  origin?: string;
  folder?: string;
  mcpId?: string;
  capabilities?: Record<string, unknown> & {
    filamentPresets?: boolean;
    customFilaments?: boolean;
    plateLayout?: boolean;
    plateFilamentLimit?: number;
  };
  mcps?: { backend: string; destinationId: string }[];
  /** Other catalog ids that now stand for this same printer, as the Mac resolves them. Absent on older Macs. */
  aliases?: string[];
  incomplete?: { missing: string[]; fill: Record<string, string> };
}
export interface Filament {
  compatibleLibraryIds?: string[];
  /** Unique current saved library profile matching this loaded spool; absent on older companions or when none/ambiguous. */
  libraryFilamentId?: string;
  opacity?: FilamentOpacity;
  slot: number;
  colour: string;
  material: string;
  name: string;
  filamentId: string;
  destinationId: string;
  /** Where the spool sits, in the printer MCP's own words. */
  label?: string;
  /** Which spools can feed one print together, as the printer MCP groups them. */
  feed?: string;
  suggested?: boolean;
  suggestion?: string;
  /** What to do by hand to load it, in the companion's words: shown, and sent back with the spool so it knows it was. */
  manualFeedNote?: string;
}
/**
 * A loaded spool this print can't use, and why in the server's words (#912): shown, never a choice or a suggestion.
 * A printer's sensor can see a spool it knows nothing else about, so what the spool is may be absent.
 */
export interface UnavailableFilament
  extends Pick<Filament, "slot" | "destinationId">,
    Partial<Pick<Filament, "opacity" | "name" | "material" | "colour" | "filamentId" | "libraryFilamentId">> {
  label: string;
  feed: string;
  reason: string;
}
/** Beside the usable spools in `objects.filaments` and `objects.colourMapping`; absent on older companions. */
export interface SpoolLimits {
  unavailable?: UnavailableFilament[];
  /** Why this print can't go ahead with what is loaded. No choice in the sheet lifts it. */
  problem?: string;
  /** Non-blocking notice from the printer MCP (such as a missing required material while other spools are loaded). */
  notice?: string;
}
/** Optional verified preview settings returned on `objects.filaments` / `objects.colourMapping` to initialize the sheet. */
export interface PrintResume {
  quality?: "draft" | "standard" | "fine" | string;
  strength?: "standard" | "strong" | "max" | string;
  copies?: number;
  pauseBeforeLayers?: number[];
  libraryFilamentId?: string;
  libraryFilamentIds?: (string | null)[];
}
/** `objects.filaments`: selectable spools for a single-material model, plus any limits or notice. */
export interface FilamentMenu extends SpoolLimits {
  filaments: Filament[];
  resume?: PrintResume;
}
/** `objects.colourMapping`: a multi-colour model's parts, and the spool the printer MCP proposes for each. */
export interface ColourMapping extends SpoolLimits {
  filaments: {
    index: number;
    name?: string;
    colour?: string;
    material?: string;
    /** The MCP's proposed spool; absent when nothing can print this colour. */
    slot?: number;
    verdict?: string;
    /** What the person should know about the proposal, in the MCP's words. */
    note?: string;
  }[];
  trays: Filament[];
  modelVersion?: string;
  /** One print here can use spools from different feeds. An older companion doesn't say, and it can't. */
  mixedFeeds?: boolean;
  resume?: PrintResume;
}
export interface Estimate {
  destinationId: string;
  quality: string;
  strength: string;
  seconds?: number;
  grams?: number;
  layers?: number;
  layerHeightMm?: number;
  wallLoops?: number;
  infillPercent?: number;
  warnings?: string[];
  copies?: number;
  /** The sliced file this estimate made; Print sends it as `sliceSha256` (packages/contracts PrintEstimateSchema). */
  sliceSha256?: string;
  /** The design it was sliced from: Print sends it back as it came, with `sliceSha256`. Absent from an older companion. */
  designId?: string;
  /** The printer MCP's pictures of that exact file's G-code. Absent when the installed MCP can't draw them. */
  preview?: {
    sha256: string;
    views: {
      name: string;
      label: string;
      png: string;
      width: number;
      height: number;
    }[];
    mmPerPixel?: number;
  };
  /** The installed printer MCP can't say whether this 3MF prints with its own settings: update it. */
  ownSettingsUpdate?: string;
  spoolNote?: string;
  slicerWarning?: string;
  processNote?: string;
  insertPlan?: PrintInsertPlan;
}
export interface HostStatus {
  buildId?: string | null;
  appliedBuildId?: string | null;
  configured: boolean;
  running: boolean;
  stateDir: string;
  controlSocket: string;
}
export type LoginKind = "claude-code" | "codex-cli" | "antigravity-cli";
export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";
export type ModelChoice =
  | { kind: "none" }
  | { kind: LoginKind; reasoningEffort?: ReasoningEffort }
  | {
      kind: "api";
      provider: "anthropic" | "openai" | "openrouter";
      model: string;
      keychainRef: string;
      reasoningEffort?: ReasoningEffort;
    }
  | { kind: "endpoint"; url: string; model: string; keychainRef?: string; reasoningEffort?: ReasoningEffort };
export interface ModelRecord {
  revision: string;
  choice: ModelChoice;
  automatic?: boolean;
  modelLabel?: string;
  logins?: { kind: LoginKind; provider: string; label: string }[];
  check?: { revision: string; state: string; outcome?: string };
}
export interface CompanionSettings {
  milestones: string;
  general?: Record<string, boolean>;
  notifications?: { mac?: Record<string, boolean> };
}
export interface SetupOptions {
  types: {
    printerType: string;
    label: string;
    backends: string[];
    serial: boolean;
    secret?: {
      label: string;
      hint?: string;
      required: boolean;
      /** The MCPs that can fetch it for the person (`printers.obtain`), and the button's words, in the MCP's own words. */
      obtain?: { label: string; hint?: string; backends: string[] };
    };
    /** The address field in the MCP's words; `url` when it also takes a web address (https://…, a sub-path). */
    address?: { hint?: string; url?: boolean };
    /** Every setting the MCP reads for this kind, in its words (`counterpart_setup_fields`), by form role in `name`. */
    fields?: SetupField[];
  }[];
  models: Record<string, { value: string; label: string }[]>;
  serialModels?: Record<string, string>;
  /** The slicer each MCP would run and the settings that choose it, in the MCP's words (`counterpart_setup_fields`). */
  slicer?: Record<string, SlicerSetup>;
  /** MCPs that need an update before they can set up printers. */
  updates?: { package: string; message: string }[];
}
export interface SetupField {
  name: string;
  env: string;
  label: string;
  hint?: string;
  required: boolean;
  input?: string;
  choices?: { value: string; label: string }[];
}
export interface SlicerSetup {
  type: string;
  path?: string;
  found: boolean;
  profilesRoot?: string;
  profilesFound?: boolean;
  fields: SetupField[];
}
export interface McpPackage {
  appCopy?: { kind: string; path?: string; version?: string };
  uses?: {
    destinationId: string;
    /** The printer's catalog id: two profiles of one printer share it. */
    printerId?: string;
    printer: string;
    mcpId: string;
    kind: string;
    path?: string;
    version?: string;
    canMove: boolean;
    /** Runs Counterpart's own copy (absent from a companion before Nov 6). */
    managed?: boolean;
    /** The companion's sentence: which copy, its version, and whether it's older than Counterpart's. */
    words?: string;
  }[];
  /**
   * The Moves in the order the uses are listed, each titled by its printers, MCP and copy. #775 adds `printers`
   * (each once), `words` (the row's one line) and `reason` (why it isn't kept current, Q9).
   */
  moves?: { mcpId: string; title: string; printers?: string[]; words?: string; reason?: string }[];
  /** #775: the printers that use it, each once; a newer version Update installs; npm said nothing is newer. */
  usedBy?: string[];
  available?: string;
  upToDate?: boolean;
  canCheck?: boolean;
  package: string;
  label: string;
  description: string;
  installed: boolean;
  version?: string;
  latestVersion?: string;
  appMcpId: string;
  installs: {
    mcpId: string;
    version?: string;
    source?: string;
    path?: string;
  }[];
}
export interface Route {
  route: string;
  choices: string[];
  options?: {
    id?: string;
    value?: string;
    label?: string;
    route?: string;
    available?: boolean;
    canSetUp?: boolean;
    reason?: string;
    controls?: string;
  }[];
}

/** `printers.obtain`: one step of fetching a form field through its MCP (OctoPrint's key, approved in OctoPrint). */
export interface ObtainStep {
  session?: string;
  status: "pending" | "approved" | "failed";
  message: string;
  approveUrl?: string;
  value?: string;
}

export interface PrintInsertPlan {
  title: string;
  steps: { title: string; detail: string; layer?: number; mapPng?: string }[];
}

import {CadSetupRefused} from './cad-settings.js';
import {NO_PRINTER} from './no-printer.js';
import {lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {dirname, join, sep} from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {z} from 'zod';
import {CaptureBindingSchema} from '@scan-to-make/contracts/capture';
import {ScanProcessingJobSchema, type ScanProcessingJob} from '@scan-to-make/contracts/scan-processing';
import {SavedProjectSync} from '@scan-to-make/project';
import {PrinterHandoffRunner, type HandoffManifest} from '@scan-to-make/printer-handoff';
import type {CaptureServices} from './capture-http.js';
import type {PrintHandoffServices} from './print-handoff-http.js';
import {readBoundedCaptureFile} from './capture-import.js';
import {RemoteAuthStore, RemoteAuthFailure} from './remote-auth.js';
import type {ModelAccessService} from './model-access.js';
import type {NearbyRequest} from '@scan-to-make/contracts/nearby-pairing';
import {InvalidAnswerError, InvalidFileError, InvalidStateError, SlicerRefusedError, type ObjectService} from './objects/service.js';
import {CameraUnavailableError} from './printing/camera.js';
import {ObjectNotFoundError} from './objects/store.js';
import {publicObject} from './objects/http.js';
import {reconstructionReadinessNow} from './objects/reconstruct.js';
import type {createPrinterCheck} from './printer-check.js';
import {ControlFailure, formatZodIssues, parameters, type ControlMethod, type DoorParameters, type JobParameters} from './local-control-protocol.js';

interface JobItem {
  kind: 'cleanup' | 'print';
  projectId: string | null;
  projectName: string | null;
  job: ScanProcessingJob | HandoffManifest;
}
export interface ControlServices {
  /** The objects list the Mac app shows (spec §5.6), the same one the phone sees. */
  objects?: ObjectService;
  /** Local Mac relaunch only. A read of the project list never reserves the agent. */
  appUpdate?: {busy(): boolean; prepare(): boolean; restarting(): boolean};
  printerCheck?: ReturnType<typeof createPrinterCheck>;
  /** Whether a printer is listed, from the printer catalog (review R4: also without objects). */
  printerListed?: () => boolean;
  modelAccess?: ModelAccessService;
  runtimeSettings?: import('./runtime-settings.js').RuntimeSettings;
  auth: RemoteAuthStore;
  companionVersion: string;
  /** #850: the app build (CFBundleVersion) and payload that launched this companion, for the Mac app alone to compare with its
   * own; never on /healthz or anything a phone or MCP reads. */
  appBuild?: string;
  appPayload?: string;
  /** The Mac's name as people know it ("Mac mini"), as in /healthz. */
  name?: string;
  capture?: CaptureServices;
  captureDirectory?: string;
  printHandoff?: PrintHandoffServices;
  /** The running server's v2 details (pairing link v2, MAC-5). Without them pairing.create mints v1. */
  pairingLink?: () => {addresses: string[]; publicKeySha256: string; name?: string};
  /** The enrolment token and this Mac's addresses, for the CloudKit `CounterpartMac` record. */
  icloudToken?: () => Promise<{token: string; expiresAt: string; macId: string; spkiSha256: string; addresses: {kind: 'lan' | 'mdns' | 'tailscale'; host: string; port: number}[]}>;
  /** The event log. */
  events?: import('./events/log.js').EventLog;
  liveActivityTokens?: import('./devices/live-activity-tokens.js').LiveActivityTokenStore;
  presence?: import('./devices/presence.js').DevicePresence;
  blenderAddon?: import('./touchup/addon-repair.js').BlenderAddonRepair;
  /** fusion_mcp_setup on the printer MCP as the companion runs it (with its Update override): the Mac's Fusion Set Up. */
  fusionSetup?: (install: boolean) => Promise<{setup: Record<string, unknown> | null; server: string; error?: string}>;
  /** fusion_mcp_status {launch: true} on the same printer MCP, its structured result as the MCP gives it (null without the tool). */
  fusionStatus?: () => Promise<{status: Record<string, unknown> | null; server: string; error?: string}>;
  /** Settings → the code design engine: the printer MCP's cad_status, and Set Up (cad_setup in the background). */
  cadSettings?: import('./cad-settings.js').CadSettings;
  mcpUpdates?: import('./printing/mcp-updates.js').McpUpdater;
  /** Settings → Printers: both MCPs (Download), finding and adding printers. Present without a printer. */
  printerSetup?: import('./printing/setup.js').PrinterSetup;
  /** Export Diagnostics' companion part (#799): never throws; what can't be read is a note in it. */
  diagnostics?: () => Promise<import('./diagnostics.js').DiagnosticsBundle>;
  /** Nearby pairing requests waiting for Allow (MAC-5), when the server has nearby pairing on. */
  nearby?: {pending(): NearbyRequest[]; answer(id: string, allow: boolean): Promise<boolean>};
}
/** The host the companion runs on, for desktop clients that differ per platform (added field; older clients ignore it). */
export function hostPlatform(platform: NodeJS.Platform = process.platform): 'macos' | 'linux' | 'other' {
  return platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : 'other';
}

/** What the Mac says of a new project while its first files arrive from the phone. */
export const RECEIVING = 'Receiving files from your iPhone';
const keyOf = (item: JobItem) => `${item.kind}:${item.kind === 'cleanup' ? (item.job as ScanProcessingJob).jobId : (item.job as HandoffManifest).id}`;
async function entries(directory: string) {
  try { return await readdir(directory, {withFileTypes:true}); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
async function contained(root: string, path: string, directory = false) {
  const base = await realpath(root), resolved = await realpath(path);
  const info = await lstat(path);
  if (!resolved.startsWith(base + sep) || (directory ? !info.isDirectory() : !info.isFile())) throw new ControlFailure('unavailable');
  return pathToFileURL(resolved).href;
}

export function createControlDispatcher(services: ControlServices) {
  // Only the most recent ordered list of hashes is retained. Never pin a
  // project or its history beyond the store's bounded snapshot cache.
  const fingerprints = new WeakMap<object, string>();
  let lastList: {snapshot:string; hashes:Map<string,string>} | undefined;
  const {auth,capture,printHandoff} = services;
  const projects = capture ? new SavedProjectSync(capture.storage) : undefined;
  async function captureRows(projectId?: string) {
    if (!projects || !services.captureDirectory) return [];
    const rows = [];
    for (const entry of await entries(services.captureDirectory)) {
      if (!entry.isDirectory() || !z.uuid().safeParse(entry.name).success) continue;
      const folder = join(services.captureDirectory,entry.name);
      const binding = CaptureBindingSchema.parse(JSON.parse((await readBoundedCaptureFile(join(folder,'binding.json'),1024*1024)).toString('utf8')));
      if (projectId !== undefined && binding.projectId !== projectId) continue;
      let project;
      try { project = await projects.get(binding.projectId); }
      catch (error) { if ((error as {code?:string}).code === 'not-found') continue; throw error; }
      // Old revisions retain their bytes, but are not current project work.
      if (project.project.revision !== binding.projectRevision) continue;
      rows.push({folder,captureId:entry.name,binding,project:project.project,mtime:(await lstat(join(folder,'binding.json'))).mtimeMs});
    }
    return rows.sort((a,b) => b.mtime-a.mtime || a.captureId.localeCompare(b.captureId));
  }
  async function activeJobs() {
    const queued = capture?.scanProcessing?.activeJobs() ?? [];
    const cleanup = await Promise.all(queued.map(async ({id, projectId, status}) => {
      // A project may have been removed while its last operation winds down.
      const saved = await projects?.get(projectId).catch(() => undefined);
      return {kind:'cleanup', id, status, projectName:saved?.project.brief.object ?? null};
    }));
    const sending = printHandoff ? PrinterHandoffRunner.activeBundles(printHandoff.store)
      .map(id => ({kind:'print', id, status:'running', projectName:null})) : [];
    return {items:[...cleanup, ...sending]};
  }
  async function jobIndex(params: JobParameters) {
    const items: JobItem[] = [];
    for (const row of await captureRows(params.projectId)) {
      for (const entry of await entries(join(row.folder,'scan-processing'))) {
        if (!entry.isFile() || !entry.name.endsWith('.json') || !z.uuid().safeParse(entry.name.slice(0,-5)).success) continue;
        const job = ScanProcessingJobSchema.parse(JSON.parse((await readBoundedCaptureFile(join(row.folder,'scan-processing',entry.name),65536)).toString('utf8')));
        if (job.captureId !== row.captureId || job.projectId !== row.project.id || job.projectRevision !== row.project.revision || entry.name !== job.jobId+'.json') throw new ControlFailure('unavailable');
        items.push({kind:'cleanup',projectId:job.projectId,projectName:row.project.brief.object,job});
      }
    }
    if (printHandoff && params.projectId === undefined) {
      for (const job of await printHandoff.store.list()) items.push({kind:'print',projectId:null,projectName:null,job});
    }
    items.sort((a,b) => keyOf(a).localeCompare(keyOf(b)));
    // Cursor is bound to the project filter, so it cannot silently skip a different list.
    let after = '';
    if (params.cursor !== undefined) {
      try {
        const cursor = z.strictObject({projectId:z.string().nullable(),after:z.string()}).parse(JSON.parse(Buffer.from(params.cursor,'base64url').toString('utf8')));
        if (cursor.projectId !== (params.projectId ?? null)) throw new Error();
        after = cursor.after;
      } catch { throw new ControlFailure('invalid-request'); }
    }
    const remaining = items.filter(item => keyOf(item).localeCompare(after) > 0);
    const page = remaining.slice(0,params.limit);
    return {items:page,...(remaining.length > page.length ? {nextCursor:Buffer.from(JSON.stringify({projectId:params.projectId ?? null,after:keyOf(page.at(-1)!)})).toString('base64url')} : {})};
  }
  async function prepareDoor(params: DoorParameters) {
    const apps = {blender:'org.blenderfoundation.blender', 'bambu-studio':'com.bambulab.bambu-studio', orca:'com.softfever3d.orca-slicer'};
    if (params.handoffId) {
      if (!printHandoff) throw new ControlFailure('unavailable');
      const manifest = await printHandoff.store.read(params.handoffId);
      const folder = printHandoff.store.directory(manifest.id);
      if (params.door === 'finder') return {action:'reveal',fileURL:pathToFileURL(await realpath(folder)).href,projectRevision:null};
      const suffix = params.door === 'blender' ? '.blend' : '.3mf';
      const artifacts = Object.values(manifest.artifacts).filter(artifact => artifact.file.toLowerCase().endsWith(suffix));
      if (artifacts.length !== 1) throw new ControlFailure('unavailable');
      const artifact = artifacts[0]!;
      const original = join(folder,artifact.file);
      await contained(folder,original);
      const bytes = await readBoundedCaptureFile(original,artifact.byteLength);
      if (bytes.length !== artifact.byteLength || createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) throw new ControlFailure('unavailable');
      // Desktop editors may save in place. Never give them the immutable,
      // hash-verified bundle; each open gets its own retained editable copy.
      const copies = join(dirname(auth.directory),'door-copies');
      await mkdir(copies,{recursive:true,mode:0o700});
      const info = await lstat(copies);
      if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077) !== 0) throw new ControlFailure('unavailable');
      const destination = await mkdtemp(join(copies,'open-'));
      const file = join(destination,artifact.file);
      try { await writeFile(file,bytes,{flag:'wx',mode:0o600}); }
      catch (error) { await rm(destination,{recursive:true,force:true}); throw error; }
      return {action:'open',fileURL:pathToFileURL(file).href,applicationBundleId:apps[params.door],projectRevision:null};
    }
    if (!projects) throw new ControlFailure('unavailable');
    await projects.get(params.projectId!); // Distinguish a missing project from one awaiting capture.
    const row = (await captureRows(params.projectId))[0];
    if (!row || params.door !== 'finder') throw new ControlFailure('unavailable');
    return {action:'reveal',fileURL:await contained(services.captureDirectory!,row.folder,true),projectRevision:row.project.revision};
  }
  const admitSetup = () => {
    if (services.appUpdate?.restarting()) throw new ControlFailure('conflict', 'Counterpart is restarting. Try again in a moment.');
  };
  return async (method: ControlMethod, raw: unknown): Promise<unknown> => {
    const checked = parameters[method].safeParse(raw);
    if (!checked.success) throw new ControlFailure('invalid-request', undefined, formatZodIssues(checked.error.issues));
    try {
      switch (method) {
        case 'app.prepareUpdate':
          if (!services.appUpdate) throw new ControlFailure('unavailable');
          return {ready: !services.appUpdate.busy() && services.appUpdate.prepare()};
        case 'printer.check': {
          // #827: with no printer listed there is only the placeholder MCP to ask; say what's missing instead.
          // Review R4: from the printer catalog, so a companion without objects says it too.
          const listed=services.printerListed?.()??services.objects?.printerListed()??true;
          if(!listed)throw new ControlFailure('conflict',NO_PRINTER);
          if(!services.printerCheck)throw new ControlFailure('unavailable');
          return services.printerCheck.get(parameters[method].parse(raw).start);
        }
        case 'health':
        case 'status.get': {
          // Never waits on a probe: a capability whose check is still running is false and named in `checking`,
          // so the first status after an update answers at once (#751) and a later one has the settled value.
          const reconstruction = services.objects ? reconstructionReadinessNow() : {ok:false};
          return {protocolVersion:1,companionVersion:services.companionVersion,...(services.appBuild?{appBuild:services.appBuild}:{}),...(services.appPayload?{appPayload:services.appPayload}:{}),platform:hostPlatform(),...(services.name?{name:services.name}:{}),transport:auth.transport,
          pairedDeviceCount:(await auth.listDevices()).length,capabilities:{capture:!!capture?.captures,cleanup:!!capture?.scanProcessing,printerHandoff:!!printHandoff,nearbyPairing:!!services.nearby,
            filamentPhotoScan:!!services.objects,objectsCreate:!!services.objects,allowIncompleteCapture:!!services.objects?.objectCaptureImages,printSettings:!!services.objects?.printSettingsAvailable,printControl:!!services.objects?.printSettingsAvailable,
            events:!!services.events&&!!services.liveActivityTokens,structuredPasses:!!services.objects,genericConfirmations:!!services.objects,materialChoice:!!services.objects,colourMapping:!!services.objects,projectSettings:!!services.objects,projectPreferences:!!services.objects,projectRename:!!services.objects,makeFromScan:!!services.objects,makeFromScanPhotos:!!services.objects,messagePhotos:!!services.objects,messageIds:!!services.objects,publishedModels:!!services.objects,fitFields:!!services.objects,mcpUpdates:!!services.mcpUpdates,printerSetup:!!services.printerSetup,blenderAddon:!!services.blenderAddon,printCopies:!!services.objects?.printCopiesAvailable,printerChoices:!!services.objects&&!!services.printerSetup,targetPrinterOnCreate:!!services.objects&&!!services.printerSetup,defaultPrinter:!!services.objects?.defaultPrinterAvailable,icloudEnrolment:!!services.icloudToken,reconstructionReviewV1:reconstruction!=='checking'&&reconstruction.ok},
            ...(reconstruction==='checking'?{checking:['reconstructionReviewV1']}:{})};
        }
        case 'blender.status':
        case 'blender.check':
        case 'blender.update': {
          parameters[method].parse(raw);
          if(!services.blenderAddon)throw new ControlFailure('unavailable');
          return {blender:method==='blender.update'?services.blenderAddon.update():method==='blender.check'?services.blenderAddon.requestCheck():services.blenderAddon.current()};
        }
        case 'printers.updateMcp': {
          if(!services.mcpUpdates)throw new ControlFailure('unavailable');
          const {mcpId,fresh}=parameters[method].parse(raw);
          try { return {update: await services.mcpUpdates.update(mcpId, fresh !== undefined ? {fresh} : {})}; }
          catch (error) {
            const {McpUpdateError} = await import('./printing/mcp-updates.js');
            if (error instanceof McpUpdateError) throw new ControlFailure(error.code === 'not-found' ? 'not-found' : 'unavailable', error.message);
            throw error;
          }
        }
        case 'printers.mcps': case 'printers.installMcp': case 'printers.discover': case 'printers.check': case 'printers.obtain': case 'printers.add': case 'printers.remove': case 'printers.chooseMcp': case 'printers.completeSettings': {
          const setup = services.printerSetup;
          if (!setup) throw new ControlFailure('unavailable');
          const {PrinterSetupError} = await import('./printing/setup.js');
          const {McpUpdateError} = await import('./printing/mcp-updates.js');
          try {
            if (method === 'printers.mcps') return await setup.mcps(parameters[method].parse(raw));
            admitSetup();
            if (method === 'printers.discover') return await setup.discover();
            if (method === 'printers.check') return {check: await setup.check(parameters[method].parse(raw).printer)};
            if (method === 'printers.obtain') return await setup.obtain(parameters[method].parse(raw));
            if (method === 'printers.add') return await setup.add(parameters[method].parse(raw).printer);
            if (method === 'printers.remove') return await setup.remove(parameters[method].parse(raw).destinationId);
            if (method === 'printers.completeSettings') { const {destinationId, model} = parameters[method].parse(raw); return await setup.completeSettings(destinationId, model); }
            if (method === 'printers.chooseMcp') { const {destinationId, backend} = parameters[method].parse(raw); return await setup.chooseMcp(destinationId, backend); }
            return await setup.installMcp(parameters[method].parse(raw).package);
          } catch (error) {
            if (error instanceof PrinterSetupError) throw new ControlFailure(error.code === 'invalid' ? 'invalid-request' : error.code, error.message);
            if (error instanceof McpUpdateError) throw new ControlFailure(error.code === 'not-found' ? 'not-found' : 'unavailable', error.message);
            throw error;
          }
        }
        case 'devices.list': {
          const devices = await auth.listDevices();
          const legacy = await auth.legacyDeviceIds?.() ?? new Set<string>();
          return {devices: await Promise.all(devices.map(async device => {
            const seen = await services.presence?.get(device.deviceId) ?? {};
            return {...device, ...(seen.model ? {model: seen.model} : {}), ...(seen.lastSeenAt !== undefined ? {lastSeenAt: seen.lastSeenAt} : {}),
              ...(legacy.has(device.deviceId) ? {legacy: true} : {})};
          }))};
        }
        case 'events.wait': {
          if (!services.events) throw new ControlFailure('unavailable');
          const {after, timeoutMs, limit} = parameters[method].parse(raw);
          return await services.events.wait(after, {waitMs: timeoutMs ?? 25000, ...(limit !== undefined ? {limit} : {})});
        }
        case 'liveActivity.tokens': {
          if (!services.liveActivityTokens) throw new ControlFailure('unavailable');
          return await services.liveActivityTokens.list(new Set((await auth.listDevices()).map(device => device.deviceId)));
        }
        case 'devices.remove': {
          const {deviceId} = parameters[method].parse(raw);
          if (!(await auth.listDevices()).some(device => device.deviceId === deviceId)) throw new ControlFailure('not-found');
          await auth.revoke(deviceId);
          // Its Live Activity tokens and presence go with it.
          await services.liveActivityTokens?.removeDevice(deviceId).catch(() => undefined);
          await services.presence?.forget(deviceId).catch(() => undefined);
          return {removed:true};
        }
        case 'pairing.icloudToken': {
          parameters[method].parse(raw);
          if (!services.icloudToken) throw new ControlFailure('unavailable');
          return services.icloudToken();
        }
        case 'pairing.create': {
          let {login} = parameters[method].parse(raw);
          if (login === undefined) {
            if (auth.transport === 'lan') login = 'lan';
            else {
              const state = JSON.parse((await readBoundedCaptureFile(join(auth.directory,'auth.json'),4*1024*1024)).toString('utf8'));
              login = z.string().parse(state.configuration.allowedLogins[0]);
            }
          }
          if (!auth.allowsLogin(login)) throw new ControlFailure('invalid-request');
          // The invitation JSON keeps its v1 fields; with the server's v2 details the QR is a v2 link.
          return await auth.createPairing(login,undefined,services.pairingLink?.());
        }
        case 'fusion.setup': {
          admitSetup();
          if (!services.fusionSetup) throw new ControlFailure('unavailable');
          return await services.fusionSetup(parameters[method].parse(raw).install);
        }
        case 'fusion.status': {
          if (!services.fusionStatus) throw new ControlFailure('unavailable');
          parameters[method].parse(raw);
          return await services.fusionStatus();
        }
        case 'diagnostics.bundle': {
          if (!services.diagnostics) throw new ControlFailure('unavailable');
          parameters[method].parse(raw);
          return await services.diagnostics();
        }
        case 'cad.status': case 'cad.setup': {
          if (method === 'cad.setup') admitSetup();
          if (!services.cadSettings) throw new ControlFailure('unavailable');
          parameters[method].parse(raw);
          if (method === 'cad.status') return {cad: await services.cadSettings.view()};
          try { return {cad: await services.cadSettings.setUp()}; }
          catch (error) {
            if (error instanceof CadSetupRefused) throw new ControlFailure('conflict', error.message);
            throw error;
          }
        }
        case 'fusion.report': case 'fusion.claimSetup': case 'fusion.setupDone': {
          if (!services.runtimeSettings) throw new ControlFailure('unavailable');
          if (method === 'fusion.report') return services.runtimeSettings.reportFusion(parameters[method].parse(raw));
          if (method === 'fusion.setupDone') return services.runtimeSettings.completeFusion(parameters[method].parse(raw));
          return services.runtimeSettings.claimFusion(parameters[method].parse(raw).claimantId);
        }
        case 'modelAccess.get': {
          if (!services.modelAccess) throw new ControlFailure('unavailable');
          return services.modelAccess.get();
        }
        case 'modelAccess.set': {
          if (!services.modelAccess) throw new ControlFailure('unavailable');
          const {expectedRevision,choice} = parameters[method].parse(raw);
          return await services.modelAccess.set(expectedRevision,choice);
        }
        case 'modelAccess.check': {
          if (!services.modelAccess) throw new ControlFailure('unavailable');
          return services.modelAccess.startCheck(parameters[method].parse(raw).revision);
        }
        case 'pairing.isActive': return {active:await auth.isPairingActive(parameters[method].parse(raw).code)};
        case 'nearby.list': return {items:services.nearby?.pending() ?? []};
        case 'nearby.answer': {
          const {id,allow} = parameters[method].parse(raw);
          if (!services.nearby) throw new ControlFailure('unavailable');
          if (!(await services.nearby.answer(id,allow))) throw new ControlFailure('not-found');
          return {answered:true};
        }
        case 'jobs.active': parameters[method].parse(raw); return await activeJobs();
        case 'jobs.list': return await jobIndex(parameters[method].parse(raw));
        case 'confirmations.list': return {items:printHandoff?.relay.pending({unclaimedOnly:true}) ?? []};
        case 'confirmations.answer': {
          const {id,answer} = parameters[method].parse(raw);
          if (!printHandoff?.relay.pending({unclaimedOnly:true}).some(item => item.id === id && item.expiresAtMs > Date.now()) || !printHandoff.relay.respond(id,answer)) throw new ControlFailure('not-found');
          return {answered:true};
        }
        case 'doors.prepare': return await prepareDoor(parameters[method].parse(raw));
        case 'objects.settings.get': case 'objects.settings.set': {
          const objects = services.objects;
          if (!objects) throw new ControlFailure('unavailable');
          try {
            const {projectSettingsView} = await import('./objects/http.js');
            if (method === 'objects.settings.get') return {settings: projectSettingsView(await objects.get(parameters[method].parse(raw).id))};
            const {id, ...patch} = parameters[method].parse(raw);
            const updated = await objects.setProjectSettings(id, patch);
            return {settings: projectSettingsView(updated), object: {...publicObject(objects.named(updated), 'local'), directory: objects.dir(updated.id)}};
          } catch (error) {
            if (error instanceof ObjectNotFoundError) throw new ControlFailure('not-found');
            if (error instanceof InvalidStateError) throw new ControlFailure('conflict', error.message);
            throw error;
          }
        }
        case 'objects.selectPlate': case 'objects.answerAsk': case 'objects.answerReconstruction': case 'objects.duplicate': case 'objects.makeFromScan': case 'objects.locate': case 'objects.list': case 'objects.printers': case 'objects.filaments': case 'objects.colourMapping': case 'objects.selectPrinter': case 'objects.get': case 'objects.passActivity': case 'objects.start': case 'objects.cancelPass': case 'objects.delete': case 'objects.correct': case 'objects.answerCloseup': case 'objects.print': case 'objects.answerPrintConfirmation':
        case 'objects.addStarter': case 'objects.create': case 'objects.addFile': case 'objects.makePlate':
        case 'filaments.identify': case 'filaments.list': case 'filaments.presets': case 'filaments.import': case 'filaments.save': case 'filaments.remove':
        case 'objects.estimate': case 'objects.pausePrint': case 'objects.resumePrint': case 'objects.cancelPrint': case 'objects.camera': case 'printers.camera': case 'printers.setDefault': case 'printers.filaments': case 'printers.setSlot': case 'printers.route': case 'settings.get': case 'settings.set': {
          const objects = services.objects;
          if (!objects && method === 'objects.list' && services.appUpdate) {
            parameters[method].parse(raw);
            return {objects: [], objectsAvailable: false, updateBusy: services.appUpdate.busy()};
          }
          if (!objects) throw new ControlFailure('unavailable');
          try {
            // The Mac app is on this Mac: it gets each object's folder to read the renders and model from.
            // A new project whose first files are arriving from the phone says so (`progress`), so the Mac shows it as
            // sending; one with no files and nothing arriving is a draft still on the phone.
            const projectRow = (o: Awaited<ReturnType<typeof objects.get>>) => ({...publicObject(o, 'local'), directory: objects.dir(o.id),
              ...(o.state === 'new' && !o.progress && objects.receiving(o.id) ? {progress: RECEIVING} : {})});
            const local = (o: Awaited<ReturnType<typeof objects.get>>) => projectRow(objects.named(o));
            if (method === 'objects.start') {
              const {id, ...options} = parameters[method].parse(raw);
              return {object: local(await objects.start(id, undefined, undefined, options))};
            }
            if (method === 'objects.addStarter') return {object: local(await objects.addStarter(parameters[method].parse(raw).starterId))};
            if (method === 'objects.duplicate') return {object: local(await objects.duplicate(parameters[method].parse(raw).id))};
            if (method === 'objects.makePlate') return {object: local(await objects.makePlate(parameters[method].parse(raw)))};
            if (method === 'objects.makeFromScan') { const {id, ...made} = parameters[method].parse(raw); return {object: local(await objects.makeFromScan(id, made))}; }
            if (method === 'objects.locate') return {object: local(await objects.locate(parameters[method].parse(raw).id))};
            if (method === 'objects.list') {
              const {since} = parameters[method].parse(raw);
              const previous = since && since === lastList?.snapshot ? lastList : undefined;
              const list = await objects.list({incremental: !!previous});
              const hashes = new Map<string,string>(), changes: ReturnType<typeof local>[] = [];
              for (const o of list) {
                // list() has already applied fresh file, monitor, estimate and
                // printer state. Receiving is the one additional dynamic field.
                const stable = Object.isFrozen(o) && !(o.state === 'new' && !o.progress && objects.receiving(o.id));
                let hash = stable ? fingerprints.get(o) : undefined;
                let row;
                if (!hash) {
                  row = projectRow(o);
                  hash = createHash('sha256').update(JSON.stringify(row)).digest('hex');
                  if (stable) fingerprints.set(o, hash);
                }
                if (previous?.hashes.get(o.id) !== hash) changes.push(row ?? projectRow(o));
                hashes.set(o.id,hash);
              }
              // The token covers order and every field, including changes
              // which deliberately leave updatedAtMs alone. A stale token,
              // restart or ordinary client always receives a full response.
              const snapshot = createHash('sha256').update([...hashes.values()].join('')).digest('hex');
              lastList = {snapshot,hashes};
              return {objects:changes, ...(list.length || previous ? {snapshot} : {}),
                ...(previous ? {base:since, order:[...hashes.keys()]} : {}),
                ...(services.appUpdate ? {updateBusy: services.appUpdate.busy()} : {})};
            }
            if (method === 'objects.printers') return objects.printers();
            if (method === 'objects.filaments') return await objects.filamentMenu(parameters[method].parse(raw).id);
            if (method === 'objects.colourMapping') return await objects.colourMapping(parameters[method].parse(raw).id);
            if (method === 'objects.passActivity') {
              const {id, index} = parameters[method].parse(raw);
              return {activity: await objects.passActivity(id, index)};
            }
            if (method === 'objects.cancelPass') return {object: local(await objects.cancelPass((parameters[method].parse(raw) as {id: string}).id))};
            if (method === 'objects.delete') { await objects.delete((parameters[method].parse(raw) as {id: string}).id, 'mac'); return {deleted: true}; }
            if (method === 'objects.create') {
              const {instructions, kind, url, destinationId} = parameters[method].parse(raw);
              return {object: local(await objects.create(instructions, kind, url, undefined, destinationId))};
            }
            if (method === 'objects.estimate') {
              const {id, ...request} = parameters[method].parse(raw);
              return await objects.estimate(id, request);
            }
            if (method === 'objects.pausePrint' || method === 'objects.resumePrint' || method === 'objects.cancelPrint') {
              const action = method === 'objects.pausePrint' ? 'pause' : method === 'objects.resumePrint' ? 'resume' : 'cancel';
              return {object: local(await objects.control(parameters[method].parse(raw).id, action))};
            }
            if (method === 'objects.camera' || method === 'printers.camera') {
              try {
                const frame = method === 'objects.camera' ? await objects.camera(parameters[method].parse(raw).id) : await objects.printerCamera(parameters[method].parse(raw).destinationId);
                return {format: 'jpeg', base64: frame.bytes.toString('base64'), capturedAt: frame.capturedAt};
              } catch (error) {
                if (error instanceof CameraUnavailableError) throw new ControlFailure(error.reason === 'no-camera' ? 'not-found' : 'unavailable', error.message);
                throw error;
              }
            }
            if (method === 'printers.setDefault') return await objects.setDefaultPrinter(parameters[method].parse(raw).destinationId);
            if (method === 'printers.filaments') return await objects.printerFilaments(parameters[method].parse(raw).destinationId);
            if (method === 'printers.setSlot') return await objects.setPrinterSlot(parameters[method].parse(raw));
            if (method === 'printers.route') {
              const {destinationId, route} = parameters[method].parse(raw);
              return {route: await objects.printRoute(destinationId, route) ?? null};
            }
            if (method === 'settings.get') return {settings: await objects.settings()};
            if (method === 'filaments.identify') {
              const {path,destinationId} = parameters[method].parse(raw);
              return await objects.identifyFilament({path},destinationId);
            }
            if (method === 'filaments.list') return {spools:await objects.spareFilaments()};
            if (method === 'filaments.presets') return await objects.filamentPresets(parameters[method].parse(raw));
            if (method === 'filaments.import') return await objects.importFilamentPresets(parameters[method].parse(raw));
            if (method === 'filaments.save') return {spools:await objects.spareFilaments({save:parameters[method].parse(raw)})};
            if (method === 'filaments.remove') return {spools:await objects.spareFilaments({remove:parameters[method].parse(raw).id})};
            if (method === 'settings.set') return {settings: await objects.updateSettings(parameters[method].parse(raw))};
            if (method === 'objects.addFile') {
              const {id, kind, path, forMessage} = parameters[method].parse(raw);
              const receipt = await objects.addFileReceipt(id, kind, path, forMessage);
              return {...receipt, object: local(receipt.object)};
            }
            if (method === 'objects.correct') {
              const {id, note, photos, photoNames, messageId} = parameters[method].parse(raw);
              return {object: local(await objects.correct(id, note, photos, photoNames, messageId))};
            }
            if (method === 'objects.selectPlate') {
              const {id, fileIndex, plateIndex} = parameters[method].parse(raw);
              return {object: local(await objects.selectPlate(id, fileIndex, plateIndex))};
            }
            if (method === 'objects.answerAsk') {
              const {id, askId, choices} = parameters[method].parse(raw);
              return {object: local(await objects.answerAsk(id, askId, choices))};
            }
            if (method === 'objects.answerReconstruction') {
              const {id, reviewId, answer} = parameters[method].parse(raw);
              return {object: local(await objects.answerReconstruction(id, reviewId, answer))};
            }
            if (method === 'objects.answerPrintConfirmation') {
              const {id, confirmationId, answer} = parameters[method].parse(raw);
              return {object: local(await objects.answerPrintConfirmation(id, confirmationId, answer))};
            }
            const params = parameters[method].parse(raw) as {id: string; destinationId?: string; note?: string; bestGuess?: boolean} & import('./objects/service.js').PrintOptions;
            const object = method === 'objects.get' ? await objects.view(params.id)
              : method === 'objects.selectPrinter' ? await objects.selectPrinter(params.id, params.destinationId!)
              : method === 'objects.answerCloseup' ? await objects.answerCloseup(params.id, {bestGuess: params.bestGuess!, photoNames: (params as {photoNames?: string[]}).photoNames, ...((params as {text?: string}).text ? {text: (params as {text?: string}).text} : {}),
                ...((params as {sizes?: {id: string; mm: number}[]}).sizes ? {sizes: (params as {sizes?: {id: string; mm: number}[]}).sizes} : {}),
                ...((params as {measured?: string[]}).measured ? {measured: (params as {measured?: string[]}).measured} : {})})
              : await objects.print(params.id, (({id: _id, ...options}) => options)(params));
            return {object: local(object)};
          } catch (error) {
            if (error instanceof ObjectNotFoundError) throw new ControlFailure('not-found');
            // Its sentence is written for the person ("There is no model to print yet.").
            // A refused answer says which field and why.
            if (error instanceof InvalidAnswerError) throw new ControlFailure('invalid-request', error.message);
            if (error instanceof SlicerRefusedError) throw new ControlFailure('slicer-error', error.message);
            if (error instanceof InvalidStateError || error instanceof InvalidFileError) throw new ControlFailure('conflict', error.message);
            throw error;
          }
        }
      }
    } catch (error) {
      if (error instanceof ControlFailure) throw error;
      // Request schemas were checked above. A schema failure here belongs to
      // persisted/service data, not to the caller's valid request.
      if (error instanceof z.ZodError) throw new ControlFailure('unavailable');
      if (error instanceof RemoteAuthFailure) throw new ControlFailure(error.code === 'rate-limited' ? 'conflict' : 'unavailable');
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as {code?:string}).code === 'not-found') throw new ControlFailure('not-found');
      if ((error as {code?:string}).code === 'precondition-failed') throw new ControlFailure('conflict');
      throw new ControlFailure('unavailable');
    }
  };
}

export async function companionVersion() {
  return z.object({version:z.string()}).parse(JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'))).version;
}

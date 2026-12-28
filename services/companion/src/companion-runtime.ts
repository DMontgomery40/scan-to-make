import {reportsCompletion} from './objects/completion-intent.js';
import { randomUUID } from 'node:crypto';
import {ModelSizeStore} from './model-size.js';
import {createModelSizeRunner} from './model-size-runner.js';
import {fusionCalls} from './fusion-calls.js';
import {mkdir,readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {ScanProcessingStore,createScanCleanupRunner} from './scan-processing.js';
import {dirname,isAbsolute,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {FileSavedProjectStorage} from '@scan-to-make/project';
import {CaptureStore} from './capture-import.js';
import {DetailStillStore} from './detail-stills.js';
import {createCaptureConverter} from './capture-converter.js';
import { startCompanionServer } from './server.js';
import { instanceName } from './bonjour.js';
import { computerName, discoverAddresses, localHostName, macDisplayName } from './lan-addresses.js';
import { RemoteAuthStore } from './remote-auth.js';
import { createPrintHandoffServices, type PrintHandoffServices } from './print-handoff-http.js';
import { remoteDestinationsFor } from './remote-mcp-http.js';
import { PrinterHandoffRunner, PrinterMcpClient, PrinterClientScope, PrinterSessionPool, printerHandoffConfigSchema, readPrinterHandoffConfig, toolResultJson } from '@scan-to-make/printer-handoff';
import { PrinterDirectory } from './printing/directory.js';
import { CameraFrames } from './printing/camera.js';
import { CompanionSettingsStore, autoUpdatesMcps } from './settings.js';
import { EventLog } from './events/log.js';
import { projectTitle, sizeText } from './events/words.js';
import { LiveActivityTokenStore } from './devices/live-activity-tokens.js';
import { DevicePresence } from './devices/presence.js';
import { pruneLegacyDevices } from './devices/legacy.js';
import { McpOverrides, McpUpdater, inFlight } from './printing/mcp-updates.js';
import { McpAutoUpdater, companionBusy, contractCheck, localWork, settingUp } from './printing/mcp-auto-update.js';
import { PrintGate } from './printing/print-gate.js';
import { appInstall, hostEnvironment } from './printing/mcp-install.js';
import { IcloudEnrolment } from './icloud-enrolment.js';
import {startLocalControl} from './local-control.js';
import {diagnosticsBundle, directorySource} from './diagnostics.js';
import {createControlDispatcher, companionVersion} from './local-control-services.js';
import type {CaptureServices} from './capture-http.js';
import {RuntimeSettings} from './runtime-settings.js';
import {ModelAccessService} from './model-access.js';
import {createPrinterCheck} from './printer-check.js';
import {ObjectStore} from './objects/store.js';
import {ObjectService} from './objects/service.js';
import {generateTitle} from './objects/title.js';
import {PassTimings} from './touchup/stages.js';
import {printerStlSize} from './objects/stl-size.js';
import {findMacReconstruct,macScanToStl,reconstructionReadinessNow,stopReadinessProbes} from './objects/reconstruct.js';
import {macDrawPicture} from './objects/pictures.js';
import {runTouchup, acquireBlenderLock, CODE_LOCK_PATH} from './touchup/touchup.js';
import {CadSettings, cadCalls} from './cad-settings.js';
import {toolErrorText} from './touchup/blender.js';
import {BlenderAddonRepair, BlenderSetupUnavailableError, type BlenderSetupReport} from './touchup/addon-repair.js';
import {mcpPackageName} from './printing/print-settings.js';
import {loadPrinterCatalog,type PrinterCatalog} from './objects/printers.js';
import {PrinterSetup,findMcpFolders} from './printing/setup.js';
import {homedir} from 'node:os';
import {ControlFailure} from './local-control-protocol.js';
import {NO_PRINTER,NO_SOFTWARE_FOR_CODE_ENGINE,noSoftwareToCheck} from './no-printer.js';
import {pruneDoorCopies} from './retention.js';

/** A single companion process. The signed Mac parent and the standalone
 * CLI use the same signal, including during migration and listener startup. */
export async function serveCompanion(signal: AbortSignal): Promise<void> {
  const clients = new PrinterClientScope();
  const pool = new PrinterSessionPool();
  const cleanup: Shutdown[] = [stopReadinessProbes];
  // A pending probe can itself be what startup is awaiting.
  const interrupt = () => { void clients.close(); };
  signal.addEventListener('abort', interrupt, {once:true});
  try {
    await clients.run(() => start(signal, pool, action => cleanup.push(action)));
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once:true}));
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    signal.removeEventListener('abort', interrupt);
    await drainCompanion(cleanup, () => pool.close(), () => clients.close());
  }
}

type Shutdown = () => void | Promise<unknown>;

/** Wake long polls, stop admissions and let each owner drain. A failed
 * close must never strand another owner's children or skip the pool. */
export async function drainCompanion(cleanup: Shutdown[], ...last: Shutdown[]): Promise<void> {
  const settle = (work: Shutdown[]) => Promise.allSettled(work.map(async close => close()));
  const outcomes = [...await settle(cleanup), ...await settle(last)];
  if (outcomes.some(result => result.status === 'rejected')) throw new Error('Companion shutdown failed');
}

async function start(signal: AbortSignal, printerPool: PrinterSessionPool, own: (close: Shutdown) => void) {
  let serving = false;
  // #850: the app build and payload that launched this companion (Counterpart for Mac sets them), read once and taken out of
  // the environment, so no printer MCP, worker or tool started from here inherits them. Only status.get carries them.
  const launchedBy={...(process.env.SCAN_TO_MAKE_APP_BUILD?{appBuild:process.env.SCAN_TO_MAKE_APP_BUILD}:{}),...(process.env.SCAN_TO_MAKE_APP_PAYLOAD?{appPayload:process.env.SCAN_TO_MAKE_APP_PAYLOAD}:{})};
  delete process.env.SCAN_TO_MAKE_APP_BUILD;delete process.env.SCAN_TO_MAKE_APP_PAYLOAD;

  signal.throwIfAborted();
  // Presence is explicit opt-in. Invalid/empty configuration must fail, never fall back.
  const directory = process.env.SCAN_TO_MAKE_REMOTE_AUTH_DIR;
  const remoteAuth =
    directory === undefined ? undefined : await RemoteAuthStore.open(directory);
  // Invalid model preferences must not take the paired phone API offline.
  const modelAccess = remoteAuth ? await ModelAccessService.open(remoteAuth.directory,undefined,{
    legacyClaude:!!process.env.SCAN_TO_MAKE_CLAUDE_PATH,
    defaultLogin:process.env.SCAN_TO_MAKE_MODEL_WORKER ? async request=>(await import('./login-policy.js')).automaticLogin(AbortSignal.any([signal,request])) : undefined,
  }).catch(() => undefined) : undefined;

  own(() => modelAccess?.close());
  signal.throwIfAborted();
  const captureDirectory=process.env.SCAN_TO_MAKE_CAPTURE_DIR;
  if(captureDirectory!==undefined&&(!remoteAuth||!isAbsolute(captureDirectory)))throw new Error('Capture requires authentication and an absolute private directory');
  const storage=captureDirectory===undefined?undefined:new FileSavedProjectStorage(join(captureDirectory,'projects'));
  const capture:CaptureServices|undefined=storage&&captureDirectory?{storage,captures:new CaptureStore(storage,join(captureDirectory,'captures'),createCaptureConverter({
   executable:process.env.SCAN_TO_MAKE_CAPTURE_PYTHON??'python3',temporaryRoot:join(captureDirectory,'workers'),
  })),detailStills:new DetailStillStore(storage,join(captureDirectory,'captures'))}:undefined;
  const scanTool=process.env.SCAN_TO_MAKE_SCAN_REPAIR_TOOL;
  const scanBlender=process.env.SCAN_TO_MAKE_SCAN_BLENDER;
  if(scanTool!==undefined||scanBlender!==undefined){
   if(!capture||!captureDirectory||!scanTool||!scanBlender)throw new Error('Scan processing requires authenticated capture storage, tool and Blender paths');
   Object.assign(capture,{scanProcessing:new ScanProcessingStore(capture.storage,capture.captures!,join(captureDirectory,'captures'),createScanCleanupRunner({toolPath:scanTool,blender:scanBlender,python:process.env.SCAN_TO_MAKE_CAPTURE_PYTHON??'python3',correctTool:process.env.SCAN_TO_MAKE_SCAN_CORRECT_TOOL??join(dirname(scanTool),'../scan-correct/correct.py'),adapter:process.env.SCAN_TO_MAKE_CORRECTION_ADAPTER as 'scripted'|'anthropic'|'openai'|undefined,model:process.env.SCAN_TO_MAKE_CORRECTION_MODEL,baseUrl:process.env.SCAN_TO_MAKE_CORRECTION_BASE_URL,keyEnv:process.env.SCAN_TO_MAKE_CORRECTION_KEY_ENV,printable:{},
    // The saved selection, including phone changes, is snapshotted when cleanup is admitted.
    selectAI:()=>modelAccess?.cleanupSnapshot()??{access:{kind:'none'}},
    ai:{access:{kind:'none'},cli:fileURLToPath(new URL('./ai-tweak-cli.js',import.meta.url)),judgeTool:process.env.SCAN_TO_MAKE_AI_JUDGE_TOOL??join(dirname(scanTool),'../ai-tweak-judge')}}))});
  }
  const handoffConfigPath=process.env.SCAN_TO_MAKE_PRINTER_HANDOFF_CONFIG||undefined;
  const handoffDirectoryEnv=process.env.SCAN_TO_MAKE_PRINTER_HANDOFF_DIR||undefined;
  if((handoffConfigPath===undefined)!==(handoffDirectoryEnv===undefined))throw new Error('Printer handoff requires both its config path and bundle directory');
  if(handoffConfigPath!==undefined&&(!remoteAuth||!isAbsolute(handoffConfigPath)||!isAbsolute(handoffDirectoryEnv!)))throw new Error('Printer handoff requires authentication and absolute config and directory paths');
  // #834: a fresh Mac has no printer handoff config (nothing there writes one). The companion builds the same placeholder
  // the Linux host writes to a file (tools/linux-host default_printer_config): the app's own copy of bambu-printer-mcp,
  // never listed as a printer. Printers added in Settings → Printers then join the catalog live, with no restart.
  const builtIn=handoffConfigPath===undefined&&remoteAuth?(()=>{
    const entry=appInstall('bambu-printer-mcp',hostEnvironment(dirname(remoteAuth.directory))).entry!;
    return {entry,directory:join(dirname(remoteAuth.directory),'printer-handoff'),
      config:printerHandoffConfigSchema.parse({backend:'bambu-printer-mcp',process:{command:process.execPath,args:[entry]}})};
  })():undefined;
  if(builtIn)await mkdir(builtIn.directory,{recursive:true,mode:0o700});
  const handoffDirectory=handoffDirectoryEnv??builtIn?.directory;
  const handoffConfig=handoffConfigPath===undefined?builtIn?.config:await readPrinterHandoffConfig(handoffConfigPath);
  const placeholderEntryPoint=process.env.SCAN_TO_MAKE_DEFAULT_PRINTER_ENTRY??builtIn?.entry;
  let mcpUpdates:McpUpdater|undefined;
  let blenderAddon:BlenderAddonRepair|undefined;
  /**
   * Every process started from the Mac's own profile runs the version an Update installed. While `current` is only
   * the placeholder (#834), design passes, the code engine, Fusion, the Blender check and STL sizes run through the
   * listed default printer's MCP; with no printer listed, through Counterpart's own copy (the placeholder) when it
   * is installed, since none of them needs a printer; with neither, there is none (they say to download printer
   * software). Printing needs a listed printer whatever this returns (ObjectService.printerListed).
   */
  const runningHandoff=():import('@scan-to-make/printer-handoff').PrinterHandoffConfig|undefined=>{
    if(!handoffConfig)return undefined;
    const catalog=printerCatalog;
    if(placeholderEntryPoint!==undefined&&(!catalog||catalog.placeholder)){
      const id=catalog?.destinations.length?catalog.defaultDestinationId:undefined;
      const config=id===undefined?undefined:catalog!.resolve(id);
      if(config)return mcpUpdates?mcpUpdates.effective(id!,config):config;
      if(!existsSync(placeholderEntryPoint))return undefined;
    }
    return mcpUpdates?mcpUpdates.effective('current',handoffConfig):handoffConfig;
  };
  const printerCheck=handoffConfig===undefined?undefined:createPrinterCheck(()=>runningHandoff()??handoffConfig);
  // One long-lived MCP session per printer destination, shared by every call to it.
  own(() => printerCheck?.close());
  let printerDirectory:PrinterDirectory|undefined;
  const onConnect=(destinationId:string)=>(catalog:import('@scan-to-make/printer-handoff').PrinterToolCatalog)=>printerDirectory?.connected(destinationId,catalog);
  const printHandoff=handoffConfig===undefined?undefined:createPrintHandoffServices(handoffConfig,handoffDirectory!,{pool:printerPool,destinationId:'current',onConnect:onConnect('current')});
  // A print and an update of its printer's MCP never overlap (the phone's handoff route prints on `current`).
  const printGate=new PrintGate();
  if(printHandoff)printHandoff.admit=()=>printGate.hold('current');
  // #827: with no printer listed, the phone's handoff route and `/v1/mcp` say so instead of reaching the placeholder MCP
  // (the same live check ObjectService's print and estimate use).
  // Review R4: read from the printer catalog (reloaded in place), not from ObjectService, which a companion without
  // capture doesn't have.
  const printerListed=()=>printerCatalog?printerCatalog.destinations.length>0:objects?.printerListed()??true;
  const noPrinterListed=()=>printerListed()?undefined:NO_PRINTER;
  if(printHandoff)printHandoff.refuse=noPrinterListed;
  // docs/design/remote-mcp.md: `/v1/mcp` reaches every configured destination through its own shared session and relay.
  // It reads the live destination map below (Add, Remove and Complete Settings change it in place).
  if(printHandoff)printHandoff.remoteRelays=()=>[...(printerDestinations?.values()??[])].map(services=>services.relay);
  // Objects keep the user's printer MCP; each model pass snapshots the saved AI selection.
  const claudePath=process.env.SCAN_TO_MAKE_CLAUDE_PATH||undefined;
  if(claudePath!==undefined&&!isAbsolute(claudePath))throw new Error('SCAN_TO_MAKE_CLAUDE_PATH must be absolute');
  let objects:ObjectService|undefined;
  // Events about the Mac rather than a project (mcp.update.*) have no projectId. Both apps decode them now
  // (#210, #211); SCAN_TO_MAKE_PROJECTLESS_EVENTS=0 turns them off.
  const projectlessEventsFlag=process.env.SCAN_TO_MAKE_PROJECTLESS_EVENTS;
  if(projectlessEventsFlag!==undefined&&projectlessEventsFlag!=='0'&&projectlessEventsFlag!=='1')throw new Error('SCAN_TO_MAKE_PROJECTLESS_EVENTS must be 0 or 1 when set');
  const projectlessEvents=projectlessEventsFlag!=='0';
  // The app's data root (~/Library/Application Support/Scan to Make), the parent of the auth directory.
  const dataRoot=remoteAuth?dirname(remoteAuth.directory):join(process.cwd(),'.counterpart');
  const companionSettings=new CompanionSettingsStore(join(dataRoot,'settings.json'));
  // Every user-visible change is one event, with its words, in <data root>/events.ndjson.
  let objectStoreForEvents:ObjectStore|undefined;
  const eventLog=remoteAuth?await new EventLog(join(dataRoot,'events.ndjson'),{context:async draft=>{
    // An event about the Mac (mcp.update.*) has no project; its words come from the draft.
    if(!draft.projectId)return {title:'Counterpart'};
    const object=await objectStoreForEvents?.snapshot(draft.projectId).catch(()=>undefined);
    if(!object)return {title:'Your project'};
    const size=sizeText(object.current?.sizeMm);
    return {title:projectTitle(object),...(size?{size}:{}),...(object.question?.closeup?{question:`Can you take a close-up of ${object.question.closeup}?`}:{}),
      ...(object.failure?{reason:object.failure}:{})};
  }}).open():undefined;
  own(() => eventLog?.close());
  signal.throwIfAborted();
  const runtimeSettings=remoteAuth&&eventLog?new RuntimeSettings({modelAccess,emit:async draft=>{await eventLog.append(draft);}}):undefined;
  // Settings → the code design engine: cad_status and cad_setup on the printer MCP as it runs. Set Up takes the same
  // turn as a code pass, so it never starts while one runs. #827: with no printer yet the row is there and says to
  // add one (it comes with the printer MCP); nothing is started.
  const cadSettings=eventLog?new CadSettings({calls:cadCalls(()=>runningHandoff()!),emit:async draft=>{await eventLog.append(draft);},
    lock:waitMs=>acquireBlenderLock(CODE_LOCK_PATH,{signal:AbortSignal.timeout(waitMs)}),
    unavailable:()=>runningHandoff()===undefined?NO_SOFTWARE_FOR_CODE_ENGINE:undefined}):undefined;
  own(() => cadSettings?.close());
  const liveActivityTokens=remoteAuth?new LiveActivityTokenStore(join(dataRoot,'live-activity-tokens.json')):undefined;
  const presence=remoteAuth?new DevicePresence(join(remoteAuth.directory,'device-presence.json')):undefined;
  // Audit M4: legacy device rows (paired before stable identity) unused for 14 days are removed; checked at start and every 6 h.
  if(remoteAuth&&presence){
    const prune=()=>void pruneLegacyDevices(remoteAuth,presence,{...(liveActivityTokens?{tokens:liveActivityTokens}:{})}).catch(()=>undefined);
    prune();
    const periodic = setInterval(prune,6*60*60*1000).unref();
    own(() => clearInterval(periodic));
  }
  // And Settings → Printers: the updater (Update, Download) and printer setup are there with or without a printer
  // yet; the catalog, its sessions and the busy check join them once printing is set up below.
  let printerCatalog:PrinterCatalog|undefined;
  let printerDestinations:Map<string,ReturnType<typeof createPrintHandoffServices>>|undefined;
  let printerBusy:((id:string)=>Promise<boolean>)|undefined;
  const printerEnv=hostEnvironment(dataRoot);
  const mcpLabels:Record<string,string>={'bambu-printer-mcp':'bambu-printer-mcp','mcp-3d-printer-server':'mcp-3D-printer-server'};
  if(remoteAuth)mcpUpdates=new McpUpdater({
    catalog:()=>printerCatalog,
    destinations:()=>printerCatalog?printerCatalog.destinations.map(destination=>({id:destination.id,config:printerCatalog!.resolve(destination.id)!})):[],
    env:printerEnv,overrides:new McpOverrides(join(dataRoot,'printers','overrides.json')),journal:join(dataRoot,'printers','mcp-updates'),
    session:id=>{
      const services=printerDestinations;
      if(!services)return undefined;
      // A non-selected profile still needs its own session for an explicit move and connection verification.
      if(!services.has(id)){
        const config=printerCatalog?.entries().find(entry=>entry.id===id)?.config;
        if(config&&handoffDirectory)services.set(id,createPrintHandoffServices(config,handoffDirectory,{pool:printerPool,destinationId:id,onConnect:onConnect(id)}));
      }
      return services.get(id)?.runner.session;
    },
    // Only Counterpart's own work on that MCP right now (a send, a slice, a design pass: PrintGate holds), never the
    // printer's state. A running print lives on the printer.
    busy:inFlight(printGate,id=>printerCatalog?.canonical(id)),
    runningVersion:id=>printerDirectory?.capabilities(id)?.server.version,node:process.execPath,gate:printGate,
    // Q9: an automatic update keeps a new copy only once it starts on its own and answers counterpart/1, as Add printer… starts one.
    verify:contractCheck({cwd:join(dataRoot,'printers','profiles')}),
    // Review F2: an automatic update re-reads the other work it must not start under once it has marked its printers.
    otherWork:():string|undefined=>settingUp({...(printerSetup?{setup:printerSetup}:{}),...(cadSettings?{cad:cadSettings}:{}),...(runtimeSettings?{fusion:runtimeSettings}:{})}),
    ...(eventLog&&projectlessEvents?{emit:async event=>{await eventLog.append({id:randomUUID(),type:event.type,data:event.data,detail:{package:mcpLabels[event.package]??event.package,...(event.reason?{reason:event.reason}:{})}});}}:{}),
  });
  own(() => mcpUpdates?.close());
  const printerProfiles=join(dataRoot,'printers','profiles.json');
  // Each printer MCP's last counterpart_setup_fields answer, written by Add printer… and read by the printer list.
  const printerSetupCache=join(dataRoot,'printers','mcp-setup.json');
  /** After Add, Remove or a Printer MCP choice: the catalog reads every source again (in place), new printers get
   * their services, and a removed one's MCP session closes. */
  const reloadPrinters=async(removedId?:string)=>{
    const catalog=printerCatalog, services=printerDestinations;
    if(!catalog||!services||!printHandoff)return;
    const before=new Set(catalog.entries().map(entry=>entry.id));
    await catalog.reload(removedId);
    for(const destination of catalog.destinations)if(!services.has(destination.id)){
      // `current` keeps the phone handoff route's services: its pooled session answers through that relay, so a second
      // relay would never see the MCP's questions. Any destination starts with its saved Update override, as at start.
      services.set(destination.id,destination.id==='current'?printHandoff:createPrintHandoffServices(catalog.resolve(destination.id)!,handoffDirectory!,{pool:printerPool,destinationId:destination.id,onConnect:onConnect(destination.id)}));
      await mcpUpdates?.applyOverride(destination.id);
    }
    const now=new Set(catalog.entries().map(entry=>entry.id));
    for(const id of before)if(!now.has(id)&&id!=='current'){await services.get(id)?.runner.session?.close().catch(()=>undefined);services.delete(id);}
    mcpUpdates?.invalidateCache();
  };
  const printerSetup=mcpUpdates?new PrinterSetup({env:printerEnv,gate:printGate,configs:()=>printerCatalog?.entries()??[],
    effective:(id,config)=>mcpUpdates!.effective(id,config),autoReason:id=>mcpUpdates!.autoReason(id),download:pkg=>mcpUpdates!.download(pkg),
    latestVersion:(pkg,options)=>mcpUpdates!.latestVersionSettled(pkg,options),folders:()=>findMcpFolders(homedir()),
    node:process.execPath,profilesPath:printerProfiles,setupCachePath:printerSetupCache,catalog:()=>printerCatalog,nameOf:id=>printerDirectory?.nameOf(id),reload:reloadPrinters,
    // Complete Settings changed its .env: the MCP reads it again on a fresh start (with any Update's override).
    // Its services are rebuilt with the catalog's new config (the recorded model, passed as bambu_model), keeping the
    // pooled session and its confirmation relay.
    restart:async id=>{
      const config=printerCatalog?.resolve(id), old=printerDestinations?.get(id);
      if(!config||!old)return;
      await old.runner.session?.restart(mcpUpdates!.effective(id,config));
      if(id!=='current')printerDestinations!.set(id,createPrintHandoffServices(config,handoffDirectory!,{pool:printerPool,destinationId:id,onConnect:onConnect(id),relay:old.relay as import('@scan-to-make/printer-handoff').InMemoryElicitationRelay}));
    },
    busy:async id=>printGate.held(id)||printGate.held(printerCatalog?.canonical(id)??id)||(printerBusy?await printerBusy(id):false)}):undefined;
  // docs/design/remote-mcp.md: every configured printer and its services whenever printer handoff is configured, with
  // or without objects, so `/v1/mcp/<id>` reaches each one; the objects setup reuses them. Reload and Complete Settings
  // replace entries in this map in place, and `/v1/mcp` reads it live.
  own(() => printerSetup?.closeObtaining());
  signal.throwIfAborted();
  if(handoffConfig&&printHandoff){
    const services=printHandoff;
    printerCatalog=await loadPrinterCatalog(handoffConfig,{profilesPath:printerProfiles,setupCachePath:printerSetupCache,
      placeholderEntryPoint});
    signal.throwIfAborted();
    const catalog=printerCatalog;
    // `current` is the Mac app's own config and keeps the phone handoff route's services.
    printerDestinations=new Map(catalog.destinations.map(destination=>{
      const config=catalog.resolve(destination.id)!;
      return [destination.id,destination.id==='current'?services:createPrintHandoffServices(config,handoffDirectory!,{pool:printerPool,destinationId:destination.id,onConnect:onConnect(destination.id)})] as const;
    }));
    // Update updates the install each printer runs, between prints. The physical printer's own report is checked with
    // or without objects (a remote `/v1/mcp` print has no project); objects add their project check below.
    const live=printerDestinations, directory=new PrinterDirectory(catalog,id=>live.get(id)?.runner.session);
    printerDirectory=directory;
    printerBusy=id=>directory.printing(id);
    if(mcpUpdates)directory.useVersions(mcpUpdates);
  }
  // #827: projects, settings and the AI rows work on a computer with no printer yet (a fresh Mac has no printer handoff
  // config). Only printing and the passes that run through a printer's MCP need one; they say "Add a printer" until then.
  const stlSize=(path:string,config?:import('@scan-to-make/printer-handoff').PrinterHandoffConfig)=>{const running=config??runningHandoff();return running?printerStlSize(running,path):Promise.resolve(undefined);};
  if(captureDirectory){
    const objectStore=new ObjectStore(join(captureDirectory,'objects'));
    // Earlier designs and prints (#616). Never gates serving projects: a project it can't migrate is logged and stays as it was.
    const versionsReport=await objectStore.migrateVersions({eventsPath: join(dataRoot,'events.ndjson'), stlInfo: stlSize})
      .catch((error:unknown)=>({migrated:[],skipped:[],failed:[{id:'*',reason:String(error)}]}));
    for(const row of versionsReport.skipped)console.warn(`designs: project ${row.id} not migrated yet: ${row.reason}`);
    for(const row of versionsReport.failed)console.warn(`designs: project ${row.id} not migrated (tried again next start): ${row.reason}`);
    if(versionsReport.migrated.length)console.log(`designs: restored history for ${versionsReport.migrated.length} project(s)`);
    signal.throwIfAborted();
    objectStoreForEvents=objectStore;
    // Dispatched prints keep printing: ObjectService.resume() picks their monitors back up.
    await objectStore.recoverInterrupted({keepPrinting:true});
    signal.throwIfAborted();
    const catalog=printerCatalog, destinations=printerDestinations;
    objects=new ObjectService({store:objectStore,runTouchup:input=>{if(!input.worker)throw Error('AI settings are unavailable. Open AI Settings on your Mac and retry.');return runTouchup(input);},modelAccess,requireModelAccess:true,claudePath:claudePath??'',
      // No `handoff` fallback: with only the placeholder there is no MCP to run a pass through (#834).
      runningHandoff:()=>runningHandoff(),
      ...(catalog?{printerCatalog:catalog}:{}),...(printerDirectory?{printers:printerDirectory}:{}),
      stlInfo:stlSize,
      // A Mac rebuilds a phone's Object Capture photos with Apple's PhotogrammetrySession and keeps a scan as a model without a touch-up.
      ...(process.platform==='darwin'?{scanToStl:macScanToStl(),objectCaptureRebuild:!!findMacReconstruct(),...(findMacReconstruct()?{drawPicture:macDrawPicture(findMacReconstruct()!)}:{})}:{}),
      ...(printHandoff&&destinations?{print:{services:printHandoff,destinations}}:{}),
      settings:companionSettings,runtimeSettings,...(cadSettings?{cadSettings}:{}),camera:new CameraFrames(),printGate,
      passTimings:new PassTimings(join(dataRoot,'pass-timings.json')),
      titleFor:async (request,signal)=>modelAccess?generateTitle(request,'',{worker:modelAccess.projectWorker(),signal}):undefined,
      reportsCompletion:async note=>{if(!modelAccess)throw Error('AI settings are unavailable on this Mac');return reportsCompletion(note,'',modelAccess.projectWorker());},
      ...(eventLog?{events:{emit:async draft=>{await eventLog.append(draft);}}}:{})});
    // Once the HTTP server owns ObjectService its own close drains it.
    own(() => !serving ? objects?.close() : undefined);
    await companionSettings.load();
    signal.throwIfAborted();
    // A project printing there counts too.
    const service=objects, directory=printerDirectory;
    printerBusy=async id=>await service.printerBusy(id)||(directory?await directory.printing(id):false);
    await mcpUpdates!.applyOverrides();
    // The printer MCP checks and replaces the add-on (blender_mcp_setup); the companion keeps the gate and the lock.
    blenderAddon=new BlenderAddonRepair({gate:printGate,
      lock:()=>acquireBlenderLock(undefined,{signal:AbortSignal.timeout(10_000)}),
      setup:async update=>{
        const config=runningHandoff();
        if(!config)throw new Error(noSoftwareToCheck('Blender'));
        const client=new PrinterMcpClient(config);
        const signal=AbortSignal.timeout(update?180_000:90_000);
        try{
          await client.connect(signal);
          if(!client.hasTool('blender_mcp_setup'))throw new BlenderSetupUnavailableError(mcpPackageName(config.backend));
          const result=await client.callTool('blender_mcp_setup',update?{update:true}:{},{signal});
          if(result.isError)throw new Error(toolErrorText(result));
          return toolResultJson<BlenderSetupReport>(result);
        }finally{await client.close().catch(()=>{});}
      }});
    signal.throwIfAborted();
    await objects.resume();
    signal.throwIfAborted();
  }
  // fusion_mcp_setup and fusion_mcp_status on the printer MCP as it runs (with its Update override); the Mac renders the answers.
  // #827: with no printer yet, Fusion's row says to add one: the printer MCP is what finds and sets up Fusion.
  const noFusion=async():Promise<never>=>{throw new ControlFailure('unavailable',noSoftwareToCheck('Fusion'));};
  const fusion=fusionCalls(()=>runningHandoff()!);
  const {fusionSetup,fusionStatus}=remoteAuth?{fusionSetup:(install:boolean)=>runningHandoff()?fusion.fusionSetup(install):noFusion(),
    fusionStatus:()=>runningHandoff()?fusion.fusionStatus():noFusion()}:{fusionSetup:undefined,fusionStatus:undefined};
  // The objects setup applies saved MCP overrides itself; otherwise apply them here, so every session (the phone's and
  // `/v1/mcp`'s) starts the version an Update chose.
  if(mcpUpdates && !objects) await mcpUpdates.applyOverrides();
  // Q9, "Keep printer software up to date" (general.autoUpdateMcps, on unless turned off): a newer MCP is installed by
  // itself only while Counterpart is idle, by each of the companion's own answers to "is anything working?".
  const localWorkSources={gate:printGate,updates:mcpUpdates ?? {busy:()=>false},...(printerSetup?{setup:printerSetup}:{}),
    ...(cadSettings?{cad:cadSettings}:{}),...(runtimeSettings?{fusion:runtimeSettings}:{})};
  const mcpAutoUpdates=mcpUpdates?new McpAutoUpdater({
    enabled:async()=>autoUpdatesMcps(await companionSettings.load().catch(()=>companionSettings.current())),
    targets:()=>mcpUpdates!.autoTargets(),
    latest:pkg=>mcpUpdates!.checkLatest(pkg),
    update:(mcpId,latest,options)=>mcpUpdates!.autoUpdate(mcpId,latest,options),
    statePath:join(dataRoot,'printers','auto-update.json'),
    recovered:()=>mcpUpdates!.recoveredAutoUpdates(),
    log:line=>console.error(line),
    // Each of the companion's own answers to "is anything working?": PrintGate (sends, slices, design and cleanup passes,
    // Moves, the Blender add-on's repair), Update/Download, Add printer…, the code engine's and Fusion's Set Up, and
    // printing (a project printing there, or the printer's own report).
    busy:()=>companionBusy({...localWorkSources,printers:()=>printerCatalog?.destinations??[],
      printing:async id=>printerBusy?await printerBusy(id):false}),
  }):undefined;
  own(() => mcpAutoUpdates?.close());
  if(capture?.scanProcessing&&captureDirectory)capture.modelSize=new ModelSizeStore(capture.storage,capture.scanProcessing,join(captureDirectory,'captures'),
   createModelSizeRunner(runningHandoff));
  // The port variable keeps its original name so existing operator setups still start.
  let lanTls;
  const certPath = process.env.SCAN_TO_MAKE_LAN_TLS_CERT;
  const keyPath = process.env.SCAN_TO_MAKE_LAN_TLS_KEY;
  if (certPath !== undefined || keyPath !== undefined) {
    if (!certPath || !keyPath || !isAbsolute(certPath) || !isAbsolute(keyPath)) throw new Error('Absolute LAN TLS certificate and key paths required');
    lanTls = {cert: await readFile(certPath), key: await readFile(keyPath)};
  }
  // Pairing v2 (MAC-5): also answer on the Mac's other addresses. Off until v2 links are minted.
  const allAddresses = process.env.SCAN_TO_MAKE_LAN_ALL_ADDRESSES;
  if (allAddresses !== undefined && allAddresses !== '1') throw new Error('SCAN_TO_MAKE_LAN_ALL_ADDRESSES must be 1 when set');
  // Nearby pairing (MAC-5): Bonjour advert, 6-digit code and Allow. Needs the v2 addresses,
  // and the Mac app's Allow card, so it is off until both are in place.
  const nearbyPairing = process.env.SCAN_TO_MAKE_NEARBY_PAIRING;
  if (nearbyPairing !== undefined && (nearbyPairing !== '1' || allAddresses !== '1'))
    throw new Error('SCAN_TO_MAKE_NEARBY_PAIRING must be 1 when set, with SCAN_TO_MAKE_LAN_ALL_ADDRESSES=1');
  // Linux has no Computer Name unless the user set a pretty hostname: the host name names the advert there.
  const macName = allAddresses === '1' ? computerName() ?? (process.platform === 'linux' ? macDisplayName() : undefined) : undefined;
  // The Mac's name for people ("Mac mini"): /healthz and status.get.
  const displayName = macDisplayName();
  // A phone on the owner's Apple Account enrols with a token the Mac app publishes to their private CloudKit.
  // CloudKit enrolment needs the signed Mac app to publish the token; no other host offers it.
  const icloud = remoteAuth?.transport === 'lan' && process.platform === 'darwin' ? new IcloudEnrolment(join(remoteAuth.directory, 'mac-id')) : undefined;
  signal.throwIfAborted();
  const server = await startCompanionServer({
    lanTls,
    ...(displayName ? { name: displayName } : {}),
    ...(allAddresses === '1' ? { lanAddresses: () => discoverAddresses(), localName: localHostName() } : {}),
    ...(nearbyPairing === '1' ? { nearby: { name: macName ?? 'Scan to Make' } } : {}),
    capture,
    printHandoff,
    ...(printHandoff ? {remoteMcp: {
      bundleRoot: handoffDirectory!,
      // The gate is held for the destination whose session actually serves the call (a duplicate's winner, as above).
      admit: (id: string) => printGate.hold(printerCatalog?.canonical(id) ?? id),
      refuse: noPrinterListed,
      // Each id is served by its live winner, read on every request like the gate's key above.
      destinations: () => remoteDestinationsFor(printerDestinations ?? new Map(), id => printerCatalog?.canonical(id), printHandoff),
    }} : {}),
    ...(objects ? {objects} : {}),
    ...(eventLog ? {events: eventLog} : {}),
    ...(liveActivityTokens ? {liveActivityTokens} : {}),
    ...(presence ? {presence} : {}),
    ...(mcpUpdates ? {mcpUpdates} : {}),
    ...(printerSetup ? {printerSetup} : {}),
    ...(blenderAddon ? {blenderAddon} : {}),
    ...(icloud ? {icloud} : {}),
    remoteAuth,
    port:
      process.env.SCAN_TO_MAKE_GENERATION_PORT === undefined
        ? undefined
        : Number(process.env.SCAN_TO_MAKE_GENERATION_PORT),
  });
  serving = true;
  own(() => server.close());
  signal.throwIfAborted();
  let control: Awaited<ReturnType<typeof startLocalControl>> | undefined;
  try {
    if (remoteAuth) control = await startLocalControl({
      // The auth directory is private even when its state/volume parent is not.
      path:process.env.SCAN_TO_MAKE_CONTROL_SOCKET ?? join(remoteAuth.directory,'control.sock'),
      dispatch:createControlDispatcher({appUpdate:{busy:()=>!!objects?.receivingAny()||!!localWork(localWorkSources),
        prepare:()=>printGate.prepareRestart(),restarting:()=>printGate.restarting()},
        auth:remoteAuth,modelAccess,runtimeSettings,printerCheck,printerListed,companionVersion:await companionVersion(),...launchedBy,...(displayName?{name:displayName}:{}),capture,
        captureDirectory:captureDirectory ? join(captureDirectory,'captures') : undefined,printHandoff,
        ...(objects ? {objects} : {}),
        ...(eventLog ? {events: eventLog} : {}),
        ...(liveActivityTokens ? {liveActivityTokens} : {}),
        ...(presence ? {presence} : {}),
        ...(mcpUpdates ? {mcpUpdates} : {}),
        ...(printerSetup ? {printerSetup} : {}),
    ...(blenderAddon ? {blenderAddon} : {}),
        ...(fusionSetup ? {fusionSetup} : {}),
        ...(cadSettings ? {cadSettings} : {}),
        ...(fusionStatus ? {fusionStatus} : {}),
        // Export Diagnostics (#799): the event log's tail, the printers and their software, and each printer MCP's own bundle.
        diagnostics:() => diagnosticsBundle({eventsPath:join(dataRoot,'events.ndjson'),home:homedir(),ownEnv:process.env,
          ...(printerDirectory ? directorySource(printerDirectory, id => mcpUpdates?.version?.(id)) : {}),
          ...(printerSetup ? {software:async () => (await printerSetup.mcps()).packages} : {})}),
        // With every address answering, the Mac's QR is a v2 link from the live list.
        ...(allAddresses === '1' && server.publicKeySha256 ? {pairingLink:() => ({addresses:server.addresses(),publicKeySha256:server.publicKeySha256!,
          ...(macName ? {name:instanceName(macName)} : {})})} : {}),
        ...(server.nearby ? {nearby:server.nearby} : {}),
        ...(icloud && server.publicKeySha256 ? {icloudToken:async () => {
          const issued = await icloud.token();
          return {token:issued.token,expiresAt:new Date(issued.expiresAt).toISOString(),macId:issued.macId,spkiSha256:server.publicKeySha256!,addresses:server.addressList()};
        }} : {})}),
    });
    else if (process.env.SCAN_TO_MAKE_CONTROL_SOCKET !== undefined) throw new Error('Local control requires an auth store');
  } catch {
    throw new Error('Local control startup failed');
  }
  own(() => control?.close());
  signal.throwIfAborted();
  // Background traffic starts only after both listeners have been acquired.
  if (objects) reconstructionReadinessNow();
  // Safe disk retention: prune old terminal handoff bundles (never active/in-progress/uncertain/referenced) and stale door-copies.
  if (remoteAuth) {
    const runRetention = async () => {
      await pruneDoorCopies(join(dataRoot, 'door-copies')).catch(() => undefined);
      if (!printHandoff) return;
      const preserveIds = new Set<string>(PrinterHandoffRunner.activeBundles(printHandoff.store));
      if (objectStoreForEvents) {
        const stored = await objectStoreForEvents.list({snapshots: true}).catch(() => []);
        for (const item of stored) {
          if (item.print?.bundleId) preserveIds.add(item.print.bundleId);
          for (const attempt of item.prints ?? []) if (attempt.bundleId) preserveIds.add(attempt.bundleId);
        }
      }
      await printHandoff.store.prune({preserveIds}).catch(() => undefined);
    };
    void runRetention();
    const retentionTimer = setInterval(() => void runRetention(), 6 * 60 * 60 * 1000).unref();
    own(() => clearInterval(retentionTimer));
  }
  mcpUpdates?.start();
  mcpAutoUpdates?.start();
  if (printerCatalog && printerSetup) {
    const warm = setTimeout(() => { void printerSetup.mcps().catch(() => undefined); }, 5000).unref();
    own(() => clearTimeout(warm));
  }
  process.stdout.write(
    `${remoteAuth?.transport === 'lan' ? 'Paired LAN companion' : remoteAuth ? 'Private Serve companion' : 'Local companion'} ready at ${
      server.url
    }\n`
  );
}

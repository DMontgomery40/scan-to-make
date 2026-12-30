/** Shared lab contract. The printer MCP owns every specimen, test definition and calculation.
 * Counterpart binds them to the selected printer and saved recipe and keeps the user's raw readings.
 */
import {createHash, randomUUID} from 'node:crypto';
import {z} from 'zod';
import {printerSlicerSchema} from '@scan-to-make/printer-handoff';
import type {CompanionSettingsStore, SpareFilament} from '../settings.js';
import {InvalidStateError} from './errors.js';
import {libraryLabel, type Feed, checkedLibrary, type CompatibleProfiles, assertLibraryCompatibleWithLoaded, libraryFilamentFingerprint} from './filament-library.js';

const words = (max:number) => z.string().trim().min(1).max(max).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u);
const destinationId = words(256);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const test = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/);
const selection = {destinationId, test, token:hash, partnerToken:hash.optional()};
const key = z.string().regex(/^[a-z][a-zA-Z0-9]{0,39}$/);
const setup = z.record(key,words(128)).refine(v=>Object.keys(v).length<=24);
const meaningful = (limit:number)=>words(limit).regex(/[\p{L}\p{N}]/u);
const entry = {
  source:words(128), conditions:z.string().transform(v=>v.replace(/\s+/gu,' ').trim()).pipe(words(240)),
  readings:z.string().trim().min(1).max(8192).regex(/^[\d ,.\r\n\t]+$/),
};
const forFeed={destinationId,printerToken:hash};
const identity={...forFeed,token:hash};
const metric=z.object({quantity:words(128),unit:z.string().max(32),min:z.number(),mean:z.number(),max:z.number(),
  sampleSd:z.number().nonnegative().optional(),boundedMin:z.number().optional(),boundedMax:z.number().optional()});
const evidence={
  metrics:z.array(metric).max(16).optional(),
  errorSpec:z.object({inputs:words(128),absolute:z.array(z.number().nonnegative()).min(1).max(12)}).optional(),
  setup:setup.optional(),geometry:words(512).optional(),reusable:z.boolean().optional(),scopeNote:words(240).optional(),
  trace:z.array(z.tuple([z.number().nonnegative(),z.number().nonnegative()])).min(2).max(128).optional(),
  referenceInput:z.number().positive().optional(),
};
const binding=z.strictObject({printerToken:hash,token:hash,partnerToken:hash.optional(),test});
export type SpecimenBinding=z.infer<typeof binding>;
const specimen=binding.extend({projectId:z.uuid(),title:words(80),createdAt:z.iso.datetime(),setup:setup.optional()});
const feeder=z.strictObject({printer:hash,token:hash,feedToken:hash,tagKey:hash.optional(),label:words(256),manualSession:z.uuid().optional()});
const toolFields = {label:words(96), diameterMm:z.number().min(0.01).max(10).optional(),
  availability:z.enum(['spare','installed'])};
const savedTool = z.strictObject({id:z.uuid(),printer:hash,...toolFields});
export type AvailableTool = Omit<z.infer<typeof savedTool>, 'printer'|'id'>;
export const materialLabRequest = z.discriminatedUnion('action', [
  z.strictObject({action:z.literal('ask'),destinationId,printerToken:hash,token:hash.optional(),
    question:z.string().trim().min(1).max(5000),followUp:z.string().trim().min(1).max(512).optional(),
    reply:z.string().trim().min(1).max(1200).optional(),
    history:z.array(z.strictObject({followUp:words(512),reply:words(1200)})).max(3).optional()
  }).refine(v=>!!v.reply===!!v.followUp && (!v.history?.length || !!v.reply)),
  z.strictObject({action:z.literal('addTool'),destinationId,printerToken:hash,...toolFields}),
  z.strictObject({action:z.literal('removeTool'),destinationId,printerToken:hash,id:z.uuid()}),
  z.strictObject({action:z.literal('list'), destinationId:destinationId.optional()}),
  z.strictObject({action:z.literal('enable'), enabled:z.boolean(), destinationId:destinationId.optional()}),
  z.strictObject({action:z.literal('project'), ...selection}),
  z.strictObject({action:z.literal('record'), ...selection, ...entry,source:meaningful(128),
    conditions:entry.conditions.pipe(meaningful(240)),setup:setup.optional(),projectId:z.uuid().optional()}),
  z.strictObject({action:z.literal('feeds'),...forFeed}),
  z.strictObject({action:z.literal('link'),...identity,feedToken:hash}),
  z.strictObject({action:z.literal('unlink'),...identity}),
  z.strictObject({action:z.literal('renew'),...identity}),
  z.strictObject({action:z.literal('remove'), id:z.uuid(), destinationId:destinationId.optional()}),
]);
export type LabRequest = z.infer<typeof materialLabRequest>;
const definition = z.object({
  id:test, title:words(80), model:z.string().regex(/^[a-z0-9_-]+\.(?:stl|3mf)$/), instrument:words(96),
  instructions:words(1000), columns:z.array(words(48)).min(1).max(12), minRows:z.number().int().min(1).max(128),
  paired:z.boolean(), precision:z.boolean(),
  setupFields:z.array(z.object({id:key,label:words(88),numeric:z.boolean().optional(),options:z.array(words(88)).max(32).optional(),
    example:words(128).optional(),preset:words(128).optional()})).max(24).optional(),
});
const catalog = z.object({schema:z.literal('cad-materials/1'), status:z.literal('lab'),
  tests:z.array(definition).min(1).max(64), estimates:z.array(words(512)).max(256)});
// Only these process settings can be forwarded, even with a custom remote MCP.
export const specimenProcess = printerSlicerSchema.pick({
  layerHeightMm:true, wallLoops:true, sparseInfillDensity:true, enableSupport:true,
}).required({enableSupport:true});
export type SpecimenProcess = z.infer<typeof specimenProcess>;
const sample = z.object({process:specimenProcess, schema:z.literal('cad-materials/1'), status:z.literal('specimen'),
  model:z.object({name:definition.shape.model, sha256:hash, base64:z.string().min(1).max(1024*1024)})});
const outcome = z.object({schema:z.literal('cad-materials/1'), status:z.literal('observation'),
  observation:z.object({...evidence,test, regime:words(128), limits:words(256), summary:words(1000), count:z.number().int().positive().max(128)})});
const reading = z.strictObject({
  ...selection, ...entry, ...evidence, projectId:z.uuid().optional(), regime:words(128), limits:words(256), id:z.uuid(), title:words(80), summary:words(1000), count:z.number().int().positive().max(128),
  recordedAt:z.iso.datetime(), spool:words(240), partner:words(240).optional(), printer:words(256),
});
export const labState = z.strictObject({enabled:z.boolean(), records:z.array(reading).max(128),tools:z.array(savedTool).max(512).optional(),
  specimens:z.array(specimen).max(64).optional(),links:z.array(feeder).max(512).optional(),
  revisions:z.record(z.uuid(),z.uuid()).optional(),
});
export type LabState = z.infer<typeof labState>;
export function toolingFor(state:LabState,printer:string) {
  return (state.tools??[]).filter(t=>t.printer===printer).map(({printer:_,...rest})=>rest);
}
export type LabRecord = z.infer<typeof reading>;
export function labToken(printer:string, spool:SpareFilament,state?:LabState):string {
  const {costPerKg: _price, ...process} = spool.settings ?? {};
  const recipe = {...spool, colour:'#000000', settings:process};
  return createHash('sha256').update(JSON.stringify(['lab/1', printer, spool.id, libraryFilamentFingerprint(recipe),
    spool.vendor, spool.name, spool.source, spool.finish,
    ...(spool.notes || state?.revisions?.[spool.id] ? [spool.notes,state?.revisions?.[spool.id]]:[])])).digest('hex');
}
const clean = (s:string) => s.replace(/[\p{C}\p{Zl}\p{Zp}]/gu,' ').trim() || 'Unnamed';
const label = (s: SpareFilament) => clean([s.vendor, s.name || s.material, s.colour].filter(Boolean).join(' · '));
export type LoadedSpool=NonNullable<import('@scan-to-make/printer-handoff').DesignFacts['loaded']>[number];
// An untagged feed has no stable physical identifier. An explicit link
// survives only for this companion session and the same observed contents.
// Once the feed changes, seeing the same label again does not restore it.
const manualFeeds=new Map<string,{printer:string;token:string}>();
const liveLink=(link:z.infer<typeof feeder>)=>link.tagKey && (!link.manualSession ||
  (manualFeeds.get(link.manualSession)?.token===link.feedToken && manualFeeds.get(link.manualSession)?.printer===link.printer));
export function stillLoaded(session:string,token:string|undefined){
  const link=manualFeeds.get(session);
  if(!link)return false;
  if(link.token===token)return true;
  manualFeeds.delete(session);
  return false;
}
export function feedToken(s:LoadedSpool){
  if(!s.spoolTag && s.material && !s.profileSource && s.nameSource!=='rfid')
    return createHash('sha256').update(JSON.stringify(['lab-manual/1',s.feed,s.slot,s.filamentId,s.material,s.colour,s.opacity,s.name,s.nameSource])).digest('hex');
  if(!s.spoolTag || /^(?:spool|chip)-(?:0+|f+)$/.test(s.spoolTag))return;
  return createHash('sha256').update(JSON.stringify([s.feed,s.slot,s.spoolTag,s.filamentId,s.material,s.colour])).digest('hex');
}
function currentFeeds(loaded:LoadedSpool[],printer:string){
  const choices=loaded.flatMap(s=>{
    const token=feedToken(s);
    if(!token || !s.material || loaded.some(x=>x!==s && (s.spoolTag && x.spoolTag===s.spoolTag || x.slot===s.slot)))return [];
    const label=clean([!s.spoolTag?'Manual':undefined,s.label || s.feed+' '+s.slot,s.name||s.material,s.colour].filter(Boolean).join(' · ')).slice(0,256);
    const tagKey=createHash('sha256').update(JSON.stringify(s.spoolTag?['lab-tag/1',s.spoolTag]:['lab-slot/1',s.feed,s.slot])).digest('hex');
    return [{feedToken:token,tagKey,label,manual:!s.spoolTag,material:s.material,filamentId:s.filamentId,name:s.name,
      nameSource:s.nameSource,profileSource:s.profileSource}];
  });
  for(const [session,entry] of manualFeeds)if(entry.printer===printer&&!choices.some(c=>c.feedToken===entry.token))
    manualFeeds.delete(session);
  return choices;
}
type Dependency = {
  settings:CompanionSettingsStore;
  destinations:{id:string; name:string}[];
  destinationId?:string;
  identity:(id:string)=>string;
  call:(id:string, input:Record<string,unknown>)=>Promise<unknown>;
  ask?:(id:string, request:Extract<LabRequest,{action:'ask'}>, stock:import('../touchup/touchup.js').DesignSpare[], tools:AvailableTool[])=>Promise<import('./engineering-answer.js').EngineeringAnswer>;
  create:(target:string, title:string, summary:string, name:string, bytes:Buffer, process:SpecimenProcess,binding:SpecimenBinding)=>Promise<string>;
  matches?:(projectId:string,id:string,binding:SpecimenBinding)=>Promise<boolean>;
  feeds?:(id:string)=>Promise<LoadedSpool[]>;
  profiles?:(id:string,loaded:Feed[],spares:SpareFilament[])=>Promise<CompatibleProfiles[]>;
  changed:()=>Promise<void>;
};

export async function runLab(request:LabRequest, deps:Dependency) {
  const {settings,destinations,destinationId:id} = deps;
  const dest = destinations.find(d=>d.id===id);
  const update = async (fn:(s:LabState)=>LabState) => {
    const next = await settings.changeLab(fn);
    await deps.changed();
    return next;
  };
  let state = request.action === 'enable' ? await update(s=>({...s,enabled:request.enabled}))
    : request.action === 'remove' ? await update(s=>({...s,records:s.records.filter(r=>r.id!==request.id)}))
    : await settings.lab();
  const writing = request.action === 'record' || request.action === 'project';
  const linking = request.action==='feeds'||request.action==='link'||request.action==='unlink'||request.action==='renew';
  if ((writing||linking) && !state.enabled) throw new InvalidStateError('Turn on engineering measurements in Filament Library first.');
  const spools = await settings.spares();
  const printer = dest && deps.identity(dest.id);
  // Hardware belongs to the physical destination, independent of laboratory opt-in.
  // A new installation at an old destination must never inherit a spare tool.
  if (request.action==='addTool'||request.action==='removeTool') {
    if (!printer || printer!==request.printerToken || !dest) throw new InvalidStateError('The printer changed. Reopen the library.');
    state=await update(s=>{
      if (deps.identity(dest.id)!==printer) throw new InvalidStateError('The printer changed. Reopen the library.');
      const tools=s.tools??[];
      if(request.action==='removeTool') return {...s, tools:tools.filter(t=>t.printer!==printer || t.id!==request.id)};
      const {label,diameterMm,availability}=request;
      if (tools.some(t=>t.printer===printer&&t.label===label&&t.diameterMm===diameterMm&&t.availability===availability)) return s;
      if(tools.length>=512 || toolingFor(s,printer).length>=64) throw new InvalidStateError('Remove an unused tool before adding another.');
      return {...s,tools:[...tools,{id:randomUUID(),printer,label,availability,...(diameterMm?{diameterMm}:{})}]};
    });
  }
  let answer:import('./engineering-answer.js').EngineeringAnswer|undefined;
  if (request.action==='ask') {
    if (!dest || !printer || request.printerToken!==printer) throw new InvalidStateError('The printer changed. Reopen the library.');
    if (request.token && !spools.some(s=>labToken(printer,s,state)===request.token)) throw new InvalidStateError('The selected spool changed. Refresh the library.');
    if (!deps.ask) throw new InvalidStateError('Choose an AI provider in Settings to ask a question.');
    const ordered = request.token ? [...spools].sort((a,b)=>Number(labToken(printer,b,state)===request.token)-Number(labToken(printer,a,state)===request.token)) : spools;
    answer=await deps.ask(dest.id,request,designSpares(ordered,state,printer),toolingFor(state,printer));
    if(deps.identity(dest.id)!==printer) throw new InvalidStateError('The printer changed. Ask again for the current printer.');
    if(JSON.stringify(await settings.spares())!==JSON.stringify(spools) || JSON.stringify(await settings.lab())!==JSON.stringify(state))
      throw new InvalidStateError('The library or engineering settings changed. Ask again for the current materials.');
  }
  let feeds:{feedToken:string;label:string}[]|undefined;
  if (linking){
    if(!dest||!printer||printer!==request.printerToken)throw new InvalidStateError('The printer changed. Reopen the library.');
    const token=request.action==='feeds'?undefined:request.token;
    const selected=spools.find(s=>labToken(printer,s,state)===token);
    if(token&&!selected)throw new InvalidStateError('The selected spool changed. Refresh the library.');
    const available=request.action==='link'||request.action==='feeds'?currentFeeds(await deps.feeds?.(dest.id)??[],printer):[];
    const target=request.action==='link'?available.find(x=>x.feedToken===request.feedToken):undefined;
    if(request.action==='link' && selected) {
      if(!target)throw new InvalidStateError('The loaded spool changed. Refresh and choose the feed again.');
      const checked=await deps.profiles?.(dest.id,[target],[selected]);
      assertLibraryCompatibleWithLoaded(selected,target.material,checked?.[0]);
      if(!checked?.[0]?.[checkedLibrary] && selected.filamentId && target.filamentId && selected.filamentId!==target.filamentId)
        throw new InvalidStateError('The loaded filament and library profile differ. Check the selected spool.');
    }
    if(deps.identity(dest.id)!==printer||JSON.stringify(await settings.spares())!==JSON.stringify(spools))
      throw new InvalidStateError('The printer or filament changed. Refresh the library.');
    if(request.action==='feeds')feeds=available.map(({feedToken,label})=>({feedToken,label}));
    else if(selected&&token){
      const manualSession=target?.manual?randomUUID():undefined;
      state=await update(s=>{
        if(!s.enabled||labToken(printer,selected,s)!==token||deps.identity(dest.id)!==printer)
          throw new InvalidStateError('This link changed. Reopen the library.');
        if(request.action==='renew'){
          const revisions=Object.fromEntries(spools.filter(p=>s.revisions?.[p.id]).map(p=>[p.id,s.revisions![p.id]!]));
          const old=new Set(destinations.map(d=>labToken(deps.identity(d.id),selected,s)));
          return {...s,revisions:{...revisions,[selected.id]:randomUUID()},
            links:s.links?.filter(x=>!old.has(x.token))};
        }
        const links=(s.links??[]).filter(x=>x.printer!==printer || (liveLink(x) && x.token!==token && x.feedToken!==target?.feedToken && x.tagKey!==target?.tagKey));
        if(target){
          if(links.length>=512)throw new InvalidStateError('Remove an unused link before adding another.');
          links.push({printer,token,feedToken:target.feedToken,tagKey:target.tagKey,label:target.label,...(manualSession?{manualSession}:{})});
        }
        return {...s,links};
      });
      if(target&&manualSession)manualFeeds.set(manualSession,{printer,token:target.feedToken});
      for(const [session,entry] of manualFeeds)if(entry.printer===printer&&!state.links?.some(l=>l.manualSession===session))
        manualFeeds.delete(session);
    }
  }
  const tokens = spools.map(s=>labToken(printer ?? '',s,state));
  const problem = 'Choose a configured printer with an updated design engine to load the test library.';
  const invoke = async (input:Record<string,unknown>) => {
    if (!dest) throw new InvalidStateError(problem);
    try {return await deps.call(dest.id,input);}
    catch { throw new InvalidStateError('The design engine could not complete this test. Check the connection and reload the lab.'); }
  };
  const available = dest ? catalog.safeParse(await invoke({action:'catalog',
    spools:spools.map(libraryLabel),
  }).catch(()=>undefined)) : undefined;
  const listing = available?.success && available.data.estimates.length===spools.length ? available.data : undefined;
  let projectId:string|undefined, projectTitle:string|undefined;
  if (writing) {
    if (!dest || !listing || !printer) throw new InvalidStateError(problem);
    const spec = listing.tests.find(t=>t.id===request.test);
    const first = spools[tokens.indexOf(request.token)];
    const second = request.partnerToken ? spools[tokens.indexOf(request.partnerToken)] : undefined;
    if (!spec || !first || spec.paired !== Boolean(request.partnerToken) || (spec.paired && (!second || first.id===second.id)))
      throw new InvalidStateError('Check the printer and spool selection. Reopen the lab if a profile has changed.');
    const selection:SpecimenBinding={printerToken:printer,token:request.token,test:spec.id,...(second?{partnerToken:request.partnerToken}:{})};
    const verify = async () => {
      const now=await settings.lab();
      if (!now.enabled) throw new InvalidStateError('Engineering measurements were turned off.');
      const fresh = new Set((await settings.spares()).map(s=>labToken(printer,s,now)));
      if (deps.identity(dest.id)!==printer || !fresh.has(request.token) || (request.partnerToken && !fresh.has(request.partnerToken)))
        throw new InvalidStateError('The printer or filament changed. Refresh before continuing.');
    };
    if (request.action==='record') {
      if(request.projectId && (!state.specimens?.some(s=>s.projectId===request.projectId && s.printerToken===printer
        && s.token===request.token && s.test===spec.id && s.partnerToken===request.partnerToken)
        || !await deps.matches?.(request.projectId,dest.id,selection)))
        throw new InvalidStateError('This project no longer matches the test, printer or spools. Check the specimen before recording.');
      const data = await invoke({action:'observe',test:spec.id,readings:request.readings,setup:request.setup,report_input_errors:true});
      const invalid = z.object({status:z.literal('invalid_readings'), message:words(240)}).safeParse(data);
      if (invalid.success) throw new InvalidStateError(invalid.data.message);
      const response = outcome.safeParse(data);
      if (!response.success || response.data.observation.test !== spec.id) throw new InvalidStateError('The engine could not confirm these readings.');
      const {test:_,regime,limits,summary,count,...evidence}=response.data.observation;
      const record:LabRecord = {...evidence,...(request.projectId?{projectId:request.projectId}:{}),id:randomUUID(),destinationId:dest.id,printer:clean(dest.name),regime,limits,token:request.token,spool:label(first),
        ...(second?{partner:label(second),partnerToken:request.partnerToken}:{}),test:spec.id,title:spec.title,
        recordedAt:new Date().toISOString(),source:request.source,conditions:request.conditions,readings:request.readings,summary,count};
      await verify();
      state = await update(s=>{
        if(labToken(printer,first,s)!==request.token || (second && labToken(printer,second,s)!==request.partnerToken))
          throw new InvalidStateError('The selected spool changed. Reopen the library.');
        if (!s.enabled) throw new InvalidStateError('Engineering measurements were turned off.');
        if (s.records.length>=128) throw new InvalidStateError('Remove an older measurement before saving another.');
        return {...s,records:[record,...s.records]};
      });
    } else {
      const response = sample.safeParse(await invoke({action:'model',test:spec.id,...(second?{materials:[first.material,second.material]}:{})}));
      if (!response.success || response.data.model.name!==spec.model) throw new InvalidStateError('The specimen could not be verified.');
      const model = response.data.model, bytes=Buffer.from(model.base64,'base64');
      if (createHash('sha256').update(bytes).digest('hex')!==model.sha256) throw new InvalidStateError('The specimen was incomplete.');
      await verify();
      projectTitle = ('Test · '+spec.title+' · '+first.material).slice(0,80);
      const summary = [second ? 'A · '+label(first)+' / B · '+label(second) : label(first),spec.instructions,
        'Confirm the materials and settings in Print. Save readings in Filament Library → Material Lab.'].join('\n');
      const process=response.data.process;
      projectId = await deps.create(dest.id,projectTitle,summary,model.name,bytes,process,selection);
      const setup=Object.fromEntries((spec.setupFields??[]).filter(f=>f.preset).map(f=>[f.id,f.preset!]));
      const recent={...selection,projectId,title:projectTitle,createdAt:new Date().toISOString(),setup};
      state=await update(s=>({...s,specimens:[recent,...s.specimens??[]].slice(0,64)}));
    }
  }
  const forPrinter = new Map(destinations.map(d=>[d.id,new Set(spools.map(s=>labToken(deps.identity(d.id),s,state)))]));
  return {enabled:state.enabled, destinations, destinationId:dest?.id, ...(answer?{answer}:{}),
    ...(printer ? {printerToken:printer,tools:toolingFor(state,printer)}:{}), tests:listing?.tests ?? [],
    ...(state.enabled?{specimens:(state.specimens??[]).filter(s=>s.printerToken===printer && tokens.includes(s.token)
      && (!s.partnerToken||tokens.includes(s.partnerToken))).map(({printerToken:_,...s})=>s)}:{}),
    ...(feeds?{feeds}:{}),
    spools:spools.map((s,i)=>({token:tokens[i],label:label(s),estimate:listing?.estimates[i],
      ...(state.enabled?{linkedFeed:state.links?.find(l=>liveLink(l)&&l.printer===printer&&l.token===tokens[i])?.label}:{})})),
    records:state.records.map(r=>{
      const current = forPrinter.get(r.destinationId);
      return {...r, active:!!(state.enabled && r.reusable!==false && current?.has(r.token) && (!r.partnerToken||current.has(r.partnerToken)))};
    }),
    ...(!listing?{notice:problem}:{}), projectId,projectTitle};
}

/** Newest matching reading per test and condition. Other printers, stale recipes and disabled
 * records never enter the worker's prompt. Raw logs stay local. */
export function observationsFor(state:LabState, printer:string, spools:SpareFilament[]) {
  const out = new Map<string,DesignObservation[]>();
  if (!state.enabled) return out;
  const byToken = new Map(spools.map(s=>[labToken(printer,s,state),s]));
  const runs = new Map<string,DesignObservation>();
  for (const record of state.records) {
    const primary = byToken.get(record.token);
    const other = record.partnerToken && byToken.get(record.partnerToken);
    if (record.reusable===false || !primary || (record.partnerToken && !other)) continue;
    const key = JSON.stringify([record.token,record.partnerToken,record.test,record.conditions,record.regime,Object.entries(record.setup??{}).sort()]);
    const {test,conditions,source,count,summary,regime,limits,recordedAt,setup,geometry,reusable,trace,referenceInput,metrics,errorSpec}=record;
    const shared={test,conditions,source,count,summary,regime,limits,recordedAt,setup,geometry,reusable,trace,referenceInput,metrics,errorSpec,recordId:record.id};
    const add=(spool:SpareFilament,reading:DesignObservation)=>{
      const group=spool.id+'.'+key;
      const first=runs.get(group);
      if(first) (first.otherRuns??=[]).push(reading);
      else {
        runs.set(group,reading);
        out.set(spool.id,[...out.get(spool.id)??[],reading]);
      }
    };
    add(primary,{...shared,...(other ? {partner:label(other),position:'A' as const} : {})});
    if(other)add(other,{...shared,partner:label(primary),position:'B'});
  }
  return out;
}
export type DesignObservation = Pick<LabRecord,'test'|'conditions'|'source'|'count'|'summary'|'regime'|'limits'|'recordedAt'|'partner'|'setup'|'geometry'|'reusable'|'trace'|'referenceInput'|'metrics'|'errorSpec'> & {recordId:string;position?:'A'|'B';otherRuns?:DesignObservation[]};

/** One projection for free-standing questions and design passes. Never supply stale observations. */
export function designSpares(saved:SpareFilament[], lab?:LabState, printer?:string) {
  const matched = lab && printer ? observationsFor(lab,printer,saved) : undefined;
  return saved.map((spool)=>{
    const {id,material,colour,name,vendor,finish,opacity,settings:s,basePreset,filamentId,source}=spool;
    const link=lab?.enabled && printer && lab.links?.find(l=>liveLink(l)&&l.printer===printer&&l.token===labToken(printer,spool,lab));
    return {
    ...(link?{linkedFeedToken:link.feedToken,...(link.manualSession?{manualLink:link.manualSession}:{})}:{}),
    ...(matched?.has(id) ? {observations:matched.get(id)} : {}),
    material, colour,
    ...(basePreset ? {basePreset} : {}),
    ...(filamentId ? {filamentId} : {}),
    ...(source ? {source} : {}),
    ...(name ? {name} : {}),
    ...(vendor ? {vendor} : {}),
    ...(finish ? {finish} : {}),
    ...(opacity && opacity !== 'opaque' ? {opacity} : {}),
    ...(s?.diameterMm !== undefined ? {strandMm:s.diameterMm} : {}),
    ...(s?.nozzleTemp !== undefined ? {nozzleTemp: s.nozzleTemp} : {}),
    ...(s?.softeningTemp !== undefined ? {softeningTemp: s.softeningTemp} : {}),
  };});
}

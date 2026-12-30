import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {copyFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {createCaptureConverter, LOCAL_SCAN_MAX_BYTES, type TogetherSpec} from '../capture-converter.js';
import {parseSeats, seatMatrix, seatsProblem, stlBounds, type Bounds, type Seat} from './seats.js';
import type {ObjectStore, StmObject} from './store.js';
import {hash} from './versions.js';

type Result = NonNullable<StmObject['current']>;
type Pose = NonNullable<Result['assembly']>;
type ReadDisplay = (input:{stepPath:string;modelPath:string;signal:AbortSignal}) =>
  Promise<{bytes:Buffer;sha256:string;groups:unknown[];subjects:unknown[]}|undefined>;
type Layout=NonNullable<Result['installation']>;
type ReadLayout=(input:{modelPath:string;poses?:Seat[];signal:AbortSignal})=>
  Promise<{source:string;parts:Layout['parts'];exceedsLimit?:true;display?:Omit<Display,'frame'>}|undefined>;
type MeasureSupport = (input:{modelPath:string;metersPerUnit:number;upAxis:string;signal:AbortSignal}) =>
  Promise<NonNullable<Pose['capture']>['support']|undefined>;
type PreviewFeatures = {assembly:boolean;components:boolean;support:boolean};
type PreviewProvider = {
  session?:{generation:number};
  previewCapabilities?:(signal?:AbortSignal)=>Promise<PreviewFeatures>;
};
type FeatureSnapshot = {provider:PreviewProvider;generation?:number;features:PreviewFeatures;expires:number};
type Display = {bytes:Buffer;sha256:string;groups?:unknown[];subjects?:unknown[];frame:'model'|'use';layoutChecked?:boolean};
type Target = {prefix:string;version?:string;digest?:string;result:Result};
type PartData = {filament?:number;colour?:string};
type Receipt = {status?:string;valid?:boolean;role?:string;ready?:boolean;stl?:string;stl_sha256?:string;three_mf_sha256?:string;
  solid_count?:number;three_mf?:string;
  three_mf_project?:{plate_count?:number;plates?:{build_items?:unknown[]}[]};
  use_stl_sha256?:string;use_groups?:unknown[];use_subjects?:unknown[];purpose?:{ready?:boolean}};

const sha = (bytes:Buffer|string) => createHash('sha256').update(bytes).digest('hex');
const limit = 64*1024*1024;
const colour = (value:unknown) => typeof value==='string' && /^#[0-9a-f]{6}$/i.test(value) ? value : undefined;
const filename = /^[^/\\\0]+\.usdz$/i;
const versionId = /^[0-9a-f-]{8,64}$/i;

/** All paths are capabilities of this project. A manifest's old absolute
 * source path may reflect a moved library. Only use the suffix in this
 * project's own pass, or a proven duplicate's original pass. */
async function localFile(dir:string, rel:string, max:number):Promise<string|undefined> {
  if (!rel || rel.split(/[\\/]/).some(p=>!p || p==='.' || p==='..' || p.includes('\0'))) return;
  const file = join(dir,rel);
  const st = await lstat(file).catch(()=>undefined);
  if (!st?.isFile() || st.size < 1 || st.size > max) return;
  const base = await realpath(dir);
  if (await realpath(file).catch(()=>undefined) !== join(base,rel)) return;
  return file;
}

function targets(o:StmObject):Target[] {
  const all:Target[] = o.current ? [{prefix:'current',result:o.current}] : [];
  for (const v of o.versions??[]) if(versionId.test(v.id))
    all.push({prefix:'versions/'+v.id,result:v.result,version:v.id,digest:v.modelSha256});
  return all;
}
function targetResult(o:StmObject, id?:string) {
  return id ? o.versions?.find(v=>v.id===id)?.result : o.current;
}
function seatsFor(r:Result) {return parseSeats(r.assembly ? r.assembly.seats : r.seats);}

function signature(r:Result) {
  const a=r.assembly;
  return sha(JSON.stringify([r.model,designPath(r),r.seats,r.placement,r.installation,r.filaments,r.parts?.map(p=>[p.filament,p.colour]),
    a?.mesh,a?.layoutChecked,a?.capture?.format,a?.sha256,a?.modelSha256,a?.scanSha256,a?.frame,a?.groups,a?.subjects,a?.seats,a?.previousSeats,a?.scanScale,a?.scene,a?.sceneBytes,a?.sceneSha256,a?.recipe]));
}
function requestKey(o:StmObject) {
  // A read populates scanFiles (including the separate phone preview).
  // The scan itself is checked by file identity, time and content below.
  return sha(JSON.stringify([o.scan,o.pageDesign?.id,targets(o).map(t=>[t.prefix,t.digest,signature(t.result)])]));
}

/** This badge is derived from model, capture, materials and transforms. It
 * changes independently of the design's ID or the displayed version name. */
function recipe(display:Display,scan:string,model:string,spec:TogetherSpec) {
  return sha(JSON.stringify([3,display.sha256,scan,model,spec]));
}

function designPath(r:Result) {return r.design&&'result' in r.design?r.design.result:undefined;}
async function receipt(dir:string,t:Target,allowLegacy=false):Promise<Receipt|undefined> {
  const path=designPath(t.result);
  if(!path || dirname(path)!==t.prefix+'/design' || !path.endsWith('.json'))return;
  const file = await localFile(dir,path,8*1024*1024);
  if (!file) return;
  const doc=JSON.parse(await readFile(file,'utf8')) as Receipt;
  // A completed draft may miss a design requirement and still carry
  // verified working geometry. This is a display receipt only. It cannot
  // change draft status or bypass the print check.
  if(doc?.status!=='completed' || doc.valid===false || (doc.role!==undefined && doc.role!=='design'))return;
  if(allowLegacy || doc.role==='design' || (doc.ready===true && doc.purpose?.ready===true))return doc;
}

/** The file that a saved CAD result actually attests to. Never evaluate
 * Python or follow an absolute path from the archived design. */
async function sourceBase(store:ObjectStore,object:StmObject,src:Receipt,digest:string) {
  if(typeof src.stl!=='string')return;
  const match=/\/objects\/([0-9a-f-]{8,64})\/(passes\/[^/]+\/[^/]+\/cad\/cad-[^/]+\/[^/]+)\.stl$/i.exec(src.stl);
  if(!match?.[1] || !match[2])return;
  const id=match[1];
  let cursor=object;
  const seen=new Set([object.id]);
  while(id!==cursor.id) {
    const parent=cursor.inherited?.from.id;
    if(!parent || !versionId.test(parent) || seen.has(parent) || seen.size>64)return;
    seen.add(parent);
    const source=await store.snapshot(parent).catch(()=>undefined);
    const v=source?.versions?.find(v=>v.modelSha256===digest);
    if(!source || source.kind!=='fit' || !v || !versionId.test(v.id) || dirname(v.result.model)!=='versions/'+v.id)return;
    if(await realpath(store.dir(parent)).catch(()=>undefined)!==join(await realpath(store.root),parent))return;
    const model=await localFile(store.dir(parent),v.result.model,512*1024*1024);
    if(!model || await hash(model)!==digest)return;
    cursor=source;
  }
  const dir=store.dir(id);
  if(await realpath(dir).catch(()=>undefined)!==join(await realpath(store.root),id))return;
  return {dir,base:match[2]};
}

/** Before signed display receipts, one build item and one solid could
 * still prove the model frame. Check the sealed file and both original
 * exports from the very same run. A plate count alone proves nothing. */
async function singleBody(store:ObjectStore,o:StmObject,t:Target,digest:string):Promise<Display|undefined> {
  const doc=await receipt(store.dir(o.id),t,true).catch(()=>undefined);
  if(!doc || doc.role!=='design' || doc.solid_count!==1 || !doc.stl ||
     doc.three_mf!==doc.stl.replace(/\.stl$/i,'.3mf') || (doc.three_mf_sha256 && doc.three_mf_sha256!==digest))return;
  const plan=doc.three_mf_project;
  if(plan?.plate_count!==1 || plan.plates?.length!==1 || plan.plates[0]?.build_items?.length!==1)return;
  const root=await sourceBase(store,o,doc,digest);
  if(!root)return;
  const [original,companion,merged]=await Promise.all([
    localFile(root.dir,root.base+'.3mf',512*1024*1024),
    localFile(root.dir,root.base+'.stl',limit),
    localFile(store.dir(o.id),t.prefix+'/model.stl',limit),
  ]);
  if(!original || !companion || !merged || await hash(original)!==digest)return;
  const bytes=await readFile(merged),sha256=sha(bytes);
  if((doc.stl_sha256 && doc.stl_sha256!==sha256) || await hash(companion)!==sha256)return;
  return {bytes,sha256,frame:'model'};
}

async function oldFiles(store:ObjectStore,o:StmObject,doc:Receipt,model:string,digest:string) {
  if((model.endsWith('.3mf')?doc.three_mf_sha256:doc.stl_sha256)!==digest)return;
  const root=await sourceBase(store,o,doc,digest);
  if(!root)return;
  const original=await localFile(root.dir,root.base+'.stl',256*1024*1024);
  if(!original || !doc.stl_sha256 || await hash(original)!==doc.stl_sha256)return;
  const file=doc.use_stl_sha256 && await localFile(root.dir,root.base+'.use.stl',limit);
  if(file && await hash(file)===doc.use_stl_sha256)return {file};
  return {step:await localFile(root.dir,root.base+'.use.step',256*1024*1024)};
}

/**
 * Old workers saw either the merged export or the installed geometry.
 * A pose of unknown origin cannot cross from one to the other just because
 * their boxes overlap. A matching export, or a scan that can only land in
 * the use frame, disambiguates it. Otherwise keep it for Recheck Placement.
 */
async function legacyUseFrame(dir:string,t:Target,doc:Receipt|undefined,d:Display,seats:Seat[],scan:Bounds|undefined) {
  const model=t.result.model;
  const source=await localFile(dir,model.endsWith('.3mf') ? t.prefix+'/model.stl' : model,limit);
  if(!source)return false;
  const bytes=await readFile(source);
  const digest=sha(bytes);
  if(digest===d.sha256)return true;
  if(!doc?.stl_sha256 || doc.stl_sha256!==digest)return false;
  const printed=stlBounds(bytes),used=stlBounds(d.bytes);
  if(!printed || !used)return false;
  if(!scan)return undefined; // A converter failure may be temporary.
  // No single instance can plausibly have been in the print frame.
  return seats.every(s=>!!seatsProblem([s],printed,scan) && !seatsProblem([s],used,scan));
}

/** Never present a multi-object 3MF's bed as the assembled design. */
async function displayFor(store:ObjectStore,o:StmObject,t:Target,model:string,digest:string,read:ReadDisplay|undefined,
                          signal:AbortSignal):Promise<Display|undefined> {
  const dir=store.dir(o.id),r=t.result,pose=r.assembly;
  const doc=await receipt(dir,t).catch(()=>undefined);
  const mesh=pose?.mesh===t.prefix+'/use.stl' ? await localFile(dir,pose.mesh,limit) : undefined;
  if(pose?.modelSha256 && pose.modelSha256!==digest)return;
  if(mesh && pose?.sha256) {
    const bytes=await readFile(mesh);
    if(sha(bytes)===pose.sha256){
      const native=doc?.use_stl_sha256===pose.sha256;
      return {bytes,sha256:pose.sha256,frame:pose.frame??'use',
        groups:native?doc?.use_groups:pose.groups,subjects:native?doc?.use_subjects:pose.subjects};
    }
  }
  // A model-frame placement refers to these exact triangles. An archived
  // use() export, even for this design, can be in a different coordinate frame.
  if(model.endsWith('.stl') && (pose?.frame==='model' && pose.sha256===digest ||
    !pose && r.placement?.frame==='model' && r.placement.meshSha256===digest && r.placement.modelSha256===digest)){
    const path=await localFile(dir,r.model,limit);
    if(!path)return;
    const bytes=await readFile(path);
    return sha(bytes)===digest?{bytes,sha256:digest,frame:'model',groups:pose?.groups,subjects:pose?.subjects}:undefined;
  }
  // A sealed twin can supply the exact original bytes even if a different
  // version of the engine now writes a different STL header. Never borrow
  // placements, materials or a scene from the other revision.
  if(pose?.sha256 && pose.modelSha256===digest){
    for(const other of targets(o)){
      const a=other.result.assembly;
      if(other.prefix===t.prefix || a?.modelSha256!==digest || a.sha256!==pose.sha256 ||
        a.mesh!==other.prefix+'/use.stl' || (other.digest && other.digest!==digest))continue;
      const twin=await localFile(dir,a.mesh,limit);
      if(!twin)continue;
      const bytes=await readFile(twin);
      if(sha(bytes)===pose.sha256)
        return {bytes,sha256:pose.sha256,frame:pose.frame??'use',groups:pose.groups,subjects:pose.subjects};
    }
  }
  // A single approved solid's original model-frame placement belongs
  // to the actual printed mesh. Older use() shapes were sometimes only
  // approximate, even when their bounding boxes were identical.
  if(!pose && model.endsWith('.stl') && doc?.solid_count===1 && doc.stl_sha256===digest && r.seats?.length){
    const path=await localFile(dir,r.model,limit);
    if(path){
      const bytes=await readFile(path);
      if(sha(bytes)===digest)return {bytes,sha256:digest,frame:'model'};
    }
  }
  if(doc) {
    const prior=await oldFiles(store,o,doc,model,digest);
    if(prior?.file && doc.use_stl_sha256) {
      const bytes=await readFile(prior.file);
      if(sha(bytes)===doc.use_stl_sha256)
        return {bytes,sha256:doc.use_stl_sha256,frame:'use',groups:doc.use_groups,subjects:doc.use_subjects};
    }
    const stepPath=prior?.step;
    if(stepPath && read) {
      const answer=await read({stepPath,modelPath:model,signal});
      if(answer && answer.bytes.length<=limit && sha(answer.bytes)===answer.sha256)
        return {...answer,frame:'use'};
    }
  }
  if(pose?.frame!=='model' && pose?.sha256)return;
  if(model.endsWith('.3mf'))return singleBody(store,o,t,digest);
  if(!model.endsWith('.stl')) return;
  const file=await localFile(dir,r.model,limit);
  if (file) {
    const bytes=await readFile(file);
    if(sha(bytes)===digest)return {bytes,sha256:digest,frame:'model'};
  }
}

/** Held objects include accessories that are not the scanned object. A
 * named subject may anchor a recorded scale correction. For a single
 * unnamed scan use a unique, dominant payload only. No geometry is fitted. */
function subjects(raw:unknown[]|undefined) {
  if(!Array.isArray(raw)||raw.length>128)return [];
  return raw.flatMap(item=>{
    const q=item as {name?:unknown;bounds_mm?:unknown};
    const b=q?.bounds_mm;
    if(!Array.isArray(b)||b.length!==2||!b.every(v=>Array.isArray(v)&&v.length===3&&v.every(x=>Number.isFinite(x)&&Math.abs(x)<1e6)))return [];
    const size=b[0].map((x:number,i:number)=>b[1][i]-x) as number[];
    if(size.some(x=>x<=0))return [];
    return [{name:typeof q.name==='string'?q.name.slice(0,80):'',bounds_mm:b as number[][],volume:size.reduce((a,b)=>a*b,1)}];
  }).sort((a,b)=>b.volume-a.volume);
}

function assemblySpec(d:Display,r:Result,seats:Seat[]):TogetherSpec {
  const held=subjects(d.subjects);
  // Legacy captures measured about a held body's base. New seats
  // carry their reference in the matrix and never take this second path.
  const scale=seats[0]?.sizeReference ? undefined : r.assembly?.scanScale;
  const spec:TogetherSpec={...(seats.length===1 && seats[0]?.replacesScan?{replacement:true}:{}),seats:seats.map(seat=>{
    const same=held.filter(h=>seat.name&&h.name.toLowerCase()===seat.name.toLowerCase());
    const single=seats.length===1 && held[0] && (!held[1] || held[0].volume>held[1].volume*2);
    const clip=(same.length===1?same[0]:single?held[0]:undefined)?.bounds_mm;
    return {matrix:seatMatrix(seat),...(clip?{clip}:{})};
  }),...(scale&&scale>0&&Number.isFinite(scale)?{scale}:{})};
  const count=d.bytes.length>=84 ? d.bytes.readUInt32LE(80) : 0;
  if(!count || d.bytes.length!==84+count*50)return spec;
  const slots:PartData[]=r.parts??[];
  const colourFor=(i:number)=>colour(slots.find(p=>p.filament===i)?.colour)??colour(r.filaments?.[i-1]?.colour);
  const groups=Array.isArray(d.groups) && d.groups.length<=256 ? d.groups.map(g=>{
    const {triangles,filament}=(g??{}) as {triangles:number;filament:number};
    return {triangles,colour:colourFor(filament)};
  }):[];
  if(groups.length && groups.every(g=>Number.isSafeInteger(g.triangles)&&g.triangles>0) && groups.reduce((a,g)=>a+g.triangles,0)===count)spec.groups=groups;
  else if(r.filaments?.length===1) spec.groups=[{triangles:count,colour:colourFor(1)}];
  return spec;
}

/** Serial, cancelable maintenance. No AI calls. Work happens off the project
 * write lock. The only writes are derived media and their index, after
 * re-checking the capture, printable hash, model selection and transforms. */
export class TogetherViews {
  readonly #stop=new AbortController();
  readonly #waiting=new Map<string,string>();
  readonly #done=new Map<string,string>();
  #queue=Promise.resolve();
  #running=false;
  #priority?:string;
  readonly #retry=new Map<string,{key:string;at:number;attempt:number}>();
  readonly #scanFiles=new Map<string,string>();
  readonly #features=new WeakMap<PreviewProvider,FeatureSnapshot>();
  readonly #legacy=new Map<string,FeatureSnapshot>();
  #fresh(o:StmObject,s:FeatureSnapshot) {
    return this.deps.provider?.(o)===s.provider && s.provider.session?.generation===s.generation && this.#time()<s.expires;
  }
  async #capabilities(o:StmObject) {
    const provider=this.deps.provider?.(o);
    this.#legacy.delete(o.id);
    if(!provider?.previewCapabilities)return;
    let s=this.#features.get(provider);
    if(!s || !this.#fresh(o,s)){
      const generation=provider.session?.generation;
      const features=await provider.previewCapabilities(this.#stop.signal);
      s={provider,generation,features,expires:generation===undefined?this.#time()+300_000:Infinity};
      this.#features.set(provider,s);
    }
    if(!s.features.components||!s.features.assembly||!s.features.support)this.#legacy.set(o.id,s);
    return s.features;
  }
  #time(){return this.deps.now?.()??Date.now();}
  #failed(o:StmObject) {
    const attempt=(this.#retry.get(o.id)?.attempt??0)+1;
    this.#done.delete(o.id);
    this.#retry.set(o.id,{key:requestKey(o),at:this.#time()+Math.min(300_000,2000*2**Math.min(8,attempt-1)),attempt});
  }
  readonly #checked=new Map<string,string>();

  /** Transient read projection only. Keep an unverified layout off
   * every stage, including the first detail read during an upgrade. */
  presenting(o:StmObject):StmObject {
    if(o.kind!=='fit' || !o.current || !o.scan || !filename.test(o.scan))return o;
    const pending=this.#waiting.has(o.id), recovering=this.#retry.has(o.id);
    const legacy=this.#legacy.get(o.id)?.features;
    const project=(r:Result):Result=>{
      let notice:string|undefined;
      if(!r.assembly){
        const layout=!!r.installation?.poses;
        const archive=r.model.toLowerCase().endsWith('.3mf');
        const parts=!!r.installation?.inputSha256 && !layout && legacy?.components!==false;
        const archived=archive && !parts && (!!r.design || !r.seats?.length);
        // A reader can be absent or outdated. That is not positive evidence
        // of a separate kit. Existing STL placements stay visible pending review.
        const checking=!r.installation && !r.seats?.length && r.model.toLowerCase().endsWith('.stl') &&
          !!this.deps.layoutReader?.(o) && pending;
        const needsUpdate=archived && !r.installation ? legacy?.assembly===false || legacy?.components===false:legacy?.components===false;
        if(archived || checking || layout)notice=pending?'Preparing Together…':
          needsUpdate?'Update the design engine in Printers to recover this Together view.':
          recovering?'Reopen this project to retry Together when the design engine is available.':
          'This design has no verified assembly. Ask for a new design from this scan to see the pieces together.';
      }
      if(notice===r.togetherNotice)return r;
      const {togetherNotice:_,...body}=r;
      return notice?{...body,togetherNotice:notice}:body;
    };
    const current=project(o.current);
    let changed=current!==o.current;
    const versions=o.versions?.map(v=>{
      const result=project(v.result);
      if(result===v.result)return v;
      changed=true;
      return {...v,result};
    });
    return changed?{...o,current,versions}:o;
  }

  /** A detail deep link may be the very first access. Also repair a lost
   * or replaced local preview without requiring the companion to restart.
   * Only re-hash a large scene if its file identity or time changed. */
  async inspect(o:StmObject,opened=false) {
    if(this.#stop.signal.aborted || o.kind!=='fit' || !o.current || o.state==='touching-up')return;
    if(opened && this.#waiting.has(o.id))this.#priority=o.id;
    const missed=this.#unreadable.get(o.id);
    if(missed && missed.generation!==this.deps.provider?.(o)?.session?.generation) {
      this.#unreadable.delete(o.id);
      this.#retry.delete(o.id);
      this.ensure(o,true,opened);
      return;
    }
    const legacy=this.#legacy.get(o.id);
    if(legacy&&!this.#fresh(o,legacy)){
      this.#legacy.delete(o.id);
      this.#retry.delete(o.id);
      this.ensure(o,true,opened);
      return;
    }
    if(this.#done.get(o.id)!==requestKey(o) || this.#waiting.has(o.id)) {
      this.ensure(o,false,opened);
      return;
    }
    const dir=this.deps.store.dir(o.id);
    if(o.scan && filename.test(o.scan)){
      const st=await lstat(join(dir,'scan',o.scan),{bigint:true}).catch(()=>undefined);
      if(!st || this.#scanFiles.get(o.id)!==[st.ino,st.size,st.mtimeNs,st.ctimeNs].join('/')){
        this.ensure(o,true,opened);
        return;
      }
    }
    for(const t of targets(o)){
      const a=t.result.assembly;
      if(!a)continue;
      for(const [path,expected,bytes] of [[a.mesh,a.sha256,undefined],[a.scene,a.sceneSha256,a.sceneBytes]] as const) {
        if(!path||!expected)continue;
        const file=await localFile(dir,path,limit);
        const info=file&&await lstat(file,{bigint:true}).catch(()=>undefined);
        if(!file||!info||!info.isFile()||bytes!==undefined && Number(info.size)!==bytes) {
          this.ensure(o,true,opened);
          return;
        }
        const key=[info.ino,info.ctimeNs,info.mtimeNs,info.size,expected].join('/');
        if(this.#checked.get(file)===key)continue;
        if(await hash(file).catch(()=>undefined)!==expected){
          this.ensure(o,true,opened);
          return;
        }
        if(this.#checked.size>=512)this.#checked.clear();
        this.#checked.set(file,key);
      }
    }
  }
  constructor(readonly deps:{
    store:ObjectStore;
    gate:<T>(id:string,work:()=>Promise<T>)=>Promise<T>;
    page?:(o:StmObject)=>Promise<string|undefined>;
    provider?:(o:StmObject)=>PreviewProvider|undefined;
    reader:(o:StmObject)=>ReadDisplay|undefined;
    scanReader?:(o:StmObject)=>MeasureSupport|undefined;
    layoutReader?:(o:StmObject)=>ReadLayout|undefined;
    changed:(o:StmObject)=>void;
    bounds?:(path:string)=>Promise<Bounds|undefined>;
    now?:()=>number;
    pack?:NonNullable<ReturnType<typeof createCaptureConverter>['packTogether']>;
  }){}

  ensure(o:StmObject,force=false,opened=false) {
    if(this.#stop.signal.aborted || o.kind!=='fit' || !o.current || (!o.scan&&!o.inherited?.from.id))return;
    // An edit can start and finish during one conversion, leaving exactly
    // the same request key. Never count interrupted work as completed.
    if(o.state==='touching-up'){this.forget(o.id);return;}
    const key=requestKey(o);
    const retry=this.#retry.get(o.id);
    if(retry?.key===key && this.#time()<retry.at)return;
    if(!force && this.#done.get(o.id)===key && !this.#waiting.has(o.id))return;
    if(opened)this.#priority=o.id;
    if(this.#waiting.get(o.id)===key)return;
    this.#waiting.set(o.id,key);
    if(this.#running)return;
    this.#running=true;
    this.#queue=this.#queue.then(async()=>{
      try {
        while(this.#waiting.size && !this.#stop.signal.aborted){
          const id=this.#priority && this.#waiting.has(this.#priority) ? this.#priority : this.#waiting.keys().next().value!;
          this.#priority=undefined;
          const key=this.#waiting.get(id)!;
          try {
            const result=await this.#work(id);
            if(result==='yield')continue;
            const after=await this.deps.store.snapshot(id);
            if(this.#waiting.get(id)!==key)continue;
            if(result==='busy' || after.state==='touching-up'){
              this.forget(id);
              if(after.state!=='touching-up')this.ensure(after);
              continue;
            }
            if(result==='retry')this.#failed(after);
            else {
              this.#done.set(id,requestKey(after));
              this.#retry.delete(id);
            }
          } catch(e) {
            const after=await this.deps.store.snapshot(id).catch(()=>undefined);
            if(after && !this.#stop.signal.aborted) {
              this.#failed(after);
              console.warn('Could not prepare Together',id,(e as Error).message?.slice(0,140));
            }
          }
          if(this.#waiting.get(id)===key){
            this.#waiting.delete(id);
            // Clear the transient preparing state even when no assembly
            // was written, e.g. while an older server needs updating.
            if(this.#legacy.has(id)||this.#retry.has(id)||this.#done.has(id)){
              const latest=await this.deps.store.snapshot(id).catch(()=>undefined);
              if(latest && (this.#retry.has(id)||targets(latest).some(t=>!t.result.assembly)))
                this.deps.changed(this.presenting(latest));
            }
          }
        }
      } finally {this.#running=false;}
    });
  }
  async idle(){let last;do{last=this.#queue;await last;}while(this.#queue!==last);}
  async close(){this.#stop.abort();await this.idle();}
  forget(id:string){this.#waiting.delete(id);this.#done.delete(id);this.#retry.delete(id);this.#scanFiles.delete(id);this.#legacy.delete(id);this.#unreadable.delete(id);}

  /** Pre-upgrade duplicates kept the originating project and the first
   * sealed design but omitted the scan. Require both pieces of evidence. */
  async #restore(o:StmObject,seen=new Set<string>()):Promise<StmObject> {
    if(seen.has(o.id) || seen.size>=64)return o;
    seen.add(o.id);
    const store=this.deps.store,from=o.inherited?.from.id,initial=o.versions?.[0];
    if(o.scan || !from || !initial || from===o.id || !versionId.test(from))return o;
    const parent=await store.snapshot(from).catch(()=>undefined);
    if(parent?.kind!=='fit'||seen.has(parent.id))return o;
    const source=parent.scan?parent:await this.#restore(parent,seen);
    if(!source.scan || !filename.test(source.scan))return o;
    const match=source.versions?.find(v=>v.modelSha256===initial.modelSha256);
    if(!match || !initial.modelSha256)return o;
    const dir=store.dir(o.id),original=store.dir(from);
    const root=await realpath(store.root);
    if(await realpath(dir)!==join(root,o.id) || await realpath(original)!==join(root,from))return o;
    if(!versionId.test(initial.id)||!versionId.test(match.id)||dirname(initial.result.model)!=='versions/'+initial.id||
       dirname(match.result.model)!=='versions/'+match.id)return o;
    const model=await localFile(dir,initial.result.model,512*1024*1024);
    const prior=await localFile(original,match.result.model,512*1024*1024);
    if(!model||!prior||await hash(model)!==initial.modelSha256||await hash(prior)!==initial.modelSha256)return o;
    const scan=source.scan;
    const available=await localFile(original,'scan/'+scan,LOCAL_SCAN_MAX_BYTES);
    if(!available)return o;
    const files=[scan,...(scan==='phone-preview.usdz'?[]:['phone-preview.usdz'])];
    return this.deps.gate(o.id,async()=>{
      const latest=await store.snapshot(o.id);
      if(latest.scan || latest.inherited?.from.id!==from || latest.versions?.[0]?.modelSha256!==initial.modelSha256 ||
         latest.state==='touching-up' || this.#stop.signal.aborted)return latest;
      const folder=join(dir,'scan');
      await mkdir(folder,{recursive:true,mode:0o700});
      if(await realpath(folder)!==join(await realpath(dir),'scan'))return latest;
      const scanFiles:{name:string;bytes:number}[]=[];
      for(const name of files) {
        const src=await localFile(original,'scan/'+name,LOCAL_SCAN_MAX_BYTES);
        if(!src)continue;
        const target=join(folder,name),existing=await lstat(target).catch(()=>undefined);
        if(existing) {
          if(!existing.isFile()||await hash(src)!==await hash(target)) {
            if(name===scan)return latest;
            continue;
          }
        } else {
          const tmp=join(folder,'.restore-'+randomUUID());
          try {await copyFile(src,tmp,constants.COPYFILE_FICLONE);await link(tmp,target);}
          finally {await rm(tmp,{force:true});}
        }
        scanFiles.push({name,bytes:(await lstat(target)).size});
      }
      if(!scanFiles.some(f=>f.name===scan))return latest;
      const next=await store.update(o.id,before=>({...before,scan,scanSource:source.scanSource,scanFiles}),{keepUpdatedAt:true});
      this.deps.changed(next);
      return next;
    });
  }

  // Reuse the measured support across revisions and restarts. The
  // measurement belongs to these exact scan bytes alone. On a legacy
  // server an uncut scan is preferable to an invented clipping window.
  readonly #supports=new Map<string,NonNullable<Pose['capture']>>();
  // An unrecognized result is not a transport error. Don't convert a large
  // scan on every read. Nothing is persisted across engine sessions.
  readonly #unreadable=new Map<string,{sha256:string;generation?:number}>();
  #missed(o:StmObject,sha256:string) {
    const missed=this.#unreadable.get(o.id);
    return missed?.sha256===sha256 && missed.generation===this.deps.provider?.(o)?.session?.generation;
  }
  async #capture(o:StmObject,scan:string,sha256:string):Promise<Pose['capture']>{
    const read=this.deps.scanReader?.(o);
    const cached=this.#supports.get(sha256) ?? targets(o).map(t=>t.result.assembly?.capture)
      .find(c=>c?.sha256===sha256 && c.support!==undefined && (c.format===2 || !read));
    if(cached)return cached;
    if(!read || this.#missed(o,sha256))return;
    this.#unreadable.delete(o.id);
    const generation=this.deps.provider?.(o)?.session?.generation;
    const signal=this.#stop.signal;
    const folder=await mkdtemp(join(this.deps.store.dir(o.id),'.display-scan-'));
    try {
      const converter=createCaptureConverter({timeoutMs:90_000});
      const {derived,report}=await converter.convertLocalScan(scan,signal);
      const {metersPerUnit,upAxis,source,unitsAuthored}=JSON.parse(report.toString('utf8'));
      if(source?.sha256!==sha256)return;
      if(!unitsAuthored || !(metersPerUnit>0) || !['y','z'].includes(upAxis?.toLowerCase())){
        this.#unreadable.set(o.id,{sha256,generation});
        return;
      }
      const modelPath=join(folder,'scan.obj');
      await writeFile(modelPath,derived,{flag:'wx'});
      const support=await read({modelPath,metersPerUnit,upAxis:upAxis.toLowerCase(),signal});
      if(support!==undefined){
        const record={sha256,support,format:2};
        this.#supports.set(sha256,record);
        return record;
      }
      if(!signal.aborted && generation!==undefined)this.#unreadable.set(o.id,{sha256,generation});
    } catch(error){
      if(!signal.aborted)console.warn('Could not measure scan support',o.id,(error as Error).message?.slice(0,150));
    } finally {await rm(folder,{recursive:true,force:true});}
  }

  // The engine identifies the connected pieces before asking where
  // they go. Only the engine ever positions or exports the mesh.
  #placed?:{key:string;display:Display};
  async components(o:StmObject,model:string,source:string,poses?:Seat[],expected?:Layout['parts']){
    const read=this.deps.layoutReader?.(o);
    if(!read)return;
    const key=JSON.stringify([source,poses,expected]);
    if(expected && this.#placed?.key===key)return {source,parts:expected,display:this.#placed.display};
    const info=await read({modelPath:model,poses,signal:this.#stop.signal});
    if(info?.source===source && info.exceedsLimit && !poses)
      return {source,parts:[],exceedsLimit:true as const,display:undefined};
    if(!info || info.source!==source || !info.parts.length || info.parts.length>32 ||
       info.parts.some((p,i)=>p.index!==i) || expected&&JSON.stringify(info.parts)!==JSON.stringify(expected))return;
    let display:Display|undefined;
    if(poses){
      if(!info.display || poses.length!==info.parts.length || info.display.bytes.length>limit ||
        sha(info.display.bytes)!==info.display.sha256)return;
      display={...info.display,frame:'use'};
      this.#placed={key,display};
    }
    return {source,parts:info.parts,display};
  }
  async #unplaced(o:StmObject,t:Target,parts:Layout['parts'],digest:string,scanSha256:string,inputSha256?:string) {
    const store=this.deps.store;
    return this.deps.gate(o.id,async()=>{
      if(this.#stop.signal.aborted || !this.#waiting.has(o.id))return 'busy' as const;
      const file=await localFile(store.dir(o.id),t.result.model,512*1024*1024);
      if(!file || await hash(file)!==digest)return 'retry' as const;
      if(inputSha256){
        const mesh=await localFile(store.dir(o.id),t.prefix+'/model.stl',limit);
        if(!mesh || await hash(mesh)!==inputSha256)return 'retry' as const;
      }
      let committed=false;
      const next=await store.update(o.id,latest=>{
        const r=targetResult(latest,t.version);
        if(!r || latest.state==='touching-up' || signature(r)!==signature(t.result))return latest;
        committed=true;
        const {seats:_seats,assembly:_assembly,placement:_placement,...rest}=r;
        const prior=r.installation?.scanSha256 && r.installation.scanSha256!==scanSha256?undefined:
          seatsFor(r)??r.installation?.prior;
        const changed:Result={...rest,installation:{source:digest,...(inputSha256?{inputSha256}:{}),parts,prior,scanSha256}};
        if(!t.version)return {...latest,current:changed};
        return {...latest,versions:latest.versions?.map(v=>v.id===t.version?{...v,result:changed}:v)};
      },{keepUpdatedAt:true});
      if(!committed)return 'busy' as const;
      this.deps.changed(next);
    });
  }

  async #work(id:string) {
    const {store}=this.deps,signal=this.#stop.signal;
    if(await realpath(store.dir(id)).catch(()=>undefined)!==join(await realpath(store.root),id))return;
    const object=await this.#restore(await store.snapshot(id));
    if(object.state==='touching-up')return 'busy';
    if(!object.scan || !filename.test(object.scan))return object.inherited?'retry':undefined;
    const dir=store.dir(id);
    const scan=await localFile(dir,'scan/'+object.scan,LOCAL_SCAN_MAX_BYTES);
    if(!scan)return 'retry';
    const scanStat=await lstat(scan,{bigint:true});
    const scanHash=await hash(scan);
    this.#scanFiles.set(id,[scanStat.ino,scanStat.size,scanStat.mtimeNs,scanStat.ctimeNs].join('/'));
    let retry=false;
    const known = new Map<string,Seat[]>();
    const entries: Array<{t:Target;model:string;digest:string}>=[];
    for(const t of targets(object)) {
      if(signal.aborted)return;
      if(t.digest && t.result.assembly?.modelSha256 && t.digest!==t.result.assembly.modelSha256)continue;
      if(!/^(?:current|versions\/[a-f0-9-]+)\/(?:touched|model)\.(stl|3mf)$/i.test(t.result.model) ||
         dirname(t.result.model)!==t.prefix)continue;
      const model=await localFile(dir,t.result.model,512*1024*1024);
      if(!model)continue;
      const digest=await hash(model);
      if(t.digest && digest!==t.digest)continue;
      entries.push({t,model,digest});
      const seats=seatsFor(t.result);
      if(!t.version && seats) {
        // The same print may have distinct assemblies. Never repair a
        // different pose just because the print file is unchanged.
        const frame=t.result.assembly?.frame==='model' ? 'model' : t.result.assembly?.sha256??'model';
        known.set(digest+'/'+frame,seats);
      }
    }
    const needCapture=entries.some(e=>seatsFor(e.t.result)||e.t.result.placement?.seats.length||e.t.result.assembly?.previousSeats?.length||e.t.result.installation?.prior?.length);
    const saved=entries.map(e=>e.t.result.assembly?.capture).find(c=>c?.sha256===scanHash&&c.format===2);
    // A healthy cached library must open without starting any MCP. Only
    // consult its schema for work that might actually require an engine.
    const needsReader=entries.some(e=>!e.t.result.assembly || e.t.result.placement?.pendingLayout || e.t.result.installation&&!e.t.result.installation.poses)
      || (needCapture && !saved && !this.#supports.has(scanHash));
    const features=needsReader?await this.#capabilities(object).catch(()=>{
      // Missing connectivity is temporary. Keep the failure out of the
      // feature cache and process local meshes and receipts independently.
      retry=true;
      return {components:false,assembly:false,support:false};
    }):undefined;
    const read=features?.assembly===false?undefined:this.deps.reader(object);
    let capture=needCapture && features?.support!==false ? await this.#capture(object,scan,scanHash) : saved;
    if(needCapture && !capture && features?.support!==false && this.deps.scanReader?.(object)) {
      // Keep an older verified crop during an interrupted update. Retry the
      // measurement on access even if the uncut preview itself packs.
      if(!this.#missed(object,scanHash))retry=true;
      capture=entries.map(e=>e.t.result.assembly?.capture).find(c=>c?.sha256===scanHash);
    }
    const pack=this.deps.pack??createCaptureConverter({timeoutMs:120_000}).packTogether!;
    let cached:{key:string;display:Display;scene:Buffer;recipe:string}|undefined;
    // Use the same page identity as the gallery. Several earlier revisions can
    // contain exactly the same print but have different working positions.
    const page=entries.some(e=>!e.t.version) && object.versions?.length
      ? (this.deps.page ? await this.deps.page(object) : object.pageDesign?.id)
      : undefined;
    const ordered=entries; // Current result first, then its own history.
    let scanBounds:Bounds|undefined;
    let measured=false;
    for(const {t,model,digest} of ordered) {
      if(signal.aborted || !this.#waiting.has(id))return;
      if(t.version && this.#priority && this.#priority!==id && this.#waiting.has(this.#priority))return 'yield';
      const r=t.result,old=r.assembly;
      const doc=await receipt(dir,t).catch(()=>undefined);
      const key=JSON.stringify([digest,old?.sha256,old?.modelSha256,old?.frame,doc?.stl,doc?.stl_sha256,
        doc?.use_stl_sha256,r.installation?.inputSha256,r.installation?.poses,model.endsWith('.3mf')&&!doc?t.prefix:null]);
      try {
        const layout=r.installation;
        if(layout && layout.source!==digest)continue;
        // A component list without placements is a provisional observation.
        // A later reader can distinguish sealed cavities from movable parts.
        // Never change an already placed kit's indices.
        const provisional=layout && !layout.poses;
        if(provisional && (!this.deps.layoutReader?.(object)||features?.components===false))continue;
        let display=cached?.key===key ? cached.display : await displayFor(store,object,t,model,digest,read,signal);
        if(layout?.poses && (!display||display.frame!=='use')){
          if(features?.components===false)continue;
          const input=layout.inputSha256 ? await localFile(dir,t.prefix+'/model.stl',limit) : model;
          if(!input || layout.inputSha256 && await hash(input)!==layout.inputSha256)continue;
          display=(await this.components(object,input,layout.inputSha256??digest,layout.poses,layout.parts))?.display;
          if(!display){retry=true;continue;}
        }
        // A checked single solid needs no component lookup. Persist that fact
        // even when Locate still has to find the first seat, so subscribers
        // see the transition out of Preparing on both the page and history.
        const binding=r.placement;
        const explicitModel=binding?.frame==='model' && !binding.pendingLayout && binding.scanSha256===scanHash &&
          binding.modelSha256===digest && binding.meshSha256===display?.sha256 && !!parseSeats(binding.seats);
        let layoutChecked=explicitModel || !!old?.layoutChecked || (doc?.role==='design' &&
          doc.solid_count===1 && doc.stl_sha256===digest && model.endsWith('.stl'));
        // Old STL-only projects may actually be kits. An explicit use()
        // receipt is authoritative. Otherwise identify all movable bodies
        // before attaching a copy of the scan to every old seat.
        if(model.endsWith('.stl') && display?.frame==='model' && !layout?.poses &&
           !layoutChecked && this.deps.layoutReader?.(object)){
          const report=features?.components===false ? undefined :
            await this.components(object,model,digest).catch(()=>undefined);
          if(!report) {
            if(features?.components!==false)retry=true;
            if(!seatsFor(r))continue;
          } else if ('exceedsLimit' in report) {
            // Permanent for this file. Keep the existing frame, including
            // Recheck Placement, without attempting an incomplete assembly.
            if(!seatsFor(r))continue;
          } else layoutChecked=true;
          if(report && report.parts.length>1){
            if(provisional && JSON.stringify(report.parts)===JSON.stringify(layout.parts))continue;
            const deferred=await this.#unplaced(object,t,report.parts,digest,scanHash);
            if(deferred)return deferred;
            continue;
          }
        }
        if(!display){
          // The published engine sometimes exported no installed frame.
          // Never attach the old scan transform to a plate. If the receipt
          // binds both files, let Locate place all of the original pieces.
          const record=doc ?? await receipt(dir,t,true).catch(()=>undefined);
          const packed=model.endsWith('.3mf');
          const prior=doc && packed ? await oldFiles(store,object,doc,model,digest) : undefined;
          if(prior?.step && features?.assembly!==false){
            // A real source exists. The reader may have been offline.
            retry=true;
            continue;
          }
          if(packed && !old && !r.placement && record?.role==='design' &&
             record.three_mf_sha256===digest && record.stl_sha256 && features?.components!==false &&
             this.deps.layoutReader?.(object)){
            const path=await localFile(dir,t.prefix+'/model.stl',limit);
            if(!path || await hash(path)!==record.stl_sha256)continue;
            const report=await this.components(object,path,record.stl_sha256);
            if(!report || !report.parts.length)continue;
            if(provisional && layout.inputSha256===record.stl_sha256 &&
                JSON.stringify(report.parts)===JSON.stringify(layout.parts))continue;
            const deferred=await this.#unplaced(object,t,report.parts,digest,scanHash,record.stl_sha256);
            if(deferred)return deferred;
          }
          continue;
        }
        if(old?.modelSha256 && old.modelSha256!==digest)continue;
        if(provisional && !(layoutChecked && display.frame==='model'))continue;
        if(layoutChecked)display={...display,layoutChecked:true};
        if(old?.sha256 && old.frame!=='model' && display.frame==='model')continue;
        const frame=display.frame==='model'?'model':display.sha256;
        // A locate pass for the displayed design also fixes its archived
        // copy. Do not lift a transform from a sibling or the previous page.
        const samePage=t.version && page===t.version;
        const stale=!!(binding && (binding.frame!==display.frame || binding.meshSha256!==display.sha256 ||
          binding.scanSha256!==scanHash || binding.modelSha256!==digest)) ||
          !!(old?.scanSha256 && old.scanSha256!==scanHash) ||
          !!(old?.capture?.sha256 && old.capture.sha256!==scanHash) ||
          !!(old?.sha256 && old.sha256!==display.sha256);
        let seats=stale?undefined:(samePage && !binding ? known.get(digest+'/'+frame) : undefined) ??
          (binding?parseSeats(binding.seats):seatsFor(r)) ??
          (old?.scanSha256===scanHash?parseSeats(old.previousSeats):undefined) ??
          (provisional && (!layout.scanSha256 || layout.scanSha256===scanHash)?parseSeats(layout.prior):undefined);
        if(seats?.length && (!old?.recipe || !old.scanSha256 || !binding)){
          if(!measured){scanBounds=await this.deps.bounds?.(scan);measured=true;}
          if(seatsProblem(seats,stlBounds(display.bytes),scanBounds))seats=undefined;
          else if(!binding && display.frame==='use' && (!old && r.seats?.length || old?.previousSeats?.length)) {
            const registered=await legacyUseFrame(dir,t,doc,display,seats,scanBounds);
            if(registered===undefined)retry=true;
            if(!registered)seats=undefined;
          }
        }
        if(!t.version){
          known.delete(digest+'/'+frame);
          if(seats)known.set(digest+'/'+frame,seats);
        }
        if (!seats?.length) {
          if (stale || (layoutChecked && !old?.layoutChecked) || old?.seats?.length || (display.frame==='use'||model.endsWith('.3mf')) && (!old || old.sha256!==display.sha256))
            { const deferred=await this.#publish(object,t,digest,display,scan,scanStat,undefined,scanHash); if(deferred)return deferred; }
          continue;
        }
        const spec=assemblySpec(display,r,seats);
        if(capture?.support)spec.support=capture.support;
        const stamp=recipe(display,scanHash,digest,spec);
        if(old?.recipe===stamp && (!layoutChecked || old.layoutChecked) &&
           (!capture || capture.format===old.capture?.format) && old.scene===t.prefix+'/together.usdz' && old.sha256===display.sha256 &&
           old.sceneSha256 && old.sceneBytes) {
          const file=await localFile(dir,old.scene,limit);
          const mesh=old.mesh===t.prefix+'/use.stl' && await localFile(dir,old.mesh,limit);
          if(file && mesh && await hash(mesh)===old.sha256 && (await lstat(file)).size===old.sceneBytes &&
            await hash(file)===old.sceneSha256 && JSON.stringify(seatsFor(r))===JSON.stringify(seats))continue;
        }
        let packed;
        try {
          packed=cached?.recipe===stamp ? {scene:cached.scene,scanSha256:scanHash} :
            await pack(scan,display.bytes,spec,signal);
          if(signal.aborted)return;
          if(packed.scanSha256!==scanHash||packed.scene.length>limit||!packed.scene.length)
            throw new Error('The assembled preview could not be verified.');
        } catch(error) {
          if(!signal.aborted && (display.frame==='use'||model.endsWith('.3mf')||old||seats[0]?.sizeReference) &&
              (!old || old.scene || old.sha256!==display.sha256 || !r.placement))
            { const deferred=await this.#publish(object,t,digest,display,scan,scanStat,{seats,capture},scanHash); if(deferred)return deferred; }
          throw error;
        }
        cached={key,display,scene:packed.scene,recipe:stamp};
        { const deferred=await this.#publish(object,t,digest,display,scan,scanStat,{seats,scene:packed.scene,recipe:stamp,capture},scanHash); if(deferred)return deferred; }
      } catch(e) {
        retry=true;
        if(!signal.aborted)console.warn('Together remains available from the original files where possible',id,t.prefix,(e as Error).message?.slice(0,130));
      }
    }
    return retry?'retry':undefined;
  }

  async #publish(o:StmObject,t:Target,digest:string,d:Display,scan:string,scanStat:import('node:fs').BigIntStats,
                 packed:{seats:Seat[];scene?:Buffer;recipe?:string;capture?:Pose['capture']}|undefined,scanSha256:string) {
    const {store}=this.deps;
    const dir=store.dir(o.id),folder=join(dir,t.prefix);
    const staged=await mkdtemp(join(dir,'.display-'));
    try {
      const pose:Pose={mesh:t.prefix+'/use.stl',sha256:d.sha256,modelSha256:digest,scanSha256,frame:d.frame,
        ...(d.layoutChecked?{layoutChecked:true}:{}),
        ...(!packed && d.frame==='use' && !t.result.placement && (!t.result.assembly?.scanSha256 ||
          t.result.assembly.scanSha256===scanSha256) && (t.result.assembly?.previousSeats ?? t.result.seats)?.length
          ? {previousSeats:t.result.assembly?.previousSeats ?? t.result.seats} : {}),
        ...(packed && !packed.seats[0]?.sizeReference && t.result.assembly?.scanScale ?
          {scanScale:t.result.assembly.scanScale}:{}),
        ...(d.groups?{groups:d.groups.map(g=>{const {triangles,filament}=g as {triangles:number;filament:number};return {triangles,filament};})}:{}),
        ...(d.subjects?{subjects:subjects(d.subjects).map(({name,bounds_mm})=>({name,bounds_mm}))}:{}),
        ...(packed?.scene?{scene:t.prefix+'/together.usdz',sceneBytes:packed.scene.length,sceneSha256:sha(packed.scene)}:{}),
        ...(packed?{seats:packed.seats,recipe:packed.recipe,capture:packed.capture}:{})};
      await writeFile(join(staged,'use.stl'),d.bytes);
      if (packed?.scene) await writeFile(join(staged,'together.usdz'),packed.scene);
      return await this.deps.gate(o.id,async()=>{
        if(this.#stop.signal.aborted || !this.#waiting.has(o.id))return 'busy' as const;
        const before=await store.snapshot(o.id);
        const current=targetResult(before,t.version);
        if(!current || before.state==='touching-up' || before.scan!==o.scan || signature(current)!==signature(t.result))return 'busy' as const;
        const check=await lstat(scan,{bigint:true});
        if(!check.isFile()||check.ino!==scanStat.ino||check.size!==scanStat.size||check.mtimeNs!==scanStat.mtimeNs)return 'retry' as const;
        const file=await localFile(dir,current.model,512*1024*1024);
        if(!file || await hash(file)!==digest || await realpath(folder)!==join(await realpath(dir),t.prefix))return 'retry' as const;
        // Atomic replace, never overwrite a hard-linked sealed or printable file.
        await rename(join(staged,'use.stl'),join(folder,'use.stl'));
        if(packed?.scene)await rename(join(staged,'together.usdz'),join(folder,'together.usdz'));
        const apply=(r:Result):Result=>({...r,assembly:pose,
          ...(d.layoutChecked && d.frame==='model' && !r.installation?.poses?{installation:undefined}:{}),
          seats:d.frame==='model' && !packed?.seats[0]?.sizeReference ? packed?.seats : undefined,
          placement:packed?{frame:d.frame,meshSha256:d.sha256,modelSha256:digest,scanSha256,seats:packed.seats,
            ...(d.frame==='model' && !d.layoutChecked ? {pendingLayout:true as const}:{})}:undefined});
        let committed=false;
        const result=await store.update(o.id,latest=>{
          const seen=targetResult(latest,t.version);
          if(!seen || latest.state==='touching-up' || latest.scan!==o.scan || signature(seen)!==signature(t.result))return latest;
          committed=true;
          if(!t.version)return {...latest,current:apply(seen)};
          return {...latest,versions:latest.versions?.map(v=>v.id===t.version?{...v,result:apply(seen)}:v)};
        },{keepUpdatedAt:true});
        if(!committed)return 'busy' as const;
        this.deps.changed(result);
      });
    } finally {await rm(staged,{recursive:true,force:true});}
  }
}


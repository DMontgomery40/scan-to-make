import {parseSeats, seatMatrix, transformPoint, referenceProblem} from '../dist/objects/seats.js';
// These tests use a new library and generate their geometry at runtime.
// They inspect the same USDZs that the app serves, including after restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {readFile,writeFile,mkdir,stat,copyFile,rm,symlink} from 'node:fs/promises';
import {ObjectStore} from '../dist/objects/store.js';
import {ObjectService} from '../dist/objects/service.js';
import {TogetherViews} from '../dist/objects/together.js';
import {pictureSpecs} from '../dist/objects/pictures.js';
import {publicObject} from '../dist/objects/http.js';
import {hash} from '../dist/objects/versions.js';
import {tempDir} from './support/temp.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const python=process.env.CAPTURE_TEST_PYTHON??process.env.SCAN_TO_MAKE_CONVERT_PYTHON??'python3';
process.env.SCAN_TO_MAKE_CONVERT_PYTHON=python;
const gen=fileURLToPath(new URL('./support/together-fixture.py',import.meta.url));
const generate=async (...args)=>(await promisify(execFile)(python,['-B',gen,...args.map(String)],{timeout:30000})).stdout;
const contents=async path=>JSON.parse(await generate('inspect',path));
const seat=(x,y=2)=>({translationMm:[x,y,2],rotationDeg:[0,0,0]});
const startRoot=async()=>new ObjectStore(join(await tempDir('together-'),'objects'));
const joinSource=(root,name)=>join(root,'shape-'+name);

async function make(t,store,{name,offset,width},custom={}) {
  const source=joinSource(store.root,name);
  await generate('create',source,width,offset,...(custom.view?[JSON.stringify(custom.view)]:[]));
  const poses=[seat(offset+3)];
  const mesh=join(source,'use.stl'),sha256=await hash(mesh);
  const reports=[];
  const service=new ObjectService({store,claudePath:'/unused',events:{emit:async()=>{}},
    handoff:{backend:'bambu-printer-mcp',process:{command:'/unused'}},
    scanBounds:async()=>({min:[0,0,0],max:[width,8,10]}),
    stlInfo:async()=>[130,32,2],
    runTouchup:async input=>{
      reports.push(input);
      const passDir=join(source,randomUUID());
      await mkdir(passDir);
      const result={model:join(source,'built.stl'),parts:join(source,'plate.3mf'),seats:poses,assembly:{mesh,sha256},
        status:'done',renders:[],checkpoints:[],stats:{seconds:1,toolCalls:1},summary:name,passDir};
      return custom.run?custom.run(result,reports.length,input):result;
    }});
  t.after(()=>service.close());
  const {id}=await service.create(name,'fit');
  await store.addFile(id,'scan','scan.usdz',await readFile(join(source,'scan.usdz')));
  await store.update(id,o=>({...o,scan:'scan.usdz',...(custom.checkedSizes?{checkedSizes:custom.checkedSizes}:{})}));
  await service.start(id);
  const done=await service.settled(id);
  assert.equal(done.state,'ready',done.failure);
  await service.togetherReady();
  return {id,source,service,poses,sha256,reports};
}

async function verify(store,o,offset,width) {
  const project=publicObject(o,{deviceId:'second-client'});
  const directory=store.dir(o.id);
  for(const [where,r] of [['current',project.current],...project.versions.map(v=>['versions/'+v.id,v.result])]) {
    const a=r.assembly;
    assert.equal(a.mesh,where+'/use.stl');
    assert.equal(a.sha256,await hash(join(directory,a.mesh)));
    assert.equal(a.scene,where+'/together.usdz');
    assert.equal(a.sceneSha256,await hash(join(directory,a.scene)));
    assert.equal(a.sceneBytes,(await stat(join(directory,a.scene))).size);
    assert.deepEqual(pictureSpecs({...project,current:r}).together,{model:a.scene});
    const view=await contents(join(directory,a.scene));
    assert.deepEqual(view['/Together/Part0'],[[offset,0,0],[offset+width+6,12,12]],'both installed pieces are present, no distant plate coordinates');
    assert.deepEqual(view['/Together/Scan0Surface0'],[[offset+3,2,2],[offset+3+width,10,12]],'scan sits against the ledge after the USD round trip');
  }
}

test('empty library → two unrelated passes → phone scene and poster select the same assembly, with immutable print layouts',async t=>{
  const store=await startRoot();
  for(const x of [{name:'key dock',offset:23,width:4},{name:'bit holder',offset:-61,width:17}]) {
    const {id,source,service,poses,sha256}=await make(t,store,x);
    const o=await store.get(id);
    assert.ok(o.versions.length);
    assert.equal(o.current.model,'current/model.3mf');
    assert.equal(o.current.assembly.sha256,sha256);
    assert.deepEqual(o.current.assembly.seats,poses);
    assert.equal(o.current.seats,undefined,'legacy readers must never pair a new pose with the bed');
    assert.equal(await hash(join(store.dir(id),o.current.model)),await hash(join(source,'plate.3mf')));
    await verify(store,o,x.offset,x.width);
    const child=await service.duplicate(id);
    await service.togetherReady();
    assert.equal(await hash(join(store.dir(child.id),'scan/scan.usdz')),await hash(join(source,'scan.usdz')));
    await verify(store,await store.get(child.id),x.offset,x.width);
    await service.close();
  }
});

test('revisions with identical print bytes and changed placement or assembly never borrow a stale view',async t=>{
  const store=await startRoot();
  const {id,service,source}=await make(t,store,{name:'dovetail',width:13,offset:10},{
    run:async(r,n)=>{
      if(n===1)return r;
      if(n===3)return {...r,status:'unchanged',seats:undefined};
      const change=join(store.root,'other');
      await generate('create',change,13,50);
      const mesh=join(change,'use.stl');
      return {...r,assembly:{mesh,sha256:await hash(mesh)},seats:[seat(53)]};
    }});
  const original=await store.get(id);
  const initial=original.current.assembly;
  await service.correct(id,'Slide the stop to the other end');
  await service.settled(id);
  await service.togetherReady();
  const moved=await store.get(id);
  assert.notEqual(moved.current.assembly.sha256,initial.sha256);
  assert.notEqual(moved.current.assembly.sceneSha256,initial.sceneSha256);
  assert.equal(moved.versions.length,2);
  const archived=moved.versions.find(v=>v.id===original.versions[0].id);
  assert.equal(archived.result.assembly.sceneSha256,initial.sceneSha256);
  assert.equal(await hash(join(store.dir(id),archived.result.assembly.scene)),initial.sceneSha256);
  assert.equal(await hash(join(store.dir(id),archived.result.assembly.mesh)),await hash(join(source,'use.stl')));
  assert.deepEqual((await contents(join(store.dir(id),moved.current.assembly.scene)))['/Together/Scan0Surface0'][0],[53,2,2]);
  await service.correct(id,'Return the stop but do not provide new placement');
  await service.settled(id);
  await service.togetherReady();
  const missing=await store.get(id);
  assert.equal(missing.current.assembly?.seats,undefined);
  assert.equal(pictureSpecs(missing).together,undefined);
});


import {createServer} from 'node:http';
import {createObjectRoutes} from '../dist/objects/http.js';

async function serve(t,service,id) {
  const routes=createObjectRoutes(service,{});
  const server=createServer(async(request,response)=>{
    try {await routes.handle(request,response,async()=>{},k=>request.headers[k]);}
    catch(error){response.statusCode=500;response.end(String(error));}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));await routes.close?.();});
  const base='http://127.0.0.1:'+server.address().port+'/v1/objects/'+id;
  return path=>fetch(base+path,{headers:{'x-scan-device':'other-device'}});
}

async function oldProject(store,{width=9,offset=44,kind='stl',places=true,name=randomUUID()}={}) {
  const {id}=await store.create(name,'fit'),dir=store.dir(id),source=joinSource(store.root,id);
  const version=randomUUID(),where='versions/'+version;
  await generate('create',source,width,offset);
  await store.addFile(id,'scan','scan.usdz',await readFile(join(source,'scan.usdz')));
  const stale='pictures/together-aaaaaaaa-bbbbbbbb.png';
  const inputs=join(dir,'passes/pass',randomUUID(),'cad','cad-'+randomUUID());
  await mkdir(inputs,{recursive:true});
  const print=kind==='stl'?'use.stl':'plate.3mf';
  const original=join(inputs,'saved.stl');
  await copyFile(join(source,kind==='stl'?'use.stl':'built.stl'),original);
  const modelHash=await hash(join(source,print));
  const doc={role:'design',status:'completed',stl:original,ready:true,purpose:{ready:true},
    stl_sha256:await hash(original),three_mf_sha256:modelHash};
  if(kind!=='stl') {
    doc.three_mf=join(inputs,'saved.3mf');
    await copyFile(join(source,print),doc.three_mf);
    await writeFile(join(inputs,'saved.use.step'),'archived geometry');
  }
  const result=async prefix=>{
    await mkdir(join(dir,prefix,'design'),{recursive:true});
    const model=prefix+'/model.'+kind;
    await copyFile(join(source,print),join(dir,model));
    if(kind!=='stl')await copyFile(original,join(dir,prefix,'model.stl'));
    const path=prefix+'/design/touched.result.json';
    await writeFile(join(dir,path),JSON.stringify(doc));
    const picture=(prefix==='current'?'':prefix+'/')+stale;
    await mkdir(join(dir,prefix==='current'?'':prefix,'pictures'),{recursive:true});
    await writeFile(join(dir,picture),'old side-by-side');
    return {picture,result:{model,renders:[],...(places?{seats:[seat(offset+3)]}:{}),
      design:{script:prefix+'/design/never-run.py',parameters:prefix+'/design/parameters.json',result:path}}};
  };
  const now=await result('current'),old=await result(where);
  const o=await store.update(id,x=>({...x,state:'ready',title:name,scan:'scan.usdz',current:now.result,
    pictures:{together:now.picture},versions:[{id:version,result:old.result,sealedAtMs:x.createdAtMs,modelSha256:modelHash,
      pictures:{together:old.picture}}]}));
  return {id,dir,version,where,width,offset,source,doc,o,modelHash};
}

function restart(t,root,overrides={}) {
  const store=new ObjectStore(root),drawn=[],calls=[];
  const service=new ObjectService({store,claudePath:'/unused',
    events:{emit:async()=>{}},handoff:{backend:'bambu-printer-mcp',process:{command:'/unused'}},
    runTouchup:async()=>{throw new Error('Maintenance must never ask an AI to redesign or spend a turn');},
    drawPicture:async (dir,spec,output)=>{
      drawn.push(spec);
      // Record what the real renderer would open. On-device scene checks
      // below parse the served bytes with LightUSD, independent of this stub.
      await writeFile(output,spec.model?await hash(join(dir,spec.model)):'photo');
      return true;
    },
    print:{services:{runner:{assemblyDisplay:async input=>{
      calls.push(input);
      assert.equal((await readFile(input.stepPath)).toString(),'archived geometry');
      const id=input.modelPath.split('/objects/').at(-1).split('/')[0];
      const bytes=await readFile(join(joinSource(root,id),'use.stl'));
      return {bytes,sha256:sha(bytes),groups:[],subjects:[]};
    }}}},...overrides});
  t.after(()=>service.close());
  return {service,store,calls,drawn};
}

test('pre-upgrade library → repair on open → sealed and current HTTP previews → restart and missing-cache repair',async t=>{
  const seed=await startRoot(),records=[];
  for(const data of [{kind:'stl',width:7,offset:33},{kind:'3mf',width:19,offset:-62}]) {
    records.push(await oldProject(seed,data));
  }
  const first=restart(t,seed.root);
  for(const {id} of records)await first.service.get(id);
  await first.service.togetherReady();
  const stable=new Map();
  for(const sample of records) {
    const {id,dir,where,modelHash,o,width,offset}=sample;
    const project=await first.store.get(id);
    assert.equal(project.updatedAtMs,o.updatedAtMs);
    assert.deepEqual(project.passes,o.passes);
    assert.deepEqual(project.messages,o.messages);
    assert.equal(project.versions.length,1);
    assert.equal(project.versions[0].id,sample.version);
    assert.equal(project.versions[0].modelSha256,modelHash);
    await verify(first.store,project,offset,width);
    const get=await serve(t,first.service,id);
    for(const [prefix,r,pictures] of [['current',project.current,project.pictures],
        [where,project.versions[0].result,project.versions[0].pictures]]) {
      assert.equal(await hash(join(dir,r.model)),modelHash);
      assert.ok(pictures.together && !pictures.together.includes('aaaaaaaa'));
      const poster=await get('/'+pictures.together);
      assert.equal(poster.status,200);
      assert.equal(await poster.text(),r.assembly.sceneSha256,'poster opened the same scene the client received');
      for(const [file,expected,type] of [[r.assembly.mesh,r.assembly.sha256,'model/stl'],[r.assembly.scene,r.assembly.sceneSha256,'model/vnd.usdz+zip']]) {
        const response=await get('/'+file);
        assert.equal(response.status,200,file);
        assert.ok(response.headers.get('cache-control').includes('no-store'));
        assert.equal(response.headers.get('content-type'),type);
        assert.equal(sha(Buffer.from(await response.arrayBuffer())),expected);
        stable.set(join(dir,file),[(await stat(join(dir,file))).mtimeMs,expected]);
      }
      assert.notEqual((await get('/'+prefix+'/unapproved.usdz')).status,200);
    }
  }
  assert.ok(first.calls.length);
  await first.service.close();
  const again=restart(t,seed.root);
  await again.service.resume();await again.service.togetherReady();
  assert.equal(again.calls.length,0,'no second CAD recovery');
  assert.equal(again.drawn.length,0,'unchanged previews survive a restart');
  for(const [path,[mtime,hashBefore]] of stable) {
    assert.equal((await stat(path)).mtimeMs,mtime,path);
    assert.equal(await hash(path),hashBefore);
  }
  const {id,dir,where,modelHash,offset,width}=records[1];
  await rm(join(dir,where,'together.usdz'));
  await again.service.get(id);await again.service.togetherReady();
  const after=await again.store.get(id);
  await verify(again.store,after,offset,width);
  assert.equal(await hash(join(dir,after.versions[0].result.model)),modelHash);
  assert.equal(await hash(join(dir,after.current.model)),modelHash);
  assert.equal(again.calls.length,0,'repack from the verified installed mesh');
  await rm(join(dir,'current/use.stl'));
  await again.service.list();await again.service.togetherReady();
  await verify(again.store,await again.store.get(id),offset,width);
  assert.equal(again.calls.length,0,'recover the exact bytes from the sealed twin');
  for(const prefix of ['current',where])await rm(join(dir,prefix,'use.stl'));
  await again.service.list();await again.service.togetherReady();
  await verify(again.store,await again.store.get(id),offset,width);
  assert.equal(again.calls.length,1,'read STEP once when both verified copies are absent');
});

test('an unrelated or symlinked CAD run and a changed plate cannot supply an old assembly',async t=>{
  const seed=await startRoot();
  for(const failure of ['mismatched','outside','plate','symlink']) {
    const {dir,doc,where}=await oldProject(seed,{kind:'3mf'});
    if(failure==='mismatched')await writeFile(doc.stl,'changed file');
    if(failure==='plate')for(const prefix of ['current',where])await writeFile(join(dir,prefix,'model.3mf'),'unrelated');
    if(failure==='outside')for(const prefix of ['current',where]){
      const path=join(dir,prefix,'design/touched.result.json');
      await writeFile(path,JSON.stringify({...doc,stl:doc.stl.replace(dir,join(seed.root,randomUUID()))}));
    }
    if(failure==='symlink'){
      const step=doc.stl.replace('.stl','.use.step');
      await rm(step);await symlink(doc.stl,step);
    }
  }
  const {service,store,calls}=restart(t,seed.root);
  await service.resume();await service.togetherReady();
  assert.equal(calls.length,0);
  for(const o of await store.list()) {
    for(const result of [o.current,o.versions[0].result]){
      assert.equal(result.assembly,undefined);
      assert.equal(pictureSpecs({...o,current:result}).together,undefined,
        'the print layout must never substitute for an unverified installed assembly');
    }
  }
});


import {createCaptureConverter} from '../dist/capture-converter.js';

test('Locate can never choose the plate. A history action targets only the checked mesh for that revision',async t=>{
  const seed=await startRoot();
  const rec=await oldProject(seed,{kind:'3mf',places:false,width:8,offset:21});
  const {id,version,where,dir,modelHash}=rec;
  // Make this a genuine earlier design. Even identical print bytes do
  // not permit one revision's placement to change a different revision.
  const displayed=randomUUID();
  await seed.update(id,o=>({...o,pageDesign:{id:displayed,model:o.current.model}}));
  const workers=[];
  const {store,service}=restart(t,seed.root,{
    scanBounds:async()=>({min:[0,0,0],max:[8,8,10]}),
    runTouchup:async input=>{
      workers.push(input);
      return {status:'done',seats:[seat(24)],summary:'Resting on the shelf.',renders:[],checkpoints:[],stats:{seconds:1,toolCalls:1},passDir:dir};
    }});
  await assert.rejects(()=>service.locate(id,version),/installed view/);
  assert.equal(workers.length,0);
  await service.togetherReady();
  assert.equal((await store.get(id)).versions[0].result.assembly.mesh,where+'/use.stl');
  await service.locate(id,version);
  await service.settled(id);await service.togetherReady();
  assert.equal(workers.length,1);
  assert.equal(workers[0].scan[0],join(dir,where,'use.stl'));
  const result=await store.get(id);
  assert.equal(result.current.assembly.seats,undefined);
  assert.equal(result.versions[0].result.placement.frame,'use');
  assert.equal(result.versions[0].result.placement.modelSha256,modelHash);
  assert.equal(result.versions[0].result.placement.scanSha256,await hash(join(dir,'scan/scan.usdz')));
  assert.deepEqual(result.versions[0].result.assembly.seats,[seat(24)]);
  assert.deepEqual((await contents(join(dir,where,'together.usdz')))['/Together/Scan0Surface0'][0],[24,2,2]);
  assert.equal(await hash(join(dir,where,'model.3mf')),modelHash);
});

test('missing engine, temporary packing failure and missing scene recover on open with bounded retries',async t=>{
  const store=await startRoot();
  const {id,dir,source,width}=await oldProject(store,{kind:'3mf'});
  const pack=createCaptureConverter().packTogether;
  let now=0,attempts=0,reads=0,enabled=false,failed=true;
  const views=new TogetherViews({store,gate:(_id,work)=>work(),now:()=>now,changed:()=>{},
    bounds:async()=>({min:[0,0,0],max:[width,8,10]}),
    reader:()=>enabled?async()=>{
      reads++;
      const bytes=await readFile(join(source,'use.stl'));
      return {bytes,sha256:sha(bytes),groups:[],subjects:[]};
    }:undefined,
    pack:async(...args)=>{attempts++;if(failed)throw new Error('temporary failure');return pack(...args);}});
  t.after(()=>views.close());
  const open=async()=>{
    await views.inspect(await store.get(id),true);
    await views.idle();
  };
  const burst=async()=>{for(let i=0;i<12;i++)await open();};
  await open();enabled=true;await burst();
  assert.equal(reads,0);
  now+=2100;await open();
  const partial=await store.get(id);
  assert.equal(partial.current.assembly.scene,undefined);
  assert.equal(partial.current.assembly.mesh,'current/use.stl','the verified mesh stays available when packing fails');
  assert.equal(attempts,2);
  await burst();assert.equal(attempts,2);
  failed=false;now+=5000;await open();
  await verify(store,await store.get(id),44,9);
  const count=attempts;
  failed=true;
  await rm(join(dir,'current/together.usdz'));
  await burst();
  assert.equal(attempts,count+1);
  now+=2100;failed=false;
  await open();await verify(store,await store.get(id),44,9);
});

test('scan replacement invalidates placements on the page and sealed history even when the filename is unchanged',async t=>{
  const store=await startRoot();
  const {id,service}=await make(t,store,{name:'two rails',width:9,offset:33});
  const old=await store.get(id);
  const other=joinSource(store.root,'replacement');
  await generate('create',other,13,60);
  await copyFile(join(other,'scan.usdz'),join(store.dir(id),'scan/scan.usdz'));
  await service.get(id);await service.togetherReady();
  const fresh=await store.get(id);
  for(const r of [fresh.current,fresh.versions[0].result]){
    assert.equal(r.assembly.seats,undefined);
    assert.equal(r.assembly.scene,undefined);
    assert.equal(r.placement,undefined);
    assert.equal(pictureSpecs({...fresh,current:r}).together,undefined);
  }
  assert.equal(old.versions[0].modelSha256,fresh.versions[0].modelSha256);
});

test('old copies recover in reverse order only when every parent matches its sealed geometry',async t=>{
  const seed=await startRoot();
  const base=await oldProject(seed,{kind:'stl',width:7,offset:-33});
  const mid=await oldProject(seed,{kind:'stl',width:7,offset:-33});
  const end=await oldProject(seed,{kind:'stl',width:7,offset:-33});
  const unrelated=await oldProject(seed,{kind:'stl',width:17,offset:-13});
  async function drop(child,parent) {
    await rm(join(child.dir,'scan'),{recursive:true,force:true});
    await seed.update(child.id,o=>({...o,scan:undefined,scanFiles:undefined,inherited:{from:{id:parent.id,title:'Related'},items:[]}}));
  }
  await drop(mid,base);await drop(end,mid);await drop(unrelated,end);
  const {service,store}=restart(t,seed.root);
  await service.get(end.id);await service.get(unrelated.id);await service.togetherReady();
  for(const item of [mid,end]) {
    assert.equal((await store.get(item.id)).scan,'scan.usdz');
    assert.equal(await hash(join(base.dir,'scan/scan.usdz')),await hash(join(item.dir,'scan/scan.usdz')));
  }
  assert.equal((await store.get(unrelated.id)).scan,undefined);
  await verify(store,await store.get(end.id),-33,7);
});

test('a missing derived file cannot prevent duplication or change its print',async t=>{
  for(const name of ['use.stl','together.usdz']){
    const store=await startRoot();
    const {id,service}=await make(t,store,{name:'file '+name,width:15,offset:11});
    const parent=await store.get(id);
    await rm(join(store.dir(id),'current',name));
    const copy=await service.duplicate(id);
    await service.togetherReady();
    assert.equal(await hash(join(store.dir(copy.id),copy.current.model)),parent.versions[0].modelSha256);
    assert.equal(copy.state,'ready');
    if(name==='together.usdz')await verify(store,await store.get(copy.id),11,15);
  }
});


for(const kind of ['stl','3mf'])test('older '+kind+' kits require every placement. Locate works without photos and never changes a printable file',async t=>{
  const seed=await startRoot(),offset=-46,width=16;
  const {id,where,dir,source,doc,modelHash}=await oldProject(seed,{offset,width,kind});
  const model=join(source,'built.stl'),sourceHash=await hash(model);
  const printable=kind==='3mf'?modelHash:sourceHash;
  if(kind==='3mf')await rm(doc.three_mf.replace(/\.3mf$/,'.use.step'));
  for(const prefix of ['current',where])await copyFile(model,join(dir,prefix,'model.stl'));
  const old=r=>({...r,design:kind==='stl'?undefined:r.design,seats:[seat(181),seat(301)]});
  await seed.update(id,o=>({...o,current:old(o.current),photos:['missing.jpg'],capture:['0000.heic'],
    captureCompletion:{version:1,frameCount:1,source:'object-capture',sha256:'old'},
    versions:o.versions.map(v=>({...v,modelSha256:printable,result:old(v.result)}))}));
  const parts=[{index:0,faces:12,bounds_mm:[[181,82,0],[203,94,2]]},
               {index:1,faces:12,bounds_mm:[[301,102,0],[311,114,2]]}];
  const transforms=[{translationMm:[offset-181,-82,0],rotationDeg:[0,0,0]},
                    {translationMm:[offset,-102,313],rotationDeg:[0,90,0]}];
  const inputs=[],builds=[];
  const componentDisplay=async({modelPath,poses})=>{
    assert.equal(await hash(modelPath),sourceHash);
    if(!poses)return {source:sourceHash,parts};
    builds.push(poses);
    if(JSON.stringify(poses)!==JSON.stringify(transforms))throw new Error('wrong part order');
    const bytes=await readFile(join(source,'use.stl'));
    return {source:sourceHash,parts,display:{bytes,sha256:sha(bytes),groups:[],subjects:[]}};
  };
  const opts={print:{services:{runner:{componentDisplay}}},scanBounds:async()=>({min:[0,0,0],max:[width,8,10]}),
    runTouchup:async input=>{
      inputs.push(input);
      return {status:'done',seats:[seat(offset+3)],componentPoses:inputs.length===1?transforms.slice(0,1):transforms,
        summary:'The tall rail fits over the base.',renders:[],checkpoints:[],stats:{seconds:1,toolCalls:1},passDir:dir};
    }};
  const {service,store}=restart(t,seed.root,opts);
  await service.resume();
  await service.togetherReady();
  const waiting=await store.get(id);
  const shown=publicObject(await service.get(id));
  assert.equal(shown.versions[0].result.versionPlacement,true);
  for(const r of [shown.current,shown.versions[0].result]){
    assert.equal(r.togetherNotice,undefined);
    assert.equal(r.placementLayout,kind==='3mf'?true:undefined);
    assert.equal(r.assembly,undefined,'a layout is never offered as an assembly');
    assert.equal(r.installation,undefined);
  }
  for(const r of [waiting.current,waiting.versions[0].result]){
    assert.equal(r.installation.source,printable);
    assert.equal(r.installation.inputSha256,kind==='3mf'?sourceHash:undefined);
    assert.equal(r.installation.prior.length,2);
    assert.equal(r.seats,undefined);
    assert.equal(pictureSpecs({...waiting,current:r}).together,undefined);
  }
  assert.equal(publicObject(waiting).current.installation,undefined);
  for(let attempt=0;attempt<2;attempt++){
    await service.locate(id);
    await service.settled(id);
    await service.togetherReady();
    assert.equal(inputs.length,attempt+1);
    const i=inputs[attempt];
    assert.deepEqual(i.installation.parts,parts);
    assert.equal(i.locate,true);
    assert.deepEqual(i.scan,[join(dir,'current/model.stl'),join(dir,'scan/scan.usdz')]);
    assert.deepEqual(i.photos,[]);
    if(!attempt){
      assert.equal(builds.length,0);
      const attempted=await store.get(id);
      assert.equal(attempted.current.assembly,undefined);
      assert.equal(attempted.current.installation.poses,undefined);
      assert.equal(attempted.versions[0].result.placement,undefined);
    }
  }
  assert.deepEqual(builds,[transforms]);
  const after=await store.get(id);
  await verify(store,after,offset,width);
  for(const r of [after.current,after.versions[0].result]){
    assert.deepEqual(r.installation.poses,transforms);
    assert.equal(r.placement.frame,'use');
    assert.equal(r.placement.meshSha256,r.assembly.sha256);
    assert.equal(r.placement.modelSha256,printable);
    assert.equal(r.seats,undefined);
    assert.equal(await hash(join(dir,r.model)),printable);
  }
  await service.close();
  // Remove both verified copies to force the original component path.
  for(const prefix of ['current',where])await rm(join(dir,prefix,'use.stl'));
  const again=restart(t,seed.root,opts);
  await again.service.resume();await again.service.togetherReady();
  assert.equal(inputs.length,2,'rebuild uses recorded transforms, no inference');
  assert.equal(builds.length,2);
  await verify(again.store,await again.store.get(id),offset,width);
  await again.service.close();
  if(kind==='3mf')return; // The following re-export is a single STL.
  const script=join(source,'same.py'),parameters=join(source,'parameters.json'),result=join(source,'same.result.json');
  await writeFile(script,'# source without use()');
  await writeFile(parameters,'{}');
  await writeFile(result,JSON.stringify({role:'design',status:'completed',ready:true,purpose:{ready:true},
    stl:model,stl_sha256:sourceHash,solid_count:2}));
  await seed.update(id,o=>({...o,captureCompletion:undefined,capture:[],photos:[]}));
  const question=restart(t,seed.root,{...opts,stlInfo:async()=>[130,32,2],runTouchup:async()=>({status:'unchanged',model,design:{script,parameters,result},
    renders:[],checkpoints:[],stats:{seconds:1,toolCalls:1},passDir:source})});
  await question.service.correct(id,'Explain the joints in this existing model.');
  await question.service.settled(id);await question.service.togetherReady();
  const resaved=await question.store.get(id);
  assert.equal(resaved.state,'ready',resaved.failure);
  assert.deepEqual(resaved.current.installation?.poses,transforms);
  assert.deepEqual(resaved.current.assembly?.seats,after.current.assembly.seats);
  assert.deepEqual(resaved.versions.map(v=>v.id),after.versions.map(v=>v.id));
  await verify(question.store,resaved,offset,width);
});

test('an unchanged answer keeps the recovered materials, frame, and the associated scan',async t=>{
  const store=await startRoot();
  const settings={name:'hinge cradle',width:14,offset:32};
  const {id,service}=await make(t,store,settings,{run:(r,n)=>n===1?r:{...r,status:'unchanged',assembly:undefined,seats:undefined}});
  const groups=[{triangles:12,filament:1},{triangles:12,filament:2}];
  const subjects=[{name:'specimen',bounds_mm:[[35,2,2],[49,10,12]]}];
  const before=await store.update(id,o=>({...o,current:{...o.current,
    assembly:{...o.current.assembly,groups,subjects,capture:{sha256:o.current.assembly.scanSha256,support:null}}}}));
  await service.correct(id,'Describe the existing two materials.');
  await service.settled(id);await service.togetherReady();
  const updated=await store.get(id);
  assert.equal(updated.state,'ready',updated.failure);
  const a=updated.current.assembly;
  assert.deepEqual(a.groups,groups);
  assert.deepEqual(a.subjects,subjects);
  for(const key of ['frame','capture','scanSha256','sha256','modelSha256'])assert.deepEqual(a[key],before.current.assembly[key],key);
  assert.equal(a.sceneSha256,await hash(join(store.dir(id),a.scene)));
});

test('opening another project preempts remaining history and queued background projects', async t=>{
  const store=await startRoot();
  const [first,next,last]=await Promise.all([0,1,2].map(i=>oldProject(store,{kind:'3mf',offset:i*16})));
  const order=[];
  let begin,release;
  const started=new Promise(resolve=>{begin=resolve;});
  const waiting=new Promise(resolve=>{release=resolve;});
  const views=new TogetherViews({store,gate:(_,work)=>work(),changed:()=>{},
    bounds:async()=>({min:[0,0,0],max:[first.width,8,10]}),
    reader:o=>async()=>{
      const {id}=o;
      order.push(id);
      if(order.length===1){begin();await waiting;}
      const bytes=await readFile(join(joinSource(store.root,id),'use.stl'));
      return {bytes,sha256:sha(bytes),groups:[],subjects:[]};
    }});
  t.after(()=>views.close());
  for(const row of [first,next,last])views.ensure(row.o);
  await started;
  await views.inspect(last.o,true);
  release();
  await views.idle();
  assert.equal(order[0],first.id);
  assert.equal(order[1],last.id);
  for(const row of [first,next,last])await verify(store,await store.get(row.id),row.offset,row.width);
});

test('placement review leaves a good scene in place on failure. A whole replacement occupies its reference position only once',async t=>{
  const seed=await startRoot();
  const {id,dir,where,modelHash}=await oldProject(seed,{width:11,offset:12});
  let response;
  const {store,service}=restart(t,seed.root,{
    scanBounds:async()=>({min:[0,0,0],max:[11,8,10]}),
    runTouchup:async input=>({status:'done',seats:response,summary:'Placement checked.',renders:[],checkpoints:[],
      stats:{seconds:1,toolCalls:1},passDir:dir})});
  await service.resume();await service.togetherReady();
  const before=await store.get(id);
  const digest=before.current.assembly.sceneSha256;
  await assert.rejects(service.locate(id),/already knows/);
  async function recheck(seats,version){
    response=seats;
    await service.locate(id,version,true);
    await service.settled(id);await service.togetherReady();
    return store.get(id);
  }
  const failed=await recheck([seat(18000)]);
  assert.equal(failed.passes.at(-1).status,'failed');
  assert.equal(failed.current.assembly.sceneSha256,digest);
  assert.equal(failed.versions[0].result.assembly.sceneSha256,digest);
  const after=await recheck([{...seat(15),replacesScan:true}]);
  for(const r of [after.current,after.versions[0].result]){
    assert.equal(await hash(join(dir,r.model)),modelHash);
    const view=await contents(join(dir,r.assembly.scene));
    assert.ok(view['/Together/Part0']);
    assert.ok(!Object.keys(view).some(key=>key.startsWith('/Together/Scan')));
    assert.notEqual(r.assembly.sceneSha256,digest);
    const fallback={...r,assembly:{...r.assembly,scene:undefined}};
    const spec=pictureSpecs({...after,current:fallback}).together;
    assert.equal(spec.model,r.assembly.mesh,'a replacement uses its installed pose without a packed scene');
    assert.equal(spec.object,undefined);
  }
  const archived=await recheck([seat(16)],after.versions[0].id);
  assert.deepEqual(archived.current.assembly.seats,[seat(16)],'requesting the on-page design by its own ID also refreshes the page');
  assert.equal(archived.current.assembly.sceneSha256,archived.versions[0].result.assembly.sceneSha256);
  assert.deepEqual(archived.versions[0].result.assembly.seats,[seat(16)]);
  assert.ok((await contents(join(dir,where,'together.usdz')))['/Together/Scan0Surface0']);
  assert.equal(await hash(join(dir,'scan/scan.usdz')),before.current.assembly.scanSha256);
});

test('an updated engine can supply a measured support later, even after packing the original uncut scan',async t=>{
  const store=await startRoot(),{id}=await oldProject(store);
  let time=0,available=false;
  const support={normal:[0,0,1],above_mm:-2,boundary:Array.from({length:16},(_,i)=>[Math.cos(i*Math.PI/8),Math.sin(i*Math.PI/8),50])};
  const views=new TogetherViews({store,gate:(_,work)=>work(),now:()=>time,reader:()=>undefined,changed:()=>{},
    scanReader:()=>async()=>available?support:undefined});
  t.after(()=>views.close());
  await views.inspect(await store.get(id),true);
  await views.idle();
  const early=await store.get(id);
  assert.equal(early.current.assembly.capture,undefined);
  assert.ok(early.current.assembly.scene);
  available=true;
  time+=3000;
  await views.inspect(early,true);await views.idle();
  const after=await store.get(id);
  assert.deepEqual(after.current.assembly.capture.support,support);
  assert.notEqual(after.current.assembly.recipe,early.current.assembly.recipe);
});

test('a verified single-solid archive with no saved seat leaves Preparing Together and offers placement, including its history',async t=>{
  const seed=await startRoot();
  const {id,dir,doc,where,modelHash}=await oldProject(seed,{width:13,offset:9,kind:'stl',places:false});
  for(const prefix of ['current',where]){
    await writeFile(join(dir,prefix,'design/touched.result.json'),JSON.stringify({...doc,solid_count:1}));
  }
  let calls=0;
  const {service,store}=restart(t,seed.root,{print:{services:{runner:{componentDisplay:async()=>{calls++;}}}}});
  await service.resume();
  await service.togetherReady();
  const ready=await store.get(id);
  for(const result of [ready.current,ready.versions[0].result]){
    assert.equal(result.assembly?.layoutChecked,true,'the trusted receipt must resolve the pending check');
    assert.equal(result.assembly?.modelSha256,modelHash);
    assert.equal(result.assembly?.frame,'model');
    assert.equal(result.assembly?.scene,undefined);
    assert.equal(result.assembly?.seats,undefined);
    assert.equal(await hash(join(dir,result.model)),modelHash);
  }
  assert.equal(calls,0);
  assert.equal((await service.get(id)).current.togetherNotice,undefined);
});

test('a correction interrupting library recovery can fail without stranding a design until restart', async t=>{
  const seed=await startRoot();
  const {id,source,offset,width}=await oldProject(seed,{kind:'3mf',width:11,offset:34});
  let read,release,run,fail;
  const reading=new Promise(resolve=>{read=resolve;});
  const resume=new Promise(resolve=>{release=resolve;});
  const running=new Promise(resolve=>{run=resolve;});
  const stop=new Promise(resolve=>{fail=resolve;});
  let calls=0;
  const {service,store}=restart(t,seed.root,{print:{services:{runner:{assemblyDisplay:async()=>{
    const bytes=await readFile(join(source,'use.stl'));
    if(!calls++){read();await resume;}
    return {bytes,sha256:sha(bytes),groups:[],subjects:[]};
  }}}},runTouchup:async()=>{run();await stop;throw new Error('a design correction failed');}});
  await service.resume();
  await reading;
  await service.correct(id,'Try moving the shelf');
  await running;
  release();
  await service.togetherReady();
  fail();
  await service.settled(id);
  await service.get(id);await service.togetherReady();
  assert.ok(calls>=2,'the interrupted reader must be rescheduled without a restart');
  await verify(store,await store.get(id),offset,width);
});

for(const status of ['done','unchanged']) test('resaving the same single-solid design as '+status+' cannot lose a recovered model-frame seat or seal an extra revision',async t=>{
  const store=await startRoot();
  const settings={name:'saved frame '+status,width:14,offset:32};
  const {id,service}=await make(t,store,settings,{run:async(r,n)=>{
    const out=r.passDir,model=r.assembly.mesh;
    const script=join(out,'part.py'),parameters=join(out,'parameters.json'),result=join(out,'part.result.json');
    await writeFile(script,'# saved design source');
    await writeFile(parameters,'{}');
    await writeFile(result,JSON.stringify({role:'design',status:'completed',ready:true,purpose:{ready:true},
        stl:model,stl_sha256:await hash(model),solid_count:1}));
    return {...r,design:{script,parameters,result},model,parts:undefined,assembly:undefined,
      seats:n===1 || status==='done'?r.seats:undefined,status:n===1?'done':status};
  }});
  const before=await store.get(id);
  assert.equal(before.current.assembly?.frame,'model');
  assert.equal(before.current.assembly.seats.length,1);
  await service.correct(id,'Return the exact same design with its existing source');
  await service.settled(id);await service.togetherReady();
  const after=await store.get(id);
  assert.equal(after.state,'ready',after.failure);
  assert.equal(after.passes.at(-1).status,status);
  assert.deepEqual(after.current.assembly?.seats,before.current.assembly.seats);
  assert.deepEqual(after.versions.map(v=>v.id),before.versions.map(v=>v.id));
  assert.equal(after.current.assembly?.sceneSha256,before.current.assembly.sceneSha256);
});

test('lost installed mesh is restored only from the revision with its exact print and pose hashes',async t=>{
  const seed=await startRoot();
  const {id,dir,source,offset,width}=await oldProject(seed,{width:12,offset:18,kind:'3mf'});
  const first=restart(t,seed.root);
  await first.service.resume();await first.service.togetherReady();
  const before=await first.store.get(id),a=before.current.assembly;
  assert.equal(a.sha256,before.versions[0].result.assembly.sha256);
  await first.service.close();
  await rm(join(dir,a.mesh));
  const different=await readFile(join(source,'use.stl'));
  different[0]^=1; // same shape, regenerated STL header
  let rebuilds=0;
  const again=restart(t,seed.root,{print:{services:{runner:{assemblyDisplay:async()=>{
    rebuilds++;return {bytes:different,sha256:sha(different),groups:[],subjects:[]};
  }}}}});
  await again.service.resume();await again.service.togetherReady();
  const o=await again.store.get(id);
  assert.equal(rebuilds,0);
  assert.equal(await hash(join(dir,a.mesh)),a.sha256);
  assert.equal(o.current.assembly.sceneSha256,a.sceneSha256);
  await verify(again.store,o,offset,width);
});

test('a legacy engine preserves existing placements and revisits their layout after an update',async t=>{
  const seed=await startRoot();
  const {id,source,width,offset}=await oldProject(seed,{width:12,offset:-25,kind:'stl'});
  let probes=0,reads=0,conversions=0;
  const session={generation:0};
  const runner={
    session,
    async previewCapabilities(){
      probes++;
      const supported=session.generation>0;
      return {support:supported,components:supported,assembly:supported};
    },
    async captureSupport(){conversions++;return null;},
    async componentDisplay(){
      reads++;return {source:await hash(join(source,'use.stl')),parts:[{index:0,faces:12,bounds_mm:[[0,0,0],[1,1,1]]}]};
    }
  };
  const {store,service}=restart(t,seed.root,{print:{services:{runner}}});
  await service.resume();await service.togetherReady();
  for(let i=0;i<8;i++){
    const shown=await service.get(id);
    assert.equal(shown.current.togetherNotice,undefined);
    assert.deepEqual(publicObject(shown).current.assembly.seats,[seat(offset+3)]);
    assert.ok(shown.current.assembly.scene);
    assert.equal(shown.current.placement.pendingLayout,true);
    await service.togetherReady();
  }
  assert.equal(probes,1);
  assert.equal(reads,0);assert.equal(conversions,0);
  session.generation++;
  await service.get(id);await service.togetherReady();
  await verify(store,await store.get(id),offset,width);
  assert.equal(probes,2);assert.equal(conversions,1);assert.equal(reads,2);
  assert.equal((await service.get(id)).current.togetherNotice,undefined);
});

async function modelWithArchive(store) {
  const start=await oldProject(store,{width:13,offset:27});
  const {dir,doc,where,source}=start;
  const installed=doc.stl.replace(/\.stl$/,'.use.stl');
  await copyFile(join(source,'built.stl'),installed);
  const receipt={...doc,solid_count:1,use_stl_sha256:await hash(installed)};
  assert.notEqual(receipt.stl_sha256,receipt.use_stl_sha256);
  for(const prefix of ['current',where])
    await writeFile(join(dir,prefix,'design/touched.result.json'),JSON.stringify(receipt));
  return start;
}

test('model-frame repair restores the approved STL before considering a different archived assembly',async t=>{
  const seed=await startRoot();
  const {id,dir,where,offset,width,modelHash}=await modelWithArchive(seed);
  const first=restart(t,seed.root);
  await first.service.resume();await first.service.togetherReady();
  const expected=await first.store.get(id);
  assert.equal(expected.current.assembly.frame,'model');
  await verify(first.store,expected,offset,width);
  await first.service.close();
  for(const prefix of ['current',where])await rm(join(dir,prefix,'use.stl'));
  const again=restart(t,seed.root);
  await again.service.resume();await again.service.togetherReady();
  const o=await again.store.get(id);
  for(const row of [o.current,o.versions[0].result]){
    assert.equal(row.assembly?.sha256,modelHash);
    assert.equal(row.assembly?.frame,'model');
    assert.deepEqual(row.assembly?.seats,expected.current.assembly.seats);
  }
  await verify(again.store,o,offset,width);
});

test('a failed capabilities probe cannot block receipt-based recovery, including a cached scene with an older unresolved revision',async t=>{
  const seed=await startRoot();
  const {id,dir,width,offset}=await modelWithArchive(seed);
  let attempts=0,reads=0;
  const offline={print:{services:{runner:{
    async previewCapabilities(){attempts++;throw new Error('offline');},
    async assemblyDisplay(){reads++;},
    async componentDisplay(){reads++;},
    async captureSupport(){reads++;},
  }}}};
  const initial=restart(t,seed.root,offline);
  await initial.service.resume();await initial.service.togetherReady();
  const good=await initial.store.get(id);
  assert.ok(good.current.assembly?.scene);
  await verify(initial.store,good,offset,width);
  await initial.service.close();
  await rm(join(dir,good.current.assembly.scene));
  await seed.update(id,o=>({...o,versions:o.versions.map(v=>({...v,result:{
    ...v.result,seats:v.result.assembly.seats,assembly:undefined,placement:undefined}}))}));
  const again=restart(t,seed.root,offline);
  await again.service.resume();await again.service.togetherReady();
  const shown=await again.service.get(id);
  assert.ok(shown.current.assembly?.seats?.length);
  await verify(again.store,await again.store.get(id),offset,width);
  assert.equal(attempts,2);
  assert.equal(reads,0);
});

test('unchanged question between current recovery and an independent sealed CAD run cannot manufacture an edit',async t=>{
  const seed=await startRoot();
  const {id,dir,version,where,doc,source,width,offset}=await oldProject(seed,{kind:'3mf',offset:36,width:19});
  // Same plate in the old record, an independent archived run for each result.
  const prior=join(dir,'passes/pass',randomUUID(),'cad','cad-'+randomUUID());
  await mkdir(prior,{recursive:true});
  await copyFile(doc.stl,join(prior,'saved.stl'));
  await copyFile(doc.three_mf,join(prior,'saved.3mf'));
  await writeFile(join(prior,'saved.use.step'),'older version');
  await writeFile(join(dir,where,'design/touched.result.json'),JSON.stringify({
    ...doc,stl:join(prior,'saved.stl'),three_mf:join(prior,'saved.3mf')}));
  let paused,resume;
  const reading=new Promise(ok=>{paused=ok;}),wait=new Promise(ok=>{resume=ok;});
  const {store,service}=restart(t,seed.root,{stlInfo:async()=>[130,32,2],print:{services:{runner:{
    assemblyDisplay:async input=>{
      if(input.stepPath===join(prior,'saved.use.step')){paused();await wait;}
      const bytes=await readFile(join(source,'use.stl'));
      return {bytes,sha256:sha(bytes),groups:[],subjects:[]};
    }
  }}},scanBounds:async()=>({min:[0,0,0],max:[width,8,10]}),
    runTouchup:async()=>({status:'unchanged',model:join(source,'built.stl'),parts:join(source,'plate.3mf'),
      renders:[],checkpoints:[],stats:{seconds:1,toolCalls:1},passDir:source})});
  await service.resume();
  try{
    assert.equal(await Promise.race([reading.then(()=>true),service.togetherReady().then(()=>false)]),true);
    const mid=await store.get(id);
    assert.ok(mid.current.assembly?.scene);
    assert.equal(mid.versions[0].result.assembly,undefined);
    await service.correct(id,'What is the overall width?');
    await service.settled(id);
  }finally{resume();}
  await service.togetherReady();
  const o=await store.get(id);
  assert.equal(o.state,'ready',o.failure);
  assert.equal(o.passes.at(-1).status,'unchanged');
  assert.deepEqual(o.versions.map(v=>v.id),[version]);
  await verify(store,o,offset,width);
});

test('existing unplaced records are revisited after the component reader learns enclosed voids',async t=>{
  const seed=await startRoot();
  const {id,modelHash,width,offset}=await oldProject(seed,{offset:-32,width:12});
  const parts=[0,1].map(index=>({index,faces:12,bounds_mm:[[0,0,0],[20,15,8]]}));
  const obsolete=r=>({...r,design:undefined,seats:undefined,installation:{source:modelHash,parts,prior:r.seats}});
  await seed.update(id,o=>({...o,current:obsolete(o.current),versions:o.versions.map(v=>({...v,result:obsolete(v.result)}))}));
  let calls=0;
  const {store,service}=restart(t,seed.root,{print:{services:{runner:{componentDisplay:async()=>{
    calls++;
    return {source:modelHash,parts:[{...parts[0],faces:24}]};
  }}}}});
  await service.resume();await service.togetherReady();
  const recovered=await store.get(id);
  assert.ok(calls>0);
  assert.equal(recovered.current.installation,undefined);
  assert.equal(recovered.versions[0].result.installation,undefined);
  await verify(store,recovered,offset,width);
  const n=calls;
  await service.get(id);await service.togetherReady();
  assert.equal(calls,n);
});

test('scale calibration follows measured scan landmarks, never the pocket or a proposed size',()=>{
  const q={label:'shaft width',scanMm:32,measuredMm:30};
  const one={...seat(16),sizeReference:q,rotationDeg:[0,0,90]};
  const rows=parseSeats([one,{...one,translationMm:[32,2,2]}]);
  assert.equal(rows.length,2);
  const m=seatMatrix(rows[0]);
  assert.ok(Math.abs(m[1]+30/32)<1e-10);
  assert.ok(Math.abs(m[4]-30/32)<1e-10);
  assert.deepEqual(transformPoint(m,[0,0,0]),[16,2,2]);
  assert.equal(parseSeats([one,seat(22)]),undefined);
  for(const bad of [null,32,{...q,scanMm:0},{...q,measuredMm:NaN},{...q,label:' '},{...q,measuredMm:70}]){
    assert.equal(parseSeats([{...one,sizeReference:bad}]),undefined);
  }
  const input={label:'Shaft width',mm:30,certainty:'measured',from:'scan',asked:32};
  for(const bad of [{...input,asked:31},{...input,certainty:'accepted'},{...input,mm:33},{...input,label:'rim'}])
    assert.match(referenceProblem({checkedSizes:[bad]},rows),/recorded measurement/);
  assert.equal(referenceProblem({checkedSizes:[input]},rows),undefined);
  assert.equal(referenceProblem({fit:{sizeSource:'measured',measured:[{label:q.label,mm:30}]}},rows),undefined);
});

test('the same calibrated capture survives a save, revision and loss of cached scenes across dissimilar projects',async t=>{
  const seed=await startRoot();
  const projects=[];
  for(const [name,offset,width,measuredMm] of [['bit rail',-57,20,19],['stand',11,16,18]]){
    const label='span of '+name;
    const sizeReference={label,scanMm:width,measuredMm};
    const {id,service}=await make(t,seed,{name,offset,width},{
      checkedSizes:[{label,mm:measuredMm,from:'scan',asked:width,certainty:'measured'}],
      run:r=>({...r,seats:r.seats.map(s=>({...s,sizeReference}))})});
    const before=await seed.get(id);
    const orig=before.versions[0].modelSha256;
    const verifyScene=async (store,o)=>{
      for(const r of [o.current,o.versions[0].result]){
        assert.deepEqual(r.assembly.seats[0].sizeReference,sizeReference);
        const view=await contents(join(store.dir(id),r.assembly.scene));
        assert.deepEqual(view['/Together/Part0'],[[offset,0,0],[offset+width+6,12,12]]);
        const k=measuredMm/width;
        assert.deepEqual(view['/Together/Scan0Surface0'],[[offset+3,2,2],[offset+3+measuredMm,2+8*k,2+10*k]]);
      }
      assert.equal(o.versions[0].modelSha256,orig);
    };
    await verifyScene(seed,before);
    service.close();
    // A later physical check belongs to a new design. Old scenes must
    // regenerate using the evidence actually used by the original check.
    await seed.update(id,o=>({...o,checkedSizes:[{label,mm:width,certainty:'measured'}]}));
    for(const r of [before.current,before.versions[0].result])await rm(join(seed.dir(id),r.assembly.scene));
    projects.push({id,verifyScene});
  }
  const reopened=restart(t,seed.root);
  await reopened.service.resume();await reopened.service.togetherReady();
  for(const {id,verifyScene} of projects)await verifyScene(reopened.store,await reopened.store.get(id));
});

test('a proposed measurement may never silently rescale a project',async t=>{
  const store=await startRoot();
  const {id}=await make(t,store,{name:'ring',offset:21,width:15},{
    checkedSizes:[{label:'outer dia',mm:14,from:'estimate',asked:14,certainty:'accepted'}],
    run:r=>({...r,seats:[{...r.seats[0],sizeReference:{label:'outer dia',scanMm:15,measuredMm:14}}]})});
  const o=await store.get(id);
  assert.equal(o.state,'ready');
  assert.equal(o.current.assembly.seats,undefined);
  assert.equal(o.current.assembly.scene,undefined);
});

test('a freshly posed two-body frame bypasses component inference and survives a lost installed export',async t=>{
  const seed=await startRoot();
  const width=17,offset=-94;
  let reads=0;
  const runner={componentDisplay:async()=>{reads++;throw new Error('an explicit frame must win');}};
  const {id,service,source}=await make(t,seed,{name:'brackets',offset,width},{
    run:({assembly,parts,...r})=>({...r,model:assembly.mesh})});
  const current=(await seed.get(id)).current;
  const placed=current.placement;
  assert.equal(placed.frame,'model');
  assert.equal(placed.meshSha256,await hash(join(source,'use.stl')));
  assert.equal(placed.modelSha256,placed.meshSha256);
  assert.equal(placed.scanSha256,await hash(join(source,'scan.usdz')));
  assert.equal(placed.pendingLayout,undefined);
  service.close();
  await rm(join(seed.dir(id),current.assembly.mesh));
  const opened=restart(t,seed.root,{print:{services:{runner}}});
  await opened.service.resume();await opened.service.togetherReady();
  const saved=await opened.store.get(id);
  assert.equal(reads,0);
  assert.deepEqual(saved.current.placement,placed);
  assert.equal(saved.current.installation,undefined);
  await verify(opened.store,saved,offset,width);
});

test('an unavailable layout reader keeps a usable STL view, including legacy readers after Recheck',async t=>{
  for(const over of [true,false]){
    const seed=await startRoot();
    const {id,offset,modelHash}=await oldProject(seed);
    const runner={componentDisplay:async()=>{
      if(over)return {source:modelHash,parts:[],exceedsLimit:true};
      throw new Error('engine failed to start');
    }};
    const changed=[seat(offset+2)];
    const {store,service}=restart(t,seed.root,{print:{services:{runner}},
      runTouchup:async()=>({status:'done',seats:changed,renders:[],checkpoints:[],stats:{seconds:1,toolCalls:1}})});
    await service.resume();await service.togetherReady();
    const old=publicObject(await service.get(id)).current;
    assert.equal(old.togetherNotice,undefined);
    assert.deepEqual(old.assembly.seats,[seat(offset+3)]);
    await service.locate(id,undefined,true);await service.settled(id);await service.togetherReady();
    const fresh=await store.get(id);
    for(const r of [fresh.current,fresh.versions[0].result]){
      assert.deepEqual(r.assembly.seats,changed);
      assert.deepEqual(r.seats,changed);
      assert.equal(r.placement.pendingLayout,undefined);
      assert.equal(await hash(join(store.dir(id),r.model)),modelHash);
    }
  }
});

test('a previous failed Locate cannot erase an independent installed view',async t=>{
  const seed=await startRoot();
  const {id,offset,width}=await oldProject(seed,{kind:'3mf',width:15,offset:57});
  await seed.update(id,o=>({...o,passes:[...o.passes,{trigger:'locate',startedAtMs:3,endedAtMs:4,status:'failed'}]}));
  const {store,service}=restart(t,seed.root);
  await service.resume();await service.togetherReady();
  await verify(store,await store.get(id),offset,width);
});

test('overlap in two different coordinate frames does not register a legacy placement',async t=>{
  const seed=await startRoot();
  const {id,doc,source,where,dir,modelHash,offset}=await oldProject(seed,{kind:'3mf'});
  const mesh=await readFile(join(source,'use.stl'));
  // A verified, centered export and an equally plausible offset use frame.
  await writeFile(doc.stl,mesh);
  const updated={...doc,stl_sha256:sha(mesh)};
  for(const prefix of ['current',where]){
    await writeFile(join(dir,prefix,'model.stl'),mesh);
    await writeFile(join(dir,prefix,'design/touched.result.json'),JSON.stringify(updated));
  }
  const bytes=Buffer.from(mesh);
  for(let i=0;i<bytes.readUInt32LE(80);i++)for(let j=0;j<3;j++){
    const p=84+50*i+12+12*j;
    bytes.writeFloatLE(bytes.readFloatLE(p)+6,p);
  }
  const reader=async()=>({bytes,sha256:sha(bytes),groups:[],subjects:[]});
  const seats=[seat(offset+9)];
  const {store,service}=restart(t,seed.root,{print:{services:{runner:{assemblyDisplay:reader}}},
    runTouchup:async()=>({status:'done',seats,renders:[],checkpoints:[],stats:{seconds:1,toolCalls:1}})});
  await service.resume();await service.togetherReady();
  const old=await store.get(id);
  for(const r of [old.current,old.versions[0].result]){
    assert.deepEqual(r.assembly.previousSeats,[seat(offset+3)]);
    assert.equal(r.assembly.scene,undefined);
    assert.equal(r.assembly.seats,undefined);
  }
  assert.equal(publicObject(old).current.assembly.previousSeats,undefined);
  await service.locate(id);await service.settled(id);await service.togetherReady();
  const fixed=(await store.get(id)).current;
  assert.deepEqual(fixed.assembly.seats,seats);
  assert.equal(fixed.assembly.previousSeats,undefined);
  assert.equal(await hash(join(dir,fixed.model)),modelHash);
  assert.ok(fixed.assembly.scene);
});

test('Recheck receives the registered measurement and keeps the current view if the worker omits it',async t=>{
  const seed=await startRoot();
  const sizeReference={label:'neck',measuredMm:18,scanMm:20};
  const {id,service,reports}=await make(t,seed,{name:'bottle bracket',width:20,offset:80},{
    checkedSizes:[{label:'neck',mm:18,certainty:'measured'}],
    run:(r,n)=>n===1?{...r,seats:[{...r.seats[0],sizeReference}]}:
      {status:'done',seats:[seat(82)],renders:[],checkpoints:[],stats:r.stats}});
  const initial=(await seed.get(id)).current.assembly;
  await service.locate(id,undefined,true);await service.settled(id);await service.togetherReady();
  assert.deepEqual(reports.at(-1).seats[0].sizeReference,sizeReference);
  const after=await seed.get(id);
  assert.deepEqual(after.current.assembly,initial);
  assert.equal(after.passes.at(-1).status,'failed');
  assert.equal(after.current.seats,undefined);
});

test('a project with no saved page ID changes both copies of its selected revision, never a sibling',async t=>{
  for(const onPage of [true,false]){
    const seed=await startRoot();
    const {id,version,dir}=await oldProject(seed,{width:12,offset:20});
    const older=randomUUID(),source=joinSource(seed.root,'prior-'+older);
    await generate('create',source,12,71);
    const prefix='versions/'+older;
    await mkdir(join(dir,prefix),{recursive:true});
    await copyFile(join(source,'use.stl'),join(dir,prefix,'model.stl'));
    const h=await hash(join(dir,prefix,'model.stl'));
    await seed.update(id,o=>({...o,versions:[{id:older,result:{model:prefix+'/model.stl',renders:[],seats:[seat(74)]},
      sealedAtMs:1,modelSha256:h},...o.versions]}));
    const {store,service}=restart(t,seed.root,{print:{services:{runner:{}}},
      runTouchup:async()=>({status:'done',seats:[seat(21)],renders:[],checkpoints:[],stats:{seconds:1,toolCalls:1}})});
    await service.resume();await service.togetherReady();
    const before=await store.get(id);
    assert.equal(before.pageDesign,undefined);
    assert.equal(publicObject(await service.get(id)).current.designId,version);
    await service.locate(id,onPage?undefined:version,true);
    await service.settled(id);await service.togetherReady();
    const o=await store.get(id);
    assert.equal(o.passes.at(-1).status,'done');
    assert.equal(o.versions[0].result.assembly.sceneSha256,before.versions[0].result.assembly.sceneSha256);
    assert.deepEqual(o.versions[0].result.assembly.seats,[seat(74)]);
    for(const r of [o.current,o.versions[1].result]){
      assert.deepEqual(r.assembly.seats,[seat(21)]);
      assert.deepEqual((await contents(join(dir,r.assembly.scene)))['/Together/Scan0Surface0'][0],[21,2,2]);
    }
    await service.close();
  }
});

test('an unreadable optional support runs once per engine session, and a later session can measure it',async t=>{
  const store=await startRoot(),{id}=await oldProject(store);
  let time=0,reads=0;
  const provider={session:{generation:1},previewCapabilities:async()=>({support:true,components:true,assembly:true})};
  const v=new TogetherViews({store,gate:(_,f)=>f(),provider:()=>provider,now:()=>time,reader:()=>undefined,
    changed:()=>{},scanReader:()=>async()=>{reads++;return provider.session.generation===1?undefined:null;}});
  t.after(()=>v.close());
  const inspect=async()=>{await v.inspect(await store.get(id),true);await v.idle();time+=301000;};
  for(let k=0;k<10;k++)await inspect();
  assert.equal(reads,1);
  assert.ok((await store.get(id)).current.assembly.scene);
  provider.session.generation++;
  await inspect();await inspect();
  assert.equal(reads,2);
  assert.equal((await store.get(id)).current.assembly.capture.support,null);
});

test('a missing installed export and missing merged file settle without endless retries or stale seats',async t=>{
  const store=await startRoot(),{id,dir,where,doc}=await oldProject(store,{kind:'3mf'});
  await rm(doc.three_mf.replace(/\.3mf$/,'.use.step'));
  await rm(join(dir,'current/model.stl'));
  // The other file exists but does not match the saved receipt.
  await writeFile(join(dir,where,'model.stl'),'different');
  let time=0,changes=0;
  const provider={session:{generation:1},previewCapabilities:async()=>({support:true,components:true,assembly:true})};
  const v=new TogetherViews({store,gate:(_,f)=>f(),provider:()=>provider,now:()=>time,reader:()=>async()=>assert.fail(),
    changed:()=>{changes++;},layoutReader:()=>async()=>assert.fail(),scanReader:()=>async()=>null});
  t.after(()=>v.close());
  for(let i=0;i<10;i++){
    const o=await store.get(id);
    await v.inspect(o,true);await v.idle();time+=301000;
    const pub=publicObject(v.presenting(o));
    for(const r of [pub.current,pub.versions[0].result]){
      assert.match(r.togetherNotice,/new design/);
      assert.equal(r.placementLayout,undefined);
      assert.equal(r.seats,undefined);
    }
  }
  assert.equal(changes,1);
});

for(const via of ['design','locate'])test('even without a packed scene a '+via+' calibration never reaches an unscaled reader',async t=>{
  const store=await startRoot(),reference={label:'pin',scanMm:20,measuredMm:18};
  const original=process.env.SCAN_TO_MAKE_CONVERT_PYTHON;
  t.after(()=>{process.env.SCAN_TO_MAKE_CONVERT_PYTHON=original;});
  const {id,service}=await make(t,store,{name:randomUUID(),width:20,offset:80},{
    checkedSizes:[{label:'pin',mm:18,certainty:'measured'}],
    run:({assembly,parts,...r},n)=>{
      process.env.SCAN_TO_MAKE_CONVERT_PYTHON=join(store.root,'no-converter-for-this-test');
      const seats=[{...seat(83),sizeReference:reference}];
      return n===1?{...r,model:assembly.mesh,seats:via==='design'?seats:undefined}:
        {status:'done',seats,renders:[],checkpoints:[],stats:r.stats};
    }});
  if(via==='locate'){
    await service.locate(id);
    await service.settled(id);await service.togetherReady();
  }
  const o=publicObject(await store.get(id));
  for(const r of [o.current,o.versions[0].result]){
    assert.equal(r.seats,undefined);
    assert.equal(r.assembly.scene,undefined);
    assert.deepEqual(r.assembly.seats[0].sizeReference,reference);
    assert.equal(r.assembly.sha256,await hash(join(store.dir(id),r.assembly.mesh)));
  }
});


// A project-specific fix cannot depend on any of these IDs, names, units,
// axes or media. Compare every unique vertex, not just the outer dimensions.
// The expected coordinates below use hand-derived quarter turns, independent
// of seatMatrix, scanner conversion, gallery transforms and the mesh writer.
test('unrelated scan frames preserve every contact vertex through a pass, duplication and cold recovery',async t=>{
  const store=await startRoot();
  const saved=[];
  for(const [width,mm,up,origin,angles,perm,rotate] of [
    [24,21,'Y',[0,0,0],[90,90,0],[2,-3,-1],([x,y,z])=>[y,-z,-x]],
    [16,19,'Z',[-231,34,76],[-90,0,90],[-3,1,-2],([x,y,z])=>[-z,x,-y]],
    [12,12,'Y',[151,-62,-11],[0,180,-90],[2,1,-3],([x,y,z])=>[y,x,-z]],
    [30,27,'Z',[19,3,-3],[0,0,0],[1,2,3],p=>p],
  ]){
    const name=randomUUID(),label='Across '+randomUUID();
    const view={mm,up,origin,perm,reverse:origin[0]<0};
    const sizeReference={label,scanMm:width,measuredMm:mm};
    const {service,id,source}=await make(t,store,{name,offset:0,width},{
      view,checkedSizes:[{label,mm,from:'scan',asked:width,certainty:'measured'}],
      run:r=>({...r,seats:[{rotationDeg:angles,translationMm:origin,...(mm===width?{}:{sizeReference})}]})});
    const world=p=>rotate(p).map((x,i)=>Number((x+origin[i]).toFixed(3))||0);
    const v=8*mm/width;
    const points=[0,v].flatMap(y=>[[0,y,0],[mm,y,0],[2*mm/width,y,10*mm/width]]).map(world);
    const rail=[-2,v+2].flatMap(y=>[[-2,y,-2],[mm+2,y,-2],[-2,y,0],[mm+2,y,0],[0,y,0],[-2,y,6],[0,y,6]]).map(world);
    const printable=await hash(join(source,'plate.3mf'));
    const check=async o=>{
      const project=publicObject(o,{deviceId:'independent-reader'});
      for(const r of [project.current,...project.versions.map(v=>v.result)]){
        assert.equal(await hash(join(store.dir(o.id),r.model)),printable);
        const file=join(store.dir(o.id),r.assembly.scene);
        assert.equal(await hash(file),r.assembly.sceneSha256);
        const xyz=JSON.parse(await generate('vertices',file));
        assert.deepEqual(xyz['/Together/Part0'].sort(),rail.slice().sort());
        assert.deepEqual(xyz['/Together/Scan0Surface0'].sort(),points.slice().sort());
      }
    };
    const copy=await service.duplicate(id);
    await service.togetherReady();
    await service.close();
    for(const project of [id,copy.id]){
      const o=await store.get(project);
      await check(o);
      for(const r of [o.current,...o.versions.map(v=>v.result)])await rm(join(store.dir(project),r.assembly.scene));
      await store.update(project,x=>({...x,title:randomUUID()}));
      saved.push([project,check]);
    }
  }
  const cold=restart(t,store.root,{print:{services:{runner:{}}}});
  await cold.service.resume();await cold.service.togetherReady();
  for(const [id,check] of saved.reverse())await check(await cold.store.get(id));
});


for(const hasPose of [true,false])test("a completed 3MF draft keeps its verdict and "+(hasPose?"recovers the installed assembly":"offers component placement"),async t=>{
  const seed=await startRoot();
  const {id,dir,where,doc,modelHash}=await oldProject(seed,{kind:'3mf'});
  if(!hasPose)await rm(doc.three_mf.replace(/\.3mf$/,'.use.step'));
  const draft={reasons:['Still checking a contact surface.']};
  for(const prefix of ['current',where]){
    await writeFile(join(dir,prefix,'design/touched.result.json'),
      JSON.stringify({...doc,ready:false,valid:true,purpose:{ready:false},final:false}));
  }
  await seed.update(id,o=>({...o,current:{...o.current,draft},versions:o.versions.map(v=>({...v,result:{...v.result,draft}}))}));
  const copied=await readFile(join(dir,'current/model.stl'));
  const components={source:sha(copied),parts:[{index:0,faces:12,bounds_mm:[[181,82,0],[196,94,2]]},
    {index:1,faces:12,bounds_mm:[[301,102,0],[311,114,2]]}]};
  const {store,service}=restart(t,seed.root,hasPose?{}:{print:{services:{runner:{componentDisplay:async()=>components}}}});
  await service.resume();await service.togetherReady();
  const pub=publicObject(await service.get(id)),o=await store.get(id);
  for(const r of [pub.current,pub.versions[0].result]){
    assert.deepEqual(r.draft,draft);
    assert.equal(r.togetherNotice,undefined);
    assert.equal(await hash(join(dir,r.model)),modelHash);
    if(hasPose)assert.ok(r.assembly?.scene);
    else{
      assert.ok(r.placementLayout);
      assert.equal(r.assembly,undefined);
      assert.equal(r.seats,undefined);
    }
  }
  if(hasPose)await verify(store,o,44,9);
});

test('the old public field cannot expose a calibration even in the window before the first gallery pack',async()=>{
  const store=await startRoot(),{id}=await oldProject(store);
  const scaled={...seat(47),sizeReference:{label:'span',scanMm:9,measuredMm:8}};
  const o=await store.update(id,o=>({...o,current:{...o.current,seats:[scaled]},
    versions:o.versions.map(v=>({...v,result:{...v.result,seats:[scaled]}}))}));
  for(const caller of ['local',{deviceId:'old-mobile'}]){
    const pub=publicObject(o,caller);
    assert.equal(pub.current.seats,undefined);
    assert.equal(pub.versions[0].result.seats,undefined);
  }
  assert.deepEqual((await store.get(id)).current.seats,[scaled]);
});

test('replacing the live model during scene packing cannot publish a stale placement',async t=>{
  const store=await startRoot(),{id,dir}=await oldProject(store);
  const pack=createCaptureConverter().packTogether;
  let replaced=false;
  const views=new TogetherViews({store,gate:(_,f)=>f(),reader:()=>undefined,changed:()=>{},
    pack:async(...args)=>{
      const scene=await pack(...args);
      await writeFile(join(dir,'current/model.stl'),'changed while rendering');
      replaced=true;
      return scene;
    }});
  t.after(()=>views.close());
  views.ensure(await store.get(id),true);await views.idle();
  assert.equal(replaced,true);
  assert.equal((await store.get(id)).current.assembly,undefined);
  await assert.rejects(stat(join(dir,'current/together.usdz')),{code:'ENOENT'});
});

test('a different 3MF arriving during Locate invalidates the answer even if the installed preview is unchanged',async t=>{
  const seed=await startRoot(),{id,dir}=await oldProject(seed,{kind:'3mf',places:false});
  const {store,service}=restart(t,seed.root,{scanBounds:async()=>({min:[0,0,0],max:[9,8,10]}),
    runTouchup:async()=>{
      await writeFile(join(dir,'current/model.3mf'),'different part');
      return {status:'done',seats:[seat(47)],renders:[],checkpoints:[],stats:{seconds:1,toolCalls:1}};
    }});
  await service.resume();await service.togetherReady();
  assert.ok((await store.get(id)).current.assembly);
  await service.locate(id);await service.settled(id);await service.togetherReady();
  const o=await store.get(id);
  assert.equal(o.passes.at(-1).status,'failed');
  assert.equal(o.current.assembly.seats,undefined);
  assert.equal(o.versions[0].result.assembly.seats,undefined);
});


/** The CAD run is the only simulated step. Use the real pass collector,
 * versioning, placement conversion and store for each consecutive run. */
async function poseHistory(t,kind,runs){
  const {prepareTouchupPass}=await import('../dist/touchup/inputs.js');
  const {runTouchupWorker}=await import('../dist/touchup/runner.js');
  const store=await startRoot(),states=[];
  const shape=join(store.root,'shape'),alternate=join(store.root,'other');
  await generate('create',shape,13,10);
  await generate('create',alternate,13,50);
  const fixed=join(shape,kind==='3mf'?'built.stl':'use.stl');
  const service=new ObjectService({store,claudePath:'/unused',events:{emit:async()=>{}},
    handoff:{backend:'bambu-printer-mcp',process:{command:'/unused'}},
    scanBounds:async()=>({min:[0,0,0],max:[13,8,10]}),stlInfo:async()=>[130,32,2],
    runTouchup:async input=>{
      const sequence=states.length,run=runs[sequence];
      const pass=await prepareTouchupPass({root:input.root,objectId:input.objectId,scan:[],photos:[],requirePhotos:false});
      const dir=join(pass.dir,'cad','cad-build'),stem=join(dir,'tool');
      await mkdir(dir,{recursive:true});
      await writeFile(stem+'.py','# same design parameters');
      await writeFile(stem+'.parameters.json','{"width":13}');
      await copyFile(fixed,stem+'.stl');
      const doc={status:'completed',valid:true,role:'design',final:run.final,completed_at:new Date().toISOString(),
        script:stem+'.py',parameters:stem+'.parameters.json',stl:stem+'.stl',stl_sha256:await hash(stem+'.stl'),renders:{},
        ...(!run.legacy?{ready:true,purpose:{ready:true,material:'pla',requirements:[{requirement:'fit',status:'pass'}]}}:{}),
        ...(!run.final?{draft_reasons:['Not selected as final.']}:{})};
      if(kind==='3mf'){
        doc.three_mf=stem+'.3mf';
        await copyFile(join(shape,'plate.3mf'),doc.three_mf);
        doc.three_mf_sha256=await hash(doc.three_mf);
      }
      if(!run.legacy){
        doc.use_stl=stem+'.use.stl';
        await copyFile(join(run.moved?alternate:shape,'use.stl'),doc.use_stl);
        doc.use_stl_sha256=await hash(doc.use_stl);
      }
      await writeFile(join(dir,'cad-result.json'),JSON.stringify(doc));
      const worker=async()=>({toolCalls:4,stderrTail:'',exitCode:0,seconds:9,publicText:x=>x,
        resultEvent:{type:'result',structured_output:{status:'done',summary:'Same outer part',
          seatFrame:run.legacy?'model':'use',
          ...(run.omit?{}:{seats:[{...seat(run.position??(run.legacy?27:run.moved?53:13)),
            ...(run.reference?{sizeReference:{label:'width',scanMm:13,measuredMm:12}}:{})}]})}}});
      const out=await runTouchupWorker({command:'/unused',args:[],env:{},cwd:pass.dir,mcpConfigPath:'',mcpConfig:{mcpServers:{}},
        engine:'code',worker},pass,sequence&&kind==='stl'?{inputStlSha256:await hash(fixed)}:{});
      return {...out,passDir:pass.dir,engine:'code'};
    }});
  t.after(()=>service.close());
  const {id}=await service.create('Fixture '+randomUUID(),'fit');
  await store.addFile(id,'scan','scan.usdz',await readFile(join(shape,'scan.usdz')));
  await store.update(id,o=>({...o,scan:'scan.usdz',...(runs.some(r=>r.reference)?{
    checkedSizes:[{label:'width',mm:12,from:'scan',asked:13,certainty:'measured'}]}:{})}));
  for(const run of runs){
    if(states.length)await service.correct(id,'Check the fit again');
    else await service.start(id);
    await service.settled(id);
    await service.togetherReady();
    const saved=await store.get(id);
    assert.equal(saved.state,'ready',saved.failure);
    states.push(saved);
  }
  states.reopen=async()=>{
    await service.close();
    const next=new ObjectStore(store.root);
    const restarted=new ObjectService({store:next,claudePath:'/unused',events:{emit:async()=>{}},
      handoff:{backend:'bambu-printer-mcp',process:{command:'/unused'}},
      scanBounds:async()=>({min:[0,0,0],max:[13,8,10]}),stlInfo:async()=>[130,32,2]});
    try{
      await restarted.resume();await restarted.get(id);await restarted.togetherReady();
      return await next.get(id);
    }finally{await restarted.close()}
  };
  return states;
}

for(const kind of ['stl','3mf']){
  test(kind+' never upgrades a new installed pose from an unselected run just because its printable file matches',async t=>{
    const [selected,repeat,moved]=await poseHistory(t,kind,[{final:true},{final:false},{final:false,moved:true}]);
    const original=selected.versions[0];
    assert.ok(selected.current.assembly?.scene);
    assert.equal(repeat.versions.length,1);
    assert.equal(repeat.current.draft,undefined);
    assert.equal(moved.versions.length,2);
    assert.equal(moved.versions[1].modelSha256,original.modelSha256);
    assert.deepEqual(moved.current.draft,{reasons:['Not selected as final.']});
    assert.deepEqual(moved.versions[1].result.draft,moved.current.draft);
    assert.deepEqual(moved.current.assembly.seats,[seat(53)]);
    assert.notEqual(moved.current.assembly.sha256,original.result.assembly.sha256);
    assert.equal(moved.versions[0].result.draft,undefined);
    assert.equal(moved.versions[0].result.assembly.sha256,original.result.assembly.sha256);
  });
  test(kind+' an unselected rerun without an installed mesh keeps the selected view and cannot move its seats',async t=>{
    const [selected,old]=await poseHistory(t,kind,[{final:true},{final:false,legacy:true}]);
    assert.equal(old.versions.length,1);
    assert.equal(old.current.draft,undefined);
    assert.equal(old.current.assembly?.sha256,selected.current.assembly.sha256);
    assert.deepEqual(old.current.assembly.seats,[seat(13)]);
    assert.ok(old.current.assembly.scene);
    assert.deepEqual(old.passes.at(-1).draft,{reasons:['Not selected as final.']});
  });
  test(kind+' recovering an installed mesh for a finished legacy print does not change its verdict',async t=>{
    const [,withMesh]=await poseHistory(t,kind,[{final:true,legacy:true,position:13},{final:false}]);
    assert.ok(withMesh.current.assembly?.scene);
    assert.equal(withMesh.current.draft,undefined);
    assert.equal(withMesh.versions.at(-1).result.draft,undefined);
  });
}


for(const kind of ['stl','3mf']){
  test(kind+' repeats preserve the finished pose after missing or invalid seats, including on reopen',async t=>{
    const states=await poseHistory(t,kind,[{final:true},{final:false,omit:true},{final:false,position:500},
      {final:true,omit:true},{final:true,position:500}]);
    const first=states[0];
    assert.ok(first.current.assembly.scene);
    for(const o of [...states.slice(1),await states.reopen()]){
      assert.equal(o.versions.length,1);
      assert.equal(o.pageDesign.id,first.pageDesign.id);
      for(const design of [o.current,o.versions[0].result]){
        assert.equal(design.draft,undefined);
        assert.deepEqual(design.assembly.seats,[seat(13)]);
        assert.equal(design.assembly.sceneSha256,first.current.assembly.sceneSha256);
        assert.ok(design.assembly.scene);
      }
    }
  });

  for(const final of [true,false])test(kind+' seat revision belongs to its own '+(final?'finished':'draft')+' design on reopen',async t=>{
    const states=await poseHistory(t,kind,[{final:true},{final,position:14}]);
    const first=states[0];
    for(const o of [states[1],await states.reopen()]){
      assert.equal(o.versions.length,2);
      assert.equal(o.versions[0].id,first.pageDesign.id);
      assert.equal(o.versions[1].id,o.pageDesign.id);
      assert.equal(o.versions[1].modelSha256,o.versions[0].modelSha256);
      assert.deepEqual(o.versions[0].result.assembly.seats,[seat(13)]);
      assert.equal(o.versions[0].result.assembly.sceneSha256,first.current.assembly.sceneSha256);
      for(const design of [o.current,o.versions[1].result]){
        assert.deepEqual(design.draft,final?undefined:{reasons:['Not selected as final.']});
        assert.deepEqual(design.assembly.seats,[seat(14)]);
        assert.equal(design.assembly.sceneSha256,o.current.assembly.sceneSha256);
        assert.ok(design.assembly.sceneSha256);
        assert.notEqual(design.assembly.sceneSha256,o.versions[0].result.assembly.sceneSha256);
      }
    }
  });

  test(kind+' a changed scale on an unselected pose never rewrites the previous scan',async t=>{
    const states=await poseHistory(t,kind,[{final:true},{final:false,reference:true}]);
    for(const o of [states[1],await states.reopen()]){
      assert.equal(o.versions.length,2);
      assert.equal(o.versions[0].result.assembly.seats[0].sizeReference,undefined);
      assert.equal(o.current.assembly.seats[0].sizeReference.measuredMm,12);
      assert.deepEqual(o.current.draft,{reasons:['Not selected as final.']});
      assert.deepEqual(o.versions[1].result.assembly.seats,o.current.assembly.seats);
    }
  });
}

test('model frame is a real prior pose for both seat and installed-mesh changes',async t=>{
  for(const second of [{legacy:true,position:26},{moved:true}]){
    const states=await poseHistory(t,'stl',[{final:true,legacy:true},{final:false,...second}]);
    assert.equal(states[0].current.assembly.frame,'model');
    for(const o of [states[1],await states.reopen()]){
      assert.equal(o.versions.length,2);
      assert.deepEqual(o.versions[0].result.assembly.seats,[seat(27)]);
      assert.equal(o.versions[0].result.draft,undefined);
      assert.deepEqual(o.current.draft,{reasons:['Not selected as final.']});
      assert.deepEqual(o.versions[1].result.draft,o.current.draft);
      assert.deepEqual(o.current.assembly.seats,[seat(second.legacy?26:53)]);
    }
  }
});


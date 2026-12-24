import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,stat,writeFile,readFile,symlink,chmod} from 'node:fs/promises';
import {join} from 'node:path';
import {connect,createServer,Socket} from 'node:net';
import {randomUUID} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {RemoteAuthStore} from '../dist/remote-auth.js';
import {startLocalControl} from '../dist/local-control.js';
import {createControlDispatcher} from '../dist/local-control-services.js';
import {MAX_REQUEST_BYTES} from '../dist/local-control-protocol.js';
import {InMemoryElicitationRelay,HandoffBundleStore} from '@scan-to-make/printer-handoff';
import {fixture as captureFixture, fakeRunner} from './fixtures/scan-processing.mjs';

async function fixture(t, extra={}) {
  // '/tmp', not tmpdir(): the control socket under root must stay within macOS's sun_path limit.
  const root=await mkdtemp('/tmp/stmc-');
  t.after(()=>rm(root,{recursive:true,force:true}));
  const auth=await RemoteAuthStore.create(join(root,'auth'),{host:'fixture.example.ts.net',allowedLogins:['owner@example.test']});
  const services={auth,companionVersion:'0.1.0',...extra};
  const server=await startLocalControl({path:join(root,'control.sock'),dispatch:createControlDispatcher(services),timeoutMs:1000});
  t.after(()=>server.close());
  return {root,auth,services,server,call:(method,params={})=>wire(server.path,{v:1,id:randomUUID(),method,params})};
}
function wire(path,request, split=false, timeoutMs=5000) {
  return new Promise((resolve,reject)=>{
    const socket=connect(path);let response='';
    socket.setTimeout(timeoutMs,()=>socket.destroy(Error('test timeout')));
    socket.on('error',reject);socket.on('data',chunk=>response+=chunk);
    socket.on('end',()=>{try{resolve(JSON.parse(response));}catch(error){reject(error);}});
    socket.on('connect',()=>{
      const bytes=typeof request==='string'?request:JSON.stringify(request)+'\n';
      if(split){socket.write(bytes.slice(0,3));setImmediate(()=>socket.end(bytes.slice(3)));}
      else socket.end(bytes);
    });
  });
}

test('printer check stays local, bounded to an empty/poll or start request',async t=>{
  const starts=[];const f=await fixture(t,{printerCheck:{get:start=>{starts.push(start);return {state:'checking'};}}});
  assert.equal((await f.call('printer.check',{start:true})).result.state,'checking');
  assert.equal((await f.call('printer.check')).result.state,'checking');
  assert.deepEqual(starts,[true,false]);
  assert.equal((await f.call('printer.check',{host:'caller-picked'})).error.code,'invalid-request');
});

test('private Unix endpoint handles fragmented/half-closed clients and removes its socket on shutdown',async t=>{
  const f=await fixture(t);
  assert.equal((await stat(f.root)).mode&0o777,0o700);
  assert.equal((await stat(f.server.path)).mode&0o777,0o600);
  assert.equal((await stat(f.server.path)).isSocket(),true);
  const id=randomUUID(); const response=await wire(f.server.path,{v:1,id,method:'status.get',params:{}},true);
  assert.equal(response.id,id);assert.equal(response.result.transport,'tailscale');assert.equal(response.result.pairedDeviceCount,0);
  assert.equal('name' in response.result,false,'no name unless the companion has one');
  await assert.rejects(startLocalControl({path:f.server.path,dispatch:async()=>({})}),e=>e.code==='conflict');
  await f.server.close();await assert.rejects(stat(f.server.path),e=>e.code==='ENOENT');
});

test('refuses public directories, symlink endpoints and live sockets; never deletes unrelated files',async t=>{
  const root=await mkdtemp('/tmp/stmc-');t.after(()=>rm(root,{recursive:true,force:true}));
  const dispatch=async()=>({}); const path=join(root,'control.sock');
  await chmod(root,0o755);await assert.rejects(startLocalControl({path,dispatch}),e=>e.code==='unavailable');await chmod(root,0o700);
  const target=join(root,'keep');await writeFile(target,'keep');await symlink(target,path);
  await assert.rejects(startLocalControl({path,dispatch}),e=>e.code==='conflict');assert.equal(await readFile(target,'utf8'),'keep');await rm(path);
  const live=createServer(s=>s.end());await new Promise(r=>live.listen(path,r));
  await assert.rejects(startLocalControl({path,dispatch}),e=>e.code==='conflict');assert((await stat(path)).isSocket());
  await new Promise(r=>live.close(r));
  await assert.rejects(startLocalControl({path:'127.0.0.1:9876',dispatch}),e=>e.code==='unavailable');
});

test('recovers a socket left by a terminated owner',async t=>{
  const root=await mkdtemp('/tmp/stmc-');t.after(()=>rm(root,{recursive:true,force:true}));const path=join(root,'control.sock');
  const child=spawn(process.execPath,['-e',`require('node:net').createServer().listen(process.argv[1],()=>process.stdout.write('ready'))`,path]);
  await new Promise((r,j)=>{child.stdout.once('data',r);child.once('error',j);});child.kill('SIGKILL');await new Promise(r=>child.once('exit',r));
  const server=await startLocalControl({path,dispatch:async()=>({ok:true})});t.after(()=>server.close());
  assert.equal((await wire(path,{v:1,id:randomUUID(),method:'status.get',params:{}})).result.ok,true);
});

test('strict envelopes, bounded frames and private errors never execute malformed requests',async t=>{
  const f=await fixture(t);
  for(const input of ['not JSON\n','x'.repeat(MAX_REQUEST_BYTES+1)+'\n',JSON.stringify({v:1,id:randomUUID(),method:'devices.list',params:{extra:true}})+'\n','{}\n{}\n']) {
    assert.equal((await wire(f.server.path,input)).error.code,'invalid-request');
  }
  assert.equal((await wire(f.server.path,{v:2,id:randomUUID(),method:'status.get',params:{}})).error.code,'unsupported-version');
  assert.equal((await f.call('pairing.create',{login:'not-allowed@example.test'})).error.code,'invalid-request');
  const broken=await startLocalControl({path:join(f.root,'broken.sock'),dispatch:async()=>{throw Error('SECRET /private/path');}});t.after(()=>broken.close());
  const failure=await wire(broken.path,{v:1,id:randomUUID(),method:'status.get',params:{}});
  assert.equal(failure.error.code,'internal');assert(!JSON.stringify(failure).includes('SECRET'));
});

test('retained Tailscale identity mints combined pairing, checks activity and revokes only its device',async t=>{
  const f=await fixture(t);
  const invitation=(await f.call('pairing.create')).result;
  assert.equal(new URL(invitation.qrPayload).searchParams.get('c'),invitation.code);
  assert.deepEqual((await f.call('pairing.isActive',{code:invitation.code})).result,{active:true});
  const phone=await f.auth.exchange('owner@example.test',{code:invitation.code,deviceName:'Fixture phone'});
  assert(phone.scopes.includes('printer-handoff:use'));
  assert.deepEqual((await f.call('pairing.isActive',{code:invitation.code})).result,{active:false});
  const devices=(await f.call('devices.list')).result.devices;
  assert.equal(devices[0].deviceId,phone.deviceId);assert(!JSON.stringify(devices).includes('tokenHash'));assert(!JSON.stringify(devices).includes(phone.token));
  assert.deepEqual((await f.call('devices.remove',{deviceId:phone.deviceId})).result,{removed:true});
  assert.equal((await f.call('devices.list')).result.devices.length,0);
  assert.equal((await f.call('devices.remove',{deviceId:phone.deviceId})).error.code,'not-found');
});

test('Mac and phone share one pending confirmation; an answered/expired ID cannot be replayed',async t=>{
  const relay=new InMemoryElicitationRelay();t.after(()=>relay.cancelAll());
  const f=await fixture(t,{printHandoff:{relay}});
  const request=relay.request({method:'elicitation/create',params:{mode:'form',message:'Original confirmation',requestedSchema:{type:'object',properties:{confirmed:{type:'boolean'}},required:['confirmed']}}},{});
  const pending=(await f.call('confirmations.list')).result.items[0];
  // PRD §5.6: no plate picture rides on a printer question.
  assert.equal(pending.message,'Original confirmation');assert.equal('cameraSnapshot' in pending,false);
  assert.deepEqual((await f.call('confirmations.answer',{id:pending.id,answer:{action:'accept',content:{confirmed:true}}})).result,{answered:true});
  assert.deepEqual(await request,{action:'accept',content:{confirmed:true}});
  assert.equal((await f.call('confirmations.answer',{id:pending.id,answer:{action:'accept',content:{confirmed:true}}})).error.code,'not-found');
  const phoneRequest=relay.request({method:'elicitation/create',params:{message:'Next',requestedSchema:{type:'object',properties:{}}}});
  const next=relay.pending()[0];relay.respond(next.id,{action:'cancel'});await phoneRequest;
  assert.equal((await f.call('confirmations.answer',{id:next.id,answer:{action:'decline'}})).error.code,'not-found');
});

test('cross-project index, pagination and Finder door use retained job identities',async t=>{
  const capture=await captureFixture(t);await capture.store.start(capture.input);await capture.store.wait();
  await capture.projects.create({id:'second',brief:{object:'Second object',context:'',addition:''}});
  const imported=await capture.captures.importCapture({projectId:'second',projectRevision:0,source:Buffer.from('second source')});
  await capture.store.start({projectId:'second',projectRevision:0,captureId:imported.captureId});await capture.store.wait();
  const f=await fixture(t,{capture:{storage:capture.storage,captures:capture.captures,scanProcessing:capture.store},captureDirectory:join(capture.root,'captures')});
  const index=(await f.call('jobs.list',{limit:1})).result;
  assert.equal(index.items.length,1);assert.equal(index.items[0].job.status,'succeeded');
  const secondPage=(await f.call('jobs.list',{limit:1,cursor:index.nextCursor})).result;
  assert.deepEqual(new Set([index.items[0].projectId,secondPage.items[0].projectId]),new Set(['test','second']));
  const finder=(await f.call('doors.prepare',{projectId:'test',door:'finder'})).result;
  assert.equal(finder.action,'reveal');assert(finder.fileURL.endsWith(capture.input.captureId));assert.equal(finder.projectRevision,0);
  assert.equal((await f.call('doors.prepare',{projectId:'test',door:'blender'})).error.code,'unavailable');
  assert.equal((await f.call('doors.prepare',{projectId:'../auth',door:'finder'})).error.code,'invalid-request');
});

test('unassociated print jobs retain bundle IDs and doors open only verified unique artifacts',async t=>{
  const f=await fixture(t);const store=new HandoffBundleStore(join(f.root,'bundles'));const relay=new InMemoryElicitationRelay();t.after(()=>relay.cancelAll());
  const one=await store.create({stl:Buffer.alloc(84),prompt:'One',backend:'bambu-printer-mcp'});
  await store.create({stl:Buffer.alloc(84),prompt:'Two',backend:'bambu-printer-mcp'});
  await store.recordArtifact(one.id,'sliced','plate.3mf',Buffer.from('verified fixture'));
  const server=await startLocalControl({path:join(f.root,'print.sock'),dispatch:createControlDispatcher({...f.services,printHandoff:{store,relay}})});t.after(()=>server.close());
  const call=(method,params={})=>wire(server.path,{v:1,id:randomUUID(),method,params});
  const page=(await call('jobs.list',{limit:1})).result;assert.equal(page.items.length,1);assert.equal(page.items[0].projectId,null);
  const next=(await call('jobs.list',{limit:1,cursor:page.nextCursor})).result;assert.equal(next.items.length,1);assert.notEqual(next.items[0].job.id,page.items[0].job.id);
  assert.equal((await call('jobs.list',{projectId:'different',cursor:page.nextCursor})).error.code,'invalid-request');
  const door=(await call('doors.prepare',{handoffId:one.id,door:'bambu-studio'})).result;
  assert.equal(door.applicationBundleId,'com.bambulab.bambu-studio');assert(door.fileURL.endsWith('/plate.3mf'));
  assert.notEqual(fileURLToPath(door.fileURL),join(store.directory(one.id),'plate.3mf'));
  await writeFile(fileURLToPath(door.fileURL),'desktop editor save');
  assert.equal((await store.read(one.id)).id,one.id);
  assert.equal((await call('jobs.list')).result.items.length,2);
  await writeFile(join(store.directory(one.id),'plate.3mf'),'tampered');
  assert.equal((await call('doors.prepare',{handoffId:one.id,door:'orca'})).error.code,'unavailable');
});

test('invalid stored schemas report unavailable instead of blaming valid request parameters',async t=>{
  const capture=await captureFixture(t);await capture.store.start(capture.input);await capture.store.wait();
  const f=await fixture(t,{capture:{storage:capture.storage,captures:capture.captures,scanProcessing:capture.store},captureDirectory:join(capture.root,'captures')});
  await writeFile(join(capture.root,'captures',capture.input.captureId,'binding.json'),'{}');
  assert.equal((await f.call('jobs.list')).error.code,'unavailable');
  assert.equal((await f.call('jobs.list',{limit:0})).error.code,'invalid-request');
});

test('LAN pairing needs no login and an incomplete frame expires without a mutation',async t=>{
  // Authentication writes must not race the deliberately short incomplete-frame clock.
  t.mock.timers.enable({apis:['setTimeout']});
  const f=await fixture(t);
  const auth=await RemoteAuthStore.create(join(f.root,'lan-auth'),{transport:'lan',host:'192.168.1.2:9077',certificateSha256:'a'.repeat(64),allowedLogins:['lan']});
  let calls=0;
  const dispatch=createControlDispatcher({auth,companionVersion:'0.1.0'});
  const server=await startLocalControl({path:join(f.root,'lan.sock'),timeoutMs:50,dispatch:async(...args)=>{calls++;return dispatch(...args);}});t.after(()=>server.close());
  const invitation=(await wire(server.path,{v:1,id:randomUUID(),method:'pairing.create',params:{}})).result;
  assert.equal(new URL(invitation.qrPayload).searchParams.get('f'),'a'.repeat(64));
  assert.equal(invitation.baseUrl,'https://192.168.1.2:9077');
  let read;const partial=new Promise(resolve=>{read=resolve;});
  const emit=Socket.prototype.emit;let bytes='';
  t.mock.method(Socket.prototype,'emit',function(event,...args){
    const result=emit.call(this,event,...args);
    if(event==='data'){bytes+=args[0].toString();if(bytes==='{"v":1')read();}
    return result;
  });
  const closed=new Promise((resolve,reject)=>{const s=connect(server.path);s.on('error',reject);s.on('close',resolve);s.on('connect',()=>s.write('{"v":1'));s.resume();});
  await partial; // The incomplete frame reached the server before its deadline.
  t.mock.timers.tick(50);
  await closed;
  assert.equal(calls,1);
});

test('with the server\'s v2 details the QR is a v2 link; nearby requests are listed and answered once (MAC-5)',async t=>{
  const f=await fixture(t);
  const auth=await RemoteAuthStore.create(join(f.root,'lan-v2'),{transport:'lan',host:'192.168.1.2:9077',certificateSha256:'a'.repeat(64),allowedLogins:['lan']});
  const id=randomUUID(),answers=[];
  const nearby={pending:()=>answers.length?[]:[{id,deviceName:"David's iPhone",code:'482913',expiresAt:1}],
    async answer(requestId,allow){answers.push([requestId,allow]);return requestId===id&&answers.length===1;}};
  const pairingLink=()=>({addresses:['https://192.168.1.2:9077','https://Mac-mini.local:9077'],publicKeySha256:'b'.repeat(64),name:'Mac mini'});
  const server=await startLocalControl({path:join(f.root,'v2.sock'),dispatch:createControlDispatcher({auth,companionVersion:'0.1.0',pairingLink,nearby})});
  t.after(()=>server.close());
  const call=(method,params={})=>wire(server.path,{v:1,id:randomUUID(),method,params});
  assert.equal((await call('status.get')).result.capabilities.nearbyPairing,true);
  // The JSON keeps the v1 fields the Mac app decodes; the QR carries every address and the key pin.
  const invitation=(await call('pairing.create')).result;
  assert.deepEqual([invitation.version,invitation.baseUrl],[1,'https://192.168.1.2:9077']);
  const qr=new URL(invitation.qrPayload);
  assert.deepEqual([qr.searchParams.get('v'),qr.searchParams.getAll('a'),qr.searchParams.get('k'),qr.searchParams.get('n'),qr.searchParams.get('c')],
    ['2',pairingLink().addresses,'b'.repeat(64),'Mac mini',invitation.code]);
  assert.deepEqual((await call('nearby.list')).result,{items:[{id,deviceName:"David's iPhone",code:'482913',expiresAt:1}]});
  assert.deepEqual((await call('nearby.answer',{id,allow:true})).result,{answered:true});
  assert.equal((await call('nearby.answer',{id,allow:true})).error.code,'not-found');
  assert.deepEqual(answers,[[id,true],[id,true]]);
  assert.deepEqual((await call('nearby.list')).result,{items:[]});
  for(const params of [{id},{id,allow:'yes'},{id:'x',allow:true},{id,allow:true,extra:1}])
    assert.equal((await call('nearby.answer',params)).error.code,'invalid-request');
  // Without nearby pairing: nothing listed, answers unavailable, and the QR stays v1.
  assert.equal((await f.call('status.get')).result.capabilities.nearbyPairing,false);
  assert.deepEqual((await f.call('nearby.list')).result,{items:[]});
  assert.equal((await f.call('nearby.answer',{id,allow:true})).error.code,'unavailable');
  assert.equal(new URL((await f.call('pairing.create')).result.qrPayload).searchParams.get('v'),'1');
});

test('server CLI owns the control socket lifecycle without exposing admin methods over HTTP',async t=>{
  const f=await fixture(t);await f.server.close();
  // Supported container state volumes are searchable; auth remains private.
  await chmod(f.root,0o755);
  const path=join(f.auth.directory,'control.sock');
  const call=(method,params={})=>wire(path,{v:1,id:randomUUID(),method,params});
  const {request}=await import('node:http');
  const child=spawn(process.execPath,[new URL('../dist/server-cli.js',import.meta.url).pathname],{
    env:{PATH:process.env.PATH,SCAN_TO_MAKE_REMOTE_AUTH_DIR:f.auth.directory,SCAN_TO_MAKE_GENERATION_PORT:'0'},stdio:['ignore','pipe','pipe'],
  });
  const exited=new Promise(resolve=>child.once('exit',resolve));
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){child.kill('SIGTERM');await exited;}});
  const address=await new Promise((resolve,reject)=>{
    let stdout='';const timer=setTimeout(()=>reject(Error('CLI startup timeout')),10000);
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('exit',()=>{clearTimeout(timer);reject(Error('CLI exited before readiness'));});
    child.stdout.on('data',chunk=>{stdout+=chunk;const match=/ready at (http:\/\/[^\s]+)/.exec(stdout);if(match){clearTimeout(timer);resolve(match[1]);}});
  });
  assert.equal((await stat(path)).mode&0o777,0o600);
  assert.equal((await stat(f.auth.directory)).mode&0o777,0o700);
  assert.equal((await stat(f.root)).mode&0o777,0o755);
  assert.equal((await call('status.get')).result.transport,'tailscale');
  const invitation=(await call('pairing.create')).result;
  const phone=await f.auth.exchange('owner@example.test',{code:invitation.code,deviceName:'Local fixture'});
  const status=await new Promise((resolve,reject)=>{
    const req=request(address+'/v1/control/status',{headers:{host:f.auth.host,'x-forwarded-host':f.auth.host,'x-forwarded-proto':'https','tailscale-user-login':'owner@example.test','x-scan-device':phone.deviceId,authorization:`Bearer ${phone.token}`}},res=>{res.resume();res.once('end',()=>resolve(res.statusCode));});req.once('error',reject);req.end();
  });
  assert.equal(status,404);
  child.kill('SIGTERM');await exited;
  await assert.rejects(stat(path),error=>error.code==='ENOENT');
});

// #827: a fresh Mac has no printer handoff config. Projects, settings and the Blender, Fusion and code engine rows
// still answer (in words a person can read), over the control socket and over HTTP; nothing about printing is offered.
/** The companion as a fresh Mac starts it: no printer handoff env (#827, #834). `project` is one ready STL project. */
async function freshCompanion(t,{project=false,env={}}={}) {
  const f=await fixture(t);await f.server.close();
  const capture=join(f.root,'capture');await mkdir(capture,{mode:0o700});
  let projectId;
  if(project){
    const {ObjectStore}=await import('../dist/objects/store.js');
    const store=new ObjectStore(join(capture,'objects'));
    const made=await store.create('A hook.');
    await mkdir(join(store.dir(made.id),'current'),{recursive:true});
    await writeFile(join(store.dir(made.id),'current','model.stl'),'solid m\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid m\n');
    await store.update(made.id,o=>({...o,state:'ready',current:{model:'current/model.stl',renders:[]}}));
    projectId=made.id;
  }
  const path=join(f.auth.directory,'control.sock');
  const call=(method,params={},timeoutMs=5000)=>wire(path,{v:1,id:randomUUID(),method,params},false,timeoutMs);
  const child=spawn(process.execPath,[new URL('../dist/server-cli.js',import.meta.url).pathname],{
    env:{PATH:process.env.PATH,HOME:f.root,SCAN_TO_MAKE_REMOTE_AUTH_DIR:f.auth.directory,SCAN_TO_MAKE_CAPTURE_DIR:capture,SCAN_TO_MAKE_GENERATION_PORT:'0',...env},stdio:['ignore','pipe','pipe'],
  });
  const exited=new Promise(resolve=>child.once('exit',resolve));
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){child.kill('SIGTERM');await exited;}});
  let stderr='';child.stderr.on('data',chunk=>stderr+=chunk);
  const address=await new Promise((resolve,reject)=>{
    let stdout='';const timer=setTimeout(()=>reject(Error('CLI startup timeout')),15000);
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('exit',()=>{clearTimeout(timer);reject(Error('CLI exited before readiness: '+stderr));});
    child.stdout.on('data',chunk=>{stdout+=chunk;const match=/ready at (http:\/\/[^\s]+)/.exec(stdout);if(match){clearTimeout(timer);resolve(match[1]);}});
  });
  return {f,call,address,projectId,stop:async()=>{child.kill('SIGTERM');await exited;},stderr:()=>stderr};
}
/** Counterpart's own copy of a printer MCP, where Settings → Printers → Download installs it (#834's stand-in). */
async function installAppMcp(root,pkg,version,fields){
  const dir=join(root,'printers',pkg==='bambu-printer-mcp'?'bambu':'generic','lib','node_modules',pkg);
  await mkdir(join(dir,'dist'),{recursive:true});
  await writeFile(join(dir,'package.json'),JSON.stringify({name:pkg,version,type:'module'}));
  await writeFile(join(dir,'dist','index.js'),await readFile(new URL('./fixtures/app-printer-mcp.mjs',import.meta.url)));
  await writeFile(join(dir,'dist','setup-fields.json'),await readFile(new URL(`./fixtures/${fields}`,import.meta.url)));
  return dir;
}

test('server CLI with no printer set up answers projects, settings and the design tool rows', async t => {
  const {f,call,address,stop}=await freshCompanion(t);
  const {request}=await import('node:http');
  assert.deepEqual((await call('objects.list')).result,{objects:[],updateBusy:false});
  assert.ok((await call('settings.get')).result?.settings,'settings answer');
  assert.deepEqual((await call('objects.printers')).result?.destinations,[]);
  const status=(await call('status.get')).result.capabilities;
  // #834: printing is wired from the start (the built-in placeholder); clients read whether a printer is listed.
  assert.equal(status.printerHandoff,true);assert.equal(status.printSettings,true);assert.equal(status.printControl,true);
  // The design tools run through printer software (a printer MCP), not a printer: with none installed, each row says to
  // download it (Add printer doesn't), in plain words.
  const noPrinter=/none is installed yet\. Download it in Settings › Printers/;
  const blender=(await call('blender.check')).result?.blender;
  assert.ok(blender,'blender.check answers');
  const settled=blender.state==='checking'?await (async()=>{for(let i=0;i<100;i++){const now=(await call('blender.status')).result.blender;if(now.state!=='checking')return now;await new Promise(r=>setTimeout(r,20));}})():blender;
  assert.equal(settled.state,'unavailable');assert.match(settled.message,noPrinter);
  const fusion=await call('fusion.status');
  assert.equal(fusion.error?.code,'unavailable');assert.match(fusion.error.message,noPrinter);
  const cad=(await call('cad.status')).result?.cad;
  assert.equal(cad?.state,'unavailable');assert.match(cad.message,noPrinter);assert.equal(cad.canSetUp,false);
  // A paired phone's project list answers too (not 404, which phones read as "isn't ready").
  const invitation=(await call('pairing.create')).result;
  const phone=await f.auth.exchange('owner@example.test',{code:invitation.code,deviceName:'Local fixture'});
  const listed=await new Promise((resolve,reject)=>{
    const req=request(address+'/v1/objects',{headers:{host:f.auth.host,'x-forwarded-host':f.auth.host,'x-forwarded-proto':'https','tailscale-user-login':'owner@example.test','x-scan-device':phone.deviceId,authorization:`Bearer ${phone.token}`}},res=>{let body='';res.on('data',c=>body+=c);res.once('end',()=>resolve({status:res.statusCode,body}));});req.once('error',reject);req.end();
  });
  assert.equal(listed.status,200,listed.body);
  await stop();
});

// #850: the Mac app compares the build that launched its companion with its own, so a companion left running from an app
// replaced by hand is restarted. status.get (the Mac's control socket only) says which build that was; nothing else does.
test('#850: status.get says which app build launched the companion, from its environment', async t => {
  const f=await fixture(t);
  const told=createControlDispatcher({auth:f.services.auth,companionVersion:'0.1.0',appBuild:'202611151139',appPayload:'/Applications/Counterpart.app/Contents/Resources/Payload'});
  const status=await told('status.get',{});
  assert.equal(status.appBuild,'202611151139');
  assert.equal(status.appPayload,'/Applications/Counterpart.app/Contents/Resources/Payload');
  const untold=await createControlDispatcher({auth:f.services.auth,companionVersion:'0.1.0'})('status.get',{});
  assert.equal('appBuild' in untold,false,'a companion not launched by the app says nothing');
});

test('#850: the companion the app launches reports that build, and nothing it starts inherits it', async t => {
  // Review F5: a probe loaded into server-cli itself (NODE_OPTIONS --import) records, once the companion is up, what its
  // own environment holds and what a child started the way the companion starts npm, the model worker and its tools
  // ({...process.env} at call time) inherits. Printer MCPs get the MCP SDK's minimal environment, so they can't either.
  const {tmpdir}=await import('node:os');
  const dir=await mkdtemp(join(tmpdir(),'stm-850-env-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const probe=join(dir,'probe.mjs'),out=join(dir,'env.json');
  await writeFile(probe,`import {writeFileSync} from 'node:fs';import {execFileSync} from 'node:child_process';
setTimeout(()=>{const own=Object.keys(process.env).filter(k=>k.startsWith('SCAN_TO_MAKE_APP_'));
const child=JSON.parse(execFileSync(process.execPath,['-e','console.log(JSON.stringify(Object.keys(process.env).filter(k=>k.startsWith("SCAN_TO_MAKE_APP_"))))'],{env:{...process.env,NODE_OPTIONS:''}}).toString());
writeFileSync(${JSON.stringify(out)},JSON.stringify({own,child}));},1000).unref();
`);
  const {call,stop}=await freshCompanion(t,{env:{SCAN_TO_MAKE_APP_BUILD:'202611151139',SCAN_TO_MAKE_APP_PAYLOAD:'/Applications/Counterpart.app/Contents/Resources/Payload',
    NODE_OPTIONS:`--import=${pathToFileURL(probe).href}`}});
  const status=(await call('status.get')).result;
  assert.equal(status.appBuild,'202611151139');
  assert.equal(status.appPayload,'/Applications/Counterpart.app/Contents/Resources/Payload');
  let seen;for(let i=0;i<100&&!seen;i++){seen=await readFile(out,'utf8').then(JSON.parse,()=>undefined);if(!seen)await new Promise(r=>setTimeout(r,50));}
  assert.deepEqual(seen,{own:[],child:[]},'read once and taken out of the environment before anything is spawned');
  await stop();
});

// Review R4: whether a printer is listed comes from the printer catalog, so a companion without objects (no capture
// folder) also refuses printer.check instead of asking the placeholder MCP.
test('review R4: printer.check says to add a printer on a companion without objects too', async t => {
  const f=await fixture(t);
  let asked=0;
  const printerCheck={get:async()=>{asked++;return {state:'idle'};},close:async()=>{}};
  const none=createControlDispatcher({auth:f.services.auth,companionVersion:'0.1.0',printerCheck,printerListed:()=>false});
  await assert.rejects(none('printer.check',{start:true}),error=>error.code==='conflict'&&error.message==='Add a printer in Settings › Printers first.');
  assert.equal(asked,0,'the placeholder MCP is never asked');
  const listed=createControlDispatcher({auth:f.services.auth,companionVersion:'0.1.0',printerCheck,printerListed:()=>true});
  await listed('printer.check',{start:true});
  assert.equal(asked,1);
});

// #834: a fresh Mac goes from Add printer to an estimate in the same companion, with no restart.
test('a fresh companion prints to the first printer added, with no restart', async t => {
  const {f,call,address,projectId,stop,stderr}=await freshCompanion(t,{project:true});
  // The app's own copy is already where the placeholder points: nothing may reach it before a printer is listed.
  const mcp=await installAppMcp(f.root,'bambu-printer-mcp','1.1.119','setup-fields-bambu-printer-mcp-1.1.82.json');
  const NO_PRINTER='Add a printer in Settings › Printers first.';
  assert.deepEqual((await call('objects.printers')).result?.destinations,[]);
  const refused=await call('objects.estimate',{id:projectId});
  assert.equal(refused.error?.code,'conflict');assert.equal(refused.error.message,NO_PRINTER);
  const checkRefused=await call('printer.check',{start:true});
  assert.equal(checkRefused.error?.code,'conflict');assert.equal(checkRefused.error.message,NO_PRINTER);
  // The phone's older handoff route and /v1/mcp say the same, over HTTP.
  const {request}=await import('node:http');
  const invitation=(await call('pairing.create')).result;
  const phone=await f.auth.exchange('owner@example.test',{code:invitation.code,deviceName:'Local fixture'});
  // A remote MCP client (`pair-mcp`: read is always granted).
  const client=await f.auth.exchange('owner@example.test',{code:(await f.auth.createPairing('owner@example.test',['mcp:read'])).code,deviceName:'MCP client'});
  const post=(device,path,type,body)=>new Promise((resolve,reject)=>{
    const req=request(address+path,{method:'POST',headers:{host:f.auth.host,'x-forwarded-host':f.auth.host,'x-forwarded-proto':'https','tailscale-user-login':'owner@example.test','x-scan-device':device.deviceId,
      authorization:`Bearer ${device.token}`,'content-type':type,'content-length':Buffer.byteLength(body)}},res=>{let text='';res.on('data',c=>text+=c);res.once('end',()=>resolve({status:res.statusCode,body:JSON.parse(text||'{}')}));});
    req.once('error',reject);req.end(body);
  });
  for(const [device,path,type,body] of [[phone,'/v1/printer-handoff/bundles','model/stl','solid m\nendsolid m\n'],[client,'/v1/mcp','application/json',JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})]]){
    const answer=await post(device,path,type,body);
    assert.equal(answer.status,409,path+' '+JSON.stringify(answer));assert.deepEqual(answer.body.error,{code:'no-printer',message:NO_PRINTER},path);
  }
  // Nothing printer-facing reached it (Settings may read its setup fields in the background).
  const before=(await readFile(join(mcp,'dist','calls.ndjson'),'utf8').catch(()=>'')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line).tool);
  assert.deepEqual(before.filter(tool=>tool!=='counterpart_setup_fields'),[],'the placeholder MCP saw no printer call');
  // Designing needs printer software, not a printer: the code engine row reaches the app's own copy (the placeholder)
  // with no printer added, and printing still asks for one.
  const cadBefore=(await call('cad.status',{},30000)).result?.cad;
  assert.equal(cadBefore?.state,'ready',JSON.stringify(cadBefore)+stderr());
  assert.equal((await call('objects.estimate',{id:projectId})).error?.message,NO_PRINTER);
  const added=await call('printers.add',{printer:{backend:'bambu-printer-mcp',printerType:'bambu',host:'192.0.2.10',serial:'01P00A000000001',model:'p1s',secret:'12345678'}},30000);
  assert.ok(added.result?.destinationId,JSON.stringify(added)+stderr());
  const listed=(await call('objects.printers')).result.destinations;
  assert.deepEqual(listed.map(item=>item.id),[added.result.destinationId]);
  const estimate=await call('objects.estimate',{id:projectId},60000);
  assert.equal(estimate.result?.seconds,3720,JSON.stringify(estimate)+stderr());
  // Once a printer is listed, the printer check reaches it as before.
  assert.ok((await call('printer.check',{start:true})).result,'printer.check starts');
  for(let i=0;i<200&&(await call('printer.check')).result?.state==='checking';i++)await new Promise(r=>setTimeout(r,50));
  const tools=(await readFile(join(mcp,'dist','calls.ndjson'),'utf8')).trim().split('\n').map(line=>JSON.parse(line).tool);
  assert.ok(tools.includes('counterpart_propose_filaments') && tools.indexOf('counterpart_propose_filaments') < tools.indexOf('slice_stl'), tools.join());
  assert.ok(tools.includes('slice_stl')&&tools.includes('inspect_print_file'),tools.join());
  assert.ok(tools.includes('get_printer_status'),tools.join());
  await stop();
});

// #834: the design tools follow the printer listed (here on mcp-3d-printer-server only), never the app's bambu copy.
test('the code engine row reaches the first printer added on a generic-only Mac', async t => {
  const {f,call,stop,stderr}=await freshCompanion(t);
  assert.equal((await call('cad.status')).result?.cad?.state,'unavailable');
  const mcp=await installAppMcp(f.root,'mcp-3d-printer-server','1.2.76','setup-fields-mcp-3d-printer-server-1.2.63.json');
  const added=await call('printers.add',{printer:{backend:'mcp-3d-printer-server',printerType:'octoprint',host:'192.0.2.20',secret:'abcdef0123456789'}},30000);
  assert.ok(added.result?.destinationId,JSON.stringify(added)+stderr());
  const cad=(await call('cad.status',{},30000)).result?.cad;
  assert.equal(cad?.state,'ready',JSON.stringify(cad)+stderr());
  const tools=(await readFile(join(mcp,'dist','calls.ndjson'),'utf8')).trim().split('\n').map(line=>JSON.parse(line).tool);
  assert.ok(tools.includes('cad_status'),tools.join());
  await stop();
});

test('long methods get their own socket deadline; everything else keeps 10 s', async () => {
  const {methodDeadlineMs} = await import('../dist/local-control.js');
  assert.equal(methodDeadlineMs('objects.correct', {}), 25000);
  assert.equal(methodDeadlineMs('objects.estimate', {}), 630000, 'its slice may take 600 s, after reading what it slices');
  assert.equal(methodDeadlineMs('objects.cancelPrint', {}), 730000, 'the printer question window (10 min) plus 2 min, plus 10 s');
  assert.equal(methodDeadlineMs('objects.get', {}), undefined);
  // Nov 6: a 57 MB STL for a starter's file Ask outlived the 10 s deadline; the Mac got no answer at all.
  assert.equal(methodDeadlineMs('objects.addFile', {}), 120000);
  // Nov 6, 14:43: printers.mcps missed 10 s on a busy Mac and Settings lost an MCP's row. It answers inside the Mac's 15 s.
  assert.equal(methodDeadlineMs('printers.mcps', {}), 13000);
});

// Nov 6: David's project page said "Something went wrong on your Mac." The companion had closed the Mac's request
// at its deadline without a word, then finished the work. Every refused or unfinished request now gets a code and
// a sentence, and the companion's log says which method and why.
test('a request past its deadline is answered timed-out, never dropped, and the refusal is logged',async t=>{
  const root=await mkdtemp('/tmp/stmc-');t.after(()=>rm(root,{recursive:true,force:true}));
  let finished=false;
  const server=await startLocalControl({path:join(root,'slow.sock'),timeoutMs:100,dispatch:async()=>{await new Promise(r=>setTimeout(r,400));finished=true;return {ok:true};}});
  t.after(()=>server.close());
  const logged=[];const original=console.error;console.error=(...args)=>logged.push(args.join(' '));t.after(()=>{console.error=original;});
  const reply=await wire(server.path,{v:1,id:randomUUID(),method:'objects.list',params:{}});
  assert.equal(reply.error.code,'timed-out');assert.match(reply.error.message,/took too long/);
  assert.ok(logged.some(line=>line.includes('objects.list')&&line.includes('timed-out')),logged.join('\n'));
  await new Promise(r=>setTimeout(r,500));assert.equal(finished,true,'the work itself goes on');
});
test('a connection past the limit is answered busy, never dropped; any refusal is logged with its code',async t=>{
  const root=await mkdtemp('/tmp/stmc-');t.after(()=>rm(root,{recursive:true,force:true}));
  let release;const held=new Promise(r=>release=r);
  let calls=0;
  const server=await startLocalControl({path:join(root,'busy.sock'),timeoutMs:5000,dispatch:async()=>{if(++calls<=16){await held;return {ok:true};}throw new Error('not a ControlFailure');}});
  t.after(()=>server.close());
  const logged=[];const original=console.error;console.error=(...args)=>logged.push(args.join(' '));t.after(()=>{console.error=original;});
  const waiting=Array.from({length:16},()=>wire(server.path,{v:1,id:randomUUID(),method:'objects.list',params:{}}));
  await new Promise(r=>setTimeout(r,200));
  const refused=await wire(server.path,{v:1,id:randomUUID(),method:'objects.list',params:{}});
  assert.equal(refused.error.code,'busy');assert.match(refused.error.message,/too many/);
  release();assert.ok((await Promise.all(waiting)).every(reply=>reply.result?.ok));
  const failed=await wire(server.path,{v:1,id:randomUUID(),method:'objects.list',params:{}});
  assert.equal(failed.error.code,'internal');
  assert.ok(logged.some(line=>line.includes('busy')),logged.join('\n'));
  assert.ok(logged.some(line=>line.includes('objects.list')&&line.includes('internal')),logged.join('\n'));
});

test('status.get names the Mac as people know it ("Mac mini"), as /healthz does',async t=>{
  const f=await fixture(t,{name:'Mac mini'});
  assert.equal((await f.call('status.get')).result.name,'Mac mini');
});

test('status.get names the host platform for desktop clients, as an added field', async () => {
  const {hostPlatform} = await import('../dist/local-control-services.js');
  assert.equal(hostPlatform('darwin'), 'macos');
  assert.equal(hostPlatform('linux'), 'linux');
  assert.equal(hostPlatform('win32'), 'other');
});

// #751: after every Mac update the companion's first status.get was refused (`unavailable`) and a later one timed out
// at 10 s, then it recovered by itself. Two causes, one per symptom: status.get listed paired devices as a store
// write, whose lock is taken once or refused, while the Mac app's other first calls (devices.list,
// liveActivity.tokens) listed them too; and it waited for the reconstruction tools' first check, which a new payload
// can take longer than 10 s to answer.
async function slowReadinessProbe(t, seconds) {
  const {resetReconstructionReadiness} = await import('../dist/objects/reconstruct.js');
  const root=await mkdtemp('/tmp/stmc-probe-');
  const probe=join(root,'linux-reconstruct');
  await writeFile(probe,`#!/bin/sh\nsleep ${seconds}\necho '{"ok":true,"versions":{"probe":"1"}}'\n`,{mode:0o755});
  const saved={linux:process.env.SCAN_TO_MAKE_LINUX_RECONSTRUCT,mac:process.env.SCAN_TO_MAKE_MAC_RECONSTRUCT};
  process.env.SCAN_TO_MAKE_LINUX_RECONSTRUCT=probe;process.env.SCAN_TO_MAKE_MAC_RECONSTRUCT=probe;
  resetReconstructionReadiness();
  t.after(async()=>{
    for(const [key,value] of [['SCAN_TO_MAKE_LINUX_RECONSTRUCT',saved.linux],['SCAN_TO_MAKE_MAC_RECONSTRUCT',saved.mac]]){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    resetReconstructionReadiness();await rm(root,{recursive:true,force:true});
  });
}
const objectsWithoutPrinters={printSettingsAvailable:false,printCopiesAvailable:false};

test('a cold status.get answers at once while the reconstruction check runs, says it is checking, then reports how it settled (#751)',async t=>{
  await slowReadinessProbe(t,1.5); // longer than this fixture's 1 s request deadline
  const f=await fixture(t,{objects:objectsWithoutPrinters});
  const started=Date.now();
  const first=await f.call('status.get');
  assert.ok(first.result,`refused: ${JSON.stringify(first.error)}`);
  assert.ok(Date.now()-started<500,`took ${Date.now()-started} ms`);
  assert.equal(first.result.capabilities.reconstructionReviewV1,false);
  assert.deepEqual(first.result.checking,['reconstructionReviewV1']);
  let later;
  for(const until=Date.now()+8000;Date.now()<until;await new Promise(r=>setTimeout(r,100))){
    later=await f.call('status.get');
    if(!later.result?.checking)break;
  }
  assert.ok(later.result,`refused: ${JSON.stringify(later.error)}`);
  assert.equal(later.result.checking,undefined);
  assert.equal(later.result.capabilities.reconstructionReviewV1,true);
});

test('the calls the Mac app makes first after an update all answer at once when they arrive together (#751)',async t=>{
  await slowReadinessProbe(t,1.5);
  const f=await fixture(t,{objects:objectsWithoutPrinters,liveActivityTokens:{list:async()=>({tokens:[]}),removeDevice:async()=>{}}});
  const invitation=(await f.call('pairing.create')).result;
  await f.auth.exchange('owner@example.test',{code:invitation.code,deviceName:'Phone'});
  const methods=[...Array(4).fill('status.get'),...Array(4).fill('devices.list'),...Array(4).fill('liveActivity.tokens'),'jobs.list','nearby.list','confirmations.list'];
  const started=Date.now();
  const replies=await Promise.all(methods.map(method=>f.call(method)));
  assert.ok(Date.now()-started<1000,`took ${Date.now()-started} ms`);
  replies.forEach((reply,index)=>assert.ok(reply.result,`${methods[index]} refused: ${JSON.stringify(reply.error)}`));
  for(const reply of replies.slice(0,4))assert.equal(reply.result.pairedDeviceCount,1);
  for(const reply of replies.slice(4,8))assert.equal(reply.result.devices.length,1);
});

test('/healthz answers at once while the reconstruction check runs, and says it is checking (#751)',async t=>{
  await slowReadinessProbe(t,1.5);
  const {startCompanionServer}=await import('../dist/server.js');
  const {request}=await import('node:http');
  const server=await startCompanionServer({port:0,objects:{...objectsWithoutPrinters,close:async()=>{}}});
  t.after(()=>server.close());
  const started=Date.now();
  const health=await new Promise((resolve,reject)=>{
    const req=request(server.url+'/healthz',res=>{let body='';res.on('data',chunk=>body+=chunk);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(body)}));});
    req.setTimeout(5000,()=>req.destroy(Error('test timeout')));req.once('error',reject);req.end();
  });
  assert.ok(Date.now()-started<500,`took ${Date.now()-started} ms`);
  assert.equal(health.status,200);
  assert.equal(health.body.capabilities.reconstructionReviewV1,false);
  assert.deepEqual(health.body.checking,['reconstructionReviewV1']);
});

test('app relaunch waits for projectless work and closes the last-poll race with a short admission hold', async t => {
  const {PrintGate, PrinterUpdatingError} = await import('../dist/printing/print-gate.js');
  const {localWork} = await import('../dist/printing/mcp-auto-update.js');
  let updating = false, settingUp = false, now = 100;
  const gate = new PrintGate(() => now);
  const sources = {gate, updates: {busy: () => updating}, cad: {current: () => ({state: settingUp ? 'setting-up' : 'ready'})}};
  const {call} = await fixture(t, {objects: {list: async () => []},
    appUpdate: {busy: () => !!localWork(sources), prepare: () => gate.prepareRestart(), restarting: () => gate.restarting()}});
  assert.deepEqual((await call('objects.list')).result, {objects: [], updateBusy: false});
  const release = gate.hold('phone');
  assert.deepEqual((await call('app.prepareUpdate')).result, {ready: false});
  assert.equal((await call('objects.list')).result.updateBusy, true);
  release();
  updating = true;
  assert.deepEqual((await call('app.prepareUpdate')).result, {ready: false});
  updating = false;
  settingUp = true;
  assert.deepEqual((await call('app.prepareUpdate')).result, {ready: false});
  settingUp = false;
  assert.deepEqual((await call('app.prepareUpdate')).result, {ready: true});
  assert.throws(() => gate.hold('other'), PrinterUpdatingError);
  assert.equal((await call('cad.setup')).error.code, 'conflict');
  assert.equal(gate.beginUpdate(['printer']), false);
  // An abandoned or refused relaunch cannot lock out the next print.
  now += 30_000;
  gate.hold('phone')();
  assert.equal(gate.beginUpdate(['printer']), true);
  assert.equal(gate.prepareRestart(), false);
  gate.endUpdate(['printer']);
});

test('a Mac without a project store still reports work to the updater and keeps its setup notice', async t => {
  const {call} = await fixture(t, {appUpdate: {busy: () => true, prepare: () => false, restarting: () => false}});
  assert.deepEqual((await call('objects.list')).result, {objects: [], objectsAvailable: false, updateBusy: true});
});

test('jobs.active reads only live work, independent of old records and pagination (#893)', async t => {
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const capture = await captureFixture(t, {
    async run(...args) {
      started.resolve();
      await resume.promise;
      return fakeRunner.run(...args);
    },
  });
  const history = Array.from({length: 60}, (_, i) => ({id:randomUUID(), status:i % 2 ? 'printed' : 'uncertain'}));
  let reads = 0;
  const store = new HandoffBundleStore(join(capture.root, 'bundles'));
  store.list = async () => { reads++; return history; };
  const f = await fixture(t, {
    capture:{storage:capture.storage, captures:capture.captures, scanProcessing:capture.store},
    captureDirectory:join(capture.root, 'captures'), printHandoff:{store},
  });
  assert.equal((await f.call('jobs.list')).result.items.length, 50);
  await capture.store.start(capture.input);
  try {
    await started.promise;
    await capture.projects.create({id:'second',brief:{object:'New scan', context:'', addition:''}});
    const next = await capture.captures.importCapture({projectId:'second',projectRevision:0,source:Buffer.from('another source')});
    await capture.store.start({projectId:'second',projectRevision:0,captureId:next.captureId});
    const active = (await f.call('jobs.active')).result;
    assert.deepEqual(active.items.map(row => [row.kind, row.projectName, row.status]), [
      ['cleanup', 'Box', 'running'],
      ['cleanup', 'New scan', 'queued'],
    ]);
    assert.equal(reads, 1, 'active work never opens the archive of printer handoffs');
  } finally {
    resume.resolve();
    await capture.store.wait();
  }
  assert.deepEqual((await f.call('jobs.active')).result, {items:[]});
  assert.equal(reads, 1);
  assert.equal((await f.call('jobs.list', {limit:100})).result.items.length, 62, 'the archive is still intact');
});

test('a failed companion close still drains every worker and the printer pool last', async () => {
  const {drainCompanion} = await import('../dist/companion-runtime.js');
  const steps = [];
  const record = name => { steps.push(name); };
  await assert.rejects(drainCompanion([
    () => { throw Error('fixture'); },
    async () => { await new Promise(resolve => setImmediate(resolve)); record('worker'); },
    async () => { throw Error('socket'); },
    () => record('events'),
  ], () => record('pool'), () => record('probes')), /shutdown failed/);
  assert.deepEqual(steps, ['events', 'worker', 'pool', 'probes']);
});

test('an already stopped owner never opens an HTTP or control listener', async () => {
  const {serveCompanion} = await import('../dist/companion-runtime.js');
  await serveCompanion(AbortSignal.abort());
});

test('invalid-request refusals log the failing method name and Zod issue path without leaking internals on the wire', async t => {
  const logged = [];
  t.mock.method(console, 'error', line => { logged.push(String(line)); });
  const f = await fixture(t);
  const reply = await f.call('objects.print', {
    id: randomUUID(),
    filaments: [{slot: 0, colour: 'not-a-hex', material: 'PLA', name: 'Black', filamentId: 'GFA00', destinationId: 'current'}],
  });
  assert.equal(reply.error.code, 'invalid-request');
  assert.equal(reply.error.message, 'Update Counterpart on this Mac, then try again.');
  assert.equal(logged.some(line => line.includes('control objects.print refused: invalid-request') && line.includes('filaments.0.colour')), true, `expected method and Zod issue path in log, got: ${logged.join(' | ')}`);
});

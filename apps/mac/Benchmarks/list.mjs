// Run only against a synthetic service under mkdtemp. The benchmark uses the
// real control socket and Swift client. A fixture draw writes no real images.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
const [client, path, n = '80', steps = '12', passes = '6', activities = '20'] = process.argv.slice(2);
const dist = path ? resolve(path) : fileURLToPath(new URL('../../../services/companion/dist', import.meta.url));
for (const value of [n,steps,passes,activities]) assert(Number.isSafeInteger(+value) && +value > 0);
let reads = 0, stats = 0, draws = 0, rows = 0, requests = 0;
for (const name of ['readFile','open','stat','lstat']) {
  const fn = fs[name];
  fs[name] = (...args) => {
    if (name === 'readFile' || name === 'open') { if (String(args[0]).endsWith('/object.json')) reads++; }
    else stats++;
    return fn(...args);
  };
}
syncBuiltinESMExports();
const {EventLog} = await import(join(dist,'events/log.js'));
const {ObjectStore} = await import(join(dist,'objects/store.js'));
const {ObjectService} = await import(join(dist,'objects/service.js'));
const {startLocalControl} = await import(join(dist,'local-control.js'));
const {createControlDispatcher} = await import(join(dist,'local-control-services.js'));

async function drain(service) {
  await service.picturesDrawn();
  // Earlier builds drained only the current pictures, not sealed designs.
  while (process.getActiveResourcesInfo().some(k => k.startsWith('FSReq'))) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
const root = await fs.mkdtemp('/tmp/Counterpart-');
let server, child, closed, service, events;
try {
  const store = new ObjectStore(join(root,'objects'));
  let sample;
  // Sealed versions plus a long pass history. One larger multi-part project.
  for (let i=0; i<Number(n); i++) {
    const {id} = await store.create('Scan example '+i);
    if (i === 0) sample = id;
    const dir = store.dir(id);
    const versions = [];
    for (let j=0; j<(i===0 ? 8 : 1); j++) {
      const key = randomUUID(), model = 'versions/'+key+'/model.stl';
      await fs.mkdir(join(dir, 'versions',key), {recursive:true});
      await fs.writeFile(join(dir,model), 'STL');
      versions.push({id:key, sealedAtMs:j, modelSha256:'a'.repeat(64), result:{model, renders:[]}});
    }
    await fs.mkdir(join(dir, 'current'));
    await fs.writeFile(join(dir,'current/model.stl'), 'STL');
    const parts = [];
    if (!i) for(let k=0;k<93;k++) {
      const mesh = 'current/part-'+k+'.stl';
      await fs.writeFile(join(dir,mesh),'STL');
      parts.push({mesh,name:'Part '+k,colour:'#123456'});
    }
    await store.update(id, o => ({...o, title:i?'Project '+i:'Sample 0', state:'ready', versions,
      current:{model:'current/model.stl', renders:[], sizeMm:[20,25,30], ...(parts.length?{parts}:{})},
      passes:Array.from({length:+passes}, (_,j) => ({startedAtMs:j,status:'done',endedAtMs:j+1,
        activity:Array.from({length:+activities}, (_,atMs)=>({atMs,kind:'message',text:'progress '.repeat(15)}))}))}));
  }
  const drawPicture = async (_dir, _spec, output) => { draws++; await fs.writeFile(output,'png'); return true; };
  const open = () => new ObjectService({store:new ObjectStore(store.root), drawPicture});
  // Pre-existing on-disk pictures. No service cache is carried into the run.
  const seed = open();
  await seed.list();
  await drain(seed);
  assert.equal(draws, +n*2+7);
  await seed.close();
  // The already-upgraded startup path in server-cli, not a GUI launch.
  const eventsPath = join(root,'events.ndjson');
  const event = JSON.stringify({v:1,id:randomUUID(),type:'project.updated',projectId:sample,
    seq:1,at:new Date().toISOString(),data:{keys:['picture']}});
  await fs.writeFile(eventsPath,(event+'\n').repeat(20000));
  const fresh = new ObjectStore(store.root);
  reads=stats=0;
  const start = performance.now(), cpu = process.cpuUsage();
  await fresh.migrateVersions({eventsPath});
  await fresh.recoverInterrupted({keepPrinting:true});
  let report;
  // An in-memory monitor report can change without touching object.json.
  const printers = {nameOf:()=> 'Fixture', lastReport:()=>report, list:()=>({destinations:[]})};
  service = new ObjectService({store:fresh, drawPicture, printers});
  await service.resume();
  const used = process.cpuUsage(cpu);
  console.log(JSON.stringify({phase:'recovery',wall:performance.now()-start,nodeCPU:(used.user+used.system)/1000,reads,stats}));
  let tick = 0, busy = false, monitor = false, progress = -1;
  events = await new EventLog(join(root,'live.ndjson'), {context:async()=>({title:'Fixture'})}).open({prune:false});
  const dispatch = createControlDispatcher({
    auth:{transport:'lan', listDevices:async()=>[]}, companionVersion:'test', objects:service, events,
    modelAccess:{get:()=>({version:1, revision:randomUUID(),choice:{kind:'none'}})},
  });
  server = await startLocalControl({path:join(root,'control.sock'),dispatch:async (method, params) => {
    requests++;
    if (busy && method === 'objects.list') {
      // The monitor has stored one new report between reads. Include persistence.
      progress = ++tick % 100;
      await store.update(sample, o=>({...o, title:'Sample '+tick, state:'printing',
        print:{bundleId:'bundle', destination:{id:'fixture',name:'Fixture'}, printerStatus:{state:'RUNNING',percent:progress,checkedAtMs:Date.now()}}}));
    }
    if (monitor && method === 'objects.list') {
      progress = (progress+1)%100;
      report = {state:'printing', observedAt:new Date().toISOString(), job:{progress}};
    }
    const answer = await dispatch(method,params);
    if(method==='objects.list') rows += answer.objects.length;
    return answer;
  }});
  child = spawn(resolve(client), [server.path], {stdio:['pipe','pipe','inherit'], env:{HOME:root, CFFIXED_USER_HOME:root}});
  closed = once(child,'close');
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const phases = [['cold',1], ['visible',+steps], ['relay',+steps], ['busy',+steps],
    ['monitor',+steps], ['steady',+steps], ['hidden',1]];
  if (process.argv.includes('--idle')) phases.push(...Array(9).fill(['hidden',1]));
  for (const [phase, count] of phases) {
    busy = phase==='busy';
    monitor = phase==='monitor';
    draws=reads=stats=rows=requests=0;
    const usage = process.cpuUsage(), samples = [];
    for(let i=0;i<count;i++) {
      child.stdin.write(phase+'\n');
      const line = await lines.next();
      assert(!line.done, 'Mac client exited before returning a snapshot');
      const sample = JSON.parse(line.value);
      assert.equal(sample.projects, +n);
      assert.equal(sample.sample,'Sample '+tick);
      assert.equal(sample.progress,progress);
      samples.push(sample);
      // Polling normally leaves time for both queues to finish between
      // reads. For the burst stress run, settle once at the end instead.
      if (!process.argv.includes('--burst')) await drain(service);
    }
    // Include the CPU and work of the queued gallery jobs. Report only actual
    // refresh latency from Swift, excluding the test drain's settling delay.
    await drain(service);
    assert.equal(draws, 0);
    if (phase === 'hidden') assert.equal(requests, 1);
    const used = process.cpuUsage(usage);
    const avg = key => samples.reduce((n,s)=>n+s[key],0)/count;
    console.log(JSON.stringify({phase,count, wall:avg('wall'), macCPU:avg('cpu'),
      nodeCPU:(used.user+used.system)/1000/count, macPeakMB:samples.at(-1).rssPeak/2**20,
      nodeRSS:process.memoryUsage.rss()/2**20, reads, stats, draws, requests, rows, changes:avg('changes'),
      handles:process.getActiveResourcesInfo().sort()}));
  }
} finally {
  if (child) { child.stdin.end(); await closed; }
  events?.close();
  await server?.close();
  await service?.close();
  const leftovers = (await fs.readdir(root,{recursive:true})).filter(path =>
    path.endsWith('.drawing.png') || path.includes('.companion-instance-lock') || path.endsWith('.sock'));
  await fs.rm(root, {recursive:true,force:true});
  assert.deepEqual(leftovers, []);
  if (child) assert.equal(child.exitCode,0);
}

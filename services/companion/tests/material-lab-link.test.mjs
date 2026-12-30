import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {labState, materialLabRequest, labToken, runLab, designSpares} from '../dist/objects/material-lab.js';
import {compactStock,designInventory} from '../dist/touchup/touchup.js';

const printer='4'.repeat(64);
const news=(n,colour='#838484')=>({material:'ASA',name:'Brand ASA',id:randomUUID(),colour,notes:'Lot '+n});
const tagged=(n=1)=>({material:'ASA',colour:'#838484',slot:0,label:'Left',feed:'auto',name:'Brand ASA',spoolTag:'spool-'+String(n).repeat(32)});
const testDefinition={title:'Load test',id:'creep',model:'soft.stl',instrument:'Scale',instructions:'Measure the response.',
  columns:['s','mm','N'],minRows:3,paired:false,precision:true};
const setup={axis:'X',nozzleMm:'0.4',layerMm:'0.2',ambientC:'23',process:'Dry, 3 walls'};
function workshop() {
  const s={enabled:true,records:[]};
  let state=labState.parse(s);
  const spools=[news(1),news(2)];
  const deps={
    destinationId:'workshop',destinations:[{id:'workshop',name:'Workshop'}],
    settings:{lab:async()=>structuredClone(state),spares:async()=>structuredClone(spools),changeLab:async change=>state=labState.parse(change(state))},
    feeds:async()=>[tagged()],identity:()=>printer,changed:async()=>{},
    call:async (_,args)=>{
      if(args.action==='catalog') return {status:'lab',schema:'cad-materials/1',tests:[testDefinition,{...testDefinition,id:'flex',paired:true}],
        estimates:spools.map(s=>s.name)};
      const rows=args.readings.split('\n').map(r=>r.split(' ').map(Number));
      const referenceInput=rows[0][2];
      return {status:'observation',schema:'cad-materials/1',observation:{test:args.test,count:3,summary:'End readout 8.518',limits:'Bench only',
        regime:'Hold '+referenceInput+' N',setup:args.setup,geometry:'50 mm',reusable:!!args.setup,referenceInput,trace:rows.map(([s,d])=>[s,d])}};
    }
  };
  const run=(action,params={})=>runLab(materialLabRequest.parse({action,destinationId:'workshop',...params}),deps);
  const stock=()=>designSpares(spools,state,printer);
  const token=labToken(printer,spools[0]),partnerToken=labToken(printer,spools[1]);
  const entry={token,test:'creep',source:'0.001 g balance',conditions:'Room, 23 C',setup,readings:'0 1 3\n60 2 3\n120 8.518 3'};
  return {deps,run,spools,entry,stock,token,partnerToken};
}

test('measurements on tagged rolls require opt-in, a unique identity and a matching physical feed',async()=>{
  const {run,entry,deps,stock,token}=workshop();
  const head={printerToken:printer}, match={...head,token};
  const printerView=(loaded=[tagged()])=>designInventory({inventory:'reported',loaded},stock());
  await run('record',entry);
  assert.equal(printerView().printer.loaded[0].observations,undefined);
  const {feeds}=await run('feeds',head);
  assert.equal(feeds.length,1);
  assert.match(feeds[0].feedToken,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(feeds[0].label,/spool-/);
  const assignment={...match,feedToken:feeds[0].feedToken};
  deps.feeds=async()=>[tagged(2)];
  await assert.rejects(run('link',assignment),/changed/);
  deps.feeds=async()=>[tagged(),{...tagged(),slot:1},{...tagged(2),slot:2,spoolTag:undefined}];
  // Duplicate tags cannot be linked. A separate untagged feed is a manual choice only.
  const choices=(await run('feeds',head)).feeds;
  assert.equal(choices.length,1);
  assert.match(choices[0].label,/Manual/);
  deps.feeds=async()=>[tagged()];
  const linked=await run('link',assignment);
  assert.equal(linked.spools[0].linkedFeed,feeds[0].label);
  assert.equal(printerView().printer.loaded[0].observations[0].trace[2][1],8.518);
  assert.equal(printerView().sparesOnHand[0].alsoLoaded,0);
  const compact=compactStock(printerView());
  assert.deepEqual(compact.printer.loaded[0].tests,['creep']);
  assert.doesNotMatch(JSON.stringify(compact),/8\.518|trace|linkedFeedToken|observations/);
  for (const feed of [tagged(2),{...tagged(),slot:4},{...tagged(),material:'PCTG'},{...tagged(),colour:'#FFFFFF'}])
    assert.equal(printerView([feed]).printer.loaded[0].observations,undefined);
  assert.equal(printerView([tagged(),{...tagged(),slot:4}]).printer.loaded[0].observations,undefined);
  await run('enable',{enabled:false});
  assert.equal(printerView().printer.loaded[0].observations,undefined);
  await assert.rejects(run('feeds',head),/Turn on/);
  await run('enable',{enabled:true});
  await run('unlink',match);
  assert.equal(printerView().printer.loaded[0].observations,undefined);
  assert.equal(stock()[0].observations.length,1);
});

test('control, setup, both spool roles and revisions qualify reuse independently',async()=>{
  const {run,entry,spools,stock,token,partnerToken}=workshop();
  await run('record',entry);
  await run('record',entry);
  await run('record',{...entry,readings:entry.readings.replaceAll(' 3',' 4')});
  await run('record',{...entry,setup:{...setup,layerMm:'0.12'}});
  await run('record',{...entry,setup:undefined});
  await run('record',{...entry,test:'flex',partnerToken});
  assert.equal(stock()[0].observations.length,4);
  const repeated=stock()[0].observations.at(-1);
  assert.equal(repeated.otherRuns.length,1);
  assert.notEqual(repeated.recordId,repeated.otherRuns[0].recordId);
  assert.equal(stock()[0].observations[0].position,'A');
  assert.equal(stock()[1].observations[0].position,'B');
  assert.equal(stock()[1].observations[0].recordId,stock()[0].observations[0].recordId);
  assert.deepEqual(stock()[0].observations.map(o=>o.referenceInput),[3,3,4,3]);
  spools[0].notes='Lot C';
  assert.equal(stock()[0].observations,undefined);
  assert.equal(stock()[1].observations,undefined);
  spools[0].notes='Lot 1';
  const next=await run('renew',{token,printerToken:printer});
  assert.notEqual(next.spools[0].token,token);
  assert.equal(next.records.length,6);
  assert.ok(next.records.every(x=>!x.active));
  assert.equal(stock()[1].observations,undefined);
  await assert.rejects(run('record',entry),/spool selection/);
});
test('a stale answer cannot survive an in-flight spool or measurement change',async()=>{
  for(const field of ['lot','lab']){
    const {deps,run,spools,token}=workshop();
    deps.ask=async()=>{
      if(field==='lot')spools[0].notes='Lot replacement';
      else await deps.settings.changeLab(s=>({...s,enabled:false}));
      return {answer:'stale'};
    };
    await assert.rejects(run('ask',{printerToken:printer,token,question:'Assess these loads.'}),/changed/);
  }
});


test('reassigning one tag in a different slot retires its prior link',async()=>{
  const {run,entry,token,partnerToken,stock,deps}=workshop();
  const head={printerToken:printer};
  const bind=async(token,feed)=>{
    deps.feeds=async()=>[feed];
    const {feeds:[{feedToken}]}=await run('feeds',head);
    return run('link',{...head,token,feedToken});
  };
  await run('record',entry);
  await run('record',{...entry,token:partnerToken,source:'Second'});
  const first=tagged(),second={...first,slot:2};
  const at=loaded=>designInventory({inventory:'reported',loaded:[loaded]},stock()).printer.loaded[0];
  await bind(token,first);
  assert.equal(at(first).observations[0].source,entry.source);
  const bound=await bind(partnerToken,second);
  assert.equal(bound.spools[0].linkedFeed,undefined);
  assert.equal(at(first).observations,undefined);
  assert.equal(at(second).observations[0].source,'Second');
  assert.equal((await deps.settings.lab()).links.length,1);
});

test('instrument error and observed scatter survive record, history and matching design stock without becoming conditions',async()=>{
  const {run,deps,stock,entry}=workshop();
  const original=deps.call;
  const metrics=[{quantity:'Travel',unit:'mm',mean:2,min:1,max:3,boundedMin:.95,boundedMax:3.05,sampleSd:1}];
  const errorSpec={inputs:'s, travel mm, load N',absolute:[.1,.05,.01]};
  deps.call=async(...args)=>{
    const result=await original(...args);
    if(result.observation)Object.assign(result.observation,{metrics,errorSpec});
    return result;
  };
  await run('record',entry);
  const r=(await deps.settings.lab()).records[0];
  assert.deepEqual(r.errorSpec,errorSpec);
  assert.deepEqual(r.metrics,metrics);
  const saved=stock()[0].observations[0];
  assert.deepEqual(saved.errorSpec,errorSpec);
  assert.deepEqual(saved.metrics,metrics);
  assert.deepEqual(saved.setup,entry.setup);
  await run('enable',{enabled:false});
  assert.equal(stock()[0].observations,undefined);
});

test('a broad feed class preserves the linked formulation, finish and recipe identity',async()=>{
  const {checkLibraryProfiles}=await import('../dist/objects/filament-library.js');
  const {deps,run,spools,stock}=workshop();
  Object.assign(spools[0],{name:'Nylon 612',vendor:'House brand',material:'PA612-CF',finish:'Matte',opacity:'opaque'});
  Object.assign(spools[1],{name:'PETG',vendor:'Bambu',material:'PETG',finish:'Translucent',opacity:'translucent'});
  const feed={...tagged(),name:'Tray one',material:'PA-CF'};
  deps.feeds=async()=>[feed];
  let labels;
  const call=deps.call;
  deps.call=async(id,args)=>{
    if(args.action==='catalog')labels=args.spools;
    return call(id,args);
  };
  deps.profiles=async(_id,loaded,library)=>checkLibraryProfiles({
    async feedCompatibility(q) {
      assert.equal(q.loaded[0].material,'PA-CF');
      assert.equal(q.sparesOnHand[0].material,'PA612-CF');
      return {status:'feed_classes',indices:[[0]]};
    },
  },loaded,library);
  const head={printerToken:printer};
  const {feeds}=await run('feeds',head);
  await run('link',{...head,token:labToken(printer,spools[0]),feedToken:feeds[0].feedToken});
  assert.deepEqual(labels.map(({finish,opacity})=>[finish,opacity]),[['Matte','opaque'],['Translucent','translucent']]);
  const data=designInventory({loaded:[feed]},stock());
  for(const view of [data,compactStock(data)]) {
    const first=view.printer.loaded[0];
    assert.equal(first.material,'PA612-CF');
    assert.equal(first.reportedMaterial,'PA-CF');
    assert.equal(first.vendor,'House brand');
    assert.equal(first.name,'Nylon 612');
    assert.equal(first.linked,true);
    assert.equal(view.sparesOnHand[0].alsoLoaded,0);
  }
});

test('an explicit untagged feed link is session-local and does not reactivate after an observed replacement',async()=>{
  const {run,entry,deps,stock,token}=workshop();
  const manual={...tagged(),spoolTag:undefined,filamentId:'GENERIC',nameSource:'manual'};
  const head={printerToken:printer};
  const actual=loaded=>designInventory({inventory:'reported',loaded},stock()).printer.loaded;
  deps.feeds=async()=>[manual,{...manual,slot:2}];
  await run('record',entry);
  assert.equal(actual([manual])[0].observations,undefined);
  const {feeds}=await run('feeds',head);
  assert.equal(feeds.length,2);
  const assignment={...head,token,feedToken:feeds[0].feedToken};
  assert.match(feeds[0].label,/Manual/);
  const linked=await run('link',assignment);
  assert.equal(linked.spools[0].linkedFeed,feeds[0].label);
  const seen=actual([manual,{...manual,slot:2}]);
  assert.equal(seen[0].observations[0].test,'creep');
  assert.equal(seen[1].observations,undefined);
  assert.equal(seen[0].nameSource,'manual');
  assert.doesNotMatch(JSON.stringify(seen[0]),/manualLink|linkedFeedToken/);
  const saved=await deps.settings.lab();
  const stale=structuredClone(saved);
  stale.links[0].manualSession=randomUUID();
  assert.equal(designSpares(await deps.settings.spares(),stale,printer)[0].linkedFeedToken,undefined);
  assert.equal(actual([{...manual,name:'New batch'}])[0].observations,undefined);
  assert.equal(actual([manual])[0].observations,undefined);
  await run('link',assignment);
  assert.ok(actual([manual])[0].linked);
  actual([]);
  assert.equal(actual([manual])[0].observations,undefined);
  assert.equal(stock()[0].observations[0].test,'creep');
  deps.feeds=async()=>[manual,{...manual,material:'PETG'}];
  assert.deepEqual((await run('feeds',head)).feeds,[]);
});

test('linking trusts a checked physical product across a different recipe ID, never a stale grade',async()=>{
  const {checkLibraryProfiles}=await import('../dist/objects/filament-library.js');
  const {run,entry,deps,stock,spools}=workshop();
  const spool=Object.assign(spools[0],{vendor:'Bambu Lab',name:'PA6-CF',material:'PA6-CF',
    filamentId:'GFN98',basePreset:'Generic PA-CF',source:'manual'});
  const token=labToken(printer,spool);
  const feed={...tagged(),material:'PA-CF',profileSource:'rfid',filamentId:'GFN05'};
  deps.feeds=async()=>[feed];
  const view=()=>designInventory({inventory:'reported',loaded:[feed]},stock()).printer.loaded[0];
  const opts={printerToken:printer};
  await run('record',{...entry,token});
  const {feeds}=await run('feeds',opts);
  const match={...opts,token,feedToken:feeds[0].feedToken};
  await assert.rejects(run('link',match),/differ/);
  let approved=false;
  const runner={feedCompatibility:async q=>{
    assert.equal(q.link,true);
    assert.equal(q.loaded[0].profileSource,'rfid');
    assert.equal(q.loaded[0].filamentId,'GFN05');
    assert.equal(q.sparesOnHand[0].filamentId,'GFN98');
    return {status:'feed_classes',indices:[approved?[0]:[]]};
  }};
  deps.profiles=(_,loaded,saved)=>checkLibraryProfiles(runner,loaded,saved,true);
  await assert.rejects(run('link',match),/can’t be used/);
  assert.equal(view().linked,undefined);
  approved=true;
  await run('link',match);
  assert.equal(view().observations[0].trace[2][1],8.518);
  assert.equal(view().material,'PA6-CF');
  assert.equal(view().reportedMaterial,'PA-CF');
  assert.equal(view().filamentId,'GFN05');
  spool.name='PA12-CF';
  assert.equal(view().observations,undefined);
});

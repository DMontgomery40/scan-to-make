import test from 'node:test';
import assert from 'node:assert/strict';
import {adoptProcess, designedProcess, designProcessIdentity, processExplanation} from '../dist/objects/design-process.js';

const sourceSha256='a'.repeat(64), printerKey='printer-1';
const source={modelHash:sourceSha256,printerKey,selection:{model:'fixture',nozzleDiameterMm:0.6}};
const machine={model:'Fixture',nozzleDiameterMm:0.6};
const slice=(slicer,plateIndex=0,target=machine)=>({sourceSha256,plateIndex,slicer,machine:target});
const adopt=(slices,prev,fields={})=>adoptProcess({status:prev?'unchanged':'done',designPrinterKey:printerKey,
  ...(slices?{designSlices:slices}:{}),...fields},sourceSha256,prev);
const read=(current,plateIndex=0,binding=source,controls={},fields={})=>designedProcess({
  current,publishedSelection:{plateIndex},kind:'fit',...fields},binding,controls);

test('the last accepted settings for each plate survive unchanged geometry, including a reset',()=>{
  const initial=adopt([slice({wallLoops:2}),slice({wallLoops:7},3)]);
  const revised=adopt([slice({wallLoops:4})],initial);
  assert.notEqual(designProcessIdentity(initial),designProcessIdentity(revised));
  assert.equal(read(revised).wallLoops,4);
  assert.equal(read(adopt(undefined,revised)).wallLoops,4);
  assert.equal(read(revised,3).wallLoops,7);
  assert.deepEqual(read(revised,1),{});
  assert.equal(read(initial).wallLoops,2);
  const reset=adopt([slice({})],revised);
  assert.deepEqual(read(reset),{});
  assert.equal(read(reset,3).wallLoops,7);
  assert.deepEqual(adopt([slice({},3)],reset),{});
  assert.deepEqual(adoptProcess({status:'done'},'b'.repeat(64),initial),{});
  for(const status of ['capped','failed','cancelled'])
    assert.deepEqual(read(adopt([slice({wallLoops:9})],undefined,{status})),{});
});

test('comparison slices do not leak to a different printer, nozzle, plate, or published file',()=>{
  const process=adopt([slice({quality:'fine',strength:'max',layerHeightMm:0.24})]);
  assert.equal(read(process).strength,'max');
  assert.deepEqual(read(process,0,{...source,printerKey:'second-printer'}),{});
  assert.deepEqual(read(process,0,{...source,selection:{...source.selection,model:'different'}}),{});
  assert.deepEqual(read(process,0,{...source,selection:{...source.selection,nozzleDiameterMm:0.2}}),{});
  assert.deepEqual(read(process,0,{...source,modelHash:'c'.repeat(64)}),{});
  for(const fields of [{kind:'published'},{publishedSelection:{sliced:true}},{specimen:{}}])
    assert.deepEqual(read(process,0,source,{},fields),{});
  for(const field of ['repetitions','pauseAtLayers','filamentNozzles','loadFilaments','templateName','designMinimums']){
    assert.deepEqual(read(adopt([slice({wallLoops:4,[field]:'untrusted'})])),{});
  }
});

test('final declaration overrides tested intent, tested intent overrides auto suggestion on only its own plate',()=>{
  const final={goals:['smooth-top'],direction_deg:72}, tested={goals:['clear-through'],clear_slots:[2]};
  const data=[slice({processIntent:tested,enableSupport:true,supportType:'tree(auto)'})];
  const suggested=adopt(data,undefined,{processIntent:final,processSuggested:true});
  assert.deepEqual(read(suggested).processIntent,tested);
  assert.deepEqual(read(suggested,1).processIntent,final);
  const explicit=adopt(data,suggested,{processIntent:final,supports:{enabled:false}});
  assert.deepEqual(read(explicit),{processIntent:final,enableSupport:false});
  assert.deepEqual(read(adopt(undefined,explicit)),read(explicit));
});

test('Standard explains the designed defaults and Strong forwards independent design minimums to the MCP',()=>{
  const process=adopt([slice({quality:'fine',strength:'max',wallLoops:7})]);
  assert.match(processExplanation(read(process)),/Standard.*fine.*7 walls.*max/);
  assert.deepEqual(read(process,0,source,{quality:'draft'}),{strength:'max',wallLoops:7});
  assert.deepEqual(read(process,0,source,{strength:'strong'}),{quality:'fine',designMinimums:{strength:'max',wall_loops:7}});
  assert.deepEqual(read(adopt([slice({strength:'standard',quality:'standard'})])),{});
});



test('a second machine comparison or a refusal on it cannot erase the working setup',()=>{
  const alternative={...machine,model:'second'}, smaller={...machine,nozzleDiameterMm:0.2};
  const primary=slice({wallLoops:4}), other=slice({wallLoops:7},0,alternative);
  const both=adopt([primary,other,slice({wallLoops:3},0,smaller)]);
  assert.equal(read(both).wallLoops,4);
  assert.equal(read(both,0,{...source,selection:smaller}).wallLoops,3);
  assert.equal(read(both,0,{...source,selection:alternative}).wallLoops,7);
  assert.deepEqual(read(both,0,{...source,selection:{}}),{});
  const clear=adopt([slice({},0,alternative)],both);
  assert.equal(read(clear).wallLoops,4);
  assert.deepEqual(read(clear,0,{...source,selection:alternative}),{});
  assert.equal(read(adopt([other],adopt([primary]))).wallLoops,4);
  assert.equal(read(adopt([slice({wallLoops:9},0,{...machine,model:'FIXTURE'})],both)).wallLoops,9);
});

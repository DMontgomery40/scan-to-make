import test from 'node:test';
import assert from 'node:assert/strict';
import {engineeringEvidence} from '../dist/objects/engineering-answer.js';

test('an unanswered or out-of-model case keeps its status, including alongside a usable calculation',()=>{
  const rows=[['beam','unknown'],['section','outside_model'],['estimate','estimate'],['lab','observed'],
    ['stock','stock'],['fit','screen'],['transfer','unavailable'],['lab','invalid_readings'],['service','no_matched_test']];
  const log=rows.map(([operation,status])=>JSON.stringify({operation,status,input:{},
    output:operation==='stock'?{candidates:[{observations:[{recordId:'stale',reusable:false}]}]}:{status}})).join('\n');
  const {calculations,notice}=engineeringEvidence(log);
  assert.equal(calculations.length,rows.length);
  for(const [index,[name,status]] of rows.entries())assert.equal(calculations[index].title,name+' · '+status.replaceAll('_',' '));
  assert.match(notice,/beam.*unknown/);
  assert.match(notice,/section.*outside model/);
  assert.match(notice,/transfer.*unavailable/);
  assert.match(notice,/lab.*invalid readings/);
  assert.match(notice,/service.*no matched test/);
  assert.doesNotMatch(notice,/fit|estimate|observed/);
});

test('missing or truncated evidence is explicit and cannot be mistaken for a successful result',()=>{
  const {calculations,notice}=engineeringEvidence('{"operation":"beam","status":"screen","input":{},"output":{"status":"unknown"}}\ntruncated');
  assert.match(notice,/incomplete/i);
  assert.doesNotMatch(JSON.stringify(calculations),/beam · screen/);
  assert.deepEqual(engineeringEvidence('').calculations,[]);
});

test('engine limitations remain alongside estimates, including the scope of a hold and clipped curves',()=>{
  const rows=[{operation:'beam',status:'estimate',limits:['Sustained response is unresolved.']},
    {operation:'flexure',status:'outside_measured_curve'}];
  const r=engineeringEvidence(rows.map(row=>JSON.stringify({...row,input:{},output:{status:row.status}})).join('\n'));
  assert.match(r.notice,/sustained response is unresolved/i);
  assert.match(r.notice,/outside measured curve/i);
  assert.match(r.calculations[0].detail,/Sustained response/);
  assert.match(engineeringEvidence('').notice,/no .*calculation/i);
});

test('a library question uses the linked feed even when a different loaded spool looks the same',async()=>{
  const {questionInventory}=await import('../dist/touchup/touchup.js');
  const {feedToken,designSpares}=await import('../dist/objects/material-lab.js');
  const spool={material:'TPU',colour:'#202020',name:'TPU dark'};
  const printer={inventory:'reported',loaded:[{...spool,slot:3,spoolTag:'spool-a1'}, {...spool,slot:8,spoolTag:'spool-b2'}]};
  const explicit={...spool,linkedFeedToken:feedToken(printer.loaded[1]),observations:[{test:'flex'}]};
  const linked=questionInventory(printer,[explicit],[0,null]);
  assert.deepEqual(linked.selection,{index:1,slot:8,location:'loaded',match:'linked',...spool});
  assert.equal(linked.inventory.printer.loaded[0].observations,undefined);
  assert.equal(linked.inventory.printer.loaded[1].observations[0].test,'flex');
  const alias=questionInventory(printer,[{...spool,observations:[{test:'bend'}]}],[0,null]);
  assert.equal(alias.selection.match,'display_only');
  assert.ok(alias.inventory.printer.loaded.every(f=>!f.observations));
  const loose=questionInventory(printer,[spool],[null,null]);
  assert.equal(loose.selection.location,'spare');
  const diameters=designSpares([1.75,2.85].map((diameterMm,i)=>({...spool,id:String(i),settings:{diameterMm}})));
  const rolls=questionInventory(printer,diameters);
  assert.deepEqual(rolls.inventory.sparesOnHand.map(s=>s.strandMm),[1.75,2.85]);
  assert.equal(rolls.selection.strandMm,1.75);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {slicedFacts} from '../dist/slice-estimate.js';

// The estimate, settings and plates of a sliced file come from the MCP's inspect_print_file `sliced`
// (bambu-printer-mcp 1.1.63+, mcp-3d-printer-server 1.2.36+); Counterpart never reads slicer files.
test('reads the plate estimate, slice settings and plate count the MCP reports for the exact file', () => {
  assert.deepEqual(slicedFacts({sliced: {plate_count: 2, estimate: {seconds: 3420, grams: 19.2},
    settings: {layer_height_mm: 0.12, sparse_infill_percent: 25, wall_loops: 4, layer_count: 183, future: 1}}}),
  {plateCount: 2, estimate: {seconds: 3420, grams: 19.2}, settings: {layerHeightMm: 0.12, infillPercent: 25, wallLoops: 4, layers: 183}});
  assert.deepEqual(slicedFacts({sliced: {estimate: {grams: 1}, settings: {}}}), {estimate: {grams: 1}, settings: {}});
});

test('an MCP without them, or with values that are not amounts, gives no estimate rather than a guess', () => {
  assert.deepEqual(slicedFacts(undefined), {settings: {}});
  assert.deepEqual(slicedFacts({artifact: {sha256: 'x'}}), {settings: {}}, 'an MCP from before `sliced`');
  assert.deepEqual(slicedFacts({sliced: {plate_count: 1.5, estimate: {seconds: -1, grams: 'lots'}, settings: {wall_loops: 2.5, layer_height_mm: Infinity}}}), {settings: {}});
});

test('construction notes must match the selected file, use plain bounded text and stay out of approval',async()=>{
  const {constructionNote}=await import('../dist/slice-estimate.js');
  const sha='a'.repeat(64);
  const input=text=>({manufacturing_report:{artifact_sha256:sha,resolved_process:{construction_note:text}}});
  const note='Plate defaults · two perimeters.';
  assert.equal(constructionNote(input(note),sha),note);
  const selected=input(note);
  assert.equal(constructionNote(selected,sha,1),undefined);
  selected.manufacturing_report.plate_index=1;
  assert.equal(constructionNote(selected,sha,1),note);
  assert.equal(constructionNote(selected,sha,0),undefined);
  assert.equal(constructionNote({inspection:input(note)},sha),note);
  assert.equal(constructionNote(input(note),'f'.repeat(64)),undefined);
  for(const text of ['x'.repeat(501),[note],{note},'',note+'\nmore',false,null])
    assert.equal(constructionNote(input(text),sha),undefined);
});

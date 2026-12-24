import test from 'node:test';
import {platesResult} from './support/plates-tool.mjs';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {zipSync, strToU8} from 'fflate';
import {PrinterHandoffRunner, modelPlatesFrom, printerHandoffConfigSchema} from '../dist/index.js';

const published = Buffer.from(zipSync({
  '[Content_Types].xml': strToU8('<Types/>'),
  '3D/3dmodel.model': strToU8('<model><resources><object id="1"><mesh/></object></resources><build><item objectid="1"/></build></model>'),
  'Metadata/project_settings.config': strToU8(JSON.stringify({
    filament_colour: ['#000000', '#FEC600FF', 'FFFFFFFF'],
    filament_type: ['PLA', 'PLA', 'PETG'],
  })),
  'Metadata/model_settings.config': strToU8(`<config><object id="3"><metadata key="name" value="Pick"/><metadata key="extruder" value="1"/>
    <part id="1" subtype="normal_part"><metadata key="name" value="body"/><metadata key="extruder" value="1"/></part>
    <part id="2" subtype="normal_part"><metadata key="name" value="letters"/><metadata key="extruder" value="3"/></part></object></config>`),
}));

const designed = Buffer.from(zipSync({
  '[Content_Types].xml': strToU8('<Types/>'),
  '3D/3dmodel.model': strToU8('<model><resources><object id="1"><mesh/></object></resources><build><item objectid="1"/></build></model>'),
  'Metadata/model_settings.config': strToU8(`<config><object id="3"><metadata key="name" value="Pick"/><metadata key="extruder" value="1"/>
    <part id="1" subtype="normal_part"><metadata key="name" value="body"/><metadata key="extruder" value="1"/></part>
    <part id="2" subtype="normal_part"><metadata key="name" value="letters"/><metadata key="extruder" value="2"/></part></object></config>`),
}));

// Which filaments a plate prints is the MCP's to say (list_3mf_plates `filaments`, PRD §8.0): Counterpart reads no
// project filament metadata itself. The answer is checked field by field; an MCP without it is older, not wrong.
test('the MCP\u2019s per-plate filaments are read as it gives them, and a malformed list is no answer', () => {
  const listed = modelPlatesFrom({plates: [
    {index: 0, name: 'Screws', objects: [], sliced: false, filaments: [{index: 3, colour: '#ff0000', material: 'PLA', filament_id: 'GFA00', name: 'Gear'}]},
    {index: 1, name: 'Board', objects: [], sliced: false, filaments: [{index: 2}]}],
  project_filaments: [{index: 1, colour: '#5F6478'}, {index: 2}, {index: 3, colour: '#FF0000'}]});
  assert.deepEqual(listed.plates.map(plate => plate.filaments), [[{index: 3, colour: '#FF0000', material: 'PLA', filamentId: 'GFA00', name: 'Gear'}], [{index: 2}]]);
  assert.deepEqual(listed.projectFilaments.map(filament => filament.index), [1, 2, 3]);
  const older = modelPlatesFrom({plates: [{index: 0, name: 'Plate 1', objects: [], sliced: false}]});
  assert.equal(older.plates[0].filaments, undefined, 'an older MCP lists no filaments: Update, never a guess');
  assert.equal(older.projectFilaments, undefined);
  for (const filaments of [[{index: 0}], [{index: 65}], [{index: 1}, {index: 1}], 'all', [{index: 1.5}]])
    assert.equal(modelPlatesFrom({plates: [{index: 0, name: 'P', objects: [], sliced: false, filaments}]}), undefined, JSON.stringify(filaments));
});

test('the slicer config takes one colour or a semicolon list, never prose', () => {
  const base = {backend: 'bambu-printer-mcp', process: {command: '/unused'}};
  assert.ok(printerHandoffConfigSchema.parse({...base, slicer: {filamentColours: '#000000'}}));
  assert.ok(printerHandoffConfigSchema.parse({...base, slicer: {filamentColours: '#000000;#FEC600;#FFFFFF'}}));
  assert.throws(() => printerHandoffConfigSchema.parse({...base, slicer: {filamentColours: 'black and yellow'}}));
  assert.throws(() => printerHandoffConfigSchema.parse({...base, slicer: {filamentColours: '#00000'}}));
});

test('a multi-colour run slices with one profile and colour per filament and prints with the AMS mapping', async t => {
  const root = await mkdtemp(join(tmpdir(), 'multicolour-handoff-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const path = join(root, 'model.3mf');
  const sliced = join(root, 'sliced.3mf');
  await writeFile(path, designed);
  await writeFile(sliced, designed);
  const calls = [];
  const properties = Object.fromEntries(['stl_path', 'slice_plate', 'orient', 'arrange', 'ensure_on_bed', 'load_filaments', 'filament_colours',
    'bambu_model', 'plate_index', 'three_mf_path', 'use_ams', 'ams_slots', 'ams_mapping', 'auto_match_ams'].map(x => [x, {}]));
  const session = {
    hold: () => () => {}, connect: async () => ({tools: []}), config: {backend: 'bambu-printer-mcp'},
    hasTool: name => ['slice_stl', 'print_3mf', 'counterpart_printer_info', 'list_3mf_plates'].includes(name),
    getTool: name => ({name, inputSchema: {type: 'object', properties}}),
    call: async (name, args, opts) => {
      if (name === 'counterpart_printer_info') return {content: [{type: 'text', text: JSON.stringify({contract: 'counterpart/1', server: {name: 'x', version: '1'},
        printer: {kind: 'bambu', host: 'h'}, capabilities: {progress: true, layers: true, camera: 'none', filaments: 'ams', pause: true, resume: true, cancel: true, print3mf: true, gcode: true}})}]};
      if (name === 'list_3mf_plates') return platesResult(args.three_mf_path);
      calls.push({name, args});
      if (name === 'slice_stl') return {content: [{type: 'text', text: sliced}]};
      if (name === 'print_3mf') { await opts?.beforeDispatch?.(); return {structuredContent: {jobName: 'pick'}, content: []}; }
      throw new Error(name);
    },
  };
  const runner = new PrinterHandoffRunner(
    {backend: 'bambu-printer-mcp', process: {command: '/unused'}, selection: {model: 'p1s', printerType: 'bambu', amsSlots: [2]}},
    {session});
  const expectedSpools = [
    {index: 1, slot: 0, colour: '#000000', material: 'PETG', filamentId: 'GFG00'},
    {index: 2, slot: 1, colour: '#FEC600', material: 'PLA', filamentId: 'GFA00'},
  ];
  const run = () => runner.run({
    stlPath: path,
    expectedSpools,
    selection: {useAms: true, amsMapping: [0, 1], autoMatchAms: false},
    slicer: {loadFilaments: '/p/petg.json;/p/pla.json', filamentColours: '#000000;#FEC600'},
  });
  await run();
  const slice = calls.find(x => x.name === 'slice_stl');
  assert.equal(slice.args.load_filaments, '/p/petg.json;/p/pla.json');
  assert.equal(slice.args.filament_colours, '#000000;#FEC600');
  const print = calls.find(x => x.name === 'print_3mf');
  assert.equal(print.args.use_ams, true);
  assert.deepEqual(print.args.ams_mapping, [0, 1]);
  assert.equal(print.args.ams_slots, undefined, 'a saved single spool must not override the mapping');
  assert.equal(print.args.auto_match_ams, false);
  assert.ok(!('expected_spools' in print.args), 'older printer services still take their usual arguments');
  properties.expected_spools = {type: 'array'};
  calls.length = 0;
  await run();
  assert.deepEqual(calls.find(x => x.name === 'print_3mf').args.expected_spools, expectedSpools);
  assert.ok(!('expected_spools' in calls.find(x => x.name === 'slice_stl').args));
});

test('Print Together is opt-in, preserves every group and rejects incomplete or stale layout receipts', async () => {
  const outPath='/private/plate.3mf';
  const parts=[{name:'Cup',path:'/private/a.stl',filament:1},{name:'Clip',path:'/private/b.stl',filament:2},{name:'Base',path:'/private/c.stl',filament:1}];
  const request={outPath,parts};
  const expected = parts.map(({path, ...rest}) => ({...rest, stl_path:path}));
  const fields={layout:{},parts:{},out_path:{}};
  const tools = new Map([['counterpart_make_3mf',fields],['list_3mf_plates',{three_mf_path:{}}]]);
  const receipt={contract:'counterpart/1',path:outPath,objects:3,filaments:2,parts:expected.map(p=>({...p,triangles:12}))};
  const plate={index:0,sliced:false,filaments:[{index:1},{index:2}],
    parts:parts.map(({name,filament},i)=>({name,filament,build_object_id:i+4}))};
  let actual=receipt, list={plates:[plate],project_filaments:[]};
  const calls=[];
  const session={hold:()=>()=>{},connect:async()=>({tools:[]}),hasTool:name=>tools.has(name),
    getTool:name=>({name,inputSchema:{type:'object',properties:tools.get(name)}}),
    call:async(name,args)=>{
      calls.push(name);
      if (name==='list_3mf_plates') {assert.equal(args.three_mf_path,outPath);return {structuredContent:list};}
      assert.equal(name,'counterpart_make_3mf');
      assert.deepEqual(args,{layout:'plate',parts:expected,out_path:outPath});
      return {structuredContent:actual};
    }};
  const runner=new PrinterHandoffRunner({backend:'bambu-printer-mcp',process:{command:'/unused'}},{session});
  await runner.makePlate(request);
  assert.deepEqual(calls,['counterpart_make_3mf','list_3mf_plates']);
  for (const patch of [{path:'/elsewhere'},{filaments:1},{objects:1},{parts:receipt.parts.slice(0,2)},{parts:[...receipt.parts].reverse()}]) {
    actual={...receipt,...patch};
    await assert.rejects(runner.makePlate(request),{code:'plate-layout-invalid'});
  }
  actual=receipt;
  for (const plates of [[{...plate,sliced:true}],[plate,{...plate,index:1}],[{...plate,filaments:[{index:1},{index:3}]}],
      [{...plate,parts_truncated:1}], [{...plate,parts:plate.parts.slice(0,-1)}],
      [{...plate,parts:plate.parts.map(p=>({...p,build_object_id:4}))}],
      [{...plate,parts:plate.parts.map(p=>({...p,filament:p.name==='Base'?2:p.filament}))}]]) {
    list={plates}; await assert.rejects(runner.makePlate(request),{code:'plate-layout-invalid'});
  }
  calls.length=0;
  tools.set('counterpart_make_3mf',{parts:{},out_path:{}});
  await assert.rejects(runner.makePlate(request),{code:'plates-unsupported'});
  assert.deepEqual(calls,[]);
});

test('Print Together extracts single-part 3MF inputs via counterpart_part_meshes and deduplicates repeated copies', async () => {
  const {mkdir, writeFile} = await import('node:fs/promises');
  const {join} = await import('node:path');
  const outPath = '/private/plate-3mf.3mf';
  const parts = [
    {name: 'Flexy Triangle', path: '/private/flexy_triangle.3mf', filament: 1},
    {name: 'Flexy Triangle (2)', path: '/private/flexy_triangle.3mf', filament: 2},
  ];
  const tools = new Map([
    ['counterpart_make_3mf', {layout: {}, parts: {}, out_path: {}}],
    ['list_3mf_plates', {three_mf_path: {}}],
    ['counterpart_part_meshes', {three_mf_path: {}, out_dir: {}}],
  ]);
  let extractCalls = 0;
  let seenMakeParts = [];
  const session = {
    hold: () => () => {},
    connect: async () => ({tools: []}),
    hasTool: name => tools.has(name),
    getTool: name => ({name, inputSchema: {type: 'object', properties: tools.get(name)}}),
    call: async (name, args) => {
      if (name === 'counterpart_part_meshes') {
        extractCalls++;
        const folder = join(args.out_dir, 'extracted');
        await mkdir(folder, {recursive: true});
        const stlPath = join(folder, 'part-1.stl');
        await writeFile(stlPath, 'solid x\nendsolid x\n');
        return {structuredContent: {contract: 'counterpart/1', units: 'mm', folder, parts: [{id: '1/1', name: 'flexy_triangle.stl', filament: 1, stl_path: stlPath, triangles: 12, size_mm: [10, 10, 10]}]}};
      }
      if (name === 'counterpart_make_3mf') {
        seenMakeParts = args.parts;
        return {structuredContent: {contract: 'counterpart/1', path: outPath, objects: 2, filaments: 2, parts: args.parts.map(p => ({...p, triangles: 12}))}};
      }
      if (name === 'list_3mf_plates') {
        return {structuredContent: {plates: [{index: 0, sliced: false, filaments: [{index: 1}, {index: 2}], parts: [
          {name: 'Flexy Triangle', filament: 1, build_object_id: 1},
          {name: 'Flexy Triangle (2)', filament: 2, build_object_id: 2},
        ]}], project_filaments: []}};
      }
      throw new Error(`unexpected tool ${name}`);
    },
  };
  const runner = new PrinterHandoffRunner({backend: 'bambu-printer-mcp', process: {command: '/unused'}}, {session});
  await runner.makePlate({outPath, parts});
  assert.equal(extractCalls, 1, 'same 3MF path repeated for two copies extracts once');
  assert.equal(seenMakeParts.length, 2);
  assert.ok(seenMakeParts[0].stl_path.endsWith('.stl') && seenMakeParts[1].stl_path === seenMakeParts[0].stl_path);

  // Without counterpart_part_meshes, 3MF input fails cleanly with plates-unsupported.
  tools.delete('counterpart_part_meshes');
  await assert.rejects(runner.makePlate({outPath, parts}), {code: 'plates-unsupported'});
});

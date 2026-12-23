import test from 'node:test';
import assert from 'node:assert/strict';
import {realpath, writeFile, copyFile, mkdir} from 'node:fs/promises';
import {dirname, join, isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {PrinterSession, PrinterHandoffRunner, HandoffBundleStore, InMemoryElicitationRelay, readPrinterInfo, detectCapabilities} from '@scan-to-make/printer-handoff';
import {tempDir} from './support/temp.mjs';
import {ObjectStore} from '../dist/objects/store.js';
import {ObjectService} from '../dist/objects/service.js';
import {createControlDispatcher} from '../dist/local-control-services.js';
import {printerDesignGuidance} from '../dist/touchup/touchup.js';

// The Mac's control protocol, a built Bambu checkout and a real Studio H3C
// profile tree. Every report comes from a synthetic rack. No printer needed.
const entry = process.env.PRINTER_HANDOFF_BAMBU_ENTRY;
const studio = process.env.H3C_STUDIO_EXECUTABLE;
const cad = process.env.H3C_CAD_TEST_DATA_DIR;
const skip = entry && studio ? false : 'Set PRINTER_HANDOFF_BAMBU_ENTRY and H3C_STUDIO_EXECUTABLE for an offline Studio slice.';
const allowed = new Set(['counterpart_printer_info', 'counterpart_design_context', 'counterpart_make_3mf',
  'counterpart_part_meshes', 'counterpart_propose_filaments', 'get_printer_filaments', 'slice_stl',
  'inspect_print_file', 'list_3mf_plates', 'get_slice_settings', 'cad_run']);

function boxStl(min, max) {
  const [x0, y0, z0] = min, [x1, y1, z1] = max;
  const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const t = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
  const buffer = Buffer.alloc(84 + t.length * 50);
  buffer.writeUInt32LE(t.length, 80);
  t.forEach((triangle, index) => {
    let offset = 84 + index * 50 + 12;
    for (const vertex of triangle) for (const value of v[vertex]) { buffer.writeFloatLE(value, offset); offset += 4; }
  });
  return buffer;
}

const colours = ['#3F231C','#6EA4EF','#F0CC00','#E14222','#51834D','#A4689E','#101010','#AA90FF','#EEEEEE'];
const slots = colours.map((_, i) => 36 - i);
function rack(model) {
  const raw = model.raw;
  const products = ['Wood','Basic','Matte','Basic','Basic','Basic','Basic','Basic','Basic'];
  raw.device.nozzle.exist = 0x1ff0000;
  raw.device.nozzle.hc = 511;
  raw.ams.tray_exist_bits = '1ff0000000';
  raw.device.nozzle.info = slots.map((id,i) => ({...raw.device.nozzle.info[0], id:16+id-28,
    addr_id:id-28, snow:8192+id-28, sn:'FIXTURE'+id, fila_id:i===0?'GFA16':i===2?'GFA01':'GFA00'}));
  raw.ams.ams[0].tray = slots.map((id,i) => ({...raw.ams.ams[0].tray[0], id:String(id-28), state:11, tray_type:'PLA',
    tray_sub_brands:'PLA '+products[i], tray_info_idx:raw.device.nozzle.info[i].fila_id, tray_color:colours[i].slice(1)+'FF'}));
  return model;
}

for (const [count, groups, tools] of [[3,1],[3,1,[[0.6,'HH01']]],[4,2],[9,9],
  [9,9,[[0.4,'HS01'],[0.2,'HS00'],[0.6,'HH01'],[0.8,'HS01'],[0.6,'HS01'],
        [0.4,'HH01'],[0.2,'HS00'],[0.4,'HS01'],[0.8,'HH01']]],
  [4,4,[[0.4,'HS01'],[0.2,'HS00'],[0.6,'HH01'],[0.8,'HS01']]],
  [3,2,[[0.6,'HH01'],[0.6,'HS01']]]]) {
  test(`Mac Print Together → Studio → inspected H3C slice, ${count} projects on ${groups} ${groups === 1 ? 'spool' : 'spools'}${tools ? ' with mixed tools' : ''}`, {skip,timeout:120_000}, async t => {
    assert.ok(isAbsolute(entry) && isAbsolute(studio));
    const dir = await realpath(await tempDir('plate-studio-'));
    const source = path => pathToFileURL(join(dirname(entry),path)).href;
    const {freshH3c} = await import(source('../tests/support/h3c.mjs'));
    const {inspectPrintFile} = await import(source('safety/print-file.js'));
    const {validatePrinterState} = await import(source('safety/printer-state.js'));
    const model = rack(freshH3c());
    const expected = tools?.map(([diameter,type],i) => {
      Object.assign(model.raw.device.nozzle.info[i], {diameter:String(diameter),type});
      return {diameter,flow:type === 'HH01' ? 'high_flow' : 'standard'};
    });
    const primary = tools && tools.every(([size]) => size === tools[0][0]) ? tools[0][0] : 0.4;
    const preload = join(dir,'offline.mjs');
    await writeFile(preload, `
      import {BambuImplementation} from ${JSON.stringify(source('printers/bambu.js'))};
      const fixture = ${JSON.stringify(model)};
      const read = async () => ({...fixture,observation:{source:'mqtt',requestedAt:Date.now(),receivedAt:Date.now()}});
      BambuImplementation.prototype.getSafetyStatus = BambuImplementation.prototype.getStatus = read;
      BambuImplementation.prototype.getPrinter = async () => { throw Error('Unexpected connection'); };
    `);
    const env = {PATH:process.env.PATH, HOME:dir, TMPDIR:dir, MCP_TRANSPORT:'stdio', SLICER_TYPE:'bambustudio',
      ...(cad ? {CAD_DATA_DIR:cad,TEMP_DIR:dir,CAD_OUTPUT_DIRS:dir} : {}),
      SLICER_PATH:studio, BAMBU_PROFILES_ROOT:'', BAMBU_MODEL:'h3c', BAMBU_PRINTER_MODEL:'h3c',
      BAMBU_SERIAL:'32XTEST', BAMBU_PRINTER_SERIAL:'32XTEST', BAMBU_TOKEN:'DUMMY', BAMBU_PRINTER_ACCESS_TOKEN:'DUMMY',
      PRINTER_HOST:'127.0.0.1', BAMBU_PRINTER_HOST:'127.0.0.1'};
    const config = {backend:'bambu-printer-mcp',process:{command:process.execPath,args:['--import',preload,entry],cwd:dir,env},
      selection:{model:'h3c',nozzleDiameterMm:0.4,bedType:'textured_plate'}};
    const id = 'rack', session = new PrinterSession(id,config);
    t.after(() => session.close());
    const checkedFile = join(dir,'checked.gcode.3mf');
    const call = session.call.bind(session);
    const attempts = [];
    session.call = async (name,args,options) => {
      // End the job at the transport boundary. Never give a printer command to the MCP.
      if (name === 'print_3mf') {
        await options.beforeDispatch();
        const artifact = await inspectPrintFile(args.three_mf_path,{
          model:args.bambu_model,plateIndex:args.plate_index,nozzleDiameters:args.nozzle_diameters,
        });
        attempts.push({args,artifact});
        throw new Error('Offline test stopped before dispatch');
      }
      assert.ok(allowed.has(name), 'Unexpected tool '+name);
      const result = await call(name,args,options);
      if (name === 'slice_stl') {
        assert.ok(!result.isError,result.content[0]?.text?.slice(-550));
        if (tools) assert.deepEqual(args.filament_nozzles,expected);
        assert.equal(args.arrange,args.stl_path.endsWith('.stl'));
        await copyFile(result.structuredContent.path, checkedFile);
      }
      return result;
    };
    const catalogTools = await session.connect(), info = await readPrinterInfo(session,{configuredOnly:true});
    const caps = detectCapabilities(config,catalogTools,info);
    assert.equal(caps.plateLayout,true);
    assert.equal(caps.plateFilamentLimit,9);
    const {printer} = await printerDesignGuidance(config);
    assert.deepEqual(printer.slicing,{mixedNozzleDiameters:true,sameFlowRequired:false});
    assert.deepEqual(printer.tools.map(t => t.slot), [...slots].reverse());
    assert.equal(printer.loaded.length,9);
    const runner = new PrinterHandoffRunner(config,{session});
    const catalog = {destinations:[{id,name:'H3C',backend:config.backend,source:'current'}], defaultDestinationId:id,
      canonical:key => key===id?id:undefined, resolve:key => key===id?config:undefined};
    const store = new ObjectStore(join(dir,'objects'));
    const target = {runner,store:new HandoffBundleStore(join(dir,'bundles')),relay:new InMemoryElicitationRelay(),selection:config.selection};
    const printers = {capabilities:key=>key===id?caps:undefined,nameOf:()=> 'H3C',lastState:()=>undefined};
    const runTouchup = async input => {
      assert.ok(cad && groups===2 && input.designerCopy && input.scan.length===1);
      const result = await session.call('cad_run', {name:'revision', mode:'mesh',output_dir:dir,
        inputs:[{name:'plate',path:input.scan[0]}],script:`P = {"scale": 1.5}

def build():
    plate = project_3mf("plate")
    part = plate.object("Project 1").parts[0]
    mesh = part.mesh.copy()
    mesh.apply_scale([1, 1, P["scale"]])
    plate.replace_part(part, mesh)
    return plate
`}, {timeoutMs:60_000});
      assert.ok(!result.isError,result.content?.[0]?.text?.slice(0,400));
      const run = result.structuredContent;
      assert.equal(run.valid,true,JSON.stringify(run.problems));
      assert.equal(run.three_mf_project.base,'plate');
      const before = await runner.modelPlates({modelPath:input.scan[0],thumbnails:false});
      const after = await runner.modelPlates({modelPath:run.three_mf,thumbnails:false});
      assert.deepEqual(after.plates[0].filaments,before.plates[0].filaments);
      assert.deepEqual(after.plates[0].objects,before.plates[0].objects);
      assert.equal(before.plates[0].parts.length,count);
      assert.deepEqual(after.plates[0].parts,before.plates[0].parts);
      return {passDir:dir,status:'done',model:run.stl,parts:run.three_mf,engine:'code',renders:[],checkpoints:[],stats:{toolCalls:1,seconds:1}};
    };
    const objects = new ObjectService({store,printerCatalog:catalog,printers,handoff:config,claudePath:'/unused',
      runTouchup,stlInfo:async()=>undefined,print:{services:target,destinations:new Map([[id,target]])}});
    t.after(() => objects.close());
    const dispatch = createControlDispatcher({auth:{},companionVersion:'fixture',objects});
    const items = [];
    for (let i=0;i<count;i++) {
      const object = await store.create('Project '+(i+1));
      const current = join(store.dir(object.id),'current');
      await mkdir(current);
      await writeFile(join(current,'model.stl'),boxStl([i*2,-3*i,i],[20+i*3,21-3*i,i+2]));
      const {updatedAtMs} = await store.update(object.id,o=>({...o,title:'Project '+(i+1),state:'ready',current:{model:'current/model.stl',renders:[]}}));
      items.push({id:object.id,updatedAtMs,filament:1+i%groups});
    }
    const {object:plate} = await dispatch('objects.makePlate',{destinationId:id,items});
    await objects.partsMeshed();
    assert.equal((await store.get(plate.id)).current.parts.length,count);
    const mapping = await dispatch('objects.colourMapping',{id:plate.id});
    assert.equal(mapping.filaments.length,groups);
    for (const [i,item] of items.entries()) assert.ok(mapping.filaments[item.filament-1].name.includes('Project '+(i+1)));
    const filaments = slots.slice(0,groups).map((slot,i) => {
      const {colour,material,filamentId,destinationId,name,label} = mapping.trays.find(t=>t.slot===slot);
      if (tools) assert.ok(label.includes(tools[i][0]+' mm '+(tools[i][1]==='HH01'?'High Flow':'Standard')),label);
      return {slot,colour,material,filamentId,destinationId,name};
    });
    const quote = await dispatch('objects.estimate',{id:plate.id,quality:'standard',strength:'standard',destinationId:id,
      filaments,filamentsModelVersion:mapping.modelVersion});
    assert.deepEqual(quote.preview.views.map(v=>v.name),['top','bed_side']);
    const checked = await inspectPrintFile(checkedFile,{model:'h3c',nozzleDiameters:[primary],plateIndex:0});
    if (tools) assert.deepEqual(checked.filamentNozzles,expected);
    assert.equal(quote.preview.sha256,checked.sha256);
    assert.equal(quote.sliceSha256,checked.sha256);
    assert.deepEqual(checked.projectFilaments.map(f=>f.colour),colours.slice(0,groups));
    assert.equal(checked.rackAutoFeedPositions.length,groups);
    model.observation = {source:'mqtt',requestedAt:Date.now(),receivedAt:Date.now()};
    validatePrinterState(model,{...checked,model:'h3c',useAMS:true,amsMapping:filaments.map(f=>f.slot),requireIdle:true});
    if (tools) {
      const wrong = groups===1 ? [slots[1]] : filaments.map(f=>f.slot).reverse();
      assert.throws(()=>validatePrinterState(model,{...checked,useAMS:true,amsMapping:wrong}),/diameter|flow/);
      await dispatch('objects.print',{id:plate.id,quality:'standard',strength:'standard',
        filaments,filamentsModelVersion:mapping.modelVersion,sliceSha256:quote.sliceSha256});
      const stopped = await objects.settled(plate.id);
      assert.equal(attempts.length,1,stopped.failure);
      const [{args,artifact}] = attempts;
      assert.equal(artifact.sha256,quote.sliceSha256);
      assert.deepEqual(artifact.filamentNozzles,expected);
      assert.equal(args.use_ams,true);
      assert.deepEqual(args.ams_mapping,filaments.map(f=>f.slot));
      assert.deepEqual(args.nozzle_diameters,[primary]);
      assert.equal('nozzle_diameter' in args,false);
      if (groups===1) {
        const source = items[0].id;
        const menu = await dispatch('objects.filaments',{id:source});
        assert.ok(menu.filaments.every(f=>!('nozzle' in f) && !('profile' in f)));
        assert.ok(menu.filaments.some(f=>f.slot===slots[0] && f.label.includes('0.6 mm High Flow')));
        const filament = filaments[0];
        const stl = await dispatch('objects.estimate',{id:source,destinationId:id,filament});
        await dispatch('objects.print',{id:source,filament,sliceSha256:stl.sliceSha256});
        const stoppedStl = await objects.settled(source);
        assert.equal(attempts.length,2,stoppedStl.failure);
        assert.equal(attempts[1].artifact.sha256,stl.sliceSha256);
        assert.deepEqual(attempts[1].artifact.filamentNozzles,expected);
        assert.deepEqual(attempts[1].args.nozzle_diameters,[primary]);
        assert.deepEqual(attempts[1].args.ams_slots,[slots[0]]);
      }
    }
    if (groups===2 && !tools && cad) {
      await objects.correct(plate.id,'Make the first project taller.');
      const revised = await objects.settled(plate.id);
      assert.equal(revised.state,'ready',revised.failure);
      assert.equal(revised.current.arrangedPlate,true);
      await objects.partsMeshed();
      assert.equal((await store.get(plate.id)).current.parts.length,count);
      const next = await dispatch('objects.colourMapping',{id:plate.id});
      assert.notEqual(next.modelVersion,mapping.modelVersion);
      assert.deepEqual(next.filaments.map(f=>f.name),mapping.filaments.map(f=>f.name));
      const estimate = version => dispatch('objects.estimate',{id:plate.id,quality:'standard',strength:'standard',
        destinationId:id,filaments,filamentsModelVersion:version});
      await assert.rejects(estimate(mapping.modelVersion), /model changed/);
      const updated=await estimate(next.modelVersion);
      assert.notEqual(updated.sliceSha256,quote.sliceSha256);
      assert.deepEqual(updated.preview.views.map(v=>v.name),['top','bed_side']);
    }
  });
}

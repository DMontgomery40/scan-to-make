import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, mkdir, writeFile, readFile, rm, readdir, symlink} from 'node:fs/promises';
import {basename,delimiter,dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {PrinterHandoffRunner, PrinterSession} from '../dist/index.js';

const runtime=process.env.H3C_CAD_TEST_DATA_DIR;
const entry=process.env.PRINTER_HANDOFF_BAMBU_ENTRY;
const generic=process.env.PRINTER_HANDOFF_GENERAL_ENTRY;
const hash=data=>createHash('sha256').update(data).digest('hex');
const faces=[[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
const vertices=[[0,0,0],[4,0,0],[4,5,0],[0,5,0],[0,0,6],[4,0,6],[4,5,6],[0,5,6]];
const mesh=Buffer.alloc(84+faces.length*2*50);
mesh.writeUInt32LE(faces.length*2,80);
for(let part=0;part<2;part++) for(const [i,triangle] of faces.entries()) {
  let at=84+(i+part*faces.length)*50+12;
  for(const index of triangle) for(const [j,n] of vertices[index].entries()){
    mesh.writeFloatLE(n+(j===0?part*12:0),at);at+=4;
  }
}

for (const [backend,entryPath] of [['bambu-printer-mcp',entry],['mcp-3d-printer-server',generic]]) {
  test(backend+' reads Together from a library outside its temp folder without granting access to the library',
    {skip:!runtime||!entryPath?'Set H3C_CAD_TEST_DATA_DIR and the printer MCP entry point to run the real viewer.':false,timeout:120_000},async t=>{
    const folder=await mkdtemp(join(tmpdir(),'display-integration-'));
    t.after(()=>rm(folder,{recursive:true,force:true}));
    const library=join(folder,'Projects'), outputDir=join(library,'display'),userRoot=join(folder,'operator');
    await mkdir(outputDir,{recursive:true});
    await mkdir(userRoot);
    const modelPath=join(library,'separate.stl'),scan=join(library,'capture.obj');
    await writeFile(modelPath,mesh);
    await writeFile(scan,vertices.map(v=>'v '+v.join(' ')).concat(faces.map(f=>'f '+f.map(x=>x+1).join(' '))).join('\n')+'\n');
    const config={backend,process:{command:process.execPath,args:[entryPath],cwd:folder,env:{
      PATH:process.env.PATH,HOME:folder,CAD_DATA_DIR:runtime,MCP_TRANSPORT:'stdio',CAD_OUTPUT_DIRS:userRoot,
    }}};
    const session=new PrinterSession('real-view',config);
    t.after(()=>session.close());
    const runner=new PrinterHandoffRunner(config,{session});
    const views=await runner.previewCapabilities();
    assert.deepEqual(views,{support:true,components:true,assembly:true});
    await assert.rejects(session.call('cad_view',{model:modelPath,component_poses:[],views:['perspective']}));
    const first=await runner.componentDisplay({modelPath});
    assert.equal(first?.parts.length,2);
    assert.equal(first.source,hash(mesh));
    const poses=[0,-8].map(x=>({rotationDeg:[0,0,0],translationMm:[x,0,0]}));
    const placed=await runner.componentDisplay({modelPath,poses});
    assert.ok(placed?.display?.bytes.length);
    assert.equal(hash(placed.display.bytes),placed.display.sha256);
    assert.equal(placed.source,hash(mesh));
    assert.equal(await runner.captureSupport({modelPath:scan,upAxis:'z',metersPerUnit:0.001}),null);
    assert.deepEqual(await readdir(outputDir),[]);
    assert.deepEqual(await readFile(modelPath),mesh);
    assert.equal(session.config.process.env.CAD_OUTPUT_DIRS,userRoot);
    await symlink(modelPath,join(library,'link.stl'));
    await assert.rejects(runner.componentDisplay({modelPath:join(library,'link.stl')}));
    await session.restart();
    assert.equal((await runner.componentDisplay({modelPath})).source,hash(mesh));
  });
}


test('a session preserves user roots, isolates competing views and removes files on failure and retry',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'display-unit-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const operator=join(folder,'operator'), source=join(folder,'plate.stl');
  await mkdir(operator);
  await writeFile(source,mesh);
  const captures=[], config={backend:'bambu-printer-mcp',process:{command:'unused',env:{CAD_OUTPUT_DIRS:operator}}};
  const session=new PrinterSession('fixture',config,{clientFactory:args=>{
    captures.push(args.process.env.CAD_OUTPUT_DIRS.split(delimiter));
    return {connect:async()=>({tools:[]}),close:async()=>{}};
  }});
  t.after(()=>session.close());
  await session.connect();
  const [kept,root]=captures[0];
  assert.equal(kept,operator);
  assert.ok(root && !root.startsWith(folder));
  assert.equal(captures[0].length,2);
  const work=session.display;
  await work.withFiles([source],async(dir,[a])=>{
    assert.equal(dirname(dir),root);
    assert.deepEqual(await readFile(a),mesh);
    await assert.rejects(work.withFiles([source],async(another,[b])=>{
      assert.notEqual(dir,another);
      assert.equal(dirname(another),root);
      assert.deepEqual(await readFile(b),mesh);
      throw new Error('cancel assembly');
    }),/cancel assembly/);
    assert.deepEqual(await readdir(root),[basename(dir)]);
  });
  await assert.rejects(readdir(root),{code:'ENOENT'});
  assert.deepEqual(await readdir(operator),[]);
  const link=join(folder,'symlink.stl');
  await symlink(source,link);
  await assert.rejects(work.withFiles([link],()=>assert.fail('followed a link')));
  await assert.rejects(readdir(root),{code:'ENOENT'});
  await session.restart();
  await session.connect();
  assert.deepEqual(captures[1],captures[0]);
  assert.equal(session.config.process.env.CAD_OUTPUT_DIRS,operator);
  assert.deepEqual(await readFile(source),mesh);
});

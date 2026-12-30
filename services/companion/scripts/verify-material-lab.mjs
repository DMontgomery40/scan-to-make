/**
 * Real companion integration with each built MCP over stdio. Fixtures stay in
 * a disposable in-memory inventory and temp directory. No credentials, existing
 * settings, model provider, print requests or network printer are used.
 * node verify-material-lab.mjs /path/to/scan-to-make /path/to/bambu-printer-mcp /path/to/mcp-3D-printer-server
 */
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve,basename} from "node:path";
import {pathToFileURL} from "node:url";
import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import assert from "node:assert/strict";
const [app,...repos]=process.argv.slice(2);
assert.ok(app && repos.length, "Pass the built Counterpart checkout and at least one built MCP checkout.");
const here=resolve(process.env.EVIDENCE_DIR ?? ".");
const {labState,materialLabRequest,labToken,runLab,designSpares}=await import(pathToFileURL(resolve(app,"services/companion/dist/objects/material-lab.js")).href);
const stage=await mkdtemp(join(tmpdir(),"lab-verify-"));
const report=[];
async function execute(repo){
 const require=createRequire(resolve(repo,"package.json"));
 const {Client}=require("@modelcontextprotocol/sdk/client/index.js");
 const {StdioClientTransport}=require("@modelcontextprotocol/sdk/client/stdio.js");
 const clients=[];
 const passFile=join(stage,"stock.json");
 async function session(worker=false){
   const client=new Client({name:"lab-check",version:"1"});
   clients.push(client);
   const tr=new StdioClientTransport({command:process.execPath,args:[resolve(repo,"dist/index.js")],cwd:stage,
     env:{PATH:process.env.PATH,HOME:stage,MCP_TRANSPORT:"stdio",TEMP_DIR:stage,CAD_DATA_DIR:join(stage,"isolated"),
       ...(worker?{COUNTERPART_DESIGN_PASS:"question",COUNTERPART_PASS_STOCK:passFile}:{})},stderr:"pipe"});
   tr.stderr?.on("data",()=>{});
   await client.connect(tr);
   return async input=>{
     const reply=await client.callTool({name:"cad_materials",arguments:input});
     if(reply.isError)throw new Error(reply.content[0].text.slice(0,250));
     return reply.structuredContent??JSON.parse(reply.content[0].text);
   };
 }
 try{
   const call=await session();
   const printer="f".repeat(64),spools=[{material:"ASA",name:"Bambu ASA",vendor:"Bambu Lab",colour:"#222222",id:randomUUID()}];
   let state=labState.parse({enabled:true,records:[]});
   const deps={destinationId:"workshop",destinations:[{id:"workshop",name:"Bench"}],identity:()=>printer,changed:async()=>{},
     settings:{lab:async()=>structuredClone(state),spares:async()=>structuredClone(spools),
       changeLab:async f=>state=labState.parse(JSON.parse(JSON.stringify(f(state))))},
     call:async(_,lab)=>call({lab})};
   const run=(action,p={})=>runLab(materialLabRequest.parse({destinationId:"workshop",action,...p}),deps);
   const list=await run("list");
   const available=new Set(list.tests.map(t=>t.id));
   for(const test of ["gauge","bend","section","shore_a","shore_d"]) assert.ok(available.has(test),test);
   const token=labToken(printer,spools[0]);
   const common={token,source:"Synthetic check only",conditions:"Indoor 23 C"};
   const setup={layerMm:"0.2",nozzleMm:"0.4",ambientC:"23",axis:"X",walls:"2",infillPct:"100",process:"Dry, standard"};
   const readings="12.1 32.05 52 5.8 15.75 25.7\n12.12 32.07 52.02 5.82 15.77 25.72";
   await run("record",{...common,test:"gauge",setup:{...setup,maxErrors:".02 .03"},readings});
   await run("record",{...common,test:"bend",readings:"30 1.5\n30 1.52\n30 1.51",
     setup:{...setup,dwellS:"20",widthMm:"12",thicknessMm:"1.6",maxErrors:".002 .02 .02 .02 .1"}});
   const map=async(diameterMm=.4,identity=printer)=>writeFile(passFile,JSON.stringify({version:1,
      printer:{configuredNozzleMm:diameterMm},sparesOnHand:designSpares(spools,state,identity)}));
   await map();
   const ask=await session(true);
   const browse=async extra=>(await ask({stock:{location:"spare",index:0,detail:true,...extra}})).candidates;
   const [library]=await browse({});
   assert.equal(library.setups.length,2);
   assert.equal(library.observations.length,0);
   const selection={test:"gauge",conditions:common.conditions,setup,gauge:{feature:"opening",target_mm:20,allowed_error_mm:.05}};
   const item=(await browse(selection))[0].observations[0];
   assert.deepEqual(item.prediction.finished_range_mm,[19.96,20.04]);
   const [b]=await browse({test:"bend",conditions:common.conditions,setup:library.setups.find(s=>s.test==="bend").setup});
   const modulus=b.observations[0].metrics[2];
   assert.ok(modulus.boundedMin<modulus.min&&modulus.boundedMax>modulus.max);
   assert.deepEqual(await browse({...selection,conditions:"Wet"}),[]);
   assert.deepEqual(await browse({...selection,setup:{...setup,axis:"Y"}}),[]);
   await map(.6);
   assert.equal((await browse(selection))[0].excluded.reason,"Different nozzle");
   await map(.4,"a".repeat(64));
   assert.deepEqual(await browse(selection),[]);
   const [spool]=spools;
   spools[0]={...spool,id:randomUUID()};
   await map();assert.deepEqual(await browse(selection),[]);spools[0]=spool;
   await run("enable",{enabled:false});
   await map();assert.deepEqual(await browse(selection),[]);
   assert.equal(state.records.length,2);
   report.push({server:basename(repo),tests:list.tests.length,measurement_source:"synthetic",
     opening:item.prediction,bend_modulus:modulus,excluded:["conditions","axis","nozzle","printer","spool","disabled"],saved:state.records.length});
 } finally {for(const c of clients)await c.close().catch(()=>{});}
}
try{
 for(const repo of repos)await execute(repo);
 assert.ok(report.length);
 for(const r of report.slice(1))assert.deepEqual({...r,server:null},{...report[0],server:null});
 await writeFile(join(here,"companion-verification.json"),JSON.stringify(report,null,2)+"\n");
 console.log(report.map(r=>[r.server,r.tests,r.opening.drawing_mm,r.excluded.length,r.saved]));
}finally{await rm(stage,{recursive:true,force:true})}

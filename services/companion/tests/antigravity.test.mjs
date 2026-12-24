import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, readFile, readdir, symlink, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {tempDir} from './support/temp.mjs';
import {antigravitySession} from '../dist/antigravity.js';
import {runProjectModel} from '../dist/project-worker.js';
import {PrinterMcpClient} from '@scan-to-make/printer-handoff';

// A real stdio peer with no accounts, network or dependency on a particular agy installation.
// Record protocol boundaries only. Never use the test machine's actual login.
function fakeAgent() {
  const {readFileSync, appendFileSync} = require('node:fs');
  const {join} = require('node:path');
  const argv = process.argv.slice(2);
  const profile = join(process.env.HOME, argv[argv.indexOf('--gemini-dir') + 1], 'antigravity-acp');
  const audit = row => appendFileSync(join(process.env.HOME,'audit'), JSON.stringify(row)+'\n');
  const settings = JSON.parse(readFileSync(join(profile,'settings.json'),'utf8'));
  audit({argv,settings,pid:process.pid,environment:Object.keys(process.env)});
  const send = data => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...data})+'\n');
  const sessionId = 'fixture';
  const update = (data, session=sessionId) => send({method:'session/update', params:{sessionId:session, update:data}});
  const answer = text => ({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
  const options = [{kind:'allow_always',name:'Always',optionId:'persist'}, {kind:'allow_once',name:'Once',optionId:'single'},
    {kind:'reject_once',name:'No',optionId:'deny'}];
  let next = 100, promptCount = 0;
  const permissions = new Map();
  const ask = (name, kind, rawInput, session=sessionId, choices=options) => new Promise(done => {
    const id = ++next;
    permissions.set(id, done);
    send({id,method:'session/request_permission',params:{sessionId:session,options:choices,
      toolCall:{name,toolCallId:String(id),title:name,kind,rawInput}}});
  });
  const fixture = JSON.parse(readFileSync(join(process.env.HOME,'fixture.json'),'utf8'));
  require('node:readline').createInterface({input:process.stdin}).on('line',async line => {
    const {method,id,params,result,error} = JSON.parse(line);
    if (!method) {
      if (permissions.has(id)) permissions.get(id)(result?.outcome?.optionId ?? result?.outcome?.outcome ?? error?.code);
      return;
    }
    audit({method, model:params?.modelId, servers:params?.mcpServers, prompt:params?.prompt?.[0]?.text});
    switch (method) {
      case 'initialize':
        return send({id,result:{protocolVersion:1, agentCapabilities:{}, authMethods:[],agentInfo:{name:'agy',version:'fixture'}}});
      case 'session/new':
        return send({id,result:{sessionId,models:{availableModels:[{modelId:fixture.model ?? 'gemini-4-neon-high'}]}}});
      case 'session/set_model': return send({id,result:{}});
      case 'session/prompt': {
        promptCount++;
        if (fixture.mode==='vision') {
          audit({attachment:params.prompt[1]});
          if(fixture.ask) await ask('run_command','execute',{CommandLine:'ignored'});
          const fence=String.fromCharCode(96).repeat(3);
          update(answer(fixture.text??(fence+'json\n{"material":"PLA","finish":"Silk"}\n'+fence)));
          return send({id,result:{stopReason:'end_turn'}});
        }
        if (fixture.mode==='stall') {
          process.on('SIGTERM',()=>{});
          setInterval(()=>{},30000);
          return;
        }
        if (fixture.mode==='quota')
          return send({id,error:{code:-32603,message:'Quota exhausted. Secret customer text.'}});
        if (fixture.mode==='limit') update(answer('x'.repeat(524289)));
        if (fixture.mode==='deny-then-recover' && promptCount===1) {
          update({sessionUpdate:'tool_call',toolCallId:'deny-1',title:'run_command',kind:'execute',rawInput:{CommandLine:'ls'}});
          await ask('run_command','execute',{CommandLine:'ls'});
          return send({id,result:{stopReason:'end_turn'}});
        }
        if (fixture.mode==='always-deny') {
          update({sessionUpdate:'tool_call',toolCallId:'deny-'+promptCount,title:'run_command',kind:'execute',rawInput:{CommandLine:'ls'}});
          await ask('run_command','execute',{CommandLine:'ls'});
          return send({id,result:{stopReason:'end_turn'}});
        }
        if (fixture.mode==='fenced-prose') {
          update(answer('Done! Here is the JSON:\n```json\n{"status":"done","summary":"Recovered cleanly"}\n```'));
          return send({id,result:{stopReason:'end_turn'}});
        }
        if (fixture.mode==='permission') {
          const tool={ServerName:'printer',ToolName:'get_dimension'};
          const mcp = (input,session,opts) => ask('call_mcp_tool','execute',input,session,opts);
          audit({allowed:[
            await mcp(tool),await mcp(tool,'another'),await mcp({...tool,ServerName:'other'}),
            await mcp({...tool,ToolName:'not_allowed'}),await mcp(tool,sessionId,[options[0]]),
            await ask('run_command','execute',tool),
            await ask('write_file','edit',{Path:'answer.json'}),
            await ask('edit_file','edit',{Path:'scan.obj'}),
            await ask('edit_file','edit',{Path:'../../secret'}),
            await ask('replace_file_content','edit',{Path:'../outside'}),
            await ask('write_file','edit',{Path:'link'}),
            await ask('write_file','edit',{Path:'alias/file'}),
          ]});
        }
        update(answer('foreign session'),'other');
        update({sessionUpdate:'tool_call',toolCallId:'1',title:'call',kind:'execute',rawInput:{ToolName:'get_dimension'}});
        if(fixture.mode==='tooMany') update({sessionUpdate:'tool_call',toolCallId:'2',title:'another',kind:'execute',rawInput:{ToolName:'get_dimension'}});
        update(answer('{"status":"done",'));
        update(answer('"summary":"47.13 mm ✓"}'));
        return send({id,result:{stopReason:fixture.mode==='cancelled'?'cancelled':'end_turn'}});
      }
      default: if(id !== undefined)send({id,error:{code:-32601,message:'Not supported'}});
    }
  });
}
async function fixture(options={}) {
  const root=await tempDir('counterpart-acp-');
  const cwd=join(root,'sealed');
  await mkdir(cwd);
  await writeFile(join(root,'fixture.json'),JSON.stringify(options));
  const executable=join(root,'agy.cjs');
  await writeFile(executable,'#!'+process.execPath+'\n('+fakeAgent.toString()+')();',{mode:0o700});
  const env={HOME:root,PATH:process.env.PATH,USER:'sample',GEMINI_API_KEY:'blocked',GOOGLE_API_KEY:'blocked',
    GOOGLE_APPLICATION_CREDENTIALS:'blocked',ANTHROPIC_API_KEY:'blocked',OPENAI_API_KEY:'blocked',AGY_CONFIG:'blocked'};
  const controller=new AbortController();
  const audit=async()=> (await readFile(join(root,'audit'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  const cleaned=async()=>assert.deepEqual((await readdir(root)).filter(f=>f.startsWith('.counterpart-agy-')),[]);
  return {root,controller,params:{cwd,executable,signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]),env},audit,cleaned};
}

test('probe uses the personal ACP harness with credits off and never submits a prompt',async()=>{
  const {params,audit,cleaned}=await fixture();
  const result=await antigravitySession(params);
  assert.equal(result.model,'gemini-4-neon-high');
  const [start,...requests]=await audit();
  assert.deepEqual(start.argv.slice(0,2),['acp','--stdio']);
  for(const flag of ['--sandbox','--include-default-customizations=false','--disable-telemetry'])
    assert.ok(start.argv.includes(flag));
  assert.deepEqual(start.settings,{auth:{type:'oauth-personal'},useG1Credits:false});
  assert.deepEqual(start.environment.filter(k=>/KEY|CREDENTIAL|AGY_CONFIG/.test(k)),[]);
  assert.deepEqual(requests.map(r=>r.method),['initialize','session/new','session/set_model']);
  assert.equal(requests.at(-1).model,result.model);
  await cleaned();
});

test('only this pass can authorize a one-time MCP tool or an ordinary file inside sealed work',async()=>{
  for(const editWorkspace of [false,true]){
    const {root,params,audit,cleaned}=await fixture({mode:'permission'});
    await symlink(join(root,'fixture.json'),join(params.cwd,'link'));
    await symlink(root,join(params.cwd,'alias'));
    const seen=[];
    const out=await antigravitySession({...params,prompt:'fixture',editWorkspace,
      servers:{printer:{command:'fake',args:['example'],env:{KEY:'blocked'}}},
      allowTool:(server,name)=>server==='printer'&&name==='get_dimension', onTool:name=>seen.push(name)});
    assert.equal(JSON.parse(out.message).summary,'47.13 mm ✓');
    assert.deepEqual(seen,['get_dimension']);
    const log=await audit();
    assert.deepEqual(log.find(r=>r.servers)?.servers,[{name:'printer',command:'fake',args:['example'],env:[]}]);
    const no='deny';
    assert.deepEqual(log.find(r=>r.allowed)?.allowed,['single','cancelled',no,no,'cancelled',no,editWorkspace?'single':no,editWorkspace?'single':no,no,no,no,no]);
    await cleaned();
  }
});

test('a session without a progress listener still counts tool calls',async()=>{
  const {params,cleaned}=await fixture();
  const result=await antigravitySession({...params,prompt:'fixture'});
  assert.equal(result.calls,1);
  await cleaned();
});

test('model absence, quota, cancellation and oversized replies never retry, fall back or pass raw messages',async()=>{
  for(const [options,expected] of [[{model:'other'},/selected model is unavailable/],[{mode:'quota'},/usage limit/],
      [{mode:'cancelled'},/stopped before finishing/],[{mode:'limit'},/response limit/]]){
    const {params,audit,cleaned}=await fixture(options);
    await assert.rejects(antigravitySession({...params,prompt:'ignored'}),e=>expected.test(e.message)&&!e.message.includes('Secret'));
    const log=await audit();
    assert.equal(log.filter(r=>r.argv).length,1);
    assert.equal(log.filter(r=>r.method==='session/prompt').length,options.model?0:1);
    await cleaned();
  }
});

test('cancelling a stuck ACP request reaps the worker before removing its profile',async()=>{
  const {params,audit,cleaned,controller}=await fixture({mode:'stall'});
  const running=antigravitySession({...params,prompt:'wait'});
  const cancelled=assert.rejects(running,{name:'AbortError'});
  let log=[];
  for(let i=0;i<200;i++) {
    log=await audit().catch(()=>[]);
    if(log.some(r=>r.method==='session/prompt'))break;
    await wait(25);
  }
  controller.abort();
  await cancelled;
  assert.ok(log.some(r=>r.method==='session/prompt'));
  assert.throws(()=>process.kill(log[0].pid,0),{code:'ESRCH'});
  await cleaned();
});

test('label vision uses one ACP prompt with a direct image and no MCPs',async()=>{
  const {params,audit,cleaned}=await fixture({mode:'vision'});
  const photo=Buffer.from([255,216,255]);
  await writeFile(join(params.cwd,'spool.jpeg'),photo);
  const result=await runProjectModel({cwd:params.cwd,visionImage:'spool.jpeg',mcpConfig:{mcpServers:{}},
    args:['--tools','','--json-schema','{"type":"object"}','Read the label']},
    {env:params.env,access:{kind:'antigravity-cli'},antigravityPath:params.executable},params.signal);
  assert.equal(result.resultEvent.structured_output?.finish,'Silk');
  const requests=await audit();
  assert.equal(requests.filter(row=>row.method==='session/prompt').length,1);
  assert.deepEqual(requests.find(row=>row.method==='session/new').servers,[]);
  assert.deepEqual(requests.at(-1).attachment,{type:'image',mimeType:'image/jpeg',data:photo.toString('base64')});
  await cleaned();
});

test('label vision reports malformed ACP output without a provider failure and stops at the first tool',async()=>{
  for(const scenario of [{mode:'vision',text:'not JSON'},{mode:'vision',ask:true},{mode:'tool'}]){
    const {params,cleaned}=await fixture(scenario);
    await writeFile(join(params.cwd,'spool.jpeg'),Buffer.from([255,216,255]));
    const result=await runProjectModel({cwd:params.cwd,visionImage:'spool.jpeg',mcpConfig:{mcpServers:{}},maxToolCalls:1,
      args:['--tools','','--json-schema','{"type":"object"}','Read the label']},
      {env:params.env,access:{kind:'antigravity-cli'},antigravityPath:params.executable},params.signal);
    assert.ok(result.resultEvent.is_error);
    if(scenario.text)assert.equal(result.exitCode,0);
    else assert.deepEqual(result.limit,{kind:'tool-calls',value:0});
    await cleaned();
  }
});

test('project worker requests Neon, assembles only its own chunks and returns a structured result', async()=>{
  const {params,cleaned}=await fixture();
  const result=await runProjectModel({cwd:params.cwd,mcpConfig:{mcpServers:{}},
    args:['-p','--append-system-prompt','Fixture','--json-schema','{"type":"object"}','Test']},
    {env:params.env,access:{kind:'antigravity-cli'},antigravityPath:params.executable},params.signal);
  assert.equal(result.resultEvent.structured_output?.summary,'47.13 mm ✓',JSON.stringify(result.resultEvent));
  assert.equal(result.worker?.model,'gemini-4-neon-high');
  await cleaned();
});

test('a filtered MCP denies a hidden tool even when invoked directly, and serves the advertised tool', async()=>{
  const root=await tempDir('counterpart-filter-');
  const config=join(root,'agent.json');
  const receipt=join(root,'receipt');
  await writeFile(config,JSON.stringify({command:process.execPath,args:[resolve('tests/fixtures/project-provider-mcp.mjs')],
    env:{RECEIPT:receipt},filter:{server:'printer',rules:'mcp__printer__slice_*'}}));
  const client=new PrinterMcpClient({backend:'bambu-printer-mcp',process:{
    command:process.execPath,args:[resolve('dist/project-mcp-cli.js'),config],env:{}}});
  try{
    const catalog=await client.connect(AbortSignal.timeout(6000));
    assert.ok(catalog.tools.some(t=>t.name==='design_view'));
    assert.ok(!catalog.tools.some(t=>t.name==='slice_stl'));
    await assert.rejects(client.callTool('slice_stl',{}));
    await assert.rejects(readFile(receipt),{code:'ENOENT'});
    await client.callTool('design_view',{});
    assert.equal(JSON.parse(await readFile(receipt,'utf8')).called,'design_view');
  }finally{await client.close();}
});

test('stopping at the tool budget retains the work already counted', async()=>{
  const {params,cleaned}=await fixture({mode:'tooMany'});
  const result=await runProjectModel({cwd:params.cwd,mcpConfig:{mcpServers:{}},maxToolCalls:1,
    args:['-p','--append-system-prompt','Fixture','--json-schema','{"type":"object"}','Test']},
    {env:params.env,access:{kind:'antigravity-cli'},antigravityPath:params.executable},params.signal);
  assert.equal(result.toolCalls,1);
  assert.equal(result.limit?.kind,'tool-calls');
  assert.ok(result.resultEvent.is_error);
  await cleaned();
});

test('a denied built-in tool ending with an empty turn triggers a continuation prompt and recovers', async()=>{
  const {params,audit,cleaned}=await fixture({mode:'deny-then-recover'});
  const result=await runProjectModel({cwd:params.cwd,mcpConfig:{mcpServers:{}},
    args:['-p','--append-system-prompt','Fixture','--json-schema','{"type":"object"}','Test']},
    {env:params.env,access:{kind:'antigravity-cli'},antigravityPath:params.executable},params.signal);
  assert.equal(result.resultEvent.structured_output?.summary,'47.13 mm ✓',JSON.stringify(result.resultEvent));
  const prompts=(await audit()).filter(r=>r.method==='session/prompt');
  assert.equal(prompts.length,2);
  assert.match(prompts[0].prompt,/run_command.*disabled/i);
  assert.match(prompts[1].prompt,/disabled in this session/i);
  await cleaned();
});

test('repeatedly denied tools stop after bounded continuations with a non-misleading error', async()=>{
  const {params,audit,cleaned}=await fixture({mode:'always-deny'});
  const result=await runProjectModel({cwd:params.cwd,mcpConfig:{mcpServers:{}},
    args:['-p','--append-system-prompt','Fixture','--json-schema','{"type":"object"}','Test']},
    {env:params.env,access:{kind:'antigravity-cli'},antigravityPath:params.executable},params.signal);
  assert.equal(result.resultEvent.is_error,true);
  assert.match(result.resultEvent.result,/blocked tool/i);
  assert.doesNotMatch(result.resultEvent.result,/login and usage limit/i);
  const prompts=(await audit()).filter(r=>r.method==='session/prompt');
  assert.equal(prompts.length,4);
  await cleaned();
});

test('project worker extracts fenced JSON even when preceded by brief text', async()=>{
  const {params,cleaned}=await fixture({mode:'fenced-prose'});
  const result=await runProjectModel({cwd:params.cwd,mcpConfig:{mcpServers:{}},
    args:['-p','--append-system-prompt','Fixture','--json-schema','{"type":"object"}','Test']},
    {env:params.env,access:{kind:'antigravity-cli'},antigravityPath:params.executable},params.signal);
  assert.equal(result.resultEvent.structured_output?.summary,'Recovered cleanly');
  await cleaned();
});

import {modelTransport} from '../dist/provider-stream.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, rm, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {createServer} from 'node:http';
import {runProjectModel} from '../dist/project-worker.js';
import {tempDir} from './support/temp.mjs';

async function fixture(t) {
  const root = await tempDir('project-api-resilience-');
  t.after(() => rm(root, {recursive: true, force: true}));
  return root;
}

const schema = JSON.stringify({
  type: 'object',
  properties: {status: {type: 'string'}, summary: {type: 'string'}},
  required: ['status', 'summary'],
});

const mcpRequest = (root, extra = {}) => ({
  cwd: root,
  args: [
    '-p',
    '--mcp-config', join(root, 'mcp.json'),
    '--append-system-prompt', 'Design a bracket',
    '--json-schema', schema,
    'Make a bracket',
  ],
  mcpConfig: {
    mcpServers: {
      printer: {
        command: process.execPath,
        args: [resolve('tests/fixtures/project-provider-mcp.mjs')],
        env: {RECEIPT: join(root, 'receipt.json')},
      },
    },
  },
  ...extra,
});

const noToolRequest = (root, extra = {}) => ({
  cwd: root,
  args: [
    '-p',
    '--tools', '',
    '--append-system-prompt', 'Design a bracket',
    '--json-schema', schema,
    'Make a bracket',
  ],
  mcpConfig: {mcpServers: {}},
  ...extra,
});

async function loopback(t, handler) {
  const s = createServer(handler);
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  t.after(() => {
    s.closeAllConnections();
    return new Promise(r => s.close(r));
  });
  return `http://127.0.0.1:${s.address().port}/v1`;
}

async function readJsonBody(req) {
  let text = '';
  for await (const chunk of req) text += chunk;
  return JSON.parse(text);
}

test('transient 429/503 with Retry-After retries same provider and never replays an executed MCP tool', async t => {
  const root = await fixture(t);
  let httpCalls = 0;
  let turn1Calls = 0;
  const endpoint = await loopback(t, async (req, res) => {
    const body = await readJsonBody(req);
    httpCalls++;
    const hasSliceResult = body.messages.some(m => m.role === 'tool' && m.tool_call_id === 'call-slice');
    if (!hasSliceResult) {
      turn1Calls++;
      if (turn1Calls === 1) {
        res.writeHead(429, {'retry-after': '0'});
        res.end('rate limited private-key');
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{id: 'call-slice', type: 'function', function: {name: 'mcp_printer_slice_stl', arguments: '{}'}}],
          },
        }],
      }));
      return;
    }
    // Turn 2 (after slice_stl already executed): fail once with 503 + HTTP-date Retry-After in the past, then finish.
    if (httpCalls === 3) {
      res.writeHead(503, {'retry-after': new Date(Date.now() - 1000).toUTCString()});
      res.end('overloaded');
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{id: 'call-finish', type: 'function', function: {name: 'finish', arguments: JSON.stringify({status: 'done', summary: 'Recovered after 429 and 503'})}}],
        },
      }],
    }));
  });

  const result = await runProjectModel(mcpRequest(root), {
    access: {kind: 'endpoint', url: endpoint, model: 'test', keyEnv: 'MODEL_SECRET'},
    env: {HOME: root, PATH: process.env.PATH, MODEL_SECRET: 'private-key'},
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.resultEvent.structured_output.summary, 'Recovered after 429 and 503');
  assert.equal(httpCalls, 4, '429 retry + tool turn + 503 retry + finish turn');
  assert.equal(result.toolCalls, 2, 'slice_stl ran once + finish ran once; executed tool was never replayed');
  const receipt = JSON.parse(await readFile(join(root, 'receipt.json'), 'utf8'));
  assert.deepEqual(receipt, {called: 'slice_stl', secretPresent: false});
  assert(!JSON.stringify(result).includes('private-key'));
});

test('cancellation interrupts Retry-After wait immediately, and persistent 503 is bounded', async t => {
  const root = await fixture(t);
  const slowUrl = await loopback(t, (_req, res) => {
    res.writeHead(429, {'retry-after': '30'});
    res.end('slow down');
  });
  const ac = new AbortController();
  const started = Date.now();
  setTimeout(() => ac.abort(), 30);
  const cancelled = await runProjectModel(noToolRequest(root), {
    access: {kind: 'endpoint', url: slowUrl, model: 'test'},
  }, ac.signal);
  assert.equal(cancelled.stopReason, 'cancelled');
  assert.ok(Date.now() - started < 2000, 'abort must not wait for 30 s Retry-After');

  let persistentAttempts = 0;
  const downUrl = await loopback(t, (_req, res) => {
    persistentAttempts++;
    res.writeHead(503, {'retry-after': '0'});
    res.end('still unavailable');
  });
  const failed = await runProjectModel(noToolRequest(root), {
    access: {kind: 'endpoint', url: downUrl, model: 'test'},
  });
  assert.equal(failed.exitCode, 1);
  assert.equal(persistentAttempts, 5, '1 initial + 4 bounded transient retries');
  assert.match(failed.resultEvent.result, /HTTP 503/);
});

test('reply without finish recovers via nudge on Anthropic and fails cleanly when model stays non-compliant', async t => {
  const root = await fixture(t);
  let calls = 0;
  const endpoint = await loopback(t, async (req, res) => {
    if (req.method === 'GET') {res.writeHead(404); res.end(); return;}
    const body = await readJsonBody(req);
    calls++;
    res.setHeader('content-type', 'application/json');
    if (calls === 1) {
      res.end(JSON.stringify({stop_reason: 'end_turn', content: [{type: 'text', text: 'Here is my prose plan.'}]}));
      return;
    }
    assert.ok(body.messages.at(-1).role === 'user' && /finish/i.test(String(body.messages.at(-1).content)));
    res.end(JSON.stringify({
      stop_reason: 'tool_use',
      content: [{type: 'tool_use', id: 'f1', name: 'finish', input: {status: 'done', summary: 'Finished after nudge'}}],
    }));
  });
  const original = modelTransport.request;
  modelTransport.request = (url, opts) => original(String(url).replace('https://api.anthropic.com/v1', endpoint), opts);
  t.after(() => { modelTransport.request = original; });

  const ok = await runProjectModel(noToolRequest(root), {
    access: {kind: 'api', provider: 'anthropic', model: 'claude-test', keyEnv: 'MODEL_SECRET'},
    env: {MODEL_SECRET: 'private-key'},
  });
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.resultEvent.structured_output.summary, 'Finished after nudge');
  assert.equal(calls, 2);

  // Non-compliant model that never calls finish is bounded (no runaway bill).
  let stubbornCalls = 0;
  const stubbornUrl = await loopback(t, async (_req, res) => {
    stubbornCalls++;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({choices: [{finish_reason: 'stop', message: {role: 'assistant', content: 'Still just prose.'}}]}));
  });
  const stubborn = await runProjectModel(noToolRequest(root), {
    access: {kind: 'endpoint', url: stubbornUrl, model: 'prose-only'},
  });
  assert.equal(stubborn.exitCode, 1);
  assert.equal(stubbornCalls, 4, 'bounded to 3 recovery nudges + final failure');
  assert.match(stubborn.resultEvent.result, /required finish tool/);
});

test('malformed tool arguments and unauthorized tool calls return recoverable feedback instead of aborting', async t => {
  const root = await fixture(t);
  let turn = 0;
  const seenFeedback = [];
  const endpoint = await loopback(t, async (req, res) => {
    const body = await readJsonBody(req);
    turn++;
    res.setHeader('content-type', 'application/json');
    if (turn === 1) {
      // Malformed JSON for finish + unauthorized blocked tool in the same turn.
      res.end(JSON.stringify({
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {id: 'bad-tool', type: 'function', function: {name: 'mcp_printer_blender_mcp_call', arguments: '{}'}},
              {id: 'bad-finish', type: 'function', function: {name: 'finish', arguments: '{not-valid-json'}},
            ],
          },
        }],
      }));
      return;
    }
    seenFeedback.push(...body.messages.filter(m => m.role === 'tool'));
    res.end(JSON.stringify({
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{id: 'ok-finish', type: 'function', function: {name: 'finish', arguments: JSON.stringify({status: 'done', summary: 'Fixed args'})}}],
        },
      }],
    }));
  });

  const req = mcpRequest(root);
  req.args.splice(req.args.length - 1, 0, '--disallowedTools', 'mcp__printer__blender_mcp_*');
  const result = await runProjectModel(req, {
    access: {kind: 'endpoint', url: endpoint, model: 'test'},
    env: {HOME: root, PATH: process.env.PATH},
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.resultEvent.structured_output.summary, 'Fixed args');
  assert.equal(seenFeedback.length, 2, 'every tool_call_id receives a protocol-valid tool result');
  assert.match(seenFeedback.find(m => m.tool_call_id === 'bad-tool').content, /not available/i);
  assert.match(seenFeedback.find(m => m.tool_call_id === 'bad-finish').content, /Malformed JSON/i);
});

test('truncated max_tokens response does not execute partial tool call and recovers cleanly', async t => {
  const root = await fixture(t);
  let turn = 0;
  let sawTruncatedToolError = false;
  const budgets = [];
  const endpoint = await loopback(t, async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models/claude-test') {
      res.end(JSON.stringify({max_tokens: 49000}));
      return;
    }
    const body = await readJsonBody(req);
    budgets.push(body.max_tokens);
    turn++;
    res.setHeader('content-type', 'application/json');
    if (turn === 1) {
      // Anthropic truncated mid-tool_use for slice_stl: must NOT execute slice_stl!
      res.end(JSON.stringify({
        stop_reason: 'max_tokens',
        content: [{type: 'tool_use', id: 'trunc-1', name: 'mcp_printer_slice_stl', input: {partial: true}}],
      }));
      return;
    }
    if (turn === 2) {
      const last = body.messages.at(-1);
      sawTruncatedToolError = Array.isArray(last?.content) && last.content.some(b => b.type === 'tool_result' && b.tool_use_id === 'trunc-1' && b.is_error === true && /truncated/i.test(b.content?.[0]?.text ?? ''));
      // Next: truncated prose without tool_use.
      res.end(JSON.stringify({stop_reason: 'max_tokens', content: [{type: 'text', text: 'Long explanation cut off...'}]}));
      return;
    }
    res.end(JSON.stringify({
      stop_reason: 'tool_use',
      content: [{type: 'tool_use', id: 'fin-1', name: 'finish', input: {status: 'done', summary: 'Recovered from max_tokens'}}],
    }));
  });
  const original = modelTransport.request;
  modelTransport.request = (url, opts) => original(String(url).replace('https://api.anthropic.com/v1', endpoint), opts);
  t.after(() => { modelTransport.request = original; });

  const result = await runProjectModel(mcpRequest(root), {
    access: {kind: 'api', provider: 'anthropic', model: 'claude-test', keyEnv: 'MODEL_SECRET'},
    env: {HOME: root, PATH: process.env.PATH, MODEL_SECRET: 'private-key'},
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.resultEvent.structured_output.summary, 'Recovered from max_tokens');
  assert.equal(sawTruncatedToolError, true);
  assert.equal(budgets[0], 49000, 'look up the budget before the first expensive request');
  assert.equal(budgets.at(-1), 49000, 'use the selected model’s reported output limit');
  // Receipt must not exist because the truncated slice_stl call was never executed.
  await assert.rejects(() => readFile(join(root, 'receipt.json'), 'utf8'));
});

test('vision request with maxToolCalls:1 recovers from 429 and malformed finish JSON; explicit maxToolCalls still enforced', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'spool.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X2kAAAAASUVORK5CYII=', 'base64'));
  let turn = 0;
  const visionUrl = await loopback(t, async (_req, res) => {
    turn++;
    if (turn === 1) {
      res.writeHead(429, {'retry-after': '0'});
      res.end('busy');
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (turn === 2) {
      res.end(JSON.stringify({
        choices: [{
          finish_reason: 'tool_calls',
          message: {role: 'assistant', content: null, tool_calls: [{id: 'v1', type: 'function', function: {name: 'finish', arguments: '{broken'}}]},
        }],
      }));
      return;
    }
    res.end(JSON.stringify({
      choices: [{
        finish_reason: 'tool_calls',
        message: {role: 'assistant', content: null, tool_calls: [{id: 'v2', type: 'function', function: {name: 'finish', arguments: JSON.stringify({status: 'done', summary: 'PETG Translucent'})}}]},
      }],
    }));
  });
  const visionResult = await runProjectModel({
    cwd: root,
    visionImage: 'spool.png',
    maxToolCalls: 1,
    args: ['-p', '--tools', '', '--json-schema', schema, 'Read spool label'],
    mcpConfig: {mcpServers: {}},
  }, {access: {kind: 'endpoint', url: visionUrl, model: 'vision'}});
  assert.equal(visionResult.exitCode, 0);
  assert.equal(visionResult.resultEvent.structured_output.summary, 'PETG Translucent');
  assert.equal(visionResult.toolCalls, 1);

  // Explicit maxToolCalls: 1 still stops when a second valid tool call is attempted.
  let capTurn = 0;
  const capUrl = await loopback(t, async (_req, res) => {
    capTurn++;
    res.setHeader('content-type', 'application/json');
    const name = capTurn === 1 ? 'mcp_printer_design_view' : 'mcp_printer_slice_stl';
    res.end(JSON.stringify({
      choices: [{
        finish_reason: 'tool_calls',
        message: {role: 'assistant', content: null, tool_calls: [{id: `c${capTurn}`, type: 'function', function: {name, arguments: '{}'}}]},
      }],
    }));
  });
  const capped = await runProjectModel(mcpRequest(root, {maxToolCalls: 1}), {
    access: {kind: 'endpoint', url: capUrl, model: 'test'},
    env: {HOME: root, PATH: process.env.PATH},
  });
  assert.deepEqual(capped.limit, {kind: 'tool-calls', value: 1});
});

const apiOptions = (url,root)=>({access:{kind:'endpoint',url,model:'lab'},env:{HOME:root,PATH:process.env.PATH}});
test('OpenAI-style stream assembles split JSON, tool names, and UTF-8 without replaying the POST', async t=>{
  const root=await fixture(t);
  let calls=0,stream;
  const endpoint=await loopback(t,async(req,res)=>{
    calls++;
    stream=(await readJsonBody(req)).stream;
    res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8'});
    res.write(': open\r\n\r\n');
    const sent=(delta,finish_reason=null)=>'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason}]})+'\r\n\r\n';
    const body=Buffer.from(sent({tool_calls:[{index:0,id:'t',type:'function',function:{name:'fin',arguments:'{"status":"done",'}}]})+
      sent({tool_calls:[{index:0,function:{name:'ish',arguments:'"summary":"Héllo 🛠"}'}}]})+sent({},'tool_calls')+'data: [DONE]\n\n');
    const i=body.indexOf('🛠')+1;
    res.write(body.subarray(0,i));
    setImmediate(()=>res.end(body.subarray(i)));
  });
  const result=await runProjectModel(noToolRequest(root),apiOptions(endpoint,root));
  assert.equal(result.resultEvent?.structured_output?.summary,'Héllo 🛠');
  assert.equal(stream,true);
  assert.equal(calls,1);
});
test('partial stream never dispatches a well-formed but unconfirmed tool, allows one bounded retry and stops if still partial', async t=>{
  const root=await fixture(t);
  let calls=0;
  const endpoint=await loopback(t,async(req,res)=>{
    calls++;
    await readJsonBody(req);
    res.writeHead(200,{'content-type':'text/event-stream'});
    const delta={tool_calls:[{index:0,id:'z',type:'function',function:{name:'mcp_printer_slice_stl',arguments:'{}'}}]};
    res.end('data: '+JSON.stringify({choices:[{index:0,delta}]})+'\n\n');
  });
  const result=await runProjectModel(mcpRequest(root),apiOptions(endpoint,root));
  assert.match(result.resultEvent.result,/stream|incomplete/i);
  assert.equal(calls,2,'1 initial + 1 bounded retry on clean partial EOF');
  await assert.rejects(readFile(join(root,'receipt.json')), {code:'ENOENT'});

  // A single clean partial EOF followed by a complete response recovers cleanly without executing partial tools.
  let recCalls=0;
  const recoverEndpoint=await loopback(t,async(req,res)=>{
    recCalls++;
    await readJsonBody(req);
    res.writeHead(200,{'content-type':'text/event-stream'});
    if(recCalls===1){
      const delta={tool_calls:[{index:0,id:'z',type:'function',function:{name:'mcp_printer_slice_stl',arguments:'{}'}}]};
      res.end('data: '+JSON.stringify({choices:[{index:0,delta}]})+'\n\n');
      return;
    }
    res.write('data: '+JSON.stringify({choices:[{index:0,delta:{tool_calls:[{index:0,id:'f',type:'function',function:{name:'finish',arguments:'{"status":"done","summary":"recovered partial eof"}'}}]}}]})+'\n\n');
    res.write('data: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:'tool_calls'}]})+'\n\n');
    res.end('data: [DONE]\n\n');
  });
  const recovered=await runProjectModel(mcpRequest(root),apiOptions(recoverEndpoint,root));
  assert.equal(recovered.exitCode,0);
  assert.equal(recovered.resultEvent.structured_output.summary,'recovered partial eof');
  assert.equal(recCalls,2);
  await assert.rejects(readFile(join(root,'receipt.json')), {code:'ENOENT'});
});
test('an endpoint that explicitly rejects streaming gets one JSON fallback, auth failures never do',async t=>{
  const root=await fixture(t);
  const seen=[];
  const endpoint=await loopback(t,async(req,res)=>{
    const b=await readJsonBody(req);
    seen.push(b.stream);
    if(b.stream){res.writeHead(422);res.end('stream is unsupported');return;}
    res.end(JSON.stringify({choices:[{message:{tool_calls:[{id:'x',function:{name:'finish',arguments:'{"status":"done","summary":"finished"}'}}]}}]}));
  });
  const result=await runProjectModel(noToolRequest(root),apiOptions(endpoint,root));
  assert.equal(result.resultEvent.structured_output.status,'done');
  assert.deepEqual(seen,[true,undefined]);
  let count=0;
  const denied=await loopback(t,async(req,res)=>{
    ++count;await readJsonBody(req);res.writeHead(401);res.end('stream is not supported');
  });
  const failed=await runProjectModel(noToolRequest(root),apiOptions(denied,root));
  assert.match(failed.resultEvent.result,/401/);assert.equal(count,1);
});
test('Anthropic content deltas assemble only after message_stop',async t=>{
  const root=await fixture(t);
  let calls=0;
  const endpoint=await loopback(t,async(req,res)=>{
    if(req.method==='GET'){res.writeHead(404);res.end();return;}
    calls++;await readJsonBody(req);
    res.writeHead(200,{'content-type':'text/event-stream'});
    for(const item of [
      {type:'message_start',message:{role:'assistant',content:[]}},
      {type:'content_block_start',index:0,content_block:{type:'tool_use',id:'z',name:'finish',input:{}}},
      {type:'ping'},{type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'{"status":"done",'}},
      {type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'"summary":"assembled"}'}},
      {type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:'tool_use'}},{type:'message_stop'},
    ])res.write('event: '+item.type+'\ndata: '+JSON.stringify(item)+'\n\n');
    res.end();
  });
  const original=modelTransport.request;
  modelTransport.request=(url,opts)=>original(String(url).replace('https://api.anthropic.com/v1',endpoint),opts);
  t.after(()=>{modelTransport.request=original;});
  const result=await runProjectModel(noToolRequest(root),{access:{kind:'api',provider:'anthropic',model:'lab',keyEnv:'K'},env:{HOME:root,PATH:process.env.PATH,K:'local'}});
  assert.equal(result.resultEvent?.structured_output?.summary,'assembled');
  assert.equal(calls,1);
});

test('history keeps the request photo, current views and tool IDs. Only earlier pictures are compacted',async()=>{
  const {compactToolImages}=await import('../dist/provider-stream.js');
  const image={type:'image_url',image_url:{url:'data:image/png;base64,'+'X'.repeat(80)}};
  const view={type:'image',source:{data:'Y'.repeat(87)}};
  const results=[{role:'system',content:'fixed'},{role:'user',content:[image]},
    {role:'tool',tool_call_id:'a',content:'measurement'},
    {role:'user',content:[image]},
    {role:'user',content:[{type:'tool_result',tool_use_id:'b',content:[{type:'text',text:'fit'},view]}]},
    {role:'user',content:[view]}];
  assert.equal(compactToolImages(results,180),1);
  assert.strictEqual(results[1].content[0],image);
  assert.strictEqual(results[2].content,'measurement');
  assert.match(results[3].content[0].text,/request/i);
  assert.equal(compactToolImages(results,0),1);
  assert.equal(results[4].content[0].tool_use_id,'b');
  assert.equal(results[4].content[0].content[0].text,'fit');
  assert.strictEqual(results[5].content[0],view);
  assert.equal(compactToolImages(results,0),0);
});
test('no silent provider re-run after a header timeout', async t=>{
  const root=await fixture(t),original=modelTransport.request;
  let attempts=0;
  modelTransport.request=async()=>{attempts++;throw new TypeError('fetch failed',{cause:{code:'UND_ERR_HEADERS_TIMEOUT'}});};
  t.after(()=>{modelTransport.request=original;});
  const result=await runProjectModel(noToolRequest(root),{access:{kind:'api',provider:'openai',keyEnv:'K',model:'lab'},env:{HOME:root,PATH:process.env.PATH,K:'secret'}});
  assert.equal(result.exitCode,1);
  assert.equal(attempts,1);
});


test('CLI handoffs accept a complete final object after prose and snippets, never a nested draft',async()=>{
  const {parseProjectJson}=await import('../dist/project-worker.js');
  const shape=JSON.parse(schema);
  const result={status:'done',summary:'A "brace }" and { inside a string. \\ Finished.'};
  const body=JSON.stringify(result,null,2);
  for(const raw of ['Done. '+body,'Wall set {2 mm.\n'+body,body+'\nLet me know.', '{"wall":2}\nFinal:\n'+body,'{"status":"done","summary":"old"}\n'+body+'\n{}']){
    assert.deepEqual(parseProjectJson(raw,shape),result);
  }
  for(const raw of ['{}','{"status":"done"}','{"draft":'+body+'}', '['+body+']',body.slice(0,-1),'{"status":"done","summary":null}']){
    assert.equal(parseProjectJson(raw,shape),undefined);
  }
});

test('compatible endpoints keep tool signatures, reasoning and two parallel IDs that share an index',async t=>{
  const root=await fixture(t);
  let seen;
  const endpoint=await loopback(t,async(req,res)=>{
    const body=await readJsonBody(req);
    if(body.messages.length<=2){
      res.writeHead(200,{'content-type':'text/event-stream'});
      const delta=(data,finish_reason=null)=>res.write('data: '+JSON.stringify({choices:[{delta:data,finish_reason}]})+'\n\n');
      const part=(id,name,args)=>({index:0,id,type:'function',function:{name,arguments:args}});
      delta({reasoning_content:'private '});
      delta({reasoning_content:'state',tool_calls:[{...part('a','mcp_printer_design_view','{'),extra_content:{google:{thought_signature:'opaque'}}}]});
      delta({tool_calls:[part('b','mcp_printer_slice_stl','{}')]});
      delta({tool_calls:[{index:0,id:'a',function:{arguments:'}'}}]});
      delta({},'tool_calls');delta({role:'assistant',content:''});
      res.end('data: [DONE]\n\n');return;
    }
    seen=body.messages;
    res.end(JSON.stringify({choices:[{message:{tool_calls:[{id:'x',function:{name:'finish',arguments:'{"status":"done","summary":"finished"}'}}]}}]}));
  });
  const events=[];
  const result=await runProjectModel(mcpRequest(root),apiOptions(endpoint,root),undefined,e=>events.push(e));
  assert.equal(result.resultEvent.structured_output.summary,'finished');
  assert.equal(seen.find(m=>m.role==='assistant').reasoning_content,'private state');
  const calls=seen.find(m=>m.role==='assistant').tool_calls;
  assert.deepEqual(calls.map(c=>[c.id,c.function.arguments]),[['a','{}'],['b','{}']]);
  assert.equal(calls[0].extra_content.google.thought_signature,'opaque');
  assert.deepEqual(seen.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['a','b']);
  assert.doesNotMatch(JSON.stringify([result,events]),/opaque|private state/);
});

test('the finish tool sends missing required fields back to the model and never accepts an empty result',async t=>{
  const root=await fixture(t);
  let inputs=[];
  const endpoint=await loopback(t,async(req,res)=>{
    inputs.push(await readJsonBody(req));
    const good=inputs.length===2;
    res.end(JSON.stringify({choices:[{message:{tool_calls:[{id:good?'b':'a',function:{name:'finish',arguments:good?'{"status":"done","summary":"corrected"}':'{}'}}]}}]}));
  });
  const result=await runProjectModel(noToolRequest(root),apiOptions(endpoint,root));
  assert.equal(result.resultEvent.structured_output.summary,'corrected');
  assert.match(inputs[1].messages.at(-1).content,/required fields.*summary/is);
});

test('a single connection reset or overloaded event retries only the unexecuted turn',async t=>{
  for(const kind of ['reset','interrupted','overloaded']){
    const root=await fixture(t);
    const attempts=[];
    const endpoint=await loopback(t,async(req,res)=>{
      const b=await readJsonBody(req);
      attempts.push(b);
      const execution={id:'a',type:'function',function:{name:'mcp_printer_design_view',arguments:'{}'}};
      if(attempts.length===1){
        res.end(JSON.stringify({choices:[{message:{role:'assistant',tool_calls:[execution]}}]}));return;
      }
      if(attempts.length===2){
        if(kind==='reset'){res.socket.destroy();return;}
        res.writeHead(200,{'content-type':'text/event-stream'});
        res.write('data: '+JSON.stringify({choices:[{delta:{tool_calls:[{id:'b',function:{name:'mcp_printer_slice_stl',arguments:'{}'}}]}}]})+'\n\n');
        if(kind==='overloaded')res.end('data: '+JSON.stringify({type:'error',error:{type:'overloaded_error'}})+'\n\n');
        else setTimeout(()=>res.destroy(),20);
        return;
      }
      res.end(JSON.stringify({choices:[{message:{tool_calls:[{id:'end',function:{name:'finish',arguments:'{"status":"done","summary":"ok"}'}}]}}]}));
    });
    const result=await runProjectModel(mcpRequest(root),apiOptions(endpoint,root));
    assert.equal(result.resultEvent?.structured_output?.summary,'ok',kind);
    assert.equal(result.toolCalls,2);
    assert.equal(attempts.length,3);
    assert.deepEqual(attempts[2],attempts[1]);
    const receipt=JSON.parse(await readFile(join(root,'receipt.json'),'utf8'));
    assert.equal(receipt.called,'design_view');
  }
});

test('context error geometrically reduces history while preserving original request, current tool and IDs',async t=>{
  const root=await fixture(t);
  await writeFile(join(root,'notes.txt'),'many lines '.repeat(5000));
  const attempts=[];
  const endpoint=await loopback(t,async(req,res)=>{
    const body=await readJsonBody(req);
    attempts.push(body);
    if(attempts.length<=2){
      res.end(JSON.stringify({choices:[{message:{role:'assistant',tool_calls:[{id:'r'+attempts.length,function:{name:'read_file',arguments:'{"path":"notes.txt"}'}}]}}]}));return;
    }
    res.writeHead(400);
    res.end(JSON.stringify({error:{code:'context_length_exceeded'}}));
  });
  const result=await runProjectModel(mcpRequest(root),apiOptions(endpoint,root));
  assert.match(result.resultEvent.result,/context is full/i);
  assert.doesNotMatch(result.resultEvent.result,/key|endpoint/i);
  assert.equal(attempts.length,5,'initial 400 + shorten older report + drop oldest call group, then stop');
  assert.deepEqual(attempts[2].messages.slice(0,2),attempts[3].messages.slice(0,2));
  assert.deepEqual(attempts[2].messages.slice(-2),attempts[3].messages.slice(-2));
  assert.deepEqual(attempts[3].messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['r1','r2']);
  assert.ok(JSON.stringify(attempts[3]).length<JSON.stringify(attempts[2]).length-40_000);
  // After shortening still overflows, old group r1 is dropped while original prompt and latest tool r2 stay intact.
  assert.deepEqual(attempts[2].messages.slice(0,2),attempts[4].messages.slice(0,2));
  assert.deepEqual(attempts[2].messages.slice(-2),attempts[4].messages.slice(-2));
  assert.deepEqual(attempts[4].messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['r2']);
});

test('geometric compaction drops half of old call groups per step when large scripts fill context',async t=>{
  const root=await fixture(t);
  await writeFile(join(root,'notes.txt'),'short report '.repeat(250));
  let turn=0,overflows=0;
  const groupCounts=[];
  const endpoint=await loopback(t,async(req,res)=>{
    const body=await readJsonBody(req);
    const bytes=Buffer.byteLength(JSON.stringify(body));
    const toolIds=body.messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id);
    if(turn<6){
      turn++;
      // Simulate 20KB script arguments in assistant tool calls.
      const bigArg=JSON.stringify({path:'notes.txt',note:'x'.repeat(20_000)});
      res.end(JSON.stringify({choices:[{message:{role:'assistant',tool_calls:[{id:'c'+turn,type:'function',function:{name:'read_file',arguments:bigArg}}]}}]}));
      return;
    }
    groupCounts.push(toolIds.length);
    if(bytes>70_000){
      overflows++;
      res.writeHead(400);
      res.end(JSON.stringify({error:{code:'context_length_exceeded'}}));
      return;
    }
    assert.equal(body.messages[1].content,'Make a bracket','original prompt preserved');
    assert.equal(toolIds.at(-1),'c6','latest tool result preserved');
    res.end(JSON.stringify({choices:[{message:{tool_calls:[{id:'fin',function:{name:'finish',arguments:'{"status":"done","summary":"Compacted geometrically"}'}}]}}]}));
  });
  const result=await runProjectModel(mcpRequest(root),apiOptions(endpoint,root));
  assert.equal(result.exitCode,0);
  assert.equal(result.resultEvent.structured_output.summary,'Compacted geometrically');
  assert.ok(overflows<=4,`expected few geometric reductions, got ${overflows} (${groupCounts.join('->')})`);
  assert.ok(groupCounts.at(-1)<groupCounts[0]);
});

test('Anthropic model_context_window_exceeded mid-tool_use compacts and retries, and older max_tokens context 400 shrinks output budget',async t=>{
  // Case A: Claude 4.5+ stop_reason model_context_window_exceeded cutting a tool_use block in SSE.
  const rootA=await fixture(t);
  await writeFile(join(rootA,'notes.txt'),'report '.repeat(800));
  let callsA=0;
  const epA=await loopback(t,async(req,res)=>{
    if(req.method==='GET'){res.end(JSON.stringify({max_tokens:64000}));return;}
    const body=await readJsonBody(req);
    callsA++;
    if(callsA===1){
      res.end(JSON.stringify({stop_reason:'tool_use',content:[{type:'tool_use',id:'r1',name:'read_file',input:{path:'notes.txt'}}]}));
      return;
    }
    if(callsA===2){
      res.end(JSON.stringify({stop_reason:'tool_use',content:[{type:'tool_use',id:'r2',name:'read_file',input:{path:'notes.txt'}}]}));
      return;
    }
    if(callsA===3){
      res.writeHead(200,{'content-type':'text/event-stream'});
      for(const item of [
        {type:'message_start',message:{role:'assistant',content:[]}},
        {type:'content_block_start',index:0,content_block:{type:'tool_use',id:'cut',name:'mcp_printer_slice_stl',input:{}}},
        {type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'{"broken'}},
        {type:'content_block_stop',index:0},
        {type:'message_delta',delta:{stop_reason:'model_context_window_exceeded'}},
        {type:'message_stop'},
      ])res.write('event: '+item.type+'\ndata: '+JSON.stringify(item)+'\n\n');
      res.end();
      return;
    }
    assert.ok(JSON.stringify(body).includes('Earlier result shortened'),'compacted before resend');
    res.end(JSON.stringify({stop_reason:'tool_use',content:[{type:'tool_use',id:'fin',name:'finish',input:{status:'done',summary:'Recovered context window stop'}}]}));
  });
  const origA=modelTransport.request;
  modelTransport.request=(url,opts)=>origA(String(url).replace('https://api.anthropic.com/v1',epA),opts);
  t.after(()=>{modelTransport.request=origA;});
  const resA=await runProjectModel(mcpRequest(rootA),{access:{kind:'api',provider:'anthropic',model:'claude-sonnet-4-5',keyEnv:'K'},env:{HOME:rootA,PATH:process.env.PATH,K:'secret'}});
  assert.equal(resA.exitCode,0);
  assert.equal(resA.resultEvent.structured_output.summary,'Recovered context window stop');
  await assert.rejects(readFile(join(rootA,'receipt.json')), {code:'ENOENT'});

  // Case B: Older Claude HTTP 400 "input length and max_tokens exceed context limit" shrinks reserved max_tokens.
  const rootB=await fixture(t);
  const budgetsB=[];
  const epB=await loopback(t,async(req,res)=>{
    if(req.method==='GET'){res.end(JSON.stringify({max_tokens:64000}));return;}
    const body=await readJsonBody(req);
    budgetsB.push(body.max_tokens);
    if(body.max_tokens>16000){
      res.writeHead(400);
      res.end(JSON.stringify({type:'error',error:{type:'invalid_request_error',message:'input length and `max_tokens` exceed context limit: 185000 + 64000 > 200000'}}));
      return;
    }
    res.end(JSON.stringify({stop_reason:'tool_use',content:[{type:'tool_use',id:'fin',name:'finish',input:{status:'done',summary:'Shrunk max_tokens cleanly'}}]}));
  });
  modelTransport.request=(url,opts)=>origA(String(url).replace('https://api.anthropic.com/v1',epB),opts);
  const resB=await runProjectModel(noToolRequest(rootB),{access:{kind:'api',provider:'anthropic',model:'claude-3-5',keyEnv:'K'},env:{HOME:rootB,PATH:process.env.PATH,K:'secret'}});
  assert.equal(resB.exitCode,0);
  assert.equal(resB.resultEvent.structured_output.summary,'Shrunk max_tokens cleanly');
  assert.deepEqual(budgetsB,[64000,32000,16000]);
});

test('Anthropic re-looks up model output budget after first max_tokens truncation when initial lookup failed',async t=>{
  const root=await fixture(t);
  let lookups=0;
  const budgets=[];
  const endpoint=await loopback(t,async(req,res)=>{
    if(req.method==='GET'){
      lookups++;
      if(lookups===1){res.writeHead(529);res.end('overloaded');return;}
      res.end(JSON.stringify({max_tokens:64000}));
      return;
    }
    const body=await readJsonBody(req);
    budgets.push(body.max_tokens);
    if(body.max_tokens<=8192){
      res.end(JSON.stringify({stop_reason:'max_tokens',content:[{type:'text',text:'cut off at 8192'}]}));
      return;
    }
    res.end(JSON.stringify({stop_reason:'tool_use',content:[{type:'tool_use',id:'f',name:'finish',input:{status:'done',summary:'Upgraded budget after retry lookup'}}]}));
  });
  const orig=modelTransport.request;
  modelTransport.request=(url,opts)=>orig(String(url).replace('https://api.anthropic.com/v1',endpoint),opts);
  t.after(()=>{modelTransport.request=orig;});
  const result=await runProjectModel(noToolRequest(root),{access:{kind:'api',provider:'anthropic',model:'claude-test',keyEnv:'K'},env:{HOME:root,PATH:process.env.PATH,K:'secret'}});
  assert.equal(result.exitCode,0);
  assert.equal(result.resultEvent.structured_output.summary,'Upgraded budget after retry lookup');
  assert.equal(lookups,2);
  assert.deepEqual(budgets,[8192,64000]);
});

test('brief pre-connect network loss retries cleanly, while ambiguous read ETIMEDOUT does not',async t=>{
  const root=await fixture(t),orig=modelTransport.request;
  t.after(()=>{modelTransport.request=orig;});
  const endpoint=await loopback(t,async(req,res)=>{
    await readJsonBody(req);
    res.end(JSON.stringify({choices:[{message:{tool_calls:[{id:'f',function:{name:'finish',arguments:'{"status":"done","summary":"recovered net drop"}'}}]}}]}));
  });
  let netAttempts=0;
  modelTransport.request=async(url,opts)=>{
    netAttempts++;
    if(netAttempts===1){
      const e=Object.assign(new Error('getaddrinfo ENOTFOUND'),{code:'ENOTFOUND',syscall:'getaddrinfo'});
      throw e;
    }
    return orig(url,opts);
  };
  const ok=await runProjectModel(noToolRequest(root),apiOptions(endpoint,root));
  assert.equal(ok.exitCode,0);
  assert.equal(ok.resultEvent.structured_output.summary,'recovered net drop');
  assert.equal(netAttempts,2);

  let readTimeoutAttempts=0;
  modelTransport.request=async()=>{
    readTimeoutAttempts++;
    throw Object.assign(new Error('read ETIMEDOUT'),{code:'ETIMEDOUT',syscall:'read'});
  };
  const failed=await runProjectModel(noToolRequest(root),apiOptions(endpoint,root));
  assert.equal(failed.exitCode,1);
  assert.equal(readTimeoutAttempts,1,'ambiguous post-connect read timeout is never silently retried');
});

test('in-stream server errors retry once while auth/invalid-request stream errors remain final',async t=>{
  for(const errObj of [
    {type:'error',error:{type:'api_error',message:'Internal error'}},
    {error:{code:502,message:'Bad Gateway'}},
  ]){
    const root=await fixture(t);
    let calls=0;
    const endpoint=await loopback(t,async(req,res)=>{
      calls++;await readJsonBody(req);
      res.writeHead(200,{'content-type':'text/event-stream'});
      if(calls===1){res.end('data: '+JSON.stringify(errObj)+'\n\n');return;}
      res.write('data: '+JSON.stringify({choices:[{index:0,delta:{tool_calls:[{index:0,id:'f',type:'function',function:{name:'finish',arguments:'{"status":"done","summary":"recovered stream error"}'}}]}}]})+'\n\n');
      res.write('data: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:'tool_calls'}]})+'\n\n');
      res.end('data: [DONE]\n\n');
    });
    const res=await runProjectModel(noToolRequest(root),apiOptions(endpoint,root));
    assert.equal(res.exitCode,0);
    assert.equal(calls,2);
  }
  // Authentication / invalid_request error inside stream must NOT be retried.
  const root=await fixture(t);
  let authCalls=0;
  const authEp=await loopback(t,async(req,res)=>{
    authCalls++;await readJsonBody(req);
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end('data: '+JSON.stringify({type:'error',error:{type:'authentication_error',message:'invalid key'}})+'\n\n');
  });
  const authRes=await runProjectModel(noToolRequest(root),apiOptions(authEp,root));
  assert.equal(authRes.exitCode,1);
  assert.equal(authCalls,1,'auth stream error is final');
});

test('custom endpoints: missing IDs are written back, repeated tool names do not double, two empty-ID calls stay separate, reasoning_details preserved',async t=>{
  const root=await fixture(t);
  let seenMessages;
  const endpoint=await loopback(t,async(req,res)=>{
    const body=await readJsonBody(req);
    if(body.messages.length<=2){
      res.writeHead(200,{'content-type':'text/event-stream'});
      const send=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({choices:[{index:0,delta,finish_reason}]})+'\n\n');
      send({reasoning_details:[{type:'summary',text:'plan'}]});
      // Repeated full name across fragments + empty ID, followed by a second call at index 0 with empty ID.
      send({tool_calls:[{index:0,id:'',type:'function',function:{name:'mcp_printer_design_view',arguments:'{"a":'}}]});
      send({tool_calls:[{index:0,id:'',function:{name:'mcp_printer_design_view',arguments:'1}'}}]});
      send({tool_calls:[{index:0,id:'',type:'function',function:{name:'mcp_printer_slice_stl',arguments:'{}'}}]});
      send({},'tool_calls');
      res.end('data: [DONE]\n\n');
      return;
    }
    seenMessages=body.messages;
    res.end(JSON.stringify({choices:[{message:{tool_calls:[{id:'fin',function:{name:'finish',arguments:'{"status":"done","summary":"ids and reasoning ok"}'}}]}}]}));
  });
  const result=await runProjectModel(mcpRequest(root),apiOptions(endpoint,root));
  assert.equal(result.exitCode,0);
  assert.equal(result.resultEvent.structured_output.summary,'ids and reasoning ok');
  const assistant=seenMessages.find(m=>m.role==='assistant');
  assert.deepEqual(assistant.reasoning_details,[{type:'summary',text:'plan'}]);
  assert.equal(assistant.tool_calls.length,2,'two empty-ID calls at index 0 stayed separate');
  assert.deepEqual(assistant.tool_calls.map(c=>c.function.name),['mcp_printer_design_view','mcp_printer_slice_stl'],'repeated name did not double');
  assert.ok(assistant.tool_calls[0].id && assistant.tool_calls[1].id && assistant.tool_calls[0].id!==assistant.tool_calls[1].id,'generated distinct non-empty IDs written back');
  assert.deepEqual(seenMessages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),assistant.tool_calls.map(c=>c.id),'saved call IDs match tool_call_id replies');
});

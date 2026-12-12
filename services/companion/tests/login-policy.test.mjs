import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tempDir} from './support/temp.mjs';
import {ModelAccessService} from '../dist/model-access.js';
import {LOGIN_MODELS} from '@scan-to-make/contracts/model-access';
import {preferredLogin, hasCodexSubscription} from '../dist/login-policy.js';
import {findExecutable} from '../dist/ai-tweak-cli.js';

const codex='codex-cli', neon='antigravity-cli', opus='claude-code';
const fixture = async t => {
  const path=await tempDir('counterpart-models-');
  t.after(()=>rm(path,{recursive:true,force:true}));
  return path;
};

test('Dec 11 default probes in order and stops before invoking an unnecessary provider', async () => {
  assert.deepEqual(LOGIN_MODELS.map(x => x.model), ['gpt-6.3-astra','gemini-4-neon-high','claude-opus-5-5']);
  for (const [available, expected, tried] of [
    [[opus,neon,codex],codex,[codex]], [[neon,opus],neon,[codex,neon]],
    [[opus],opus,[codex,neon,opus]], [[], 'none',[codex,neon,opus]]]) {
    const calls=[];
    const selected=await preferredLogin(async kind => { calls.push(kind); return available.includes(kind); });
    assert.deepEqual(selected,{kind:expected});
    assert.deepEqual(calls,tried);
  }
  assert.equal((await preferredLogin(async k=>k===codex ? Promise.reject(Error('not installed')) : true)).kind,neon);
  // The ranking alone controls automatic selection.
  assert.equal((await preferredLogin(async()=>true,[...LOGIN_MODELS].reverse())).kind,opus);
});

test('automatic follows availability on restart, explicit providers and Off never migrate', async t => {
  const dir=await fixture(t);
  let picked=neon, probes=0;
  const calls=[];
  const open=()=>ModelAccessService.open(dir, async choice => {
    calls.push(choice.kind);return {exitCode:0,stdout:JSON.stringify({toolCalls:0,seconds:0})};
  }, {defaultLogin:async()=>{probes++;return {kind:picked};}});
  const service=await open();
  assert.equal(service.get().choice.kind,neon);
  assert.equal(service.get().automatic,true);
  const queued=service.projectWorker();
  picked=codex;
  await service.set(service.get().revision,{kind:'automatic'});
  assert.equal(service.get().choice.kind,codex);
  await queued({cwd:dir,args:[],mcpConfig:{mcpServers:{}},redactionEnv:{}},{});
  assert.deepEqual(calls,[neon]);
  picked=opus;
  let again=await open();
  assert.equal(again.get().choice.kind,opus);
  const before=probes;
  for (const kind of [opus,neon,codex,'none']) {
    await again.set(again.get().revision,{kind});
    again=await open();
    assert.equal(again.get().choice.kind,kind);
    assert.ok(!again.get().automatic);
    assert.equal(probes,before);
  }
  // An old record has no provenance. It may be someone's explicit choice.
  const saved=JSON.parse(await readFile(join(dir,'model-access.json'),'utf8'));
  delete saved.automatic;
  saved.choice={kind:'claude-code'};
  await writeFile(join(dir,'model-access.json'),JSON.stringify(saved));
  assert.equal((await open()).get().choice.kind,opus);
  assert.equal(probes,before);
});

test('Codex must have a usable ChatGPT login, never a key or unrelated process environment',async t=>{
  const root=await fixture(t), source=join(root,'.codex'), executable=join(root,'codex');
  await mkdir(source);
  const env={HOME:root,PATH:'/usr/bin:/bin',OPENAI_API_KEY:'never-transfer'};
  await writeFile(executable,'#!/bin/sh\n[ "$*" = "login status" ] && [ -z "$OPENAI_API_KEY" ] || exit 1\necho "Logged in using ChatGPT" >&2\n',{mode:0o700});
  assert.equal(await hasCodexSubscription(executable,env),false);
  await writeFile(join(source,'auth.json'),'{}');
  assert.equal(await hasCodexSubscription(executable,env),true);
  await writeFile(executable,'#!/bin/sh\necho "Logged in using an API key" >&2\n');
  assert.equal(await hasCodexSubscription(executable,env),false);
});

test('find Antigravity by its CLI or the active T3 release without guessing an old version',async t=>{
  const root=await fixture(t),platform=process.platform+'-'+process.arch;
  const install=join(root,'.t3/tools/antigravity-acp',platform);
  const version='a'.repeat(64), folder=join(install,'versions',version);
  await mkdir(folder,{recursive:true});
  const binary=join(folder,'antigravity');
  await writeFile(binary,'#!/bin/sh\n',{mode:0o700});
  const env={HOME:root,PATH:root};
  await writeFile(join(install,'active.json'),JSON.stringify({releaseId:version}));
  assert.equal(findExecutable('agy',env),binary);
  await writeFile(join(install,'active.json'),JSON.stringify({releaseId:'../invalid'}));
  assert.notEqual(findExecutable('agy',env),binary);
  await writeFile(join(root,'agy'),'#!/bin/sh\n',{mode:0o700});
  assert.equal(findExecutable('agy',env),join(root,'agy'));
});
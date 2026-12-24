import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, readFile, readdir, writeFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tempDir} from './support/temp.mjs';
import {ModelAccessService} from '../dist/model-access.js';
import {LOGIN_MODELS} from '@scan-to-make/contracts/model-access';
import {preferredLogin, hasCodexSubscription, automaticLogin} from '../dist/login-policy.js';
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
test('a removed CLI cannot block automatic selection or leave a temporary profile', {timeout:5000}, async t=>{
  const root=await fixture(t);
  await mkdir(join(root,'.codex'));
  await writeFile(join(root,'.codex','auth.json'),'{}');
  const claude=join(root,'claude');
  await writeFile(claude,'#!/bin/sh\necho \'{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}\'\n',{mode:0o700});
  const source={HOME:root,PATH:'/usr/bin:/bin',SCAN_TO_MAKE_CODEX_PATH:join(root,'missing-codex'),
    SCAN_TO_MAKE_ANTIGRAVITY_PATH:join(root,'missing-agy'),SCAN_TO_MAKE_CLAUDE_PATH:claude};
  const before=await readdir(root);
  assert.deepEqual(await automaticLogin(new AbortController().signal,source),{kind:opus});
  assert.deepEqual(await readdir(root),before);
  await rm(claude);
  assert.deepEqual(await automaticLogin(new AbortController().signal,source),{kind:'none'});
});

test('the signed worker also finds the legacy per-user Claude install', async t=>{
  const root=await fixture(t);
  const bin=join(root,'.claude','local');
  await mkdir(bin,{recursive:true});
  const path=join(bin,'claude');
  await writeFile(path,'#!/bin/sh\nexit 0\n',{mode:0o700});
  assert.equal(findExecutable('claude',{HOME:root,PATH:'/usr/bin:/bin'}),path);
  assert.equal(findExecutable('claude',{HOME:root,PATH:'/usr/bin:/bin',SCAN_TO_MAKE_CLAUDE_PATH:'/custom/claude'}),'/custom/claude');
});

test('expired automatic checks and choices waiting behind them cannot change the saved provider',async t=>{
  const dir=await fixture(t);
  let signal,release,entered;
  const started=new Promise(resolve=>{entered=resolve;});
  const held=new Promise(resolve=>{release=resolve;});
  const service=await ModelAccessService.open(dir,undefined,{defaultLogin:async request=>{
    if(!signal){signal=request;return {kind:codex};}
    signal=request;
    entered();
    await held;
    return {kind:neon};
  }});
  t.after(()=>service.close());
  const before=await readFile(join(dir,'model-access.json'),'utf8');
  const {revision}=service.get();
  const owner=new AbortController();
  const pending=service.set(revision,{kind:'automatic'},owner.signal);
  await started;
  const queued=service.set(revision,{kind:'none'},owner.signal);
  owner.abort();
  assert.equal(signal.aborted,true);
  release();
  const results=await Promise.allSettled([pending,queued]);
  for(const result of results)assert.equal(result.status,'rejected');
  assert.equal(service.get().revision,revision);
  assert.equal(await readFile(join(dir,'model-access.json'),'utf8'),before);
  assert.equal((await service.set(revision,{kind:opus})).choice.kind,opus);
});

test('a login found by the shell retains the PATH its interpreter needs',async t=>{
  const home=await fixture(t);
  const path=join(home,'tools'),helper=join(home,'interpreter'),shell=join(home,'shell');
  await Promise.all([mkdir(path),mkdir(helper),mkdir(join(home,'.codex'))]);
  await writeFile(join(home,'.codex','auth.json'),'{}');
  await writeFile(shell,'#!/bin/sh\necho "__SCAN_TO_MAKE_PATH__'+path+':'+helper+':/usr/bin:/bin__SCAN_TO_MAKE_PATH__"\n',{mode:0o700});
  await writeFile(join(path,'codex'),'#!/usr/bin/env counterpart-fixture-runtime\n',{mode:0o700});
  await writeFile(join(helper,'counterpart-fixture-runtime'),'#!/bin/sh\necho "Logged in using ChatGPT"\n',{mode:0o700});
  const env={HOME:home,SHELL:shell,PATH:'/usr/bin:/bin',SCAN_TO_MAKE_ANTIGRAVITY_PATH:join(home,'absent-agy'),SCAN_TO_MAKE_CLAUDE_PATH:join(home,'absent-claude')};
  // Keep installed system CLIs out of the test. The fixture executable
  // can only start if the shell's interpreter directory is retained.
  const find=(name,source)=>source.PATH.split(':').includes(path) ? findExecutable(name,source) : undefined;
  assert.deepEqual(await automaticLogin(new AbortController().signal,env,find),{kind:codex});
});

test('automaticLogin prefers the login shell codex over a stale binary in a system fallback directory',async t=>{
  const home=await fixture(t);
  const staleDir=join(home,'stale-system'),nvmDir=join(home,'nvm-bin'),shell=join(home,'shell');
  await Promise.all([mkdir(staleDir),mkdir(nvmDir),mkdir(join(home,'.codex'))]);
  await writeFile(join(home,'.codex','auth.json'),'{}');
  await writeFile(join(staleDir,'codex'),'#!/bin/sh\nexit 1\n',{mode:0o700});
  await writeFile(join(nvmDir,'codex'),'#!/bin/sh\necho "Logged in using ChatGPT"\n',{mode:0o700});
  await writeFile(shell,`#!/bin/sh\necho "__SCAN_TO_MAKE_PATH__${nvmDir}:${staleDir}:/usr/bin:/bin__SCAN_TO_MAKE_PATH__"\n`,{mode:0o700});
  const env={HOME:home,SHELL:shell,PATH:`${staleDir}:/usr/bin:/bin`,SCAN_TO_MAKE_ANTIGRAVITY_PATH:join(home,'absent-agy'),SCAN_TO_MAKE_CLAUDE_PATH:join(home,'absent-claude')};
  assert.deepEqual(await automaticLogin(new AbortController().signal,env,findExecutable,new Set([staleDir,'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin'])),{kind:codex});
});

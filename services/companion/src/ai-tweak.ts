import {loginModel,ModelAccessEnvironment as accessEnv,OPENROUTER_API_BASE} from '@scan-to-make/contracts/model-access';
import {modelTransport} from './provider-stream.js';
import {execFile,spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {createWriteStream,existsSync,type WriteStream} from 'node:fs';
import {copyFile,lstat,mkdir,mkdtemp,open,readdir,readFile,rename,rm,rmdir,stat,writeFile} from 'node:fs/promises';
import {homedir,tmpdir,userInfo} from 'node:os';
import {dirname,isAbsolute,join,relative,sep} from 'node:path';
import {promisify} from 'node:util';

/** The one model setting every AI job uses, and the sealed call behind Settings' "Connected" check. */
const CHECK_PROMPT='Reply with the single word OK.';

/** The companion's one model setting (journey.md §3.6). Secrets are referenced by env-var name, never stored. */
export type ModelAccess=
 |{kind:'none'}
 |{kind:'claude-code';model?:string;reasoningEffort?:string}
 |{kind:'antigravity-cli';model?:string;reasoningEffort?:string}
 |{kind:'codex-cli';model?:string;reasoningEffort?:string}
 |{kind:'api';provider:'anthropic'|'openai'|'openrouter';model?:string;reasoningEffort?:string;keyEnv:string}
 /** Any server speaking the OpenAI Responses API (Codex 0.166 dropped chat completions), run through Codex. */
 |{kind:'endpoint';url:string;model:string;keyEnv?:string;reasoningEffort?:string};

export interface AiTweakOptions {
 access:ModelAccess;
 /** Per-attempt wall clock, at most 30 minutes. */
 timeoutMs?:number;
 claudePath?:string;
 codexPath?:string;
 antigravityPath?:string;
 /** The login shell's PATH when the CLI was found only there; appended so its runtime (nvm's node, say) resolves. */
 searchPath?:string;
 /** Python with Pillow (and pillow-heif for HEIC); its bin directory is also on the agent's PATH. */
 python?:string;
 /** Source of HOME, USER and the env var named by keyEnv. Never copied wholesale into a child. */
 env?:NodeJS.ProcessEnv;
 codexAuthSource?:string;
 claudeProjectsDir?:string;
 /** Claude Code reads its login from the login keychain, which only a GUI (Aqua) session can open. */
 requireGuiSession?:boolean;
 signal?:AbortSignal;
 workspaceLimitBytes?:number;
 workspaceLimitFiles?:number;
 logLimitBytes?:number;
}

export type AttemptOutcome='unchanged'|'failed'|'auth-failed'|'needs-gui-session'|'timed-out'|'cancelled';

export interface AttemptResult {
 cliVersion?:string; startedAt:string; wallMs:number;
 exitCode:number|null; signal:string|null; outcome:AttemptOutcome; reason?:string;
 finalMessage?:string;
 usage?:Record<string,unknown>;
 seal:Record<string,unknown>;
 logs:Record<string,string>;
 auth?:{refreshed:boolean;writtenBack:boolean;conflict:boolean};
}

const run=promisify(execFile);
const MODEL=/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const EFFORT=/^(minimal|low|medium|high|xhigh|max)$/;
const ENV_NAME=/^[A-Z_][A-Z0-9_]{0,127}$/;
const AUTH_FAILURE=/not logged in|please run \/login|invalid api key|invalid x-api-key|authentication_error|unauthorized|\b401\b|login required|please log in|no auth credentials|sign in again|token (?:is )?expired/i;
const DEFAULT_TIMEOUT=1800000;

/** Parse the operator/Mac-app environment contract; unknown or partial settings fail closed. */
export function modelAccessFromEnv(env:NodeJS.ProcessEnv=process.env):ModelAccess{
 const kind=env[accessEnv.kind]??'none',model=env[accessEnv.model]||undefined,effort=env[accessEnv.effort]||undefined;
 let access:ModelAccess;
 if(kind==='none')access={kind};
 else if(kind==='claude-code')access=effort!==undefined?{kind,model,reasoningEffort:effort}:{kind,model};
 else if(kind==='antigravity-cli')access=effort!==undefined?{kind,model,reasoningEffort:effort}:{kind,model};
 else if(kind==='codex-cli')access={kind,model,reasoningEffort:effort};
 else if(kind==='api')access={kind,provider:env[accessEnv.provider] as 'anthropic'|'openai'|'openrouter',model,reasoningEffort:effort,keyEnv:env[accessEnv.keyName]??''};
 else if(kind==='endpoint')access={kind,url:env[accessEnv.endpoint]??'',model:model??'',keyEnv:env[accessEnv.keyName]||undefined,reasoningEffort:effort};
 else throw Error('Invalid SCAN_TO_MAKE_AI_ACCESS');
 validateAccess(access);return access;
}

export function validateAccess(access:ModelAccess){
 const fail=()=>{throw Error('Invalid model access');};
 if('model' in access&&access.model!==undefined&&!MODEL.test(access.model))fail();
 if('reasoningEffort' in access&&access.reasoningEffort!==undefined&&!EFFORT.test(access.reasoningEffort))fail();
 if(access.kind==='api'){if(!['anthropic','openai','openrouter'].includes(access.provider)||!ENV_NAME.test(access.keyEnv))fail();}
 else if(access.kind==='endpoint'){
  let url:URL;try{url=new URL(access.url);}catch{return fail();}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||!MODEL.test(access.model))fail();
  if(access.keyEnv!==undefined&&!ENV_NAME.test(access.keyEnv))fail();
 }else if(!['none','claude-code','codex-cli','antigravity-cli'].includes(access.kind))fail();
}

const cliFor=(access:ModelAccess)=>access.kind==='antigravity-cli'?'agy':access.kind==='claude-code'||access.kind==='api'&&access.provider==='anthropic'?'claude':'codex';

type Plan = {cli:'agy';executable:string;env:Record<string,string>;model:string;reasoningEffort?:string} |
 {cli:'claude'|'codex';executable:string;args(lastMessage:string,prompt:string):string[];env:Record<string,string>;codexConfig?:string;codexAuth?:string}

function plan(access:Exclude<ModelAccess,{kind:'none'}>,options:AiTweakOptions,binDir:string,tmp:string,codexHome:string,privateHome:string):Plan{
 const source=options.env??process.env,home=source.HOME||homedir();
 const cli=cliFor(access),executable=cli==='agy'?options.antigravityPath:cli==='claude'?options.claudePath:options.codexPath;
 if(!executable||!isAbsolute(executable))throw Error(`No absolute ${cli} executable configured`);
 const path=[binDir,dirname(executable),...(options.python&&isAbsolute(options.python)?[dirname(options.python)]:[]),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin',
  ...(options.searchPath??'').split(':').filter(dir=>isAbsolute(dir))];
 // Built from scratch: an inherited ANTHROPIC_API_KEY would silently move a subscription run onto API billing.
 const env:Record<string,string>={HOME:home,PATH:[...new Set(path)].join(':'),TMPDIR:tmp+sep,LANG:source.LANG||'en_US.UTF-8',SHELL:source.SHELL||defaultShell()};
 // The user's own sign-in location; a custom Claude config dir also names its keychain entry.
 for(const name of ['USER','LOGNAME','CLAUDE_CONFIG_DIR'] as const)if(source[name])env[name]=source[name]!;
 // Claude Code finds its keychain login by account name. A launchd agent's environment has no USER
 // (KAN-199: "Not logged in" while David was signed in), so take it from the account database.
 const account=accountName();
 if(account){env.USER??=account;env.LOGNAME??=account;}
 const key=(name:string)=>{const value=source[name];if(!value)throw new AccessFailure(`Key variable ${name} is empty`);return value;};
 if(cli==='agy'){
  delete env.CLAUDE_CONFIG_DIR;
  return {cli,executable,env,model:access.model??loginModel('antigravity-cli').model,reasoningEffort:'reasoningEffort' in access?access.reasoningEffort:undefined};
 }
 if(cli==='claude'){
  Object.assign(env,{CLAUDE_CODE_DISABLE_CLAUDE_MDS:'1',ENABLE_CLAUDEAI_MCP_SERVERS:'false',CLAUDE_CODE_DISABLE_AUTO_MEMORY:'1'});
  if(access.kind==='api')env.ANTHROPIC_API_KEY=key(access.keyEnv);
  const model=('model' in access&&access.model)||loginModel('claude-code').model;
  const effort=('reasoningEffort' in access&&access.reasoningEffort)||loginModel('claude-code').effort;
  const settings=JSON.stringify({disableAllHooks:true,autoMemoryEnabled:false,enabledPlugins:{}});
  return {cli,executable,env,args:(_last,prompt)=>['-p',prompt,'--model',model,'--effort',effort,'--dangerously-skip-permissions','--setting-sources','','--settings',settings,'--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--output-format','stream-json','--verbose']};
 }
 env.CODEX_HOME=codexHome;
 // Codex also finds user skills and shell profiles through HOME (~/.agents/skills, ~/.zprofile); its sign-in is copied, so HOME can be private.
 env.HOME=privateHome;
 const toml=(value:string)=>JSON.stringify(value);
 const lines:string[]=[];
 const model=('model' in access&&access.model)||loginModel('codex-cli').model,effort=('reasoningEffort' in access&&access.reasoningEffort)||(access.kind==='codex-cli'?loginModel('codex-cli').effort:undefined);
 lines.push(`model = ${toml(model)}`);if(effort)lines.push(`model_reasoning_effort = ${toml(effort)}`);
 let codexAuth:string|undefined;
 if(access.kind==='codex-cli')codexAuth=options.codexAuthSource??join(source.CODEX_HOME||join(home,'.codex'),'auth.json');
 else if(access.kind==='api')env.CODEX_API_KEY=key(access.keyEnv);
 else if(access.kind==='endpoint'){
  lines.push('model_provider = "scan-to-make"');
  if(access.keyEnv)env.SCAN_TO_MAKE_AI_KEY=key(access.keyEnv);
  lines.push('','[model_providers.scan-to-make]','name = "Scan to Make endpoint"',`base_url = ${toml(access.url)}`,'wire_api = "responses"');
  if(access.keyEnv)lines.push('env_key = "SCAN_TO_MAKE_AI_KEY"');
 }
 // Off: the user's ChatGPT connectors, plugins and memories. Codex's built-in system skills remain.
 lines.push('','[features]','apps = false','plugins = false','remote_plugin = false','plugin_discovery_prefetch = false','memories = false','');
 return {cli,executable,env,codexConfig:lines.join('\n'),codexAuth,
  args:(last,prompt)=>['exec',prompt,'--dangerously-bypass-approvals-and-sandbox','--skip-git-repo-check','--json','-o',last]};
}
class AccessFailure extends Error {}

function accountName(){try{return userInfo().username||undefined;}catch{return undefined;}}
/** The agent's shell when the worker environment names none (a keyed worker starts empty): zsh on
 * macOS as before; elsewhere the account's own login shell, else bash. Linux often has no /bin/zsh. */
export function defaultShell(platform:NodeJS.Platform=process.platform,account:()=>string|null|undefined=()=>{try{return userInfo().shell;}catch{return undefined;}},exists:(path:string)=>boolean=existsSync):string{
 if(platform==='darwin')return '/bin/zsh';
 const own=account();
 if(own&&isAbsolute(own)&&exists(own))return own;
 return ['/bin/bash','/usr/bin/bash'].find(exists)??'/bin/sh';
}

/**
 * T3 Code's rule for Claude's init capabilities, applied to `claude auth status`: signed in through
 * another provider, a token, a key, an email or a subscription. Only an explicit "no" counts as signed out.
 */
export function claudeSignedIn(stdout:string):boolean|undefined{
 let status:Record<string,unknown>;
 try{const value:unknown=JSON.parse(stdout.trim());if(!value||typeof value!=='object'||Array.isArray(value))return undefined;status=value as Record<string,unknown>;}
 catch{return undefined;}
 const set=(name:string)=>typeof status[name]==='string'&&status[name]!==''&&status[name]!=='none';
 if(set('apiProvider')&&status.apiProvider!=='firstParty')return true;
 if(status.loggedIn===true||set('authMethod')||set('tokenSource')||set('apiKeySource')||set('email')||set('subscriptionType'))return true;
 return status.loggedIn===false?false:undefined;
}

/** The subscription CLI's own sign-in report, read with the sealed run's environment before any prompt. */
async function signedIn(p:Plan,access:Exclude<ModelAccess,{kind:'none'}>,cwd:string):Promise<boolean|undefined>{
 if(access.kind==='claude-code'){
  const out=await run(p.executable,['auth','status'],{cwd,env:p.env,timeout:20000,maxBuffer:64*1024}).then(r=>r.stdout,(e:{stdout?:string})=>e.stdout??'');
  return claudeSignedIn(out);
 }
 if(access.kind==='codex-cli'){
  return run(p.executable,['login','status'],{cwd,env:p.env,timeout:20000,maxBuffer:64*1024}).then(()=>true,
   (e:{code?:unknown;stdout?:string;stderr?:string})=>e.code===1&&/not logged in/i.test(`${e.stdout??''}${e.stderr??''}`)?false:undefined);
 }
 return undefined;
}

/** Claude Code's keychain login is unreadable from SSH/background sessions (KAN-177). */
export async function inGuiSession():Promise<boolean>{
 if(process.platform!=='darwin')return true;
 try{return (await run('launchctl',['managername'],{timeout:5000})).stdout.trim()==='Aqua';}catch{return false;}
}

// ---- process supervision ---------------------------------------------------------------------

interface ProcessRow {pid:number;ppid:number;pgid:number}
async function processTable():Promise<ProcessRow[]>{
 const {stdout}=await run('ps',['-A','-o','pid=,ppid=,pgid='],{timeout:5000,maxBuffer:8*1024*1024});
 return stdout.split('\n').map(line=>line.trim().split(/\s+/).map(Number)).filter(r=>r.length===3&&r.every(Number.isSafeInteger)).map(([pid,ppid,pgid])=>({pid:pid!,ppid:ppid!,pgid:pgid!}));
}

/** Processes still carrying this attempt's environment marker, even after reparenting to launchd/init. */
async function markedProcesses(marker:string):Promise<Set<number>>{
 const found=new Set<number>();
 if(process.platform==='linux'){
  let entries:string[]=[];try{entries=await readdir('/proc');}catch{return found;}
  for(const entry of entries){
   if(!/^\d+$/.test(entry))continue;
   try{if((await readFile(`/proc/${entry}/environ`)).includes(marker))found.add(Number(entry));}catch{/* exited or not ours */}
  }
 }else{
  try{
   // `ps -E` appends the environment of the caller's own processes to the command column.
   const {stdout}=await run('ps',['-A','-E','-ww','-o','pid=,command='],{timeout:10000,maxBuffer:128*1024*1024});
   for(const line of stdout.split('\n'))if(line.includes(marker)){const pid=Number(line.trim().split(/\s+/,1)[0]);if(Number.isSafeInteger(pid))found.add(pid);}
  }catch{/* fall back to the process tree */}
 }
 found.delete(process.pid);return found;
}

/**
 * Tracks every descendant of a detached CLI, including workers that call setsid (Codex shells),
 * so none outlive the attempt: by parent links while it runs, and by an environment
 * marker every descendant inherits. Tree pids are killed only if their process group is unchanged.
 */
class Descendants {
 private seen=new Map<number,number>();
 constructor(private root:number,private marker:string){this.seen.set(root,root);}
 async poll(){
  let rows:ProcessRow[];try{rows=await processTable();}catch{return;}
  const children=new Map<number,ProcessRow[]>();for(const row of rows){const list=children.get(row.ppid)??[];list.push(row);children.set(row.ppid,list);}
  const queue=[...this.seen.keys()];
  while(queue.length){
   const pid=queue.pop()!;
   for(const child of children.get(pid)??[])if(!this.seen.has(child.pid)&&child.pid!==process.pid){this.seen.set(child.pid,child.pgid);queue.push(child.pid);}
  }
  // A worker whose parent exited is reparented; its group still identifies it.
  for(const row of rows)if(!this.seen.has(row.pid)&&row.pid!==process.pid&&[...this.seen.values()].includes(row.pgid)&&row.pgid!==process.pid)this.seen.set(row.pid,row.pgid);
 }
 async kill(signal:NodeJS.Signals){
  await this.poll();
  let rows:ProcessRow[]=[];try{rows=await processTable();}catch{/* fall back to the group signal below */}
  const live=new Map(rows.map(row=>[row.pid,row.pgid]));
  try{process.kill(-this.root,signal);}catch{/* group gone */}
  for(const [pid,pgid] of this.seen){
   if(pid<=1||pid===process.pid||live.get(pid)!==pgid)continue;
   try{process.kill(pid,signal);}catch{/* gone */}
  }
  for(const pid of await markedProcesses(this.marker))if(pid>1){try{process.kill(pid,signal);}catch{/* gone */}}
 }
 async alive(){
  let rows:ProcessRow[];try{rows=await processTable();}catch{return false;}
  return rows.some(row=>this.seen.get(row.pid)===row.pgid)||(await markedProcesses(this.marker)).size>0;
 }
}

async function workspaceUsage(root:string,limitFiles:number){
 let bytes=0,files=0;
 const walk=async(path:string):Promise<void>=>{
  let entries;try{entries=await readdir(path,{withFileTypes:true});}catch{return;}
  for(const entry of entries){
   if(++files>limitFiles)return;
   const full=join(path,entry.name);
   if(entry.isDirectory())await walk(full);
   else if(entry.isFile()){try{bytes+=(await lstat(full)).size;}catch{/* removed meanwhile */}}
  }
 };
 await walk(root);return {bytes,files};
}

// ---- logs and seal evidence ------------------------------------------------------------------

function jsonLines(text:string){const out:Record<string,any>[]=[];for(const line of text.split('\n')){if(!line.trim())continue;try{out.push(JSON.parse(line));}catch{/* partial line */}}return out;}
const clip=(value:unknown,limit=8000)=>typeof value==='string'?value.slice(0,limit):undefined;

function claudeEvidence(transcript:string){
 const events=jsonLines(transcript);
 const init=events.find(e=>e.type==='system'&&e.subtype==='init'),result=[...events].reverse().find(e=>e.type==='result');
 const seal:Record<string,unknown>={sessionId:init?.session_id,model:init?.model,apiKeySource:init?.apiKeySource,
  mcpServers:(init?.mcp_servers??[]).map((s:any)=>s?.name),plugins:(init?.plugins??[]).map((p:any)=>p?.source??p?.name),
  skills:(init?.skills??[]).length,hookEvents:events.filter(e=>e.type==='system'&&String(e.subtype??'').startsWith('hook')).length};
 const usage=result?{durationMs:result.duration_ms,turns:result.num_turns,isError:result.is_error,subtype:result.subtype,usage:result.usage}:undefined;
 return {seal,usage,final:clip(result?.result),failed:Boolean(result?.is_error),text:String(result?.result??'')};
}

async function claudeSession(projects:string,sessionId:unknown,logs:string,seal:Record<string,unknown>,prompt:string){
 if(typeof sessionId!=='string'||!/^[0-9a-f-]{36}$/.test(sessionId))return undefined;
 let dirs:string[];try{dirs=await readdir(projects);}catch{return undefined;}
 for(const dir of dirs){
  const file=join(projects,dir,`${sessionId}.jsonl`);
  try{await lstat(file);}catch{continue;}
  const target=join(logs,'claude-session.jsonl');await copyFile(file,target);
  const events=jsonLines(await readFile(target,'utf8'));
  const attachments=events.filter(e=>e.type==='attachment').map(e=>String(e.attachment?.type));
  const firstUser=events.find(e=>e.type==='user')?.message?.content;
  seal.attachmentTypes=[...new Set(attachments)].sort();
  seal.memoryAttachments=attachments.filter(type=>/memory|claude_?md|nested|rules/i.test(type));
  seal.firstUserMessageIsPrompt=(typeof firstUser==='string'?firstUser:firstUser?.[0]?.text)===prompt;
  // The sealed run's session belongs to Scan to Make's logs, not the user's Claude Code history.
  await rm(file,{force:true});await rmdir(join(projects,dir)).catch(()=>undefined);
  return target;
 }
 return undefined;
}

async function codexEvidence(codexHome:string,stdout:string,logs:string,prompt:string){
 const events=jsonLines(stdout);
 const threadId=events.find(e=>e.type==='thread.started')?.thread_id;
 const usage=[...events].reverse().find(e=>e.type==='turn.completed')?.usage;
 const errors=events.filter(e=>e.type==='error'||e.type==='turn.failed'||e.item?.type==='error').map(e=>JSON.stringify(e).slice(0,500));
 const seal:Record<string,unknown>={threadId};let rollout:string|undefined;
 const find=async(dir:string):Promise<string|undefined>=>{
  let entries;try{entries=await readdir(dir,{withFileTypes:true});}catch{return undefined;}
  for(const entry of entries){
   const full=join(dir,entry.name);
   if(entry.isDirectory()){const hit=await find(full);if(hit)return hit;}
   else if(entry.name.endsWith('.jsonl')&&(typeof threadId!=='string'||entry.name.includes(threadId)))return full;
  }
  return undefined;
 };
 const source=await find(join(codexHome,'sessions'));
 if(source){
  rollout=join(logs,'codex-rollout.jsonl');await copyFile(source,rollout);
  const items=jsonLines(await readFile(rollout,'utf8'));
  const context=items.find(e=>e.type==='turn_context')?.payload;
  const messages=items.filter(e=>e.type==='response_item'&&e.payload?.type==='message');
  const texts=(role:string)=>messages.filter(e=>e.payload.role===role).flatMap(e=>(e.payload.content??[]).map((c:any)=>String(c.text??'')));
  Object.assign(seal,{model:context?.model,effort:context?.effort,
   developerMessages:texts('developer').map(t=>t.replace(/\s+/g,' ').slice(0,48)),
   userMessagesArePrompt:texts('user').filter(t=>!t.startsWith('<environment_context>')).every(t=>t===prompt)});
 }
 return {seal,usage,rollout,errors};
}

/** Bounded, ordered write of a child stream to a log file. */
function sink(path:string,limit:number,onOverflow:()=>void,onError:()=>void){
 const stream:WriteStream=createWriteStream(path,{flags:'wx',mode:0o600});let bytes=0,overflow=false,failed=false;
 // An unhandled stream error would end the companion and orphan the detached agent: stop the attempt instead.
 stream.on('error',()=>{if(!failed){failed=true;onError();}});
 return {write(chunk:Buffer){bytes+=chunk.length;if(failed)return;if(bytes>limit){if(!overflow){overflow=true;onOverflow();}return;}stream.write(chunk);},
  close:()=>new Promise<void>(ok=>{if(failed||stream.destroyed)return ok();stream.end(()=>ok());stream.once('error',()=>ok());})};
}

/**
 * The evidence lives at a log's ends (init and hook events first, the result last). Transcripts
 * that inline images reach tens of MB, so read the head and tail rather than holding the whole log.
 */
async function logEnds(path:string,head=4*1024*1024,tail=16*1024*1024){
 const file=await open(path,'r');
 try{
  const size=(await file.stat()).size;
  if(size<=head+tail){const buffer=Buffer.alloc(size);await file.read(buffer,0,size,0);return buffer.toString('utf8');}
  const first=Buffer.alloc(head),last=Buffer.alloc(tail);
  await file.read(first,0,head,0);await file.read(last,0,tail,size-tail);
  // Partial lines at the cut are dropped by the JSON-lines parser.
  return `${first.toString('utf8')}\n${last.toString('utf8')}`;
 }finally{await file.close();}
}

// ---- one attempt -----------------------------------------------------------------------------

interface AttemptContext {access:Exclude<ModelAccess,{kind:'none'}>;options:AiTweakOptions;out:string;prompt:string}

async function attempt(ctx:AttemptContext):Promise<AttemptResult>{
 const {access,options,out}=ctx,started=Date.now(),logs=join(out,'logs');await mkdir(logs,{recursive:true,mode:0o700});
 const base:AttemptResult={startedAt:new Date(started).toISOString(),wallMs:0,exitCode:null,signal:null,outcome:'failed',seal:{},logs:{}};
 const finish=(patch:Partial<AttemptResult>)=>({...base,...patch,wallMs:Date.now()-started});
 // Sealed folder: a fresh temp directory whose only child is the workspace. Logs live elsewhere.
 const sealedParent=await mkdtemp(join(tmpdir(),'stm-ai-')),workspace=join(sealedParent,'scan');
 const privateDir=await mkdtemp(join(tmpdir(),'stm-ai-run-')),binDir=join(privateDir,'bin'),tmp=join(privateDir,'tmp'),codexHome=join(privateDir,'codex-home'),privateHome=join(privateDir,'home');
 const lastMessage=join(privateDir,'last-message.txt');
 let authCopy:{source:string;sourceSha:string;copySha:string}|undefined;
 try{
  await mkdir(workspace,{mode:0o700});await mkdir(binDir,{mode:0o700});await mkdir(tmp,{mode:0o700});await mkdir(privateHome,{mode:0o700});
  let p:Plan;
  try{p=plan(access,options,binDir,tmp,codexHome,privateHome);}catch(e){
   return finish({outcome:e instanceof AccessFailure?'auth-failed':'failed',reason:(e as Error).message});
  }
  try{if(!(await stat(p.executable)).isFile())throw Error();}catch{return finish({outcome:'failed',reason:`${p.cli==='agy'?'Antigravity':p.cli==='claude'?'Claude Code':'Codex'} isn't installed at the configured path`});}
  if(access.kind==='claude-code'&&(options.requireGuiSession??process.platform==='darwin')&&!(await inGuiSession()))
   return finish({outcome:'needs-gui-session',reason:'Claude Code needs the Mac login (GUI) session for its keychain sign-in'});
  if(p.cli==='codex'){
   await mkdir(codexHome,{mode:0o700});await writeFile(join(codexHome,'config.toml'),p.codexConfig!,{mode:0o600});
   if(p.codexAuth){
    let bytes:Buffer;try{bytes=await readFile(p.codexAuth);}catch{return finish({outcome:'auth-failed',reason:'Codex sign-in file not found'});}
    const digest=createHash('sha256').update(bytes).digest('hex');
    await writeFile(join(codexHome,'auth.json'),bytes,{mode:0o600});authCopy={source:p.codexAuth,sourceSha:digest,copySha:digest};
   }
  }
  let failure:Partial<AttemptResult>|undefined;
  if(p.cli==='agy'){
   const run=await runAntigravity(p,workspace,options,ctx.prompt);
   if('outcome' in run)failure=run;
   else{
    base.cliVersion=run.version;base.seal={model:run.model,toolCalls:run.calls};
    base.finalMessage=clip(run.message)??'';base.exitCode=0;
    await writeFile(join(logs,'last-message.txt'),base.finalMessage,{mode:0o600});
    base.logs.lastMessage=relative(out,join(logs,'last-message.txt'));
   }
  }else{
   failure=await runNativeAttempt(p,workspace,options,ctx,base,lastMessage,logs,codexHome,authCopy);
  }
  if(failure)return finish(failure);
  return finish({outcome:'unchanged'});
 }finally{
  if(authCopy)await rm(join(codexHome,'auth.json'),{force:true});
  await rm(privateDir,{recursive:true,force:true});
  await rm(sealedParent,{recursive:true,force:true});
 }
}

async function runNativeAttempt(p:Exclude<Plan,{cli:'agy'}>,workspace:string,options:AiTweakOptions,ctx:AttemptContext,
 base:AttemptResult,lastMessage:string,logs:string,codexHome:string,authCopy?:{source:string;sourceSha:string;copySha:string}):Promise<Partial<AttemptResult>|undefined>{
  const {out,access}=ctx;
  base.cliVersion=await run(p.executable,['--version'],{timeout:20000,env:p.env}).then(r=>r.stdout.trim().slice(0,200),()=>undefined);
  if(await signedIn(p,access,workspace)===false)
   return ({outcome:'auth-failed',reason:`${p.cli==='claude'?'Claude Code':'Codex'} reports that it isn't signed in for this user`});
  const result=await supervise(p,workspace,lastMessage,logs,options,ctx.prompt);
  base.exitCode=result.code;base.signal=result.signal;
  base.logs={transcript:relative(out,join(logs,'transcript.jsonl')),stderr:relative(out,join(logs,'stderr.log'))};
  let failedText=result.stderr;let modelReportedError=false;
  if(p.cli==='claude'){
   const ev=claudeEvidence(result.stdout);base.seal=ev.seal;base.usage=ev.usage;base.finalMessage=ev.final;failedText+='\n'+ev.text;modelReportedError=ev.failed;
   const session=await claudeSession(options.claudeProjectsDir??join(p.env.CLAUDE_CONFIG_DIR??join(p.env.HOME!,'.claude'),'projects'),ev.seal.sessionId,logs,base.seal,ctx.prompt);
   if(session)base.logs.session=relative(out,session);
  }else{
   const ev=await codexEvidence(codexHome,result.stdout,logs,ctx.prompt);base.seal=ev.seal;base.usage=ev.usage as Record<string,unknown>|undefined;failedText+='\n'+ev.errors.join('\n');
   if(ev.rollout)base.logs.rollout=relative(out,ev.rollout);
   try{base.finalMessage=clip(await readFile(lastMessage,'utf8'));await copyFile(lastMessage,join(logs,'last-message.txt'));base.logs.lastMessage=relative(out,join(logs,'last-message.txt'));}catch{/* no final message */}
   if(authCopy)base.auth=await returnCodexAuth(authCopy,join(codexHome,'auth.json'));
  }
  const failed=result.code!==0||modelReportedError;
  if(result.cancelled)return ({outcome:'cancelled'});
  if(result.timedOut)return ({outcome:'timed-out',reason:'Attempt reached its time limit'});
  if(result.limit)return ({outcome:'failed',reason:result.limit});
  if(failed)return ({outcome:AUTH_FAILURE.test(failedText)?'auth-failed':'failed',reason:AUTH_FAILURE.test(failedText)?'The CLI is not signed in or the key was rejected':'The CLI exited with an error'});
}

// ACP carries events in memory. Keep the same time, workspace and owner
// limits as a CLI attempt, without writing private conversation traces.
async function runAntigravity(p:Extract<Plan,{cli:'agy'}>,workspace:string,options:AiTweakOptions,prompt:string){
 const {antigravitySession}=await import('./antigravity.js');
 const deadline=AbortSignal.timeout(options.timeoutMs??DEFAULT_TIMEOUT);
 const limit=new AbortController();
 const signal=AbortSignal.any([deadline,limit.signal,...(options.signal?[options.signal]:[])]);
 let inspecting=false;
 const poll=setInterval(async()=>{
  if(inspecting)return;
  inspecting=true;
  try{
   const max=options.workspaceLimitFiles??20000;
   const usage=await workspaceUsage(workspace,max);
   if(usage.files>max||usage.bytes>(options.workspaceLimitBytes??4*1024*1024*1024))limit.abort();
  }finally{inspecting=false;}
 },5000);
 try{
  return await antigravitySession({...p,cwd:workspace,prompt,signal});
 }catch(error){
  const reason=error instanceof Error?error.message:'Antigravity failed';
  const outcome:AttemptOutcome=options.signal?.aborted?'cancelled':deadline.aborted?'timed-out':/sign in/i.test(reason)?'auth-failed':'failed';
  return {outcome,reason:limit.signal.aborted?'Workspace limit':reason};
 }finally{clearInterval(poll);}
}

const authLocks=new Map<string,Promise<unknown>>();
/** Parallel attempts share one sign-in file: compare and replace it one attempt at a time. */
function returnCodexAuth(copy:{source:string;sourceSha:string;copySha:string},sealed:string){
 const previous=authLocks.get(copy.source)??Promise.resolve();
 const next=previous.then(()=>returnCodexAuthNow(copy,sealed));
 authLocks.set(copy.source,next.catch(()=>undefined));
 return next;
}

/** Codex may refresh its sign-in mid-run; keep the user's login valid without clobbering a newer one. */
async function returnCodexAuthNow(copy:{source:string;sourceSha:string;copySha:string},sealed:string){
 let after:Buffer;try{after=await readFile(sealed);}catch{return {refreshed:false,writtenBack:false,conflict:false};}
 const afterSha=createHash('sha256').update(after).digest('hex');
 if(afterSha===copy.copySha)return {refreshed:false,writtenBack:false,conflict:false};
 let current='';try{current=createHash('sha256').update(await readFile(copy.source)).digest('hex');}catch{/* removed */}
 if(current!==copy.sourceSha)return {refreshed:true,writtenBack:false,conflict:true};
 const temp=join(dirname(copy.source),`.auth-${process.pid}-${Date.now()}.tmp`);
 try{await writeFile(temp,after,{mode:0o600,flag:'wx'});await rename(temp,copy.source);}finally{await rm(temp,{force:true});}
 return {refreshed:true,writtenBack:true,conflict:false};
}

async function supervise(p:Exclude<Plan,{cli:'agy'}>,workspace:string,lastMessage:string,logs:string,options:AiTweakOptions,prompt:string){
 const timeout=options.timeoutMs??DEFAULT_TIMEOUT,limitBytes=options.workspaceLimitBytes??4*1024*1024*1024,limitFiles=options.workspaceLimitFiles??20000;
 let timedOut=false,cancelled=false,limit:string|undefined;
 const marker=randomBytes(16).toString('hex');
 const child=spawn(p.executable,p.args(lastMessage,prompt),{cwd:workspace,env:{...p.env,SCAN_TO_MAKE_ATTEMPT:marker},detached:true,stdio:['ignore','pipe','pipe'],windowsHide:true});
 const tracker=child.pid?new Descendants(child.pid,`SCAN_TO_MAKE_ATTEMPT=${marker}`):undefined;
 let stopping:Promise<void>|undefined;
 const stop=()=>stopping??=(async()=>{await tracker?.kill('SIGTERM');await new Promise(r=>setTimeout(r,3000));await tracker?.kill('SIGKILL');})();
 const logFailed=()=>{limit??='Log write failed';void stop();};
 const out=sink(join(logs,'transcript.jsonl'),options.logLimitBytes??256*1024*1024,()=>{limit??='Transcript limit';void stop();},logFailed);
 const err=sink(join(logs,'stderr.log'),16*1024*1024,()=>{limit??='Error log limit';void stop();},logFailed);
 child.stdout.on('data',(b:Buffer)=>out.write(b));child.stderr.on('data',(b:Buffer)=>err.write(b));
 const timer=setTimeout(()=>{timedOut=true;void stop();},timeout);
 const abort=()=>{cancelled=true;void stop();};
 options.signal?.addEventListener('abort',abort,{once:true});if(options.signal?.aborted)abort();
 let polling=false,ticks=0;
 const poller=setInterval(()=>{if(polling)return;polling=true;void (async()=>{
  await tracker?.poll();
  if(++ticks%5)return;
  const usage=await workspaceUsage(workspace,limitFiles);
  if(usage.bytes>limitBytes||usage.files>limitFiles){limit??='Workspace limit';await stop();}
 })().finally(()=>polling=false);},1000);
 const closed=new Promise<void>(ok=>child.once('close',()=>ok()));
 // `exit`, not `close`: a worker left holding the CLI's stdout would otherwise keep the attempt open until its timeout.
 const exit=await new Promise<{code:number|null;signal:NodeJS.Signals|null}>(ok=>{
  child.once('error',()=>ok({code:null,signal:null}));child.once('exit',(code,signal)=>ok({code,signal}));
 });
 clearTimeout(timer);clearInterval(poller);options.signal?.removeEventListener('abort',abort);
 // Background processes an agent left behind never outlive its attempt.
 await tracker?.kill('SIGKILL');await stopping;
 await Promise.race([closed,new Promise(ok=>setTimeout(ok,5000))]);
 child.stdout.destroy();child.stderr.destroy();
 for(let i=0;i<40&&tracker&&await tracker.alive();i++){await new Promise(r=>setTimeout(r,50));await tracker.kill('SIGKILL');}
 await out.close();await err.close();
 const ends=(path:string,head?:number,tail?:number)=>logEnds(path,head,tail).catch(()=>'');
 return {...exit,timedOut,cancelled,limit,stdout:await ends(join(logs,'transcript.jsonl')),stderr:await ends(join(logs,'stderr.log'),1024*1024,1024*1024)};
}

// ---- public entry points ---------------------------------------------------------------------

/** Direct Chat Completions check for OpenRouter, which does not require a local CLI. */
async function checkOpenRouter(access:Extract<ModelAccess,{kind:'api'}>,options:AiTweakOptions):Promise<{ok:boolean;outcome:AttemptOutcome;reason?:string;seal?:Record<string,unknown>}>{
 const source=options.env??process.env;
 const key=source[access.keyEnv];
 if(!key)return {ok:false,outcome:'auth-failed',reason:`Key variable ${access.keyEnv} is empty`};
 if(!access.model)return {ok:false,outcome:'failed',reason:'No OpenRouter model configured'};
 const deadline=AbortSignal.timeout(Math.min(options.timeoutMs??120000,300000));
 const signal=AbortSignal.any([deadline,...(options.signal?[options.signal]:[])]);
 const url=`${OPENROUTER_API_BASE}/chat/completions`;
 const headers={'content-type':'application/json',authorization:`Bearer ${key}`,'http-referer':'https://counterpart.dtmont.com','x-title':'Counterpart'};
 let includeReasoning=Boolean(access.reasoningEffort);
 for(let attempt=0;attempt<2;attempt++){
  const body:Record<string,unknown>={model:access.model,max_tokens:64,messages:[{role:'user',content:CHECK_PROMPT}],
   ...(includeReasoning&&access.reasoningEffort?{reasoning:{effort:access.reasoningEffort}}:{})};
  try{
   const response=await modelTransport.request(url,{method:'POST',headers,body:JSON.stringify(body),signal});
   const text=await response.text();
   if(!response.ok){
    if(response.status===401||response.status===403)return {ok:false,outcome:'auth-failed',reason:'The OpenRouter API key was rejected'};
    if(includeReasoning&&[400,422].includes(response.status)&&/\breasoning\b/i.test(text)){includeReasoning=false;continue;}
    return {ok:false,outcome:'failed',reason:`OpenRouter returned HTTP ${response.status}`};
   }
   const parsed=JSON.parse(text) as {choices?:Array<{message?:{content?:unknown;reasoning?:unknown}}>;model?:string};
   const content=parsed?.choices?.[0]?.message?.content;
   const reply=typeof content==='string'?content:Array.isArray(content)?content.map((p:any)=>typeof p?.text==='string'?p.text:'').join(''):'';
   const ok=/\bOK\b/i.test(reply);
   return {ok,outcome:ok?'unchanged':'failed',...(ok?{}:{reason:'OpenRouter did not return OK'}),
    seal:{model:parsed?.model??access.model,...(access.reasoningEffort?{effort:access.reasoningEffort}:{})}};
  }catch(error){
   if(options.signal?.aborted)return {ok:false,outcome:'cancelled'};
   if(deadline.aborted)return {ok:false,outcome:'timed-out',reason:'Attempt reached its time limit'};
   return {ok:false,outcome:'failed',reason:error instanceof Error?error.message:'OpenRouter check failed'};
  }
 }
 return {ok:false,outcome:'failed',reason:'OpenRouter check failed'};
}

/** The app's "Connected" check: one tiny sealed call through the saved AI choice. */
export async function checkModelAccess(options:AiTweakOptions):Promise<{ok:boolean;outcome:AttemptOutcome|'skipped';reason?:string;cliVersion?:string;seal?:Record<string,unknown>}>{
 validateAccess(options.access);
 if(options.access.kind==='none')return {ok:false,outcome:'skipped'};
 if(options.access.kind==='api'&&options.access.provider==='openrouter')return checkOpenRouter(options.access,options);
 const out=await mkdtemp(join(tmpdir(),'stm-ai-check-'));
 try{
  const result=await attempt({access:options.access,options:{...options,timeoutMs:Math.min(options.timeoutMs??120000,300000)},out,prompt:CHECK_PROMPT});
  const ok=result.exitCode===0&&/\bOK\b/i.test(result.finalMessage??'')&&!['auth-failed','needs-gui-session','timed-out','cancelled','failed'].includes(result.outcome);
  return {ok,outcome:result.outcome,reason:result.reason,cliVersion:result.cliVersion,seal:result.seal};
 }finally{await rm(out,{recursive:true,force:true});}
}

export const aiTweakInternals={attempt,plan,returnCodexAuth,sink};

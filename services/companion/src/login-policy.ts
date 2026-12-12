import {spawn} from 'node:child_process';
import {access,mkdtemp,rm} from 'node:fs/promises';
import {constants} from 'node:fs';
import {homedir,tmpdir,userInfo} from 'node:os';
import {dirname,join} from 'node:path';
import {LOGIN_MODELS,type LoginKind} from '@scan-to-make/contracts/model-access';
import {findExecutable,loginShellPath} from './model-cli-paths.js';
import {antigravitySession} from './antigravity.js';
import {reapWorkerGroup} from './worker-group.js';

/** Resolve once, before work is queued. This is not a retry chain. */
export async function preferredLogin(probe:(kind:LoginKind)=>Promise<boolean>,
  order:readonly {kind:LoginKind}[]=LOGIN_MODELS) {
  for(const {kind} of order){
    try{if(await probe(kind))return {kind};}catch{/* Unavailable on this computer. */}
  }
  return {kind:'none' as const};
}

function loginEnvironment(source:NodeJS.ProcessEnv,executable:string) {
  const user=source.USER||userInfo().username;
  return {HOME:source.HOME||homedir(),USER:user,LOGNAME:user,
    LANG:source.LANG||'en_US.UTF-8',PATH:dirname(executable)+':'+(source.PATH||'/usr/bin:/bin')};
}

// Status commands only. Keep responses in memory and never log account details.
function status(executable:string,args:string[],env:NodeJS.ProcessEnv,signal?:AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<string>(resolve=>{
    const child=spawn(executable,args,{cwd:env.HOME,env,detached:true,stdio:['ignore','pipe','pipe']});
    const group=reapWorkerGroup(child);
    let output='',failed=false;
    const stop=()=>{failed=true; group('SIGKILL');};
    const timer=setTimeout(stop,2500);
    signal?.addEventListener('abort',stop,{once:true});
    const collect=(chunk:string)=>{if(!failed && (output+=chunk).length>65536)stop();};
    child.stdout.setEncoding('utf8').on('data',collect);
    child.stderr.setEncoding('utf8').on('data',collect);
    child.once('error',stop);
    child.once('close',code=>{
      signal?.removeEventListener('abort',stop);
      clearTimeout(timer);
      resolve(!failed && code===0 ? output.trim() : '');
    });
  });
}

const codexHome=(env:NodeJS.ProcessEnv)=>env.CODEX_HOME||join(env.HOME||homedir(),'.codex');
const canStageCodex=(env:NodeJS.ProcessEnv)=>access(join(codexHome(env),'auth.json'),constants.R_OK).then(()=>true,()=>false);
export async function hasCodexSubscription(cli:string,source:NodeJS.ProcessEnv,signal?:AbortSignal){
  if(!await canStageCodex(source))return false;
  const result=await status(cli,['login','status'],{...loginEnvironment(source,cli),CODEX_HOME:codexHome(source)},signal);
  return /^Logged in using ChatGPT\b/im.test(result);
}

export async function automaticLogin(signal:AbortSignal,source:NodeJS.ProcessEnv=process.env) {
  let shell:Promise<string|undefined>|undefined;
  const selected=await preferredLogin(async kind=>{
    signal.throwIfAborted();
    if(kind==='codex-cli' && !await canStageCodex(source))return false;
    const name=kind==='codex-cli'?'codex':kind==='antigravity-cli'?'agy':'claude';
    let cli=findExecutable(name,source);
    if(!cli){
      // Finder sessions do not usually include nvm or other login-shell bins.
      const path=await (shell??=loginShellPath(source,1200,()=>true,signal));
      if(path)cli=findExecutable(name,{...source,PATH:path});
    }
    if(!cli)return false;
    if(kind==='codex-cli')return hasCodexSubscription(cli,source,signal);
    const env=loginEnvironment(source,cli);
    if(kind==='claude-code'){
      const response=await status(cli,['auth','status'],{...env,CLAUDE_CONFIG_DIR:source.CLAUDE_CONFIG_DIR},signal);
      if(!response)return false;
      const login=JSON.parse(response);
      return login.loggedIn===true && login.authMethod==='claude.ai' && login.apiProvider==='firstParty';
    }
    const cwd=await mkdtemp(join(tmpdir(),'counterpart-login-'));
    try {
      await antigravitySession({executable:cli,env:{...env,TMPDIR:cwd+'/'},cwd,
        signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])});
      return true;
    } finally {await rm(cwd,{recursive:true,force:true});}
  });
  signal.throwIfAborted();
  return selected;
}

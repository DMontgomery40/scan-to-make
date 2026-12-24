import {reapWorkerGroup} from './worker-group.js';
import {accessSync,constants,statSync,readFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {homedir,userInfo} from 'node:os';
import {isAbsolute,join} from 'node:path';

/** The user's own CLI: an explicit operator path, else the usual install locations. */
export const cliPath = {claude:'SCAN_TO_MAKE_CLAUDE_PATH',codex:'SCAN_TO_MAKE_CODEX_PATH',agy:'SCAN_TO_MAKE_ANTIGRAVITY_PATH'} as const;
/** System directories that a launchd/service PATH often exposes before a user's login-shell manager (nvm, volta, mise, ~/.local/bin). */
export const SYSTEM_FALLBACK_DIRS:ReadonlySet<string> = new Set(['/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin']);

export function findExecutableInPath(name:keyof typeof cliPath,pathValue:string|undefined,
 excludeDirs?:ReadonlySet<string>):string|undefined{
 for(const dir of (pathValue??'').split(':')){
  if(!isAbsolute(dir)||excludeDirs?.has(dir))continue;
  const path=join(dir,name);
  try{if(statSync(path).isFile()){accessSync(path,constants.X_OK);return path;}}catch{/* keep looking */}
 }
 return undefined;
}

export function findExecutable(name:keyof typeof cliPath,env:NodeJS.ProcessEnv=process.env):string|undefined{
 const configured=env[cliPath[name]];
 if(configured)return isAbsolute(configured)?configured:undefined;
 const home=env.HOME||homedir();
 const inPath=findExecutableInPath(name,env.PATH);
 if(inPath)return inPath;
 for(const dir of [join(home,'.local','bin'),
  ...(name==='claude'?[join(home,'.claude','local')]:[]),'/opt/homebrew/bin','/usr/local/bin']){
  if(!isAbsolute(dir))continue;
  const path=join(dir,name);
  try{if(statSync(path).isFile()){accessSync(path,constants.X_OK);return path;}}catch{/* keep looking */}
 }
 // T3 Code manages its own CLI. Only use the active version, never
 // an older binary left behind after an update.
 if(name==='agy'){
  const root=join(home,'.t3','tools','antigravity-acp',process.platform+'-'+process.arch);
  try{
   const {releaseId}=JSON.parse(readFileSync(join(root,'active.json'),'utf8'));
   if(typeof releaseId==='string' && /^[a-f0-9]{64}$/.test(releaseId)){
    const path=join(root,'versions',releaseId,'antigravity');
    if(statSync(path).isFile()){accessSync(path,constants.X_OK);return path;}
   }
  }catch{/* no active install */}
 }
 return undefined;
}

const PATH_MARK='__SCAN_TO_MAKE_PATH__';
/** One PATH read: the child's own output between markers. Nothing else from the shell is kept. */
function readPath(command:string,args:string[],env:NodeJS.ProcessEnv,timeoutMs:number,signal?:AbortSignal){
 signal?.throwIfAborted();
 return new Promise<string|undefined>(done=>{
  let out='',settled=false;const child=spawn(command,args,{env,stdio:['ignore','pipe','ignore'],detached:true});
  const group = reapWorkerGroup(child);
  const finish=(value:string|undefined)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener("abort",stop);child.stdout.destroy();done(value);};
  // A profile can leave a background job holding stdout open, so the timer settles on its own.
  const stop=()=>{group('SIGKILL');finish(undefined);};
  const timer=setTimeout(stop,timeoutMs);signal?.addEventListener('abort',stop,{once:true});
  child.stdout.setEncoding('utf8').on('data',(chunk:string)=>{if(out.length<65536)out+=chunk;});
  child.on('error',()=>finish(undefined));
  const marked=()=>{const parts=out.split(PATH_MARK),inner=parts[1]?.trim();return parts.length>=3&&inner?inner:undefined;};
  child.on('exit',()=>{const path=marked();if(path)finish(path);});
  child.on('close',()=>finish(marked()));
 });
}

/**
 * The user's PATH as their login shell builds it, the way T3 Code hydrates a GUI process: $SHELL, the
 * account's shell, then /bin/zsh on macOS, then launchd's PATH. The first PATH that `accept`s wins, so a
 * shell whose PATH lacks the CLI doesn't hide the later candidates. Only used when the usual places miss.
 */
export async function loginShellPath(env:NodeJS.ProcessEnv=process.env,timeoutMs=8000,accept:(path:string)=>boolean=()=>true,signal?:AbortSignal):Promise<string|undefined>{
 let account:{username:string;shell:string|null}|undefined;try{account=userInfo();}catch{/* no account record */}
 const home=env.HOME||homedir(),user=env.USER||account?.username||'';
 const shells=[env.SHELL,account?.shell??undefined,process.platform==='darwin'?'/bin/zsh':undefined].filter((s):s is string=>!!s&&isAbsolute(s));
 for(const shell of [...new Set(shells)]){
  // A minimal starting environment: the profile builds PATH; no inherited key is visible to it.
  // printf and printenv read the same in sh, zsh, bash and fish (fish has no ${PATH} syntax).
  const path=await readPath(shell,['-ilc',`printf '%s' ${PATH_MARK}; /usr/bin/printenv PATH; printf '%s' ${PATH_MARK}`],{HOME:home,USER:user,LOGNAME:user,SHELL:shell,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',TERM:'dumb'},timeoutMs,signal);
  if(path&&accept(path))return path;
 }
 if(process.platform==='darwin'){
  const path=await readPath('/bin/sh',['-c',`printf '%s' "${PATH_MARK}$(/bin/launchctl getenv PATH)${PATH_MARK}"`],{PATH:'/usr/bin:/bin'},timeoutMs,signal);
  if(path&&accept(path))return path;
 }
 return undefined;
}

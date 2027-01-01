#!/usr/bin/env node
import {realpathSync} from 'node:fs';
import {cliPath,findExecutable,findExecutableInPath,loginShellPath,SYSTEM_FALLBACK_DIRS} from './model-cli-paths.js';
export {findExecutable,findExecutableInPath,loginShellPath,SYSTEM_FALLBACK_DIRS} from './model-cli-paths.js';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkModelAccess,modelAccessFromEnv,type AiTweakOptions} from './ai-tweak.js';

/** optionsFromEnv, plus the login shell's PATH when the selected CLI is missing or only in a system fallback directory. */
export async function resolveOptions(env:NodeJS.ProcessEnv=process.env,
 shellPath:(env:NodeJS.ProcessEnv,timeoutMs:number,accept:(path:string)=>boolean)=>Promise<string|undefined>=loginShellPath,
 fallbackDirs:ReadonlySet<string>=SYSTEM_FALLBACK_DIRS):Promise<AiTweakOptions>{
 const options=optionsFromEnv(env),access=options.access;
 if(access.kind==='none'||(access.kind==='api'&&access.provider==='openrouter'))return options;
 const cli=access.kind==='antigravity-cli'?'agy':access.kind==='claude-code'||access.kind==='api'&&access.provider==='anthropic'?'claude':'codex';
 // An explicit operator path is never second-guessed.
 const key=cli==='agy'?'antigravityPath':cli==='claude'?'claudePath':'codexPath';
 const current=options[key];
 if(env[cliPath[cli]]||(current&&!fallbackDirs.has(dirname(current))))return options;
 // If we already have a system fallback binary (e.g. /opt/homebrew/bin or /usr/local/bin), only
 // upgrade when the login shell exposes a user-managed install (e.g. nvm, volta, ~/.local/bin),
 // even if /usr/local/bin appears earlier in the shell's PATH.
 const found=(path:string)=>current
  ? findExecutableInPath(cli,path,fallbackDirs)
  : (findExecutableInPath(cli,path,fallbackDirs)??findExecutableInPath(cli,path));
 const path=await shellPath(env,8000,path=>!!found(path));
 const resolved=path?found(path):undefined;
 if(resolved){options[key]=resolved;options.searchPath=path;}
 return options;
}

export function optionsFromEnv(env:NodeJS.ProcessEnv=process.env):AiTweakOptions{
 const number=(value:string|undefined)=>value===undefined||value===''?undefined:Number(value);
 return {access:modelAccessFromEnv(env),timeoutMs:number(env.SCAN_TO_MAKE_AI_TIMEOUT_MS),
  claudePath:findExecutable('claude',env),codexPath:findExecutable('codex',env),antigravityPath:findExecutable('agy',env),
  python:env.SCAN_TO_MAKE_CAPTURE_PYTHON||undefined,env};
}

async function main(argv:string[]){
 const [command,...rest]=argv;
 if(command==='project'){
  const {runProjectRequest}=await import('./project-worker.js');
  const controller=new AbortController();
  for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>controller.abort());
  const initial=optionsFromEnv();
  const options=initial.access.kind==='api'||initial.access.kind==='endpoint'?initial:await resolveOptions();
  const result=await runProjectRequest(rest[0]!,options,controller.signal,progress=>process.stdout.write(JSON.stringify({type:'progress',progress})+'\n'));
  process.stdout.write(JSON.stringify(result)+'\n');return 0;
 }
 if(command==='check'){
  const controller=new AbortController();
  for(const signal of ['SIGINT','SIGTERM'] as const)process.on(signal,()=>controller.abort());
  const result=await checkModelAccess({...await resolveOptions(),signal:controller.signal});
  process.stdout.write(JSON.stringify(result)+'\n');return result.ok?0:1;
 }
 throw Error('usage: ai-tweak-cli check | project <request.json>');
}

// Importable for tests: only the script itself runs main.
const entry=process.argv[1];
if(entry&&realpathSync(entry)===fileURLToPath(import.meta.url))main(process.argv.slice(2)).then(code=>{process.exitCode=code;},error=>{process.stderr.write(`${(error as Error).message}\n`);process.exitCode=2;});

import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,rm,writeFile,realpath,lstat} from 'node:fs/promises';
import {basename,join,resolve,dirname,relative,isAbsolute,sep} from 'node:path';
import {Readable,Writable} from 'node:stream';
import {loginModel} from '@scan-to-make/contracts/model-access';
import {reapWorkerGroup} from './worker-group.js';

interface Session {
  executable:string;
  cwd:string;
  env:NodeJS.ProcessEnv;
  signal:AbortSignal;
  model?:string;
  /** No prompt means discovery only. Never issue a model turn to rank logins. */
  prompt?:string;
  image?:{data:string;mimeType:string};
  servers?:Record<string,{command:string;args?:string[]}>;
  allowTool?:(server:string,tool:string)=>boolean;
  onTool?:(name:string,count:number)=>void;
  onActivity?:()=>void;
  /** Only a sealed scan attempt can create or edit files. */
  editWorkspace?:boolean;
}

// Antigravity publishes model IDs through a session/new extension. The
// selected ID includes the thinking level, unlike the model picker label.
type ModelMenu = {models?:{availableModels?:{modelId:string}[]}};
const record=(value:unknown):Record<string,unknown> =>
  value && typeof value==='object' ? value as Record<string,unknown> : {};

// The CLI can spell /var as /private/var. Resolve both sides and reject
// links, hard links, non-files and paths outside the temporary attempt.
async function insideWorkspace(cwd:string,path:unknown) {
  if(typeof path!=='string'||!path)return false;
  try{
    const file=resolve(cwd,path);
    const parent=relative(await realpath(cwd),await realpath(dirname(file)));
    if(parent==='..'||parent.startsWith('..'+sep)||isAbsolute(parent))return false;
    const info=await lstat(file).catch((error:NodeJS.ErrnoException)=>{
      if(error.code!=='ENOENT')throw error;
      return undefined;
    });
    return !info || info.isFile() && info.nlink===1;
  }catch{return false;}
}

// Only messages authored here are safe to show verbatim.
class SessionProblem extends Error {}

// Live `antigravity acp` ends a prompt turn immediately with an empty message
// when a built-in tool permission is denied (`reject_once`). Give the model a
// bounded number of continuation turns on the same session to finish without
// the denied tool.
const MAX_DENIED_TOOL_CONTINUATIONS = 3;

/** A new ACP session per pass. Keep the CLI's OS login, isolate its settings,
 * history and MCP registry, and remove the temporary profile after exit. */
export async function antigravitySession(input:Session) {
  const {signal,cwd,env,prompt,servers={}}=input;
  const model=input.model??loginModel('antigravity-cli').model;
  signal.throwIfAborted();
  const {client,methods,ndJsonStream,PROTOCOL_VERSION}=await import('@agentclientprotocol/sdk');
  if(!env.HOME)throw Error('Antigravity needs a home directory.');
  const profile=await mkdtemp(join(env.HOME,'.counterpart-agy-'));
  try {
    signal.throwIfAborted();
    // Same Google harness as T3 Code's personal-account route. Set
    // https://antigravity.google/docs/cli-credits/ per session. A quota
    // error must stop this job, never buy capacity or switch providers.
    const data=join(profile,'antigravity-acp');
    await mkdir(data,{mode:0o700});
    await writeFile(join(data,'settings.json'),JSON.stringify({auth:{type:'oauth-personal'},useG1Credits:false}),{mode:0o600});
    const launch:NodeJS.ProcessEnv={AGY_CLI_DISABLE_AUTO_UPDATE:'true'};
    for(const key of ['HOME','PATH','USER','LOGNAME','LANG','TMPDIR','SHELL'])if(env[key])launch[key]=env[key];
    const app=client({name:'Counterpart'});
    let sessionId:string|undefined;
    let message='',calls=0,denied=0,deniedThisTurn=false;
    app.onRequest(methods.client.session.requestPermission,async ({params})=>{
      const tool=params.toolCall, args=record(tool.rawInput);
      if(input.image){
        if(sessionId && params.sessionId===sessionId && !signal.aborted)input.onTool?.(tool.kind??'tool',++calls);
        return {outcome:{outcome:'cancelled'}};
      }
      const server=args.ServerName, name=args.ToolName;
      // Never auto-approve a terminal, a new server, or a permanent grant.
      const once=params.options.find(o=>o.kind==='allow_once');
      if(once && !signal.aborted && prompt && sessionId && params.sessionId===sessionId){
        const operation=record(tool).name;
        const mcp=operation==='call_mcp_tool' && typeof server==='string' && typeof name==='string' &&
          Object.hasOwn(servers,server) && input.allowTool?.(server,name);
        const edit=input.editWorkspace && tool.kind==='edit' &&
          (operation==='write_file'||operation==='replace_file_content'||operation==='edit_file') && await insideWorkspace(cwd,args.Path);
        if((mcp||edit) && !signal.aborted)return {outcome:{outcome:'selected',optionId:once.optionId}};
      }
      // Deny one operation without cancelling the whole pass. Only target
      // this session. Older harnesses may not offer a one-time denial.
      const reject=params.options.find(o=>o.kind==='reject_once');
      if(reject && sessionId && params.sessionId===sessionId && !signal.aborted){
        denied++;
        deniedThisTurn=true;
        return {outcome:{outcome:'selected',optionId:reject.optionId}};
      }
      if(sessionId && params.sessionId===sessionId && !signal.aborted){
        denied++;
        deniedThisTurn=true;
      }
      return {outcome:{outcome:'cancelled'}};
    });
    const size=new AbortController();
    app.onNotification(methods.client.session.update,({params})=>{
      if(!sessionId || params.sessionId!==sessionId || signal.aborted)return;
      const u=params.update;
      if(u.sessionUpdate==='agent_message_chunk' && u.content.type==='text'){
        if(message.length+u.content.text.length>512*1024){size.abort();return;}
        message+=u.content.text;
      }else if(u.sessionUpdate==='tool_call'){
        const name=record(u.rawInput).ToolName;
        calls++;
        input.onTool?.(typeof name==='string'?name:u.kind??'tool',calls);
      }
      input.onActivity?.();
    });
    const child=spawn(input.executable,['acp','--stdio','--disable-telemetry','--gemini-dir',basename(profile),
      '--app-data-dir','antigravity-acp','--sandbox','--include-default-customizations=false'],
      {cwd,env:launch,detached:true,stdio:['pipe','pipe','ignore']});
    const group=reapWorkerGroup(child);
    const closed=new Promise<void>(resolve=>child.once('close',()=>resolve()));
    const failure=new AbortController();
    child.once('error',()=>failure.abort());
    child.stdin.on('error',()=>failure.abort());
    const done=AbortSignal.any([signal,size.signal,failure.signal]);
    const connection=app.connect(ndJsonStream(Writable.toWeb(child.stdin),Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,{maxMessageBytes:8*1024*1024}));
    const abort=()=>{connection.close();group('SIGTERM');};
    done.addEventListener('abort',abort,{once:true});
    try {
      done.throwIfAborted();
      const {agent}=connection;
      const init=await agent.request(methods.agent.initialize,{protocolVersion:PROTOCOL_VERSION,
        clientCapabilities:{},clientInfo:{name:'counterpart',version:'2'}});
      if(init.protocolVersion!==PROTOCOL_VERSION)throw new SessionProblem('Update Antigravity to use this connection.');
      const mcpServers=Object.entries(servers).map(([name,{command,args}])=>({name,command,args:args??[],env:[]}));
      const session=await agent.request<ModelMenu & {sessionId:string}>(methods.agent.session.new,{cwd,mcpServers});
      sessionId=session.sessionId;
      const available=session.models?.availableModels;
      if(!sessionId || !available?.some(x=>x.modelId===model))throw new SessionProblem('The selected model is unavailable in Antigravity.');
      await agent.request('session/set_model',{sessionId,modelId:model});
      if(prompt!==undefined){
        let nextPrompt=prompt;
        for(let attempt=0;attempt<=MAX_DENIED_TOOL_CONTINUATIONS;attempt++){
          message='';
          deniedThisTurn=false;
          const result=await agent.request(methods.agent.session.prompt,{sessionId,prompt:[{type:'text',text:nextPrompt},...(input.image?[{type:'image' as const,...input.image}]:[])]});
          done.throwIfAborted();
          if(result.stopReason!=='end_turn')throw new SessionProblem('Antigravity stopped before finishing.');
          if(input.image || message.trim() || !deniedThisTurn || attempt===MAX_DENIED_TOOL_CONTINUATIONS)break;
          nextPrompt=input.editWorkspace
            ? 'That tool is not permitted in this session. Do not run shell commands or access tools outside this workspace and the configured MCP servers. Continue the task and return only the requested JSON object.'
            : 'That tool is disabled in this session. Do not call run_command or edit workspace files directly. Continue the task using only read_file, web search/fetch, and the configured printer MCP tools, and return only the requested JSON object.';
        }
      }
      return {model,message,calls,denied,version:init.agentInfo?.version};
    } catch(e) {
      signal.throwIfAborted();
      if(size.signal.aborted)throw Error('Antigravity exceeded the response limit.');
      if(e instanceof SessionProblem)throw e;
      if(e instanceof Error && /quota|resource.exhausted|usage.limit|rate.limit|credit/i.test(e.message))
        throw Error('Antigravity reached its usage limit. Wait for the quota to reset or choose another login in Settings.');
      if(e instanceof Error && /authenticat|sign in|logged in/i.test(e.message))throw Error('Sign in to Antigravity and try again.');
      // Never pass a raw provider diagnostic, prompt or trace to a device.
      throw Error('Check the Antigravity installation, login and availability of '+model+'.');
    } finally {
      done.removeEventListener('abort',abort);
      connection.close();
      child.stdin.end();
      const kill=setTimeout(()=>group('SIGKILL'),1500);
      try{await closed;}finally{clearTimeout(kill);}
    }
  } finally {await rm(profile,{recursive:true,force:true});}
}

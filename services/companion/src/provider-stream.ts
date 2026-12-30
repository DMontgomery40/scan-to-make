import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {Readable} from 'node:stream';

// Use the pass's abort signal for public and local model endpoints, including
// during long gaps between response chunks. Core HTTP does not follow redirects
// or impose fetch's separate five-minute headers/body timers on live turns.
type ModelRequest={method:'GET'|'POST';headers:Record<string,string>;signal:AbortSignal;body?:string};
function requestModel(endpoint:string,{method,headers,signal,body}:ModelRequest):Promise<Response> {
  const url=new URL(endpoint);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password) throw Error('Invalid model endpoint.');
  const request=url.protocol==='https:' ? httpsRequest : httpRequest;
  return new Promise((resolve,reject)=>{
    const req=request(url,{method,signal,headers:{...headers,...(body===undefined?{}:{'content-length':String(Buffer.byteLength(body))})}},raw=>{
      const code=raw.statusCode ?? 500;
      if (code<200||code>599) {raw.resume();reject(Error('Invalid model endpoint response.'));return;}
      const responseHeaders=new Headers();
      for (const [name,value] of Object.entries(raw.headers)) if (value!==undefined) responseHeaders.set(name,String(value));
      if ([204,205,304].includes(code)) {raw.resume();resolve(new Response(null,{status:code,headers:responseHeaders}));return;}
      resolve(new Response(Readable.toWeb(raw) as ReadableStream<Uint8Array>,{status:code,headers:responseHeaders}));
    });
    req.on('error',reject);
    req.end(body);
  });
}

// Separate from attachment downloads. Tests redirect model requests to loopback.
export const modelTransport={request:requestModel};

export class ProviderOverloaded extends Error {}
export class ProviderStreamRetryable extends Error {}

const incomplete=()=>new ProviderStreamRetryable('The model stream ended before the answer was complete. No partial tool calls were run.');

function isCompleteJsonObject(raw:string):boolean {
  const trimmed=raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  try {const v=JSON.parse(trimmed); return !!v && typeof v==='object' && !Array.isArray(v);} catch {return false;}
}

function classifyStreamError(m:any):Error {
  const err=m?.error && typeof m.error==='object' ? m.error : m;
  const type=typeof err?.type==='string' ? err.type : '';
  const code=typeof err?.code==='string' ? err.code : '';
  const numeric=typeof err?.code==='number' ? err.code : typeof err?.status==='number' ? err.status : /^\d{3}$/.test(code) ? Number(code) : undefined;
  if (type==='overloaded_error' || code==='overloaded_error' || type==='rate_limit_error' || code==='rate_limit_exceeded' || numeric===429) {
    return new ProviderOverloaded('The provider is overloaded.');
  }
  if (type==='api_error' || code==='api_error' || type==='server_error' || code==='server_error' || type==='internal_error' || (numeric!==undefined && numeric>=500 && numeric<=599)) {
    return new ProviderStreamRetryable('The provider reported a temporary server error during the model stream.');
  }
  return Error('The provider reported an error during the model stream.');
}

// Only assemble a provider turn. The normal tool validator/dispatcher runs once,
// after protocol completion. Unknown ping, usage and keepalive events are inert.
export async function streamedTurn(response:Response,anthropic:boolean,onDelta:()=>void) {
  const reader=response.body?.getReader();
  if (!reader) throw incomplete();
  const decoder=new TextDecoder('utf-8',{fatal:true});
  const blocks:any[]=[], inputs=new Map<number,string>(), open=new Set<number>();
  const calls:any[]=[],byIndex=new Map<number,any>(),byId=new Map<string,any>();
  let reasoning='';
  const reasoningDetails:any[]=[];
  let pending='',lines:string[]=[],text='',stop:string|undefined,done=false,bytes=0;
  const malformed=()=>Error('The selected provider sent an invalid model stream.');
  function event(raw:string) {
    if (!raw || done) return;
    if (raw.trim()==='[DONE]') {
      if (anthropic || !stop) throw incomplete();
      done=true;return;
    }
    let m:any;
    try {m=JSON.parse(raw);} catch {throw malformed();}
    if (!m || m.error || m.type==='error') throw classifyStreamError(m);
    if (anthropic) {
      const idx=m.index;
      if (m.type==='content_block_start') {
        if (idx!==blocks.length || !m.content_block?.type) throw malformed();
        blocks.push(m.content_block);open.add(idx);
      } else if (m.type==='content_block_delta') {
        if (!open.has(idx)) throw malformed();
        const b=blocks[idx], d=m.delta;
        if (d.type==='input_json_delta') {
          if (b.type!=='tool_use' || typeof d.partial_json!=='string') throw malformed();
          inputs.set(idx,(inputs.get(idx)??'')+d.partial_json);
          if (d.partial_json.length) onDelta();
        } else if (d.type==='text_delta' || d.type==='thinking_delta' || d.type==='signature_delta') {
          const field=d.type.split('_')[0];
          if (typeof d[field]!=='string') throw malformed();
          b[field]=(b[field]??'')+d[field];
          if (d[field].length) onDelta();
        }
      } else if (m.type==='content_block_stop') {
        if (!open.delete(idx)) throw malformed();
      } else if (m.type==='message_delta') {
        stop=m.delta?.stop_reason??stop;
      } else if (m.type==='message_stop') {
        if (!stop || open.size) throw incomplete();
        done=true;
      }
      return;
    }
    const choice=m.choices?.find?.((c:any)=>(c.index??0)===0);
    if (!choice) return;
    const d=choice.delta??{};
    if (stop) {
      if (!d.content && !d.reasoning_content && !d.reasoning_details?.length && !d.tool_calls?.length && (!choice.finish_reason||choice.finish_reason===stop)) return;
      throw malformed();
    }
    if (typeof d.content==='string' && d.content) {text+=d.content;onDelta();}
    if (typeof d.reasoning_content==='string' && d.reasoning_content) {reasoning+=d.reasoning_content;onDelta();}
    if (Array.isArray(d.reasoning_details) && d.reasoning_details.length) {reasoningDetails.push(...d.reasoning_details);onDelta();}
    for (const item of d.tool_calls??[]) {
      const idx=item.index??0;
      if (!Number.isSafeInteger(idx) || idx<0) throw malformed();
      if (item.id!==undefined && item.id!==null && typeof item.id!=='string') throw malformed();
      // Some compatible endpoints repeat the same index for independent calls.
      // Prefer a stable ID. Continuation chunks use the latest call at that index.
      let call=byIndex.get(idx);
      if (item.id && byId.has(item.id)) call=byId.get(item.id);
      else if (item.id && call?.id && call.id!==item.id) call=undefined;
      // If a custom endpoint sends two separate calls with empty/same ID at the same index,
      // avoid merging a fresh JSON object onto an already-complete call's arguments.
      if (call && typeof item.function?.arguments==='string' && item.function.arguments.trimStart().startsWith('{') && isCompleteJsonObject(call.function.arguments)) {
        call=undefined;
      }
      if (!call) {
        call={type:'function',id:'',function:{name:'',arguments:''}};
        calls.push(call);
      }
      byIndex.set(idx,call);
      if (item.id) {call.id=item.id;byId.set(item.id,call);}
      // Carry opaque metadata (including thought signatures) only on the
      // original assistant turn sent back to this same endpoint.
      for (const [key,value] of Object.entries(item)) {
        if (!['index','id','function','__proto__','prototype','constructor'].includes(key) && value!=null) call[key]=value;
      }
      const namePart=item.function?.name;
      if (typeof namePart==='string' && namePart) {
        if (!call.function.name) call.function.name=namePart;
        else if (call.function.name!==namePart) call.function.name+=namePart;
      }
      if (typeof item.function?.arguments==='string' && item.function.arguments) {
        call.function.arguments+=item.function.arguments;
        onDelta();
      }
    }
    if (choice.finish_reason) stop=choice.finish_reason;
  }
  function line(s:string) {
    if (!s) {if (lines.length) event(lines.join('\n'));lines=[];}
    else if (s.startsWith('data:')) lines.push(s.slice(5).replace(/^ /,''));
  }
  try {
    while (!done) {
      const chunk=await reader.read();
      if (chunk.done) {
        pending+=decoder.decode();
        if (pending) line(pending.replace(/\r$/,''));
        line('');break;
      }
      bytes+=chunk.value.byteLength;
      if (bytes>64*1024*1024) throw Error('The model stream exceeded the response byte limit.');
      pending+=decoder.decode(chunk.value,{stream:true});
      let pos;
      while (!done && (pos=pending.indexOf('\n'))>=0) {
        line(pending.slice(0,pos).replace(/\r$/,''));
        pending=pending.slice(pos+1);
      }
    }
  } finally {await reader.cancel().catch(()=>{});}
  if (!stop || (anthropic && !done)) throw incomplete();
  if (anthropic) {
    for (const [index,raw] of inputs) {
      if (!raw) continue;
      try {blocks[index].input=JSON.parse(raw);} catch {
        if (stop!=='max_tokens' && stop!=='model_context_window_exceeded') throw malformed();
        blocks[index].input={}; // the caller rejects the entire truncated turn
      }
    }
    return {stop_reason:stop,content:blocks};
  }
  return {choices:[{finish_reason:stop,message:{role:'assistant',content:text||null,...(reasoning?{reasoning_content:reasoning}:{}),...(reasoningDetails.length?{reasoning_details:reasoningDetails}:{}),...(calls.length?{tool_calls:calls}:{})}}]};
}

// Keep the prompt attachment and latest tool response intact. Older tool
// photos consume context on every turn. Keep the call/result pairing, text,
// newest images and a reminder that an omitted view can be requested again.
export function compactToolImages(messages:any[], budget=12*1024*1024) {
  let removed=0,used=0;
  const firstUser=messages.findIndex(m=>m.role==='user');
  const note='Earlier image omitted. Request that view again if you need it.';
  function trim(parts:any[],current:boolean) {
    for (let i=parts.length-1;i>=0;i--) {
      const p=parts[i];
      if (p?.type==='tool_result' && Array.isArray(p.content)) {trim(p.content,current);continue;}
      const data=p?.type==='image'?p.source?.data:p?.type==='image_url'?p.image_url?.url:undefined;
      if (typeof data!=='string') continue;
      if (current || used+data.length<=budget) used+=data.length;
      else {parts[i]={type:'text',text:note};removed++;}
    }
  }
  for (let i=messages.length-1;i>firstUser;i--) {
    if (messages[i].role==='user' && Array.isArray(messages[i].content)) trim(messages[i].content,i===messages.length-1);
  }
  return removed;
}

// Only after the selected model reports a full context. Keep the original
// brief, the latest tool round, all call IDs, signatures and reply ordering.
// Clip older verbose reports in the middle, never edit tool arguments.
export function compactForContext(messages:any[]) {
  let changed=compactToolImages(messages,0);
  let lastAssistant=messages.length-1;
  while(lastAssistant>=0 && messages[lastAssistant].role!=='assistant') lastAssistant--;
  const firstUser=messages.findIndex(m=>m.role==='user');
  function shorten(text:string) {
    if (text.length<=1024) return text;
    changed++;
    return text.slice(0,640)+'\n[Earlier result shortened. Request details again if needed.]\n'+text.slice(-256);
  }
  for (let i=firstUser+1;i<lastAssistant;i++) {
    const m=messages[i];
    if (m.role==='tool' && typeof m.content==='string') m.content=shorten(m.content);
    if (m.role==='user' && Array.isArray(m.content)) {
      for (const block of m.content) {
        if (block?.type!=='tool_result') continue;
        if (typeof block.content==='string') block.content=shorten(block.content);
        else if (Array.isArray(block.content)) {
          for (const part of block.content) if (part?.type==='text' && typeof part.text==='string') part.text=shorten(part.text);
        }
      }
    }
  }
  // With already short results (or when scripts fill context), drop the oldest
  // half of complete old call groups at once (geometric reduction), always
  // preserving the original user prompt and the latest assistant+tool round.
  if (!changed && firstUser>=0 && lastAssistant>firstUser) {
    const groups:Array<{start:number;end:number}>=[];
    let cursor=firstUser+1;
    while (cursor<lastAssistant) {
      const start=messages.findIndex((m,i)=>i>=cursor && i<lastAssistant && m.role==='assistant');
      if (start<0) break;
      const next=messages.findIndex((m,i)=>i>start && i<=lastAssistant && m.role==='assistant');
      if (next<0 || next>lastAssistant) break;
      const group=messages.slice(start,next);
      if (next>start+1 && group.slice(1).every(m=>m.role==='tool' || (m.role==='user' && Array.isArray(m.content) &&
          m.content.some((b:any)=>b.type==='tool_result'||b.type==='image_url')))) {
        groups.push({start,end:next});
      }
      cursor=next;
    }
    if (groups.length>0) {
      const dropCount=Math.max(1,Math.ceil(groups.length/2));
      for (let i=dropCount-1;i>=0;i--) {
        const g=groups[i]!;
        messages.splice(g.start,g.end-g.start);
        changed++;
      }
    }
  }
  return changed;
}

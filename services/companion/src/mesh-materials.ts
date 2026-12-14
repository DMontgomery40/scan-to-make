/**
 * OBJ/MTL material references, parsed one way for every companion path: the strict converter check in
 * capture-import and the AI-tweak bundle collector both read lines and names through these helpers.
 */

function isLineBreak(c:number):boolean {
 return c===0x0a||c===0x0d||c===0x0b||c===0x0c||(c>=0x1c&&c<=0x1e)||c===0x85||c===0x2028||c===0x2029;
}

/** Text lines as the mesh tools read them: Python splitlines() boundaries, trimmed, comments dropped. */
export function* meshTextLines(bytes?:Buffer|string,prefixes?:readonly string[]){
 if(!bytes)return;
 const text=typeof bytes==='string'?bytes:bytes.toString('utf8');
 const len=text.length;
 let start=0;
 for(let i=0;i<=len;i++){
  if(i===len||isLineBreak(text.charCodeAt(i))){
   if(i>start){
    let p=start;
    while(p<i&&(text.charCodeAt(p)===0x20||text.charCodeAt(p)===0x09))p++;
    if(p<i){
     const first=text.charCodeAt(p);
     if(first!==0x23){
      if(!prefixes||first>=0x80||prefixes.some(prefix=>text.startsWith(prefix,p))){
       const line=text.slice(p,i).trim();
       if(line&&line.charCodeAt(0)!==0x23)yield line;
      }
     }
    }
   }
   start=i+1;
  }
 }
}

/** `mtllib` names one library: the rest of the line is its filename, spaces included. `''` for a bare `mtllib`. */
export function materialLibrary(line:string):string|undefined{
 const match=/^mtllib(?:\s+(.*))?$/.exec(line);
 return match?match[1]??'':undefined;
}

const TEXTURE_DIRECTIVE=/^(map_\w+|bump|disp|decal|refl|norm)$/i;
const NUMBER=/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
/** Texture-map options and their argument counts (MTL spec); `-o`, `-s` and `-t` take one to three numbers. */
const OPTION_ARGS:Record<string,[number,number]>={blendu:[1,1],blendv:[1,1],bm:[1,1],boost:[1,1],cc:[1,1],clamp:[1,1],imfchan:[1,1],
 mm:[2,2],o:[1,3],s:[1,3],t:[1,3],texres:[1,1],type:[1,1]};

/**
 * A texture-map line: its options (such as `-clamp off` or `-bm 1.0`) and the filename after them,
 * which may contain spaces. Undefined for other lines, unknown options or a missing filename.
 */
export function textureMap(line:string):{directive:string;options:string[];file:string}|undefined{
 const tokens=[...line.matchAll(/\S+/g)];
 const directive=tokens[0]?.[0];
 if(!directive||!TEXTURE_DIRECTIVE.test(directive))return undefined;
 const options:string[]=[];let index=1;
 while(index<tokens.length&&tokens[index]![0].startsWith('-')){
  const arity=OPTION_ARGS[tokens[index]![0].slice(1).toLowerCase()];
  if(!arity)return undefined;
  options.push(tokens[index++]![0]);
  const [min,max]=arity;let count=0;
  // Leave at least one token for the filename.
  while(count<max&&index<tokens.length-1&&(count<min||NUMBER.test(tokens[index]![0]))){options.push(tokens[index++]![0]);count++;}
  if(count<min)return undefined;
 }
 const start=tokens[index]?.index;
 return start===undefined?undefined:{directive,options,file:line.slice(start).trim()};
}

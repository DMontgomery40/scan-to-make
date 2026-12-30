import {randomUUID} from 'node:crypto';
import {constants, mkdirSync, rmdirSync} from 'node:fs';
import {mkdtemp, open, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter, extname, join} from 'node:path';

/**
 * cad_view checks inputs and outputs against the same trusted directories.
 * The worker can see its pass folder. The ordinary printer session has no
 * such folder, and must never need write access to the project library.
 * Only the few files for this view are present during the call.
 */
export class DisplayWorkspace {
  readonly #root = join(tmpdir(), 'counterpart-view-'+randomUUID());
  #active = 0;

  environment(env?:Record<string,string>) {
    if (this.#root.includes(delimiter)) return env;
    return {...env, CAD_OUTPUT_DIRS:[env?.CAD_OUTPUT_DIRS,this.#root].filter(Boolean).join(delimiter)};
  }

  async withFiles<T>(sources:string[], work:(directory:string, files:string[])=>Promise<T>):Promise<T> {
    if (this.#root.includes(delimiter)) throw new Error('The temporary folder cannot be used for previews.');
    // Create exclusively on first use. Keep the parent alive across overlapping views.
    if (!this.#active) mkdirSync(this.#root,{mode:0o700});
    this.#active++;
    let directory:string|undefined;
    try {
      directory=await mkdtemp(join(this.#root,'files-'));
      const copies:string[]=[];
      for (const source of sources) {
        const ext=extname(source).toLowerCase();
        if (!['.obj','.stl','.step','.stp','.3mf'].includes(ext)) throw new Error('Unknown preview file type.');
        const file=await open(source,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
        try {
          const info=await file.stat();
          if(!info.isFile() || info.size>64*1024*1024)throw new Error('Invalid preview input.');
          const target=join(directory,'model-'+copies.length+ext);
          await writeFile(target,await file.readFile(),{flag:'wx',mode:0o600});
          copies.push(target);
        } finally {await file.close();}
      }
      return await work(directory,copies);
    } finally {
      try {if(directory)await rm(directory,{recursive:true,force:true});}
      finally {if (--this.#active===0) rmdirSync(this.#root);}
    }
  }
}


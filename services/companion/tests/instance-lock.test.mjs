import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {acquireInstanceLock} from '../dist/instance-lock.js';
import {tempDir} from './support/temp.mjs';

const deadOwnerPid=async()=>{const child=spawn(process.execPath,['-e','']);return new Promise(r=>child.once('exit',()=>r(child.pid)));};
const sleeper=()=>spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore'});

test('instance lock admits one holder, reclaims a dead owner, and release only removes its own lock',async t=>{
 const root=await tempDir('instance-lock-');t.after(()=>rm(root,{recursive:true,force:true}));
 const first=await acquireInstanceLock(root);
 await assert.rejects(acquireInstanceLock(root),e=>e.code==='instance-busy');
 await first.release();
 const again=await acquireInstanceLock(root);
 // A release whose token no longer matches must not remove a foreign lock.
 const lock=join(root,'.companion-instance-lock');
 await writeFile(join(lock,'owner.json'),JSON.stringify({pid:process.pid,token:randomUUID()}));
 await again.release();
 await readFile(join(lock,'owner.json'),'utf8');
 await rm(lock,{recursive:true,force:true});
 // Dead owner: reclaim succeeds. Live owner: stays busy.
 await mkdir(lock);await writeFile(join(lock,'owner.json'),JSON.stringify({pid:await deadOwnerPid(),token:randomUUID()}));
 const reclaimed=await acquireInstanceLock(root);await reclaimed.release();
 const live=sleeper();t.after(()=>live.kill('SIGKILL'));
 await mkdir(lock);await writeFile(join(lock,'owner.json'),JSON.stringify({pid:live.pid,token:randomUUID()}));
 await assert.rejects(acquireInstanceLock(root),e=>e.code==='instance-busy');
});

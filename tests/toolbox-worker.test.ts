import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { runIsolated, executeJob, type ToolJob, type ToolWorker } from '../src/toolbox/worker-api.ts';
if(!isMainThread){parentPort!.on('message',async(job:ToolJob)=>{try{parentPort!.postMessage({ok:true,result:await executeJob(job)});}catch(error){parentPort!.postMessage({ok:false,error:String((error as Error).message)});}});}
else {
 const create=():ToolWorker=>{const w=new Worker(new URL(import.meta.url));return {postMessage:value=>w.postMessage(value),terminate:()=>{void w.terminate();},listen:(message,error)=>{w.on('message',message);w.on('error',error);}};};
 test('isolated regex matches captures and aborts catastrophic backtracking',async()=>{
  const result=JSON.parse(await runIsolated({id:'regex',input:'ab ab',secondary:'(a)(?<last>b)',options:{flags:'g'}},undefined,create,1500));
  assert.equal(result.matches.length,2);assert.equal(result.matches[1].index,3);assert.equal(result.matches[0].groups.last,'b');
  await assert.rejects(runIsolated({id:'regex',input:'a'.repeat(15000)+'!',secondary:'^(a+)+$',options:{}},undefined,create,250),/超时/);
 });
 test('worker validates JSON Schema patterns without blocking the interface',async()=>{
  assert.match(await runIsolated({id:'schema',input:'"ab"',secondary:'{"type":"string","pattern":"^ab$"}',options:{}},undefined,create,1500),/通过/);
  await assert.rejects(runIsolated({id:'schema',input:JSON.stringify('a'.repeat(15000)+'!'),secondary:'{"type":"string","pattern":"^(a+)+$"}',options:{}},undefined,create,250),/超时/);
 });
 test('cancellation terminates work and discards its eventual output',async()=>{
  const abort=new AbortController();const promise=runIsolated({id:'regex',input:'a'.repeat(15000)+'!',secondary:'^(a+)+$',options:{}},abort.signal,create,1500);abort.abort();await assert.rejects(promise,/取消/);
 });
}
if(isMainThread)test('regex capture output is bounded even when matches overlap large suffixes',async()=>{
 const result=await executeJob({id:'regex',input:'x'.repeat(65536),secondary:'(?=(.*))',options:{flags:'g'}});
 assert.ok(new TextEncoder().encode(result).length<=4*1024*1024);assert.equal(JSON.parse(result).capped,true);
});
if(isMainThread)test('Unicode sets regex advances an empty match past an entire non-BMP character',async()=>{
 const result=JSON.parse(await executeJob({id:'regex',input:'😀',secondary:'(?:)',options:{flags:'gv'}}));
 assert.deepEqual(result.matches.map((match:{index:number})=>match.index),[0,2]);assert.equal(result.capped,false);
});

import { runTool } from './engine.ts';
import { checkSize } from './data.ts';
export type ToolJob={id:string;input:string;secondary:string;options:Record<string,string>};
export type ToolWorker={postMessage:(job:ToolJob)=>void;terminate:()=>void;listen:(message:(value:{ok:boolean;result?:string;error?:string})=>void,error:(error:unknown)=>void)=>void};
export async function executeJob(job:ToolJob):Promise<string>{
 if(job.id!=='regex')return runTool(job.id,job.input,job.secondary,job.options);
 checkSize(job.input,64*1024);checkSize(job.secondary,2048);const flags=job.options.flags||'g';if(!/^[dgimsuvy]*$/.test(flags))throw new Error('不支持的正则标志');
 const regex=new RegExp(job.secondary,flags);const matches=[];let match:RegExpExecArray|null;let capped=false;let outputBytes=512;
 while((match=regex.exec(job.input))!==null){const item={text:match[0],index:match.index,captures:match.slice(1),groups:match.groups??{},indices:match.indices};const encoded=JSON.stringify(item,null,2);const cost=new TextEncoder().encode(encoded).length+4*encoded.split('\n').length+8;if(outputBytes+cost>4*1024*1024){capped=true;break;}outputBytes+=cost;matches.push(item);if(matches.length>=500){capped=true;break;}if(!regex.global&&!regex.sticky)break;if(!match[0]){const point=job.input.codePointAt(regex.lastIndex);regex.lastIndex+=(regex.unicode||flags.includes('v'))&&point!==undefined&&point>0xffff?2:1;}}
 return JSON.stringify({matches,capped,limit:500,maxOutputBytes:4*1024*1024},null,2);
}
function browserWorker():ToolWorker{
 const worker=new Worker(new URL('./operation-worker.ts',import.meta.url),{type:'module'});
 return {postMessage:job=>worker.postMessage(job),terminate:()=>worker.terminate(),listen:(message,error)=>{worker.onmessage=event=>message(event.data);worker.onerror=error;}};
}
export function runIsolated(job:ToolJob,signal?:AbortSignal,factory:()=>ToolWorker=browserWorker,timeout=4000):Promise<string>{
 return new Promise((resolve,reject)=>{
  if(signal?.aborted){reject(new Error('已取消处理'));return;}let worker:ToolWorker;
  try{worker=factory();}catch{reject(new Error('无法创建本地计算 Worker'));return;}
  let settled=false;let timer:ReturnType<typeof setTimeout>;
  const finish=(result?:string,error?:Error)=>{if(settled)return;settled=true;clearTimeout(timer);worker.terminate();signal?.removeEventListener('abort',cancel);error?reject(error):resolve(result??'');};
  const cancel=()=>finish(undefined,new Error('已取消处理'));
  timer=setTimeout(()=>finish(undefined,new Error('处理超时，已终止隔离 Worker；请缩小输入或简化表达式')),timeout);
  signal?.addEventListener('abort',cancel,{once:true});worker.listen(reply=>reply.ok?finish(reply.result):finish(undefined,new Error(reply.error||'处理失败')),()=>finish(undefined,new Error('本地计算 Worker 运行失败')));
  try{worker.postMessage(job);}catch{finish(undefined,new Error('无法发送本地计算任务'));}
 });
}

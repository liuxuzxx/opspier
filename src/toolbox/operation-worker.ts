import { executeJob, type ToolJob } from './worker-api.ts';
self.onmessage=async(event:MessageEvent<ToolJob>)=>{try{self.postMessage({ok:true,result:await executeJob(event.data)});}catch(error){self.postMessage({ok:false,error:error instanceof Error?error.message:'处理失败'});}};

import {useEffect,useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import {Alert,Button,Drawer,Spin,Typography,theme} from 'antd';

type Preview =
 |{kind:'text';content:string;truncated:boolean}
 |{kind:'image'|'video';id:string;url:string};

type Props={
 sessionId:string;
 bucket:string;
 objectKey:string;
 onClose:()=>void;
 onDownload:()=>void;
 downloadDisabled:boolean;
};

export default function MinioPreviewDrawer({sessionId,bucket,objectKey,onClose,onDownload,downloadDisabled}:Props){
 const [preview,setPreview]=useState<Preview|null>(null);
 const [error,setError]=useState('');

 useEffect(()=>{
  let disposed=false;
  let id:string|undefined;
  function release(){
   if(id)void invoke('minio_close_preview',{sessionId,id}).catch(()=>{});
  }
  void invoke<Preview>('minio_preview',{sessionId,bucket,key:objectKey}).then(result=>{
   if(result.kind!=='text')id=result.id;
   if(disposed)release();
   else setPreview(result);
  }).catch(reason=>{if(!disposed)setError(String(reason));});
  return()=>{disposed=true;release();};
 },[sessionId,bucket,objectKey]);

 const {token}=theme.useToken();
 const title=objectKey.split('/').pop()||objectKey;
 return <Drawer
  open
  size="min(880px, calc(100vw - 32px))"
  rootStyle={{top:"var(--opspier-titlebar-height)"}}
  styles={{section:{background:token.colorBgContainer}}}
  data-testid="minio-preview"
  aria-label={title}
  title={<Typography.Text ellipsis title={objectKey}>{title}</Typography.Text>}
  extra={<Button disabled={downloadDisabled} onClick={onDownload}>下载</Button>}
  onClose={onClose}
 >
  {error?<Alert type="warning" title={error}/>:!preview?<Spin aria-label="正在加载预览"/>:
   preview.kind==='text'?<>
    {preview.truncated&&<Alert type="info" title="仅显示前 1 MiB，下载可查看完整内容"/>}
    {preview.content?<pre className="minio-preview-text">{preview.content}</pre>:<Typography.Text type="secondary">空文件</Typography.Text>}
   </>:preview.kind==='image'?
    <img className="minio-preview-media" src={preview.url} alt={title}
     onError={()=>setError('图片无法打开，请下载后查看')}/>:
    <video className="minio-preview-media" src={preview.url} controls playsInline preload="metadata" aria-label={title}
     onError={()=>setError('视频无法播放，文件可能损坏或当前系统不支持其编码')}/>
  }
 </Drawer>;
}

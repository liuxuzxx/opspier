import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, Badge, Button, Dropdown, Input, Modal, Select, Space, Tag, Typography } from 'antd';
import { DownOutlined, ReloadOutlined } from '@ant-design/icons';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { readText, writeText } from '@tauri-apps/plugin-clipboard-manager';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { connectionState, formatEndpoint } from './model';
export type SshSession = { id: string; name: string; profileId: string; revision: number; endpoint: {host:string;port:number;username:string}; status: string };
type Result = { data: number[]; status: string; queuedBytes: number };
type UploadSelection = { kind: 'file'|'folder'; paths: string[] };
type DownloadSelection = { remotePath: string; localDir: string };
type TransferResult = { files: number; bytes: number };
type DownloadResult = TransferResult & { localPath: string };
function TerminalPane({session, visible, controls, onStatus, onReconnect, onClose}:{session:SshSession;visible:boolean;controls:ReactNode;onStatus:(id:string,status:string)=>void;onReconnect:(id:string)=>Promise<void>;onClose:()=>void}) {
 const element=useRef<HTMLDivElement>(null); const terminal=useRef<Terminal|null>(null); const active=useRef(visible);active.current=visible;
 const [localError,setLocalError]=useState('');
 const [upload,setUpload]=useState<UploadSelection|null>(null);
 const [remoteDir,setRemoteDir]=useState('.');
 const [download,setDownload]=useState<DownloadSelection|null>(null);
 const [transferring,setTransferring]=useState(false);
 const [reconnecting,setReconnecting]=useState(false);
 const [success,setSuccess]=useState('');
 const connected=session.status==='connected';
 const state=connectionState(session.status);
 const chooseUpload=async(kind:'file'|'folder')=>{
  try {
   const selection=await open({title:kind==='file'?'选择要上传的文件':'选择要上传的文件夹',multiple:kind==='file',directory:kind==='folder'});
   const paths=selection===null?[]:Array.isArray(selection)?selection:[selection];
   if(paths.length)setUpload({kind,paths});
  }catch{setLocalError('打开本地文件选择器失败');}
 };
 const startUpload=async()=>{
  if(!upload||!connected||transferring)return;
  setTransferring(true);setLocalError('');setSuccess('');
  try{
   const result=await invoke<TransferResult>('profiles_upload_ssh',{id:session.profileId,revision:session.revision,paths:upload.paths,remoteDir:remoteDir.trim()||'.'});
   setUpload(null);setRemoteDir('.');setSuccess(`上传完成：${result.files} 个文件，${result.bytes} 字节`);
  }catch(error){setLocalError(`上传失败：${String(error)}`);}
  finally{setTransferring(false);}
 };
 const chooseDownloadDirectory=async()=>{
  try {
   const directory=await open({title:'选择本地保存目录',directory:true});
   if(typeof directory==='string')setDownload(current=>current&&{...current,localDir:directory});
  }catch{setLocalError('打开本地目录选择器失败');}
 };
 const reconnect=async()=>{
  if(reconnecting)return;
  setReconnecting(true);setLocalError('');
  try{await onReconnect(session.id);}
  catch(error){setLocalError("重新连接失败："+String(error));}
  finally{setReconnecting(false);}
 };
 const startDownload=async()=>{
  if(!download||!download.remotePath.trim()||!download.localDir||!connected||transferring)return;
  setTransferring(true);setLocalError('');setSuccess('');
  try{
   const result=await invoke<DownloadResult>('profiles_download_ssh',{
    id:session.profileId,revision:session.revision,remotePath:download.remotePath,localDir:download.localDir,
   });
   setDownload(null);
   setSuccess(`下载完成：${result.files} 个文件，${result.bytes} 字节，已保存到 ${result.localPath}`);
  }catch(error){setLocalError(`下载失败：${String(error)}`);}
  finally{setTransferring(false);}
 };
 const terminalAction=(key:string)=>{
  switch(key){
   case 'upload-file': void chooseUpload('file');break;
   case 'upload-folder': void chooseUpload('folder');break;
   case 'download': setDownload({remotePath:'',localDir:''});break;
   case 'copy': {
    const text=terminal.current?.getSelection();
    if(text)void writeText(text).catch(()=>setLocalError('复制失败'));
    break;
   }
   case 'paste': void readText().then(text=>{if(text)terminal.current?.paste(text);})
    .catch(()=>setLocalError('粘贴失败'));break;
   case 'clear': terminal.current?.clear();break;
   case 'close': onClose();break;
  }
 };
 useEffect(()=>{
  const term=new Terminal({cursorBlink:true,scrollback:5000,fontSize:14,fontFamily:'"DejaVu Sans Mono", "Noto Sans Mono CJK SC", monospace',theme:{background:'#111720',foreground:'#d7e1ee',cursor:'#63b8ff'},allowProposedApi:false});
  const fit=new FitAddon();term.loadAddon(fit);terminal.current=term;term.open(element.current!);
  let gone=false;let timer:ReturnType<typeof setTimeout>|undefined;let inflight=false;let lastStatus='';
  const encoder=new TextEncoder();
  const send=(text:string)=>{const data=encoder.encode(text);if(data.length>64*1024){setLocalError('单次粘贴超过64KiB上限');return;}void invoke('ssh_input',{id:session.id,data:Array.from(data)}).catch(()=>setLocalError('输入队列繁忙或连接已断开'));};
  const input=term.onData(send);
  const resize=()=>{if(!active.current||!element.current?.clientWidth||!element.current?.clientHeight)return;fit.fit();void invoke('ssh_resize',{id:session.id,cols:term.cols,rows:term.rows}).catch(()=>{});};
  let resizeFrame=0;const observer=new ResizeObserver(()=>{cancelAnimationFrame(resizeFrame);resizeFrame=requestAnimationFrame(resize);});observer.observe(element.current!);resize();
  term.attachCustomKeyEventHandler(event=>{
   if(event.ctrlKey&&event.shiftKey&&(event.code==='KeyC'||event.code==='KeyV')){
    if(event.type==='keydown')void (event.code==='KeyC'?writeText(term.getSelection()):readText().then(text=>{if(text)term.paste(text);})).catch(()=>setLocalError('剪贴板访问失败'));
    event.preventDefault();return false;
   }return true;
  });
  const schedule=(delay:number)=>{if(!gone)timer=setTimeout(poll,delay);};
  const poll=async()=>{
   if(gone||inflight)return;inflight=true;
   try {
    const result=await invoke<Result>('ssh_poll',{id:session.id});if(gone)return;
    if(result.status!==lastStatus){lastStatus=result.status;onStatus(session.id,result.status);}
    if(result.data.length){term.write(new Uint8Array(result.data),()=>{inflight=false;if(!gone)schedule(result.queuedBytes?0:24);});}
    else {inflight=false;if(result.status==='connected')schedule(50);}
   }catch{inflight=false;if(!gone){onStatus(session.id,'disconnected');setLocalError('会话已关闭');}}
  };schedule(0);
  return()=>{gone=true;if(timer)clearTimeout(timer);cancelAnimationFrame(resizeFrame);observer.disconnect();input.dispose();term.dispose();terminal.current=null;};
 },[session.id]);
 return <div className="terminal-pane" style={{display:visible?'flex':'none'}} data-testid="ssh-pane">
  <div className="terminal-toolbar"><Space className="terminal-summary" size={8}>{controls}<Badge status={session.status==='connected'?'success':session.status==='connecting'?'processing':session.status==='disconnected'?'default':'error'}/><Tag color={state.color} data-testid="ssh-status">{state.label}</Tag><Typography.Text className="terminal-endpoint" data-testid="ssh-endpoint" title={formatEndpoint(session.endpoint.username,session.endpoint.host,session.endpoint.port)}>{formatEndpoint(session.endpoint.username,session.endpoint.host,session.endpoint.port)}</Typography.Text></Space><Space size={4}>
   <Button size="small" icon={<ReloadOutlined/>} loading={reconnecting} disabled={reconnecting||transferring} onClick={()=>void reconnect()} data-testid="ssh-reconnect">{session.status==='connected'?'重连':'重新连接'}</Button>
   <Dropdown trigger={['click']} menu={{
    items:[
     {key:'upload-file',label:'上传文件',disabled:!connected||transferring},
     {key:'upload-folder',label:'上传文件夹',disabled:!connected||transferring},
     {key:'download',label:'下载文件或文件夹',disabled:!connected||transferring},
     {type:'divider'},
     {key:'copy',label:'复制'},
     {key:'paste',label:'粘贴',disabled:!connected},
     {key:'clear',label:'清屏'},
     {key:'close',label:'关闭连接',danger:true},
    ],
    onClick:({key})=>terminalAction(key),
   }}>
    <Button size="small" aria-haspopup="menu" data-testid="ssh-actions">操作 <DownOutlined/></Button>
   </Dropdown>
  </Space></div>
  {localError&&<Alert type="warning" message={localError} closable onClose={()=>setLocalError('')}/>}
  {success&&<Alert type="success" message={success} closable onClose={()=>setSuccess('')}/>}
  <Modal open={!!upload} title={upload?.kind==='file'?'上传文件':'上传文件夹'} okText="开始上传" cancelText="取消"
   confirmLoading={transferring} okButtonProps={{disabled:!connected}}
   onOk={()=>void startUpload()} onCancel={()=>{if(!transferring)setUpload(null);}}>
   <Typography.Paragraph type="secondary">已选择 {upload?.paths.length??0} 项，文件夹会保留目录结构。</Typography.Paragraph>
   <Typography.Text>目标目录</Typography.Text>
   <Input aria-label="远端目标目录" value={remoteDir} onChange={event=>setRemoteDir(event.target.value)}
    placeholder=".（远端 SFTP 起始目录）" disabled={transferring}/>
  </Modal>
  <Modal open={!!download} title="下载文件或文件夹" okText="开始下载" cancelText="取消"
   confirmLoading={transferring} okButtonProps={{disabled:!connected||!download?.remotePath.trim()||!download?.localDir}}
   onOk={()=>void startDownload()} onCancel={()=>{if(!transferring)setDownload(null);}}>
   <Space orientation="vertical" style={{width:'100%'}} data-testid="ssh-download-dialog">
    <Typography.Text>远端路径</Typography.Text>
    <Input aria-label="远端路径" value={download?.remotePath??''} placeholder="/path/to/file-or-folder"
     onChange={event=>setDownload(current=>current&&{...current,remotePath:event.target.value})} disabled={transferring}/>
    <Typography.Text>本地保存目录</Typography.Text>
    <Space.Compact block>
     <Input aria-label="本地保存目录" value={download?.localDir??''} readOnly placeholder="请选择保存目录"/>
     <Button onClick={()=>void chooseDownloadDirectory()} disabled={transferring}>选择目录</Button>
    </Space.Compact>
   </Space>
  </Modal>
  <div className="terminal-host" ref={element}/>
 </div>;
}
export default function SshPanel({sessions,selected,onReconnect,onClose}:{sessions:SshSession[];selected:string;onReconnect:(id:string)=>Promise<void>;onClose:(id:string)=>void}){
 const [layout,setLayout]=useState<'tabs'|'split'>('tabs');
 const [statuses,setStatuses]=useState<Record<string,string>>({});
 const status=(id:string,value:string)=>setStatuses(old=>({...old,[id]:value}));
 const visibleIds=layout==='split'?sessions.slice(-4).map(v=>v.id):[selected||sessions[0]?.id];
 const controls=<Select aria-label="终端视图" size="small" value={layout} onChange={setLayout} options={[{value:'tabs',label:'单窗格'},{value:'split',label:'四分屏'}]} style={{width:104}}/>;
 return <main className="module-content"><div className={`terminal-grid ${layout==='split'?'split':''}`}>{sessions.map(session=><TerminalPane key={session.id} session={{...session,status:statuses[session.id]??session.status}} visible={visibleIds.includes(session.id)} controls={session.id===visibleIds[0]?controls:null} onStatus={status} onReconnect={onReconnect} onClose={()=>onClose(session.id)}/>)}</div></main>;

}

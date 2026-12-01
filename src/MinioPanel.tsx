import {useEffect,useRef,useState,type UIEvent,type WheelEvent} from 'react';
import {invoke} from '@tauri-apps/api/core';
import {getCurrentWebview} from '@tauri-apps/api/webview';
import {open as chooseFile,save as chooseSave} from '@tauri-apps/plugin-dialog';
import {DownOutlined,FolderOpenOutlined} from '@ant-design/icons';
import {Alert,Breadcrumb,Button,Dropdown,Input,Modal,Progress,Space,Table,Tag,Typography} from 'antd';
import {minioBreadcrumbs,minioScopeKey,uploadFileName,formatObjectSize,type MinioObject,type MinioPage,type MinioSession,type MinioTransfer} from './minio-model';
import MinioPreviewDrawer from './MinioPreviewDrawer';
export default function MinioPanel({session,active}:{session:MinioSession;active:boolean}){
 const [buckets,setBuckets]=useState<string[]>(session.bucket?[session.bucket]:[]);const [bucket,setBucket]=useState('');const [prefix,setPrefix]=useState('');const [prefixInput,setPrefixInput]=useState('');
 const [bucketsLoading,setBucketsLoading]=useState(false);const [bucketError,setBucketError]=useState('');
 const [page,setPage]=useState<MinioPage|null>(null);
 const [loading,setLoading]=useState(false);
 const [listError,setListError]=useState('');
 const [error,setError]=useState('');
 const currentDirectory=useRef({bucket:'',prefix:''});
 const currentPage=useRef<MinioPage|null>(null);
 const listRequest=useRef<symbol|null>(null);
 const listScroll=useRef<HTMLDivElement>(null);
 const [busy,setBusy]=useState(false);const [drag,setDrag]=useState(false);const [transfer,setTransfer]=useState<MinioTransfer|null>(null);const [notice,setNotice]=useState('');
 const [preview,setPreview]=useState<MinioObject|null>(null);
 const activeRef=useRef(active);activeRef.current=active&&!preview;const dropDestination=useRef('');dropDestination.current=JSON.stringify([bucket,prefix]);
 const mounted=useRef(true);const working=useRef(false);const [modal,holder]=Modal.useModal();
 useEffect(()=>{
  void loadBuckets();
  return()=>{mounted.current=false;listRequest.current=null;};
 },[]);
 useEffect(()=>{if(!active)setPreview(null);},[active]);
 async function loadBuckets(){
  setBucketsLoading(true);setBucketError('');
  try{
   const items=await invoke<string[]>('minio_buckets',{sessionId:session.id});
   if(mounted.current)setBuckets(items);
  }catch(e){if(mounted.current)setBucketError(String(e));}
  finally{if(mounted.current)setBucketsLoading(false);}
 }
 function showPage(page:MinioPage|null){
  currentPage.current=page;
  setPage(page);
 }
 async function loadPage(targetBucket:string,targetPrefix:string,cursor:string|null){
  if(listRequest.current)return;
  const request=Symbol();
  listRequest.current=request;
  setLoading(true);
  setListError('');
  try{
   const next=await invoke<MinioPage>('minio_objects',{sessionId:session.id,bucket:targetBucket,prefix:targetPrefix,cursor});
   if(listRequest.current!==request)return;
   if(cursor&&cursor===next.nextCursor)throw new Error('MinIO 返回了重复的分页游标，请刷新对象列表');
   if(cursor&&currentPage.current){
    const entries=new Map(currentPage.current.objects.map(object=>[object.key,object]));
    for(const object of next.objects)entries.set(object.key,object);
    showPage({objects:[...entries.values()],nextCursor:next.nextCursor});
   }else{
    showPage(next);
   }
  }catch(reason){
   if(listRequest.current===request)setListError(reason instanceof Error?reason.message:String(reason));
  }finally{
   if(listRequest.current===request){
    listRequest.current=null;
    setLoading(false);
   }
  }
 }
 function refreshObjects(){
  listRequest.current=null;
  showPage(null);
  setListError('');
  if(listScroll.current)listScroll.current.scrollTop=0;
  const {bucket,prefix}=currentDirectory.current;
  if(bucket)void loadPage(bucket,prefix,null);
  else setLoading(false);
 }
 function navigate(targetBucket:string,targetPrefix:string){
  setPrefixInput(targetPrefix);
  const current=currentDirectory.current;
  if(current.bucket===targetBucket&&current.prefix===targetPrefix)return;
  currentDirectory.current={bucket:targetBucket,prefix:targetPrefix};
  setBucket(targetBucket);
  setPrefix(targetPrefix);
  setError('');
  refreshObjects();
 }
 function loadMore(){
  const cursor=currentPage.current?.nextCursor;
  if(!active||preview||!cursor)return;
  const {bucket,prefix}=currentDirectory.current;
  void loadPage(bucket,prefix,cursor);
 }
 function scrollObjects(event:UIEvent<HTMLDivElement>){
  const {scrollTop,clientHeight,scrollHeight}=event.currentTarget;
  if(!listError&&scrollTop>0&&scrollHeight-scrollTop-clientHeight<=24)loadMore();
 }
 function wheelObjects(event:WheelEvent<HTMLDivElement>){
  const {clientHeight,scrollHeight}=event.currentTarget;
  if(!listError&&event.deltaY>0&&scrollHeight<=clientHeight)loadMore();
 }
 async function askOverwrite(key:string):Promise<boolean>{return new Promise(resolve=>modal.confirm({title:'覆盖同名对象？',content:<Typography.Text style={{overflowWrap:'anywhere'}}>{key}</Typography.Text>,okText:'覆盖对象',cancelText:'取消上传',okButtonProps:{danger:true},onOk:()=>resolve(true),onCancel:()=>resolve(false)}));}
 async function uploadOne(path:string,targetBucket:string,targetPrefix:string):Promise<MinioTransfer|null>{
  const name=uploadFileName(path);const args={sessionId:session.id,bucket:targetBucket,prefix:targetPrefix,path,overwrite:false};
  try{return await invoke<MinioTransfer>('minio_upload',args);}catch(e){if(String(e)!=='OBJECT_EXISTS')throw e;if(!await askOverwrite(targetPrefix+name))return null;return invoke<MinioTransfer>('minio_upload',{...args,overwrite:true});}
 }
 async function followTransfer(start:MinioTransfer){
  let value=start;
  while(mounted.current){setTransfer(value);if(value.status!=='running')return value;await new Promise(resolve=>setTimeout(resolve,400));value=await invoke<MinioTransfer>('minio_transfer',{sessionId:session.id,transferId:value.id});}
  return value;
 }
 async function uploadPaths(paths:string[]){
  if(working.current||!bucket||!paths.length)return;working.current=true;setBusy(true);setError('');setNotice('');const targetBucket=bucket;const targetPrefix=prefix;
  try{
   if(paths.length>100)throw '一次最多上传100个文件，请分批拖入。';let completed=0;let skipped=0;
   for(const path of paths){if(!mounted.current)return;const started=await uploadOne(path,targetBucket,targetPrefix);if(!started){skipped++;continue;}const result=await followTransfer(started);if(result.status!=='completed'){if(result.status==='failed')throw result.error||'文件上传失败';break;}completed++;}
   if(mounted.current)setNotice(`已上传 ${completed} 个文件${skipped?`，跳过 ${skipped} 个`:''}`);
  }catch(e){if(mounted.current)setError(String(e));}
  finally{
   working.current=false;
   if(mounted.current){
    setBusy(false);
    const current=currentDirectory.current;
    if(current.bucket===targetBucket&&current.prefix===targetPrefix)refreshObjects();
   }
  }
 }
 async function selectUpload(){try{const files=await chooseFile({multiple:true,directory:false,title:'选择上传文件'});if(files)await uploadPaths(typeof files==='string'?[files]:files);}catch{if(mounted.current)setError('文件选择失败，请重试');}}
 useEffect(()=>{
  if(!active||!bucket)return;let disposed=false;let unlisten:(()=>void)|undefined;
  void getCurrentWebview().onDragDropEvent(event=>{
   if(disposed||!activeRef.current||!mounted.current||working.current||dropDestination.current!==JSON.stringify([bucket,prefix]))return;
   if(event.payload.type==='enter'||event.payload.type==='over')setDrag(true);
   else {setDrag(false);if(event.payload.type==='drop')void uploadPaths(event.payload.paths);}
  }).then(fn=>{if(disposed)fn();else unlisten=fn;}).catch(()=>{if(!disposed)setError('文件拖入监听失败，仍可使用“上传文件”选择文件');});
  return()=>{disposed=true;unlisten?.();setDrag(false);};
 },[active,bucket,prefix]);
 async function download(object:MinioObject){
  if(working.current)return;working.current=true;setBusy(true);setError('');setNotice('');
  try{const name=object.key.split('/').pop()||'download';const path=await chooseSave({title:'保存 MinIO 文件',defaultPath:name});if(!path||!mounted.current)return;
   const start=await invoke<MinioTransfer>('minio_download',{sessionId:session.id,bucket,key:object.key,path});const result=await followTransfer(start);if(mounted.current){if(result.status==='completed')setNotice('文件已下载');else if(result.status==='failed')setError(result.error||'文件下载失败');}
  }catch(e){if(mounted.current)setError(String(e));}finally{working.current=false;if(mounted.current)setBusy(false);}
 }
 function remove(object:MinioObject){
  if(working.current)return;const targetBucket=bucket;const targetPrefix=prefix;
  modal.confirm({title:'删除此对象？',content:<Space orientation="vertical"><Typography.Text>{targetBucket}</Typography.Text><Typography.Text style={{overflowWrap:'anywhere'}}>{object.key}</Typography.Text></Space>,okText:'删除对象',cancelText:'取消',okButtonProps:{danger:true},onOk:async()=>{
   if(working.current)return;working.current=true;setBusy(true);setError('');setNotice('');
   try{
    await invoke('minio_delete',{sessionId:session.id,bucket:targetBucket,key:object.key});
    if(mounted.current){
     setNotice('对象已删除');
     const current=currentDirectory.current;
     if(current.bucket===targetBucket&&current.prefix===targetPrefix)refreshObjects();
    }
   }
   catch(e){if(mounted.current)setError(String(e));}finally{working.current=false;if(mounted.current)setBusy(false);}
  }});
 }
 const interactive=!!page;const progress=transfer?.total?Math.min(100,Math.floor(transfer.bytes/transfer.total*100)):0;
 const path=minioBreadcrumbs(bucket,prefix);
 return <div className={`minio-panel ${bucket?'minio-objects':''} ${drag?'dragging':''}`} data-testid="minio-panel">{holder}
 <div className="minio-toolbar">
  <Space wrap><Tag color="green">已连接</Tag><Typography.Text type="secondary">{session.endpoint}</Typography.Text></Space>
  {bucket?<Space>
   <Button loading={loading&&!page} onClick={refreshObjects}>刷新对象</Button>
   <Button type="primary" disabled={busy} onClick={()=>void selectUpload()}>上传文件</Button>
  </Space>:<Button loading={bucketsLoading} onClick={()=>void loadBuckets()}>刷新存储桶</Button>}
 </div>
 {bucket&&<>
  <Breadcrumb aria-label="MinIO路径" className="minio-path" separator=">" items={path.map((part,index)=>({
   key:minioScopeKey(part.bucket,part.prefix),
   title:index===path.length-1
    ?<strong aria-current="page">{part.label}</strong>
    :<button type="button" onClick={()=>navigate(part.bucket,part.prefix)}>{part.label}</button>,
  }))}/>
  <Input.Search aria-label="对象前缀" placeholder="输入前缀后回车；可拖入文件到此窗口上传" value={prefixInput} onChange={e=>setPrefixInput(e.target.value)} onSearch={value=>navigate(bucket,value)} enterButton="打开前缀"/>
 </>}
 {listError&&<Alert type="error" title={listError}/>}
 {!bucket&&bucketError&&<Alert type="error" title={bucketError} closable onClose={()=>setBucketError('')}/>}
 {error&&<Alert type="error" title={error} closable onClose={()=>setError('')}/>} {notice&&<Typography.Text type="success">{notice}</Typography.Text>}
 {drag&&<div className="minio-drop-overlay">松开文件，上传到 {bucket} / {prefix}</div>}
 {transfer&&<div className="minio-transfer" data-testid="minio-transfer"><Space wrap><Tag color={transfer.status==='completed'?'green':transfer.status==='failed'?'red':transfer.status==='cancelled'?'default':'blue'}>{{running:'传输中',completed:'已完成',cancelled:'已取消',failed:'失败'}[transfer.status]}</Tag><Typography.Text ellipsis title={`${transfer.bucket}/${transfer.key}`}>{transfer.direction==='upload'?'上传':'下载'} {transfer.bucket}/{transfer.key}</Typography.Text><Typography.Text type="secondary">{formatObjectSize(transfer.bytes)} / {formatObjectSize(transfer.total)}</Typography.Text>{transfer.status==='running'&&<Button size="small" onClick={()=>void invoke('minio_cancel_transfer',{sessionId:session.id,transferId:transfer.id}).catch(e=>setError(String(e)))}>取消传输</Button>}</Space><Progress percent={transfer.status==='completed'?100:progress} size="small" status={transfer.status==='failed'?'exception':transfer.status==='completed'?'success':'normal'}/></div>}
 {bucket?<>
 <div
  ref={listScroll}
  className="minio-object-scroll"
  data-testid="minio-object-scroll"
  role="region"
  aria-label="MinIO 对象列表"
  tabIndex={0}
  onScroll={scrollObjects}
  onWheel={wheelObjects}
 >
 <Table<MinioObject> size="small" rowKey="key" loading={loading&&!page} dataSource={page?.objects??[]} pagination={false} scroll={{x:700}} locale={{emptyText:'此目录暂无对象'}} columns={[
 {title:'对象名称',dataIndex:'key',render:(_value:string,object:MinioObject)=>object.directory?<Button type="link" disabled={!interactive} onClick={()=>navigate(bucket,object.key)}>{object.key.slice(prefix.length)||object.key}</Button>:<Typography.Text style={{overflowWrap:'anywhere'}}>{object.key.startsWith(prefix)?object.key.slice(prefix.length):object.key}</Typography.Text>},
 {title:'类型',width:70,render:(_value:unknown,object:MinioObject)=><Tag color={object.directory?'blue':'default'}>{object.directory?'目录':'文件'}</Tag>},
 {title:'大小',width:110,render:(_value:unknown,object:MinioObject)=>object.directory?'—':formatObjectSize(object.size)},
 {title:'修改时间',dataIndex:'modified',width:210,render:(value:string|null)=>value?new Date(value).toLocaleString():'—'},
 {title:'操作',width:152,render:(_value:unknown,object:MinioObject)=>!object.directory&&<Space>
  <Button size="small" disabled={!interactive} onClick={()=>setPreview(object)}>预览</Button>
  <Dropdown trigger={['click']} disabled={!interactive||busy} menu={{
   items:[{key:'download',label:'下载'},{key:'delete',label:'删除',danger:true}],
   onClick:({key})=>{if(key==='download')void download(object);else remove(object);},
  }}>
   <Button size="small" aria-haspopup="menu">操作 <DownOutlined/></Button>
  </Dropdown>
 </Space>}
 ]}/>
 </div>
 <div className="minio-pagination">
  <Typography.Text type="secondary" aria-live="polite" data-testid="minio-loaded-count">
   {page?`已加载 ${page.objects.length} 项`:loading?'正在加载…':null}
  </Typography.Text>
  {page?.nextCursor&&<Button size="small" loading={loading} onClick={loadMore}>
   {listError?'重试加载':'加载更多'}
  </Button>}
 </div>
 </>:<Table<{name:string}>
  size="small"
  rowKey="name"
  loading={bucketsLoading}
  dataSource={buckets.map(name=>({name}))}
  pagination={false}
  locale={{emptyText:'此连接暂无可访问的存储桶'}}
  columns={[{title:'存储桶',dataIndex:'name',render:(name:string)=>
   <Button type="link" icon={<FolderOpenOutlined/>} onClick={()=>navigate(name,'')}>{name}</Button>,
  }]}
 />}
 {active&&preview&&<MinioPreviewDrawer
  key={preview.key}
  sessionId={session.id}
  bucket={bucket}
  objectKey={preview.key}
  onClose={()=>setPreview(null)}
  downloadDisabled={busy}
  onDownload={()=>void download(preview)}
 />}
 </div>;
}

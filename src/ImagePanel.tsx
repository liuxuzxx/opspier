import {useEffect, useMemo, useRef, useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import {Alert, Button, Checkbox, Form, Input, Modal, Select, Space, Table, Typography} from 'antd';
import {filterImages, readRegistryProxy, type ImageEngine, type ImageRuntime, type ImageTransfer, type LocalImage, type RegistryProxy} from './image-model';

const runtimeOptions = [
  {value:'docker', label:'Docker'},
  {value:'podman', label:'Podman'},
  {value:'containerd', label:'containerd'},
];

export default function ImagePanel({onBeforeClose}: {onBeforeClose: (check: (() => Promise<boolean>) | null) => void}) {
  const [runtime, setRuntime] = useState<ImageRuntime>('docker');
  const [namespace, setNamespace] = useState('default');
  const [draftNamespace, setDraftNamespace] = useState('default');
  const engine = useMemo<ImageEngine>(() => runtime==='containerd' ? {runtime, namespace} : {runtime}, [runtime, namespace]);
  const [images, setImages] = useState<LocalImage[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [listError, setListError] = useState('');
  const [reference, setReference] = useState('');
  const [pullProxy, setPullProxy] = useState(true);
  const [pushProxy, setPushProxy] = useState(true);
  const [pushSource, setPushSource] = useState<string | null>(null);
  const [registry, setRegistry] = useState(() => localStorage.getItem('opspier.image-registry.v1') ?? '');
  const [preview, setPreview] = useState({input:'', reference:'', error:''});
  const [proxy, setProxy] = useState<RegistryProxy>(() => readRegistryProxy(localStorage));
  const [proxyDraft, setProxyDraft] = useState<RegistryProxy | null>(null);
  const [proxyError, setProxyError] = useState('');
  const [modal, context] = Modal.useModal();
  const listGeneration = useRef(0);
  const operation = useRef(false);
  const rows = useMemo(() => filterImages(images, search), [images, search]);
  const previewInput = pushSource && registry.trim() ? JSON.stringify([pushSource,registry]) : '';
  const activePreview = preview.input === previewInput && !!preview.reference;

  async function refresh(target: ImageEngine) {
    const generation = ++listGeneration.current;
    setLoading(true);
    setListError('');
    try {
      const result = await invoke<LocalImage[]>('images_list', {engine:target});
      if (generation === listGeneration.current) setImages(result);
    } catch (ex) {
      if (generation === listGeneration.current) {
        setImages([]);
        setListError(String(ex));
      }
    } finally {
      if (generation === listGeneration.current) setLoading(false);
    }
  }

  useEffect(() => {
    setImages([]);
    void refresh(engine);
    return () => { listGeneration.current++; };
  }, [engine]);

  useEffect(() => {
    onBeforeClose(async () => !operation.current);
    return () => onBeforeClose(null);
  }, [onBeforeClose]);

  useEffect(() => {
    if (!previewInput || !pushSource) return;
    let current = true;
    void invoke<string>('images_target_reference', {source:pushSource,registry})
      .then(value => {if (current) setPreview({input:previewInput,reference:value,error:''});})
      .catch(ex => {if (current) setPreview({input:previewInput,reference:'',error:String(ex)});});
    return () => { current=false; };
  }, [previewInput,pushSource,registry]);

  async function transfer(kind: 'pull' | 'push') {
    if (operation.current || kind === 'push' && (!pushSource || !activePreview)) return;
    operation.current = true;
    setBusy(kind);
    setError('');
    setNotice('');
    try {
      const response = await invoke<ImageTransfer>(kind === 'pull' ? 'images_pull' : 'images_push',
        kind === 'pull' ? {engine,reference,useProxy:pullProxy,proxy} :
          {engine,source:pushSource,registry,useProxy:pushProxy,proxy});
      setNotice((kind === 'pull' ? '已拉取 ' : '已推送 ') + response.reference);
      if (kind === 'push') {
        localStorage.setItem('opspier.image-registry.v1',registry.trim());
        setPushSource(null);
      } else {
        setReference('');
      }
    } catch (ex) {
      setError(String(ex));
    } finally {
      await refresh(engine);
      operation.current = false;
      setBusy('');
    }
  }

  async function saveProxy(apply: boolean) {
    if (!proxyDraft || operation.current) return;
    operation.current = true;
    setBusy('proxy');
    setProxyError('');
    try {
      const validated = await invoke<RegistryProxy>('images_validate_proxy',{proxy:proxyDraft});
      if (apply) await invoke('images_apply_docker_proxy',{proxy:validated});
      localStorage.setItem('opspier.image-proxy.v1',JSON.stringify(validated));
      setProxy(validated);
      setProxyDraft(null);
      setNotice(apply ? 'Docker 守护进程代理已生效' : '镜像传输代理已保存');
      if (apply) await refresh(engine);
    } catch (ex) {
      setProxyError(String(ex));
    } finally {
      operation.current = false;
      setBusy('');
    }
  }

  function confirmDaemonProxy() {
    modal.confirm({
      title:'应用到 Docker 守护进程',
      content:'会更新本机 Docker 系统服务的代理配置并重启服务。运行中的容器可能受到影响。',
      okText:'应用并重启',
      cancelText:'取消',
      onOk:() => saveProxy(true),
    });
  }

  return <Space orientation="vertical" size="middle" style={{display:'flex'}} data-testid="image-workspace">
    {context}
    <Space wrap>
      <Select aria-label="镜像运行时" value={runtime} options={runtimeOptions}
        disabled={!!busy} style={{width:144}} onChange={setRuntime}/>
      {runtime === 'containerd' && <Space.Compact>
        <Input aria-label="containerd namespace" placeholder="namespace" value={draftNamespace} disabled={!!busy}
          onChange={e=>setDraftNamespace(e.target.value)} onPressEnter={()=>setNamespace(draftNamespace.trim())}/>
        <Button disabled={!!busy || !draftNamespace.trim()} onClick={()=>setNamespace(draftNamespace.trim())}>切换</Button>
      </Space.Compact>}
      <Button disabled={!!busy} loading={loading} onClick={()=>void refresh(engine)}>刷新</Button>
      <Button disabled={!!busy} onClick={()=>{setProxyError('');setProxyDraft(proxy);}}>代理设置</Button>
    </Space>
    <Form layout="inline" onFinish={()=>void transfer('pull')}>
      <Form.Item>
        <Input aria-label="拉取镜像名" placeholder="registry.example.com/team/image:tag" value={reference}
          style={{width:'min(44vw, 390px)'}} onChange={e=>setReference(e.target.value)} disabled={!!busy}/>
      </Form.Item>
      <Form.Item>
        <Checkbox checked={pullProxy} onChange={e=>setPullProxy(e.target.checked)} disabled={!!busy}>使用代理</Checkbox>
      </Form.Item>
      <Form.Item>
        <Button htmlType="submit" type="primary" disabled={!reference.trim() || !!busy} loading={busy==='pull'}>拉取镜像</Button>
      </Form.Item>
    </Form>
    {notice && <Alert type="success" showIcon title={notice}/>}
    {error && !pushSource && <Alert type="error" showIcon title={error}/>}
    {listError && <Alert type="error" showIcon title={listError}/>}
    <Input.Search aria-label="搜索本地镜像" placeholder="搜索镜像名、标签、ID 或摘要" allowClear
      value={search} onChange={e=>setSearch(e.target.value)} style={{maxWidth:390}}/>
    <Table<LocalImage> rowKey={(row,index) => [row.reference ?? row.id,row.digest,index].join(':')}
      dataSource={rows} loading={loading} pagination={{pageSize:20,showSizeChanger:false}} size="small"
      scroll={{x:780}} locale={{emptyText:search.trim()?'没有匹配的镜像':'暂无镜像'}}
      columns={[
        {title:'仓库',dataIndex:'repository',ellipsis:true},
        {title:'标签',dataIndex:'tag',width:145,ellipsis:true},
        {title:'镜像 ID',dataIndex:'id',width:155,render:(id:string)=><Typography.Text title={id} code>{id.replace(/^sha256:/,'').slice(0,12)}</Typography.Text>},
        {title:'大小',dataIndex:'size',width:100},
        {title:'操作',width:88,render:(_,row)=><Button size="small" disabled={!!busy || !row.reference}
          onClick={()=>{setError('');setPushProxy(true);setPushSource(row.reference);}}>推送</Button>},
      ]}/>
    <Modal title="打标签并推送" open={!!pushSource} okText="打标签并推送" cancelText="取消"
      onCancel={()=>{if (!busy) setPushSource(null);}} onOk={()=>void transfer('push')}
      confirmLoading={busy==='push'} okButtonProps={{disabled:!activePreview}} destroyOnHidden>
      <Space orientation="vertical" style={{display:'flex'}}>
        <Typography.Text code>{pushSource}</Typography.Text>
        <Input aria-label="目标仓库域名" placeholder="registry.example.com:5000" value={registry}
          onChange={e=>setRegistry(e.target.value)} disabled={!!busy}/>
        {activePreview && <Typography.Text>推送至 <Typography.Text code>{preview.reference}</Typography.Text></Typography.Text>}
        {previewInput && preview.input===previewInput && preview.error && <Alert type="warning" title={preview.error}/>}
        <Checkbox checked={pushProxy} onChange={e=>setPushProxy(e.target.checked)} disabled={!!busy}>使用代理</Checkbox>
        {error && <Alert type="error" title={error} showIcon/>}
      </Space>
    </Modal>
    <Modal title="镜像传输代理" open={!!proxyDraft} onCancel={()=>{if (!busy) setProxyDraft(null);}} destroyOnHidden
      footer={<Space>
        <Button disabled={!!busy} onClick={()=>setProxyDraft(null)}>取消</Button>
        {runtime==='docker' && <Button disabled={!!busy} onClick={confirmDaemonProxy}>应用到 Docker 守护进程</Button>}
        <Button type="primary" loading={busy==='proxy'} onClick={()=>void saveProxy(false)}>保存</Button>
      </Space>}>
      {proxyDraft && <Form layout="vertical">
        <Form.Item label="HTTP 代理">
          <Input aria-label="HTTP 代理" placeholder="http://proxy.example.com:3128" value={proxyDraft.httpProxy}
            onChange={e=>setProxyDraft({...proxyDraft,httpProxy:e.target.value})} disabled={!!busy}/>
        </Form.Item>
        <Form.Item label="HTTPS 代理">
          <Input aria-label="HTTPS 代理" placeholder="http://proxy.example.com:3128" value={proxyDraft.httpsProxy}
            onChange={e=>setProxyDraft({...proxyDraft,httpsProxy:e.target.value})} disabled={!!busy}/>
        </Form.Item>
        <Form.Item label="NO_PROXY">
          <Input aria-label="NO_PROXY" placeholder="localhost,.internal.example.com" value={proxyDraft.noProxy}
            onChange={e=>setProxyDraft({...proxyDraft,noProxy:e.target.value})} disabled={!!busy}/>
        </Form.Item>
        <Typography.Paragraph type="secondary">未设置代理参数时跟随运行时配置。需要独立切换网络路径时，OpsPier 使用本机的 Skopeo。</Typography.Paragraph>
        {proxyError && <Alert type="error" title={proxyError} showIcon/>}
      </Form>}
    </Modal>
  </Space>;
}

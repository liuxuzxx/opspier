import {useEffect, useRef, useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import {writeText} from '@tauri-apps/plugin-clipboard-manager';
import {Alert, App as AntApp, Button, Card, Collapse, Descriptions, Drawer, Empty, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Statistic, Table, Tabs, Tag, Typography} from 'antd';
import type {KafkaBrokerDetails, KafkaCluster, KafkaConsumerGroup, KafkaDetails, KafkaMutation, KafkaPage, KafkaPreview, KafkaTopic} from './kafka-model';
import {CopyOutlined, DownloadOutlined} from '@ant-design/icons';

type Target = {id: string; revision: number};
type MutationForm = {name: string; partitions: number; replication: number; configs?: string; confirmation?: string; configValue?: string};
type TopicConfigEntry = {key: string; value: string};
type TopicConfigOption = {key: string; label: string; options?: string[]};

const topicConfigOptions: TopicConfigOption[] = [
  {key: 'cleanup.policy', label: '清理策略', options: ['delete', 'compact', 'compact,delete']},
  {key: 'compression.type', label: '压缩类型', options: ['producer', 'uncompressed', 'gzip', 'snappy', 'lz4', 'zstd']},
  {key: 'message.timestamp.type', label: '时间戳类型', options: ['CreateTime', 'LogAppendTime']},
  {key: 'unclean.leader.election.enable', label: '允许非 ISR Leader 选举', options: ['true', 'false']},
  {key: 'retention.ms', label: '消息保留时间（毫秒）'},
  {key: 'retention.bytes', label: '消息保留大小（字节）'},
  {key: 'segment.ms', label: '日志段滚动时间（毫秒）'},
  {key: 'segment.bytes', label: '日志段大小（字节）'},
  {key: 'delete.retention.ms', label: '删除标记保留时间（毫秒）'},
  {key: 'min.insync.replicas', label: '最小同步副本数'},
  {key: 'max.message.bytes', label: '最大消息大小（字节）'},
];
type Config = KafkaDetails['configs'][number];
type Broker = KafkaCluster['brokers'][number];
type Operation = {kind: 'create'} | {kind: 'expand' | 'delete'; topic: KafkaTopic}
  | {kind: 'configure' | 'reset'; topic: KafkaTopic; config: Config};

type BrokerConfig = KafkaBrokerDetails['configs'][number];

function brokerConfigGroup(name: string) {
  const value = name.toLowerCase();
  if (value.includes('listener') || value.includes('advertised') || value.includes('network')) return '监听与网络';
  if (value.includes('replica') || value.includes('isr') || value.includes('election') || value.includes('offsets')) return '副本与一致性';
  if (value.includes('log.') || value.includes('segment') || value.includes('retention') || value.includes('checkpoint')) return '日志与存储';
  if (value.includes('thread') || value.includes('queue') || value.includes('socket') || value.includes('fetch') || value.includes('request')) return '性能与线程';
  if (value.includes('ssl') || value.includes('sasl') || value.includes('security') || value.includes('authoriz')) return '安全';
  return '通用配置';
}

function BrokerConfigPanel({configs}: {configs: BrokerConfig[]}) {
  const groups = new Map<string, BrokerConfig[]>();
  for (const config of configs) (groups.get(brokerConfigGroup(config.name)) ?? (groups.set(brokerConfigGroup(config.name), []), groups.get(brokerConfigGroup(config.name))!)).push(config);
  return <Collapse size="small" items={[...groups.entries()].map(([title, items]) => ({
    key: title,
    label: <Space><span>{title}</span><Tag>{items.length}</Tag></Space>,
    children: <Space orientation="vertical" size={6} style={{width: '100%'}}>
      {items.map(config => <Card key={config.name} size="small" styles={{body: {padding: '8px 10px'}}}>
        <Space orientation="vertical" size={4} style={{width: '100%'}}>
          <Space wrap size={6}>
            <Typography.Text code copyable={{text: config.name}}>{config.name}</Typography.Text>
            <Tag>{config.source}</Tag>
            {config.readOnly && <Tag color="default">只读</Tag>}
          </Space>
          <Typography.Text copyable={config.value === null ? false : {text: config.value}} style={{wordBreak: 'break-all'}}>
            {config.sensitive ? '敏感值已隐藏' : config.value ?? '—'}
          </Typography.Text>
        </Space>
      </Card>)}
    </Space>,
  }))} />;
}

function dataPreview(value: KafkaPreview | null) {
  if (!value) return <Typography.Text type="secondary">null</Typography.Text>;
  return <>
    <Typography.Text type="secondary">
      {value.totalBytes} B{value.encoding === 'base64' ? ' · Base64' : ''}{value.truncated ? ' · 部分预览' : ''}
    </Typography.Text>
    <pre style={{whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0}}>{value.text}</pre>
  </>;
}

type KafkaRecord = KafkaPage['records'][number];

async function copyKafkaText(value: string) {
  if (!value) throw new Error('没有可复制的内容');
  await writeText(value);
}

function downloadKafkaText(value: string, name: string) {
  const url = URL.createObjectURL(new Blob([value], {type: 'application/json;charset=utf-8'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function messageContent(record: KafkaRecord) {
  return JSON.stringify({
    offset: record.offset,
    timestampMs: record.timestampMs,
    key: record.key?.text ?? null,
    value: record.value?.text ?? null,
    headers: record.headers.map(([name, value]) => ({name, value: value?.text ?? null})),
    omittedHeaders: record.omittedHeaders,
  }, null, 2);
}

function MessagePayload({label, value, onCopy}: {label: string; value: KafkaPreview | null; onCopy: (text: string, label: string) => void}) {
  const text = value?.text ?? '';
  return <Card size="small" title={<Space>{label}<Button size="small" type="text" icon={<CopyOutlined/>} disabled={!text}
    aria-label={`复制${label}`} onClick={() => onCopy(text, label)}/></Space>}>
    {dataPreview(value)}
  </Card>;
}

type ProduceForm = {key?: string; value: string};

function ProduceDialog({target, topic, partition, initial, close, sent}: {
  target: Target; topic: string; partition: number; initial?: KafkaRecord; close: () => void; sent: () => void;
}) {
  const [form] = Form.useForm<ProduceForm>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit() {
    setBusy(true);
    setError('');
    try {
      const value = await form.validateFields();
      await invoke('kafka_produce', {...target, request: {topic, partition, key: value.key?.trim() || null, value: value.value}});
      sent();
      close();
    } catch (reason) {
      if (!(reason && typeof reason === 'object' && 'errorFields' in reason)) setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  return <Modal open title={initial ? '重发 Kafka 消息' : '发送 Kafka 消息'} onCancel={close} onOk={() => void submit()}
    okText={initial ? '重发' : '发送'} cancelText="取消" confirmLoading={busy} closable={!busy} keyboard={!busy} maskClosable={!busy}>
    {error && <Alert title={error} type="error" showIcon/>}
    <Form form={form} layout="vertical" disabled={busy} initialValues={{key: initial?.key?.text ?? '', value: initial?.value?.text ?? ''}}>
      <Form.Item label="Topic"><Typography.Text code>{topic}</Typography.Text></Form.Item>
      <Form.Item label="分区"><Typography.Text>{partition}</Typography.Text></Form.Item>
      <Form.Item name="key" label="Key" rules={[{max: 8 * 1024 * 1024, message: 'Key 最大 8 MiB'}]}><Input.TextArea rows={2}/></Form.Item>
      <Form.Item name="value" label="Value" rules={[{required: true, message: 'Value 不能为空'}, {max: 8 * 1024 * 1024, message: 'Value 最大 8 MiB'}]}><Input.TextArea rows={8}/></Form.Item>
    </Form>
  </Modal>;
}

function MessageBrowser({target, topic, partitions, editable}: {target: Target; topic: string; partitions: KafkaDetails['partitions']; editable: boolean}) {
  const {message} = AntApp.useApp();
  const [partition, setPartition] = useState(partitions[0]?.id);
  const [offset, setOffset] = useState('');
  const [keyFilter, setKeyFilter] = useState('');
  const [valueFilter, setValueFilter] = useState('');
  const [limit, setLimit] = useState(20);
  const [page, setPage] = useState<KafkaPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [produce, setProduce] = useState<KafkaRecord | null | undefined>(undefined);
  const running = useRef(false);

  async function read(start: string) {
    if (running.current || partition === undefined) return;
    if (start && !/^\d+$/.test(start)) {
      setError('Offset 必须为非负整数');
      return;
    }
    running.current = true;
    setBusy(true);
    setError('');
    setPage(null);
    try {
      setPage(await invoke<KafkaPage>('kafka_messages', {
        ...target, request: {topic, partition, offset: start || null, limit, keyContains: keyFilter || null, valueContains: valueFilter || null, timestampFrom: null, timestampTo: null},
      }));
    } catch (error) {
      setError(String(error));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  async function copy(value: string, label: string) {
    try {
      await copyKafkaText(value);
      void message.success(`${label}已复制`);
    } catch (error) {
      void message.error(String(error));
    }
  }

  function downloadMessage(record: KafkaRecord) {
    try {
      downloadKafkaText(messageContent(record), `${topic}-${partition}-${record.offset}.json`);
      void message.success('整条消息下载已开始');
    } catch (error) {
      void message.error(String(error));
    }
  }

  useEffect(() => {
    setOffset('');
    setPage(null);
    setError('');
    if (partition !== undefined) void read('');
  }, [topic, partition]);

  return <Space orientation="vertical" style={{width: '100%'}}>
    <Space wrap>
      <Select aria-label="消息分区" style={{width: 105}} placeholder="分区" value={partition} disabled={busy}
        options={partitions.map(p => ({value: p.id, label: `分区 ${p.id}`}))}
        onChange={id => {setPartition(id); setPage(null); setError('');}}/>
      <Input aria-label="起始 Offset" placeholder="起始 Offset（可选）" value={offset} disabled={busy}
        onChange={event => setOffset(event.target.value.trim())} onPressEnter={() => void read(offset)}/>
      <Input aria-label="Key 过滤" placeholder="Key 包含文本" value={keyFilter} disabled={busy}
        onChange={event => setKeyFilter(event.target.value)} onPressEnter={() => void read(offset)}/>
      <Input aria-label="Value 过滤" placeholder="Value 包含文本" value={valueFilter} disabled={busy}
        onChange={event => setValueFilter(event.target.value)} onPressEnter={() => void read(offset)}/>
      <InputNumber aria-label="读取条数" min={1} max={100} precision={0} value={limit} disabled={busy}
        onChange={value => setLimit(value ?? 20)}/>
      <Button type="primary" loading={busy} disabled={partition === undefined} onClick={() => void read(offset)}>读取消息</Button>
      {editable && <Button onClick={() => setProduce(null)}>发送消息</Button>}
      {page?.nextOffset && <Button disabled={busy} onClick={() => {
        const next = page.nextOffset!;
        setOffset(next);
        void read(next);
      }}>下一页</Button>}
    </Space>
    {error && <Alert type="error" title={error}/>}
    {page && <>
      <Typography.Text type="secondary">可读 Offset 范围 [{page.low}, {page.high})，本次从 {page.start} 开始。</Typography.Text>
      {page.timedOut && <Alert type="warning" title="读取窗口已结束，已显示收到的消息。可从下一 Offset 继续。"/>}
      <Table size="small" rowKey="offset" dataSource={page.records} pagination={{pageSize: 10}}
        expandable={{expandedRowRender: record => <Space orientation="vertical" size="small" style={{width: '100%'}}>
          <Space wrap>
            <Button size="small" icon={<CopyOutlined/>} onClick={() => void copy(messageContent(record), '整条消息')}>复制整条消息</Button>
            <Button size="small" icon={<DownloadOutlined/>} onClick={() => downloadMessage(record)}>下载整条消息</Button>
            {editable && <Button size="small" onClick={() => setProduce(record)}>重发消息</Button>}
          </Space>
          <MessagePayload label="Key" value={record.key} onCopy={copy}/>
          <MessagePayload label="Value" value={record.value} onCopy={copy}/>
          {record.headers.length > 0 && <Card size="small" title="Headers">
            <Descriptions size="small" column={1} items={record.headers.map(([name, value], index) => ({key: `header-${index}`, label: name, children: <Space align="start"><span style={{flex: 1, minWidth: 0}}>{dataPreview(value)}</span><Button size="small" type="text" icon={<CopyOutlined/>} disabled={!value?.text} aria-label={`复制 Header ${name}`} onClick={() => void copy(value?.text ?? '', `Header ${name}`)}/></Space>}))}/>
            {record.omittedHeaders > 0 && <Typography.Text type="secondary">另有 {record.omittedHeaders} 项 Header 未显示</Typography.Text>}
          </Card>}
        </Space>}}
        columns={[
          {title: 'Offset', dataIndex: 'offset', width: 130},
          {title: '时间', dataIndex: 'timestampMs', width: 190, render: (value: number | null) => value === null ? '—' : new Date(value).toLocaleString()},
          {title: 'Key', dataIndex: ['key', 'text'], ellipsis: true},
          {title: 'Value', dataIndex: ['value', 'text'], ellipsis: true},
        ]}/>
    </>}
    {produce !== undefined && <ProduceDialog target={target} topic={topic} partition={partition ?? 0} initial={produce ?? undefined}
      close={() => setProduce(undefined)} sent={() => void message.success('Kafka 消息已发送')}/>}
  </Space>;
}

type AclRow = {resourceType: string; name: string | null; patternType: string; principal: string | null; host: string | null; operation: string; permissionType: string};

type ScramRow = {user: string; mechanisms: string[]; iterations: number[]};
type ScramForm = {user: string; mechanism: string; password?: string; iterations: number};

function ScramPanel({target, editable}: {target: Target; editable: boolean}) {
  const {message} = AntApp.useApp();
  const [rows, setRows] = useState<ScramRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [form] = Form.useForm<ScramForm>();
  async function refresh() {
    setLoading(true); setError('');
    try { setRows(await invoke<ScramRow[]>('kafka_scram_users', target)); }
    catch (reason) { setError(String(reason)); setRows([]); }
    finally { setLoading(false); }
  }
  async function save() {
    try {
      const value = await form.validateFields();
      await invoke('kafka_scram_user', {...target, request: {...value, delete: false}});
      setOpen(false); void message.success('SCRAM 用户已保存'); await refresh();
    } catch (reason) {
      if (!(reason && typeof reason === 'object' && 'errorFields' in reason)) void message.error(String(reason));
    }
  }
  async function remove(row: ScramRow) {
    try {
      await invoke('kafka_scram_user', {...target, request: {user: row.user, mechanism: row.mechanisms[0], delete: true}});
      void message.success('SCRAM 凭据已删除'); await refresh();
    } catch (reason) { void message.error(String(reason)); }
  }
  useEffect(() => { void refresh(); }, [target.id, target.revision]);
  return <Space orientation="vertical" style={{width: '100%'}}>
    <Space wrap><Button loading={loading} onClick={() => void refresh()}>刷新 SCRAM 用户</Button>{editable && <Button type="primary" onClick={() => {form.resetFields(); setOpen(true);}}>新增或更新用户</Button>}</Space>
    {error && <Alert title={error} type="warning" showIcon/>}
    <Table size="small" rowKey="user" loading={loading} dataSource={rows} pagination={{pageSize: 20}} locale={{emptyText: '没有可见的 SCRAM 用户'}} columns={[
      {title: '用户名', dataIndex: 'user'}, {title: '机制', dataIndex: 'mechanisms', render: (value: string[]) => value.join(', ')},
      {title: 'Iterations', dataIndex: 'iterations', render: (value: number[]) => value.join(', ')},
      {title: '操作', render: (_, row: ScramRow) => editable ? <Popconfirm title="删除 SCRAM 凭据？" okText="删除" cancelText="取消" okButtonProps={{danger: true}} onConfirm={() => void remove(row)}><Button danger size="small">删除</Button></Popconfirm> : '—'},
    ]}/>
    <Modal open={open} title="新增或更新 SCRAM 用户" onCancel={() => setOpen(false)} onOk={() => void save()} okText="保存" cancelText="取消">
      <Form form={form} layout="vertical" initialValues={{mechanism: 'SCRAM-SHA-256', iterations: 4096}}>
        <Form.Item name="user" label="用户名" rules={[{required: true, max: 256}]}><Input/></Form.Item>
        <Form.Item name="mechanism" label="机制"><Select options={['SCRAM-SHA-256', 'SCRAM-SHA-512'].map(value => ({value, label: value}))}/></Form.Item>
        <Form.Item name="password" label="密码" rules={[{required: true, max: 4096}]}><Input.Password autoComplete="new-password"/></Form.Item>
        <Form.Item name="iterations" label="Iterations" rules={[{required: true, type: 'integer', min: 4096, max: 1000000}]}><InputNumber min={4096} max={1000000} precision={0}/></Form.Item>
      </Form>
    </Modal>
  </Space>;
}

function AclPanel({target}: {target: Target}) {
  const [rows, setRows] = useState<AclRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  async function refresh() {
    setLoading(true);
    setError('');
    try { setRows(await invoke<AclRow[]>('kafka_acls', target)); }
    catch (reason) { setError(String(reason)); setRows([]); }
    finally { setLoading(false); }
  }
  useEffect(() => { void refresh(); }, [target.id, target.revision]);
  return <Space orientation="vertical" style={{width: '100%'}}>
    <Space wrap><Button loading={loading} onClick={() => void refresh()}>刷新 ACL</Button><Typography.Text type="secondary">ACL 查询需要 Kafka 集群开启授权管理</Typography.Text></Space>
    {error && <Alert title={error} type="warning" showIcon/>}
    <Table size="small" rowKey={(_, index) => String(index)} loading={loading} dataSource={rows} pagination={{pageSize: 20, showSizeChanger: true}}
      locale={{emptyText: '没有可见的 ACL'}} columns={[
        {title: '资源类型', dataIndex: 'resourceType'}, {title: '资源名称', dataIndex: 'name', render: (value: string | null) => value ?? '*'},
        {title: '匹配方式', dataIndex: 'patternType'}, {title: '主体', dataIndex: 'principal', render: (value: string | null) => value ?? '*'},
        {title: '来源主机', dataIndex: 'host', render: (value: string | null) => value ?? '*'}, {title: '操作', dataIndex: 'operation'}, {title: '权限', dataIndex: 'permissionType'},
      ]}/>
  </Space>;
}

function ConnectPanel({target, editable}: {target: Target; editable: boolean}) {
  const {message} = AntApp.useApp();
  const [connectors, setConnectors] = useState<string[]>([]);
  const [selected, setSelected] = useState('');
  const [detail, setDetail] = useState<unknown>(null);
  const [config, setConfig] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function refresh() {
    setLoading(true);
    setError('');
    try {
      const values = await invoke<string[]>('kafka_connectors', target);
      setConnectors(values);
      if (selected && values.includes(selected)) return;
      setSelected(values[0] ?? '');
    } catch (reason) {
      setError(String(reason));
      setConnectors([]);
      setSelected('');
      setDetail(null);
    } finally {
      setLoading(false);
    }
  }

  async function load(name: string) {
    if (!name) { setDetail(null); setConfig(''); return; }
    setLoading(true);
    setError('');
    try {
      const [value, settings] = await Promise.all([
        invoke<unknown>('kafka_connector_detail', {...target, name}),
        invoke<Record<string, string>>('kafka_connector_config', {...target, name}),
      ]);
      setDetail(value);
      setConfig(JSON.stringify(settings, null, 2));
    } catch (reason) {
      setError(String(reason));
      setDetail(null);
      setConfig('');
    } finally {
      setLoading(false);
    }
  }

  async function save() {
    try {
      const value = JSON.parse(config) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('配置必须是 JSON 对象');
      await invoke('kafka_connector_put_config', {...target, request: {name: selected, config: value}});
      void message.success('Connector 配置已保存');
      await load(selected);
    } catch (reason) {
      void message.error(String(reason));
    }
  }

  async function restart(task?: number) {
    try {
      if (task === undefined) await invoke('kafka_connector_restart', {...target, name: selected});
      else await invoke('kafka_connector_restart_task', {...target, request: {name: selected, task}});
      void message.success(task === undefined ? 'Connector 已重启' : `Task ${task} 已重启`);
      await load(selected);
    } catch (reason) {
      void message.error(String(reason));
    }
  }

  useEffect(() => { void refresh(); }, [target.id, target.revision]);
  useEffect(() => { if (selected) void load(selected); }, [selected]);

  return <Space orientation="vertical" style={{width: '100%'}}>
    <Space wrap>
      <Button loading={loading} onClick={() => void refresh()}>刷新 Connect</Button>
      <Select aria-label="Connector" style={{minWidth: 300}} placeholder="选择 Connector" value={selected || undefined}
        options={connectors.map(value => ({value, label: value}))} onChange={value => setSelected(value)} loading={loading}/>
      {editable && selected && <Button onClick={() => void restart()}>重启 Connector</Button>}
    </Space>
    {error && <Alert title={`${error}。请先在 Kafka 连接中配置 Kafka Connect 地址。`} type="warning" showIcon/>}
    {detail !== null && <Card size="small" title="Connector 状态"><pre style={{margin: 0, maxHeight: 260, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere'}}>{JSON.stringify(detail, null, 2)}</pre></Card>}
    {selected && <Card size="small" title={<Space><span>Connector 配置</span>{editable && <Button size="small" type="primary" onClick={() => void save()}>保存配置</Button>}</Space>}>
      <Input.TextArea value={config} onChange={event => setConfig(event.target.value)} disabled={!editable || loading} autoSize={{minRows: 8, maxRows: 24}}/>
      <Typography.Text type="secondary">配置保存后可重新读取状态。Task 重启请在 Connector 状态中确认 task 编号后使用 Kafka Connect API。</Typography.Text>
    </Card>}
  </Space>;
}

type SchemaForm = {subject: string; schemaType: string; schema: string};

type SchemaValue = {schema?: string; schemaType?: string; id?: number; version?: number; [key: string]: unknown};

function SchemaRegistryPanel({target, editable}: {target: Target; editable: boolean}) {
  const {message} = AntApp.useApp();
  const [subjects, setSubjects] = useState<string[]>([]);
  const [subject, setSubject] = useState('');
  const [versions, setVersions] = useState<number[]>([]);
  const [version, setVersion] = useState('latest');
  const [schema, setSchema] = useState<SchemaValue | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [registerOpen, setRegisterOpen] = useState(false);
  const [form] = Form.useForm<SchemaForm>();

  async function refresh() {
    setLoading(true);
    setError('');
    try {
      const value = await invoke<string[]>('kafka_schema_subjects', target);
      setSubjects(value);
      if (subject && value.includes(subject)) return;
      setSubject(value[0] ?? '');
    } catch (reason) {
      setError(String(reason));
      setSubjects([]);
      setSubject('');
      setSchema(null);
    } finally {
      setLoading(false);
    }
  }

  async function load(subjectName: string) {
    if (!subjectName) { setVersions([]); setSchema(null); return; }
    try {
      const values = await invoke<number[]>('kafka_schema_versions', {...target, subject: subjectName});
      setVersions(values);
      const latest = values.at(-1);
      setVersion(latest === undefined ? 'latest' : String(latest));
      setSchema(await invoke<SchemaValue>('kafka_schema_get', {...target, subject: subjectName, version: 'latest'}));
    } catch (reason) {
      setError(String(reason));
      setVersions([]);
      setSchema(null);
    }
  }

  async function loadVersion(value: string) {
    setVersion(value);
    if (!subject) return;
    try {
      setSchema(await invoke<SchemaValue>('kafka_schema_get', {...target, subject, version: value}));
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function register() {
    try {
      const value = await form.validateFields();
      await invoke('kafka_schema_register', {...target, request: {subject: value.subject.trim(), schema: value.schema, schemaType: value.schemaType || null}});
      setRegisterOpen(false);
      void message.success('Schema 已注册');
      setSubject(value.subject.trim());
      await refresh();
      await load(value.subject.trim());
    } catch (reason) {
      if (!(reason && typeof reason === 'object' && 'errorFields' in reason)) void message.error(String(reason));
    }
  }

  async function remove() {
    if (!subject) return;
    try {
      await invoke('kafka_schema_delete', {...target, subject});
      void message.success('Schema subject 已删除');
      setSubject('');
      setSchema(null);
      await refresh();
    } catch (reason) {
      void message.error(String(reason));
    }
  }

  useEffect(() => { void refresh(); }, [target.id, target.revision]);
  useEffect(() => { if (subject) void load(subject); }, [subject]);

  return <Space orientation="vertical" style={{width: '100%'}}>
    <Space wrap>
      <Button loading={loading} onClick={() => void refresh()}>刷新 Schema</Button>
      {editable && <Button type="primary" onClick={() => {form.resetFields(); setRegisterOpen(true);}}>注册 Schema</Button>}
      <Select aria-label="Schema subject" style={{minWidth: 280}} placeholder="选择 subject" value={subject || undefined}
        options={subjects.map(value => ({value, label: value}))} onChange={value => setSubject(value)} loading={loading}/>
      <Select aria-label="Schema version" style={{width: 130}} value={version} disabled={!subject || versions.length === 0}
        options={versions.map(value => ({value: String(value), label: `版本 ${value}`}))} onChange={value => void loadVersion(value)}/>
      {editable && subject && <Popconfirm title="删除 Schema subject？" description={`将删除 ${subject} 的全部版本。`} okText="删除" cancelText="取消" okButtonProps={{danger: true}} onConfirm={() => void remove()}>
        <Button danger>删除 subject</Button>
      </Popconfirm>}
    </Space>
    {error && <Alert title={`${error}。请先在 Kafka 连接中配置 Schema Registry 地址。`} type="warning" showIcon/>}
    {schema && <Card size="small" title={<Space><span>{subject}</span><Tag>{schema.schemaType ?? 'AVRO'}</Tag><Tag>版本 {version}</Tag></Space>}>
      <pre style={{margin: 0, maxHeight: 520, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere'}}>{JSON.stringify(schema, null, 2)}</pre>
    </Card>}
    <Modal open={registerOpen} title="注册 Schema" onCancel={() => setRegisterOpen(false)} onOk={() => void register()} okText="注册" cancelText="取消">
      <Form form={form} layout="vertical" initialValues={{schemaType: 'AVRO'}}>
        <Form.Item name="subject" label="Subject" rules={[{required: true, max: 512}]}><Input/></Form.Item>
        <Form.Item name="schemaType" label="类型"><Select options={['AVRO', 'JSON', 'PROTOBUF'].map(value => ({value, label: value}))}/></Form.Item>
        <Form.Item name="schema" label="Schema JSON" rules={[{required: true, max: 1024 * 1024}]}><Input.TextArea rows={12} placeholder='{"type":"record","name":"Example","fields":[]}'/></Form.Item>
      </Form>
    </Modal>
  </Space>;
}

function ConsumerGroups({target, editable}: {target: Target; editable: boolean}) {
  const {message} = AntApp.useApp();
  const [groups, setGroups] = useState<KafkaConsumerGroup[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function refresh() {
    setLoading(true);
    setError('');
    try {
      setGroups(await invoke<KafkaConsumerGroup[]>('kafka_groups', target));
    } catch (reason) {
      setError(String(reason));
    } finally {
      setLoading(false);
    }
  }

  async function remove(group: string) {
    try {
      await invoke('kafka_delete_group', {...target, group});
      void message.success(`消费者组 ${group} 已删除`);
      await refresh();
    } catch (reason) {
      void message.error(String(reason));
    }
  }

  useEffect(() => {
    void refresh();
  }, [target.id, target.revision]);

  return <Space orientation="vertical" style={{width: '100%'}}>
    <Space wrap>
      <Button loading={loading} onClick={() => void refresh()}>刷新消费者组</Button>
      <Typography.Text type="secondary">显示集群当前可见的消费者组和成员状态</Typography.Text>
    </Space>
    {error && <Alert title={error} type="error" showIcon/>}
    <Table size="small" rowKey="name" loading={loading} dataSource={groups} pagination={{pageSize: 20, showSizeChanger: true}}
      locale={{emptyText: '当前没有消费者组'}} columns={[
        {title: '消费者组', dataIndex: 'name', ellipsis: true},
        {title: '状态', dataIndex: 'state', render: (value: string) => <Tag color={value === 'Stable' ? 'green' : value === 'Empty' ? undefined : 'orange'}>{value || '—'}</Tag>},
        {title: '协议类型', dataIndex: 'protocolType', render: (value: string) => value || '—'},
        {title: '协议', dataIndex: 'protocol', render: (value: string) => value || '—'},
        {title: '成员数', dataIndex: 'members'},
        {title: '操作', render: (_, group: KafkaConsumerGroup) => editable ? <Popconfirm
          title="删除消费者组？" description={`将删除 ${group.name}，并清除其已提交的 Offset。`}
          okText="删除" cancelText="取消" okButtonProps={{danger: true}}
          onConfirm={() => void remove(group.name)}>
          <Button size="small" danger>删除</Button>
        </Popconfirm> : '—'},
      ]}/>
  </Space>;
}

function TopicMutationDialog({operation, target, brokerCount, close, saved}: {
  operation: Operation;
  target: Target;
  brokerCount: number;
  close: () => void;
  saved: (topic: string, deleted: boolean) => void;
}) {
  const [form] = Form.useForm<MutationForm>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [configEntries, setConfigEntries] = useState<TopicConfigEntry[]>([]);
  const [configKey, setConfigKey] = useState('');
  const [configValue, setConfigValue] = useState('');
  const running = useRef(false);
  const existing = operation.kind === 'create' ? null : operation.topic;
  const title = operation.kind === 'create' ? '新建 Topic'
    : operation.kind === 'expand' ? '增加分区'
    : operation.kind === 'configure' ? '保存配置'
    : operation.kind === 'reset' ? '移除覆盖值' : '删除 Topic';

  const selectedConfig = topicConfigOptions.find(option => option.key === configKey);

  function addConfigEntry() {
    const value = configValue.trim();
    if (!configKey || !value) return;
    setConfigEntries(entries => [...entries.filter(entry => entry.key !== configKey), {key: configKey, value}]);
    setConfigKey('');
    setConfigValue('');
  }

  async function apply() {
    if (running.current) return;
    running.current = true;
    setError('');
    setBusy(true);
    try {
      const value = await form.validateFields();
      const topic = existing?.name ?? value.name.trim();
      let mutation: KafkaMutation;
      if (operation.kind === 'create') {
        const supplied: unknown = value.configs?.trim() ? JSON.parse(value.configs) : {};
        if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)
          || Object.values(supplied).some(item => typeof item !== 'string')) {
          throw '配置须为 JSON 对象，每个值须为字符串。';
        }
        const configs = {...supplied as Record<string, string>};
        for (const entry of configEntries) configs[entry.key] = entry.value;
        mutation = {action: 'create', partitions: value.partitions, replication: value.replication, configs};
      } else if (operation.kind === 'expand') {
        mutation = {action: 'expand', partitions: value.partitions};
      } else if ('config' in operation) {
        mutation = {
          action: 'configure', key: operation.config.name,
          value: operation.kind === 'reset' ? null : value.configValue ?? '',
        };
      } else {
        mutation = {action: 'delete', confirmation: value.confirmation ?? ''};
      }
      await invoke('kafka_mutate_topic', {...target, topic, mutation});
      saved(topic, operation.kind === 'delete');
    } catch (error) {
      if (!(error && typeof error === 'object' && 'errorFields' in error)) setError(String(error));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return <Modal open title={title} onCancel={close} onOk={() => void apply()} okText={title} cancelText="取消"
    confirmLoading={busy} closable={!busy} keyboard={!busy} maskClosable={!busy}
    okButtonProps={{danger: operation.kind === 'delete'}} cancelButtonProps={{disabled: busy}}>
    <Space orientation="vertical" style={{width: '100%'}}>
      {error && <Alert type="error" title={error}/>}
      {existing && <Typography.Text code>{existing.name}</Typography.Text>}
      {operation.kind === 'expand' && <Alert type="warning" title="增加分区会影响按 Key 选择的分区。填写变更后的总分区数。"/>}
      {'config' in operation && <Typography.Text>{operation.config.name}</Typography.Text>}
      {operation.kind === 'reset' && <Alert type="warning" title="该参数将重新使用集群默认值。"/>}
      {operation.kind === 'delete' && <Alert type="warning" title="删除会清除 Topic 数据。请输入完整的 Topic 名称确认。"/>}
    </Space>
    <Form form={form} layout="vertical" disabled={busy} initialValues={{
      partitions: existing ? existing.partitions + 1 : 1, replication: Math.min(3, Math.max(1, brokerCount)),
      configValue: 'config' in operation ? operation.config.value ?? '' : '',
    }}>
      {operation.kind === 'create' && <Form.Item name="name" label="Topic 名称"
        rules={[{required: true, pattern: /^[a-zA-Z0-9._-]{1,249}$/, message: '输入 1–249 个字母、数字、点、下划线或连字符'}]}><Input autoFocus/></Form.Item>}
      {(operation.kind === 'create' || operation.kind === 'expand') && <Form.Item name="partitions" label="总分区数"
        rules={[{required: true, type: 'integer', min: existing ? existing.partitions + 1 : 1, max: 10000}]}>
        <InputNumber min={existing ? existing.partitions + 1 : 1} max={10000} precision={0}/>
      </Form.Item>}
      {operation.kind === 'create' && <>
        <Form.Item name="replication" label="副本因子"
          rules={[{required: true, type: 'integer', min: 1, max: 100}]}><InputNumber min={1} max={100} precision={0}/></Form.Item>
        <Form.Item label="常用 Topic 配置（可选）">
          <Space.Compact block>
            <Select showSearch optionFilterProp="label" style={{width: '34%'}} placeholder="选择配置项" value={configKey || undefined}
              options={topicConfigOptions.map(option => ({value: option.key, label: `${option.label} · ${option.key}`}))}
              onChange={key => {setConfigKey(key); setConfigValue('');}}/>
            {selectedConfig?.options ? <Select style={{width: '26%'}} placeholder="选择值" value={configValue || undefined}
              options={selectedConfig.options.map(option => ({value: option, label: option}))} onChange={setConfigValue}/> :
              <Input style={{width: '26%'}} placeholder="输入值" value={configValue} onChange={event => setConfigValue(event.target.value)}/>}
            <Button onClick={addConfigEntry} disabled={!configKey || !configValue.trim()}>添加</Button>
          </Space.Compact>
          {configEntries.length > 0 && <Table size="small" rowKey="key" pagination={false} style={{marginTop: 8}} dataSource={configEntries}
            columns={[{title: '配置项', dataIndex: 'key'}, {title: '值', dataIndex: 'value'}, {title: '操作', render: (_, entry: TopicConfigEntry) => <Button size="small" type="link" danger onClick={() => setConfigEntries(entries => entries.filter(item => item.key !== entry.key))}>移除</Button>}]}/>}
        </Form.Item>
        <Form.Item name="configs" label="高级 JSON 配置（可选）" rules={[{validator: (_, raw) => {
          if (!raw?.trim()) return Promise.resolve();
          try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.values(parsed).every(item => typeof item === 'string')
              ? Promise.resolve() : Promise.reject(new Error('配置须为 JSON 对象，每个值须为字符串'));
          } catch { return Promise.reject(new Error('JSON 格式无效')); }
        }}]}>
          <Input.TextArea rows={3} placeholder={'{"retention.ms":"604800000"}'}/>
        </Form.Item>
      </>}
      {operation.kind === 'configure' && <Form.Item name="configValue" label="参数值" rules={[{max: 8192}]}>
        <Input autoFocus autoComplete="off"/>
      </Form.Item>}
      {operation.kind === 'delete' && <Form.Item name="confirmation" label="确认 Topic 名称"
        rules={[{required: true}, {validator: (_, value) => value === existing?.name
          ? Promise.resolve() : Promise.reject(new Error('输入的 Topic 名称不一致'))}]}>
        <Input autoFocus autoComplete="off"/>
      </Form.Item>}
    </Form>
  </Modal>;
}

export default function KafkaPanel({profileId, revision, readOnly, initial}: {
  profileId: string; revision: number; readOnly: boolean; initial: KafkaCluster;
}) {
  const [cluster, setCluster] = useState(initial);
  const [name, setName] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [showInternal, setShowInternal] = useState(false);
  const [details, setDetails] = useState<KafkaDetails | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [detailBusy, setDetailBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [section, setSection] = useState('cluster');
  const [error, setError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [notice, setNotice] = useState('');
  const [operation, setOperation] = useState<Operation | null>(null);
  const [broker, setBroker] = useState<Broker | null>(null);
  const [brokerDetails, setBrokerDetails] = useState<KafkaBrokerDetails | null>(null);
  const [brokerDetailBusy, setBrokerDetailBusy] = useState(false);
  const [brokerDetailError, setBrokerDetailError] = useState('');
  const target = {id: profileId, revision};

  useEffect(() => {
    let active = true;
    setBrokerDetails(null);
    setBrokerDetailError('');
    if (!broker) return;
    setBrokerDetailBusy(true);
    void invoke<KafkaBrokerDetails>('kafka_broker', {id: profileId, revision, brokerId: broker.id}).then(value => {
      if (active) setBrokerDetails(value);
    }).catch(error => {
      if (active) setBrokerDetailError(String(error));
    }).finally(() => {
      if (active) setBrokerDetailBusy(false);
    });
    return () => {active = false;};
  }, [broker, profileId, revision]);

  useEffect(() => {
    let active = true;
    setDetails(null);
    setDetailError('');
    if (!name) return;
    setDetailBusy(true);
    void invoke<KafkaDetails>('kafka_topic', {id: profileId, revision, topic: name}).then(value => {
      if (active) setDetails(value);
    }).catch(error => {
      if (active) setDetailError(String(error));
    }).finally(() => {
      if (active) setDetailBusy(false);
    });
    return () => {active = false;};
  }, [name, profileId, revision, reload]);

  async function refresh() {
    setRefreshing(true);
    setError('');
    try {
      setCluster(await invoke<KafkaCluster>('kafka_cluster', target));
      setReload(value => value + 1);
    } catch (error) {
      setError(String(error));
    } finally {
      setRefreshing(false);
    }
  }

  const selected = cluster.topics.find(topic => topic.name === name);
  const editable = selected && !readOnly && !selected.name.startsWith('__');
  const items = cluster.topics.filter(topic => (showInternal || !topic.name.startsWith('__'))
    && topic.name.toLowerCase().includes(filter.toLowerCase()));
  return <Space orientation="vertical" style={{width: '100%'}}>
    <Space wrap>
      <Typography.Title level={4} style={{margin: 0}}>Kafka</Typography.Title>
      <Tag color={readOnly ? undefined : 'orange'}>{readOnly ? '只读' : '可写'}</Tag>
      <Button loading={refreshing} onClick={() => void refresh()}>刷新集群</Button>
    </Space>
    {error && <Alert title={error} type="error" showIcon/>}
    {notice && <Alert title={notice} type="success" closable onClose={() => setNotice('')}/>}
    <Tabs activeKey={section} onChange={setSection} items={[
      {key: 'cluster', label: '集群', children: <>
        <Descriptions size="small" column={2} items={[
          {key: 'id', label: '集群 ID', children: cluster.clusterId ?? '—'},
          {key: 'brokers', label: 'Broker', children: cluster.brokers.length},
          {key: 'topics', label: 'Topic', children: cluster.topics.length},
          {key: 'controller', label: 'Controller', children: cluster.controllerId ?? '—'},
        ]}/>
        <Table size="small" rowKey="id" dataSource={cluster.brokers} pagination={false} columns={[
          {title: 'Broker ID', dataIndex: 'id'},
          {title: '角色', render: (_, broker) => broker.id === cluster.controllerId ? 'Controller' : 'Broker'},
          {title: '主机', dataIndex: 'host'},
          {title: '端口', dataIndex: 'port'},
          {title: '操作', render: (_, value) => <Button type="link" onClick={() => setBroker(value)}>详情</Button>},
        ]}/>
      </>},
      {key: 'topics', label: 'Topic', children: <Space orientation="vertical" style={{width: '100%'}}>
        <Space wrap>
          <Input.Search aria-label="筛选 Topic" placeholder="筛选 Topic" allowClear value={filter} onChange={event => setFilter(event.target.value)}/>
          <Button onClick={() => setShowInternal(value => !value)}>{showInternal ? '隐藏内部 Topic' : '显示内部 Topic'}</Button>
          {!readOnly && <Button type="primary" onClick={() => setOperation({kind: 'create'})}>新建 Topic</Button>}
        </Space>
        {!name ? <Table size="small" rowKey="name" dataSource={items} pagination={{pageSize: 20, showSizeChanger: true}} columns={[
          {title: '名称', dataIndex: 'name', render: (value: string) => <Button type="link" onClick={() => setName(value)}>{value}</Button>},
          {title: '分区', dataIndex: 'partitions', sorter: (a, b) => a.partitions - b.partitions},
          {title: '副本因子', dataIndex: 'replicationFactor', render: (value: number | null) => value ?? '—'},
          {title: '副本未同步分区', dataIndex: 'underReplicated'},
          {title: '不可用分区', dataIndex: 'unavailable'},
        ]}/> : <>
          <Space wrap>
            <Button onClick={() => setName(null)}>返回 Topic 列表</Button>
            <Typography.Text strong>{name}</Typography.Text>
            <Button loading={detailBusy} onClick={() => setReload(value => value + 1)}>刷新详情</Button>
            {editable && <>
              <Button onClick={() => setOperation({kind: 'expand', topic: selected})}>增加分区</Button>
              <Button danger onClick={() => setOperation({kind: 'delete', topic: selected})}>删除</Button>
            </>}
          </Space>
          {detailError && <Alert title={detailError} type="error" showIcon/>}
          {details ? <Tabs key={name} items={[
            {key: 'partitions', label: '分区', children: <Table size="small" rowKey="id" dataSource={details.partitions} pagination={{pageSize: 20}} columns={[
              {title: '分区', dataIndex: 'id'},
              {title: 'Leader', dataIndex: 'leader'},
              {title: '副本', dataIndex: 'replicas', render: (value: number[]) => value.join(', ')},
              {title: 'ISR', dataIndex: 'isr', render: (value: number[]) => value.join(', ')},
              {title: '错误', dataIndex: 'error', render: (value: string | null) => value ?? '—'},
            ]}/>},
            {key: 'configs', label: '配置', children: details.configError
              ? <Alert type="warning" title={details.configError}/>
              : <Table size="small" rowKey="name" dataSource={details.configs} pagination={{pageSize: 20}} columns={[
                {title: '参数', dataIndex: 'name'},
                {title: '值', render: (_, value) => value.sensitive ? '敏感值已隐藏' : value.value ?? '—'},
                {title: '来源', dataIndex: 'source'},
                {title: '操作', render: (_, config: Config) => editable && !config.readOnly && !config.sensitive
                  ? <Space>
                    <Button size="small" onClick={() => setOperation({kind: 'configure', topic: selected, config})}>编辑</Button>
                    {config.source === 'DynamicTopic' && <Button size="small" onClick={() => setOperation({kind: 'reset', topic: selected, config})}>移除覆盖</Button>}
                  </Space> : '—'},
              ]}/>},
            {key: 'messages', label: '消息', children: <MessageBrowser target={target} topic={name} partitions={details.partitions} editable={!!editable}/>},
          ]}/> : !detailBusy && !detailError && <Empty description="暂无 Topic 详情"/>}
        </>}
      </Space>},
      {key: 'groups', label: '消费者组', children: <ConsumerGroups target={target} editable={!readOnly}/>},
      {key: 'schemas', label: 'Schema Registry', children: <SchemaRegistryPanel target={target} editable={!readOnly}/>},
      {key: 'connect', label: 'Kafka Connect', children: <ConnectPanel target={target} editable={!readOnly}/>},
      {key: 'acls', label: 'ACL', children: <AclPanel target={target}/>},
      {key: 'scram', label: 'SASL/SCRAM', children: <ScramPanel target={target} editable={!readOnly}/>},
    ]}/>
    {broker && <Drawer
      open
      title={<Space><span>Broker {broker.id}</span><Tag color={brokerDetails?.controller ? 'blue' : undefined}>{brokerDetails?.controller ? 'Controller' : 'Broker'}</Tag></Space>}
      width={820}
      styles={{
        mask: {top: 'var(--opspier-titlebar-height)', height: 'calc(100% - var(--opspier-titlebar-height))'},
        wrapper: {top: 'var(--opspier-titlebar-height)', height: 'calc(100% - var(--opspier-titlebar-height))'},
      }}
      onClose={() => setBroker(null)}
    >
      <Space orientation="vertical" size="middle" style={{width: '100%'}}>
        <Card size="small" title="基础信息">
          <Descriptions size="small" column={2} items={[
            {key: 'id', label: 'Broker ID', children: broker.id},
            {key: 'host', label: '主机', children: broker.host},
            {key: 'port', label: '端口', children: broker.port},
            {key: 'cluster', label: '集群 ID', children: brokerDetails?.clusterId ?? '—'},
          ]}/>
        </Card>
        {brokerDetails && <Card size="small" title="运行统计">
          <Space wrap size={[12, 12]}>
            <Card size="small"><Statistic title="Topic" value={brokerDetails.topicCount}/></Card>
            <Card size="small"><Statistic title="分区总数" value={brokerDetails.partitionCount}/></Card>
            <Card size="small"><Statistic title="Leader 分区" value={brokerDetails.leaderCount}/></Card>
            <Card size="small"><Statistic title="副本分区" value={brokerDetails.replicaCount}/></Card>
            <Card size="small"><Statistic title="ISR 分区" value={brokerDetails.isrCount}/></Card>
          </Space>
        </Card>}
        {brokerDetailBusy && <Typography.Text type="secondary">正在读取 Broker 配置…</Typography.Text>}
        {brokerDetailError && <Alert title={brokerDetailError} type="error" showIcon/>}
        {brokerDetails?.configError && <Alert title={brokerDetails.configError} type="warning" showIcon/>}
        {brokerDetails && <>
          <Typography.Title level={5} style={{margin: '4px 0 0'}}>Broker 配置</Typography.Title>
          <BrokerConfigPanel configs={brokerDetails.configs}/>
        </>}
      </Space>
    </Drawer>}
    {operation && <TopicMutationDialog operation={operation} target={target} brokerCount={cluster.brokers.length}
      close={() => setOperation(null)} saved={(topic, deleted) => {
        setOperation(null);
        setNotice(`${topic} 的变更已读回确认`);
        setName(deleted ? null : topic);
        void refresh();
      }}/>}
  </Space>;
}

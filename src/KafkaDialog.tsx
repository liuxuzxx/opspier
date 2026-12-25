import {useRef, useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import {Alert, Checkbox, Form, Input, Modal, Select} from 'antd';
import {credentialTargetUnchanged, type MutationReceipt, type Profile} from './profiles-model';
import type {KafkaSettings} from './kafka-model';

type Fields = KafkaSettings & {name: string; password?: string};

export default function KafkaDialog({profile, onClose, onSaved}: {
  profile: Profile | null;
  onClose: () => void;
  onSaved: (value: MutationReceipt) => void;
}) {
  const [form] = Form.useForm<Fields>();
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const [replace, setReplace] = useState(!profile?.credentialSaved);
  const [error, setError] = useState('');
  const protocol = Form.useWatch('securityProtocol', form);
  const previous = profile?.settings.driver === 'kafka' ? profile.settings : null;
  const selected = protocol ?? previous?.securityProtocol ?? 'PLAINTEXT';
  const sasl = selected.startsWith('SASL_');

  async function save() {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      const values = await form.validateFields();
      const authenticated = values.securityProtocol.startsWith('SASL_');
      const settings: KafkaSettings = {
        driver: 'kafka',
        bootstrapServers: values.bootstrapServers.split(',').map(address => address.trim()).join(','),
        securityProtocol: values.securityProtocol,
        saslMechanism: authenticated ? values.saslMechanism : '',
        username: authenticated ? values.username.trim() : '',
        caFile: values.securityProtocol.endsWith('SSL') ? values.caFile?.trim() ?? '' : '',
        readOnly: values.readOnly,
        schemaRegistryUrl: values.schemaRegistryUrl?.trim() ?? '',
        connectUrl: values.connectUrl?.trim() ?? '',
      };
      if (authenticated && !replace && previous && !credentialTargetUnchanged(previous, settings)) {
        throw 'Kafka 认证目标已变化，请勾选替换密码。';
      }
      const credential = !authenticated ? {action: 'remove'}
        : replace ? {action: 'replacePassword', value: values.password}
        : {action: 'keep'};
      const receipt = await invoke<MutationReceipt>('profiles_save', {
        draft: {
          id: profile?.id ?? null,
          expectedRevision: profile?.revision ?? null,
          name: values.name?.trim() || settings.bootstrapServers.split(',')[0].slice(0, 80),
          settings,
        },
        credential,
      });
      form.resetFields(['password']);
      onSaved(receipt);
    } catch (error) {
      if (!(error && typeof error === 'object' && 'errorFields' in error)) setError(String(error));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  return <Modal open title={profile ? '编辑 Kafka 连接' : '新建 Kafka 连接'}
    onCancel={onClose} onOk={() => void save()} okText="保存连接" cancelText="取消"
    confirmLoading={busy} keyboard={!busy} closable={!busy} maskClosable={!busy}
    cancelButtonProps={{disabled: busy}}>
    {error && <Alert type="error" title={error}/>}
    <Form form={form} layout="vertical" disabled={busy} initialValues={{
      name: profile?.name, securityProtocol: 'PLAINTEXT', readOnly: true,
      ...previous, saslMechanism: previous?.saslMechanism || 'SCRAM-SHA-256',
      schemaRegistryUrl: previous?.schemaRegistryUrl ?? '', connectUrl: previous?.connectUrl ?? '',
    }}>
      <Form.Item name="name" label="连接名称" rules={[{max: 80}]}><Input autoFocus/></Form.Item>
      <Form.Item name="bootstrapServers" label="Bootstrap Servers" rules={[{required: true, max: 8192}]}>
        <Input placeholder="broker-1:9092,broker-2:9092" autoComplete="off"/>
      </Form.Item>
      <Form.Item name="securityProtocol" label="安全协议">
        <Select options={['PLAINTEXT', 'SSL', 'SASL_SSL', 'SASL_PLAINTEXT'].map(value => ({value, label: value}))}/>
      </Form.Item>
      {selected.endsWith('SSL') && <Form.Item name="caFile" label="CA 文件绝对路径（可选）">
        <Input placeholder="留空使用系统信任的 CA" autoComplete="off"/>
      </Form.Item>}
      <Form.Item name="schemaRegistryUrl" label="Schema Registry 地址（可选）" rules={[{max: 2048}, {pattern: /^(https?):\/\//, message: '请输入 http:// 或 https:// 地址'}]}>
        <Input placeholder="http://schema-registry:8081" autoComplete="off"/>
      </Form.Item>
      <Form.Item name="connectUrl" label="Kafka Connect 地址（可选）" rules={[{max: 2048}, {pattern: /^(https?):\/\//, message: '请输入 http:// 或 https:// 地址'}]}>
        <Input placeholder="http://kafka-connect:8083" autoComplete="off"/>
      </Form.Item>
      {sasl && <>
        {selected === 'SASL_PLAINTEXT' && <Alert type="warning" title="SASL_PLAINTEXT 不加密网络流量"/>}
        <Form.Item name="saslMechanism" label="SASL 机制" rules={[{required: true}]}>
          <Select options={['SCRAM-SHA-256', 'SCRAM-SHA-512', 'PLAIN'].map(value => ({value, label: value}))}/>
        </Form.Item>
        <Form.Item name="username" label="用户名" rules={[{required: true, whitespace: true, max: 256}]}>
          <Input autoComplete="off"/>
        </Form.Item>
        {profile?.credentialSaved && <Checkbox checked={replace} onChange={event => setReplace(event.target.checked)}>替换已保存的密码</Checkbox>}
        {replace && <Form.Item name="password" label="密码" preserve={false} rules={[{required: true, max: 4096}]}>
          <Input.Password autoComplete="new-password"/>
        </Form.Item>}
      </>}
      <Form.Item name="readOnly" valuePropName="checked">
        <Checkbox>只读连接</Checkbox>
      </Form.Item>
    </Form>
  </Modal>;
}

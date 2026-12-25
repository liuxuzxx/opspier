use crate::{connections::Connections, profiles::ProfileSettings};
use base64::{Engine, engine::general_purpose::STANDARD};
use rdkafka::{
    ClientConfig, Message, Offset, TopicPartitionList,
    admin::{
        AdminClient, AdminOptions, NewPartitions, NewTopic, ResourceSpecifier, TopicReplication,
    },
    client::DefaultClientContext,
    consumer::{BaseConsumer, Consumer},
    error::KafkaError,
    message::Headers,
    producer::{FutureProducer, FutureRecord},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

const TIMEOUT: Duration = Duration::from_secs(6);
const PREVIEW_BYTES: usize = 4096;
type Admin = AdminClient<DefaultClientContext>;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KafkaSettings {
    bootstrap_servers: String,
    security_protocol: String,
    sasl_mechanism: String,
    username: String,
    ca_file: String,
    #[serde(default = "default_read_only")]
    read_only: bool,
    #[serde(default)]
    schema_registry_url: String,
    #[serde(default)]
    connect_url: String,
}

fn default_read_only() -> bool {
    true
}

impl KafkaSettings {
    pub(crate) fn credential_target(&self) -> String {
        serde_json::to_string(&(
            "kafka",
            &self.bootstrap_servers,
            &self.security_protocol,
            &self.sasl_mechanism,
            &self.username,
            &self.ca_file,
            &self.schema_registry_url,
            &self.connect_url,
        ))
        .unwrap_or_default()
    }

    pub(crate) fn uses_sasl(&self) -> bool {
        matches!(
            self.security_protocol.as_str(),
            "SASL_SSL" | "SASL_PLAINTEXT"
        )
    }

    pub(crate) fn valid(&self) -> bool {
        let brokers = self.bootstrap_servers.split(',').collect::<Vec<_>>();
        let tls = matches!(self.security_protocol.as_str(), "SSL" | "SASL_SSL");
        self.bootstrap_servers.len() <= 8192
            && brokers.len() <= 32
            && brokers.into_iter().all(|address| {
                let Some((host, port)) = address.rsplit_once(':') else {
                    return false;
                };
                let host_ok = if let Some(ipv6) = host
                    .strip_prefix('[')
                    .and_then(|host| host.strip_suffix(']'))
                {
                    ipv6.parse::<std::net::Ipv6Addr>().is_ok()
                } else {
                    !host.is_empty()
                        && host.len() <= 253
                        && host
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b".-".contains(&byte))
                };
                host_ok
                    && port.bytes().all(|byte| byte.is_ascii_digit())
                    && port.parse::<u16>().is_ok_and(|port| port > 0)
            })
            && matches!(
                self.security_protocol.as_str(),
                "PLAINTEXT" | "SSL" | "SASL_PLAINTEXT" | "SASL_SSL"
            )
            && if self.uses_sasl() {
                matches!(
                    self.sasl_mechanism.as_str(),
                    "PLAIN" | "SCRAM-SHA-256" | "SCRAM-SHA-512"
                ) && !self.username.trim().is_empty()
                    && self.username.len() <= 256
                    && !self.username.chars().any(char::is_control)
            } else {
                self.sasl_mechanism.is_empty() && self.username.is_empty()
            }
            && (self.ca_file.is_empty()
                || (tls
                    && self.ca_file.len() <= 4096
                    && Path::new(&self.ca_file).is_absolute()
                    && !self.ca_file.chars().any(char::is_control)))
            && valid_http_endpoint(&self.schema_registry_url)
            && valid_http_endpoint(&self.connect_url)
    }

    fn client(&self, secret: Option<Vec<u8>>) -> Result<ClientConfig, String> {
        let mut config = ClientConfig::new();
        config
            .set("bootstrap.servers", &self.bootstrap_servers)
            .set("security.protocol", &self.security_protocol)
            .set("allow.auto.create.topics", "false")
            .set("client.id", "opspier")
            .set("socket.timeout.ms", "6000")
            .set("socket.connection.setup.timeout.ms", "6000")
            .set("log.connection.close", "false");
        if !self.ca_file.is_empty() {
            config.set("ssl.ca.location", &self.ca_file);
        }
        if self.uses_sasl() {
            let password = String::from_utf8(secret.ok_or("此连接尚无密码，请编辑后保存")?)
                .map_err(|_| "Kafka 密码格式无效")?;
            config
                .set("sasl.mechanism", &self.sasl_mechanism)
                .set("sasl.username", &self.username)
                .set("sasl.password", password);
        }
        Ok(config)
    }
}

fn valid_http_endpoint(value: &str) -> bool {
    if value.is_empty() {
        return true;
    }
    if value.len() > 2048 || value.chars().any(char::is_control) {
        return false;
    }
    let Ok(url) = url::Url::parse(value) else {
        return false;
    };
    matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
}

async fn connect(
    state: &Connections,
    id: String,
    revision: u64,
    write: bool,
) -> Result<ClientConfig, String> {
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = store.resolve(&id, revision)?;
        let ProfileSettings::Kafka(settings) = resolved.profile.settings else {
            return Err("连接类型不是 Kafka".into());
        };
        if write && settings.read_only {
            return Err("此 Kafka 连接为只读".into());
        }
        settings.client(resolved.secret)
    })
    .await
    .map_err(|_| "Kafka 连接任务已停止")?
}

fn client_error(error: KafkaError) -> String {
    // Invalid configuration errors can contain the original value supplied to librdkafka.
    if matches!(
        error,
        KafkaError::ClientConfig(..) | KafkaError::ClientCreation(_)
    ) {
        return "Kafka 客户端配置无效，请检查协议、凭据和 CA 文件".into();
    }
    format!("Kafka：{error}")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Broker {
    id: i32,
    host: String,
    port: i32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicSummary {
    name: String,
    partitions: usize,
    replication_factor: Option<usize>,
    under_replicated: usize,
    unavailable: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cluster {
    cluster_id: Option<String>,
    controller_id: Option<i32>,
    brokers: Vec<Broker>,
    topics: Vec<TopicSummary>,
}

fn cluster(config: ClientConfig) -> Result<Cluster, String> {
    let admin: Admin = config.create().map_err(client_error)?;
    let metadata = admin
        .inner()
        .fetch_metadata(None, TIMEOUT)
        .map_err(client_error)?;
    let mut brokers: Vec<_> = metadata
        .brokers()
        .iter()
        .map(|broker| Broker {
            id: broker.id(),
            host: broker.host().into(),
            port: broker.port(),
        })
        .collect();
    brokers.sort_unstable_by_key(|broker| broker.id);
    let mut topics = metadata
        .topics()
        .iter()
        .filter(|topic| topic.error().is_none())
        .map(|topic| {
            let partitions = topic.partitions();
            TopicSummary {
                name: topic.name().into(),
                partitions: partitions.len(),
                replication_factor: partitions
                    .first()
                    .map(|partition| partition.replicas().len())
                    .filter(|count| partitions.iter().all(|p| p.replicas().len() == *count)),
                under_replicated: partitions
                    .iter()
                    .filter(|p| p.isr().len() < p.replicas().len())
                    .count(),
                unavailable: partitions
                    .iter()
                    .filter(|p| p.leader() < 0 || p.error().is_some())
                    .count(),
            }
        })
        .collect::<Vec<_>>();
    topics.sort_unstable_by(|left, right| left.name.cmp(&right.name));
    // The metadata call populated the client cache. A zero timeout avoids another round trip.
    let controller =
        unsafe { rdkafka::bindings::rd_kafka_controllerid(admin.inner().native_ptr(), 0) };
    Ok(Cluster {
        controller_id: (controller >= 0).then_some(controller),
        cluster_id: admin.inner().fetch_cluster_id(Duration::ZERO),
        brokers,
        topics,
    })
}

#[tauri::command]
pub async fn kafka_cluster(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
) -> Result<Cluster, String> {
    let config = connect(&state, id, revision, false).await?;
    tauri::async_runtime::spawn_blocking(move || cluster(config))
        .await
        .map_err(|_| "Kafka 集群读取任务已停止")?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrokerDetails {
    id: i32,
    host: String,
    port: i32,
    cluster_id: Option<String>,
    controller: bool,
    topic_count: usize,
    partition_count: usize,
    leader_count: usize,
    replica_count: usize,
    isr_count: usize,
    configs: Vec<Configuration>,
    config_error: Option<String>,
}

struct BrokerSnapshot {
    id: i32,
    host: String,
    port: i32,
    cluster_id: Option<String>,
    controller: bool,
    topic_count: usize,
    partition_count: usize,
    leader_count: usize,
    replica_count: usize,
    isr_count: usize,
}

fn broker_snapshot(
    config: ClientConfig,
    broker_id: i32,
) -> Result<(Admin, BrokerSnapshot), String> {
    let admin: Admin = config.create().map_err(client_error)?;
    let metadata = admin
        .inner()
        .fetch_metadata(None, TIMEOUT)
        .map_err(client_error)?;
    let broker = metadata
        .brokers()
        .iter()
        .find(|broker| broker.id() == broker_id)
        .ok_or_else(|| format!("未找到 Broker {broker_id}"))?;
    let controller =
        unsafe { rdkafka::bindings::rd_kafka_controllerid(admin.inner().native_ptr(), 0) };
    let mut topic_count = 0;
    let mut partition_count = 0;
    let mut leader_count = 0;
    let mut replica_count = 0;
    let mut isr_count = 0;
    for topic in metadata
        .topics()
        .iter()
        .filter(|topic| topic.error().is_none())
    {
        topic_count += 1;
        for partition in topic.partitions() {
            partition_count += 1;
            leader_count += usize::from(partition.leader() == broker_id);
            replica_count += usize::from(partition.replicas().contains(&broker_id));
            isr_count += usize::from(partition.isr().contains(&broker_id));
        }
    }
    let cluster_id = admin.inner().fetch_cluster_id(Duration::ZERO);
    Ok((
        admin,
        BrokerSnapshot {
            id: broker.id(),
            host: broker.host().into(),
            port: broker.port(),
            cluster_id,
            controller: controller == broker_id,
            topic_count,
            partition_count,
            leader_count,
            replica_count,
            isr_count,
        },
    ))
}

async fn describe_broker_config(
    admin: &Admin,
    broker_id: i32,
) -> Result<Vec<Configuration>, String> {
    let resource = ResourceSpecifier::Broker(broker_id);
    let result = admin
        .describe_configs(
            [&resource],
            &AdminOptions::new().request_timeout(Some(TIMEOUT)),
        )
        .await
        .map_err(client_error)?
        .into_iter()
        .next()
        .ok_or_else(|| "没有 Broker 配置查询结果".to_string())?
        .map_err(|error| format!("无法读取 Broker 配置：{error:?}"))?;
    let mut configs = result
        .entries
        .into_iter()
        .map(|entry| Configuration {
            name: entry.name,
            value: if entry.is_sensitive {
                None
            } else {
                entry.value
            },
            source: format!("{:?}", entry.source),
            sensitive: entry.is_sensitive,
            read_only: entry.is_read_only,
        })
        .collect::<Vec<_>>();
    configs.sort_unstable_by(|left, right| left.name.cmp(&right.name));
    Ok(configs)
}

#[tauri::command]
pub async fn kafka_broker(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    broker_id: i32,
) -> Result<BrokerDetails, String> {
    let config = connect(&state, id, revision, false).await?;
    let (admin, snapshot) =
        tauri::async_runtime::spawn_blocking(move || broker_snapshot(config, broker_id))
            .await
            .map_err(|_| "Kafka Broker 读取任务已停止")??;
    let (configs, config_error) = match describe_broker_config(&admin, broker_id).await {
        Ok(configs) => (configs, None),
        Err(error) => (Vec::new(), Some(error)),
    };
    Ok(BrokerDetails {
        id: snapshot.id,
        host: snapshot.host,
        port: snapshot.port,
        cluster_id: snapshot.cluster_id,
        controller: snapshot.controller,
        topic_count: snapshot.topic_count,
        partition_count: snapshot.partition_count,
        leader_count: snapshot.leader_count,
        replica_count: snapshot.replica_count,
        isr_count: snapshot.isr_count,
        configs,
        config_error,
    })
}

fn validate_topic(topic: &str) -> Result<(), String> {
    if topic.is_empty()
        || topic.len() > 249
        || matches!(topic, "." | "..")
        || !topic
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        return Err("Topic 名称须为 1–249 个字母、数字、点、下划线或连字符".into());
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Partition {
    id: i32,
    leader: i32,
    replicas: Vec<i32>,
    isr: Vec<i32>,
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Configuration {
    name: String,
    value: Option<String>,
    source: String,
    sensitive: bool,
    read_only: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicDetails {
    partitions: Vec<Partition>,
    configs: Vec<Configuration>,
    config_error: Option<String>,
}

fn admin_options() -> AdminOptions {
    AdminOptions::new()
        .request_timeout(Some(TIMEOUT))
        .operation_timeout(Some(TIMEOUT))
}

async fn describe_topic_config(
    admin: &Admin,
    topic: &str,
    timeout: Duration,
) -> Result<rdkafka::admin::ConfigResource, String> {
    let resource = ResourceSpecifier::Topic(topic);
    admin
        .describe_configs(
            [&resource],
            &AdminOptions::new().request_timeout(Some(timeout)),
        )
        .await
        .map_err(client_error)?
        .into_iter()
        .next()
        .ok_or("没有配置查询结果".to_string())?
        .map_err(|error| format!("无法读取 Topic 配置：{error:?}"))
}

#[tauri::command]
pub async fn kafka_topic(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    topic: String,
) -> Result<TopicDetails, String> {
    validate_topic(&topic)?;
    let config = connect(&state, id, revision, false).await?;
    let (admin, partitions) = tauri::async_runtime::spawn_blocking({
        let topic = topic.clone();
        move || -> Result<_, String> {
            let admin: Admin = config.create().map_err(client_error)?;
            let metadata = admin
                .inner()
                .fetch_metadata(Some(&topic), TIMEOUT)
                .map_err(client_error)?;
            let item = metadata
                .topics()
                .iter()
                .find(|item| item.name() == topic)
                .ok_or("未取得 Topic 元数据")?;
            if let Some(error) = item.error() {
                return Err(format!("无法读取 Topic：{error:?}"));
            }
            let mut partitions: Vec<_> = item
                .partitions()
                .iter()
                .map(|p| Partition {
                    id: p.id(),
                    leader: p.leader(),
                    replicas: p.replicas().to_vec(),
                    isr: p.isr().to_vec(),
                    error: p.error().map(|e| format!("{e:?}")),
                })
                .collect();
            partitions.sort_unstable_by_key(|p| p.id);
            Ok((admin, partitions))
        }
    })
    .await
    .map_err(|_| "Kafka Topic 读取任务已停止")??;
    let result = describe_topic_config(&admin, &topic, TIMEOUT).await;
    let (mut configs, config_error) = match result {
        Ok(resource) => (
            resource
                .entries
                .into_iter()
                .map(|entry| Configuration {
                    name: entry.name,
                    value: if entry.is_sensitive {
                        None
                    } else {
                        entry.value
                    },
                    source: format!("{:?}", entry.source),
                    sensitive: entry.is_sensitive,
                    read_only: entry.is_read_only,
                })
                .collect::<Vec<_>>(),
            None,
        ),
        Err(error) => (Vec::new(), Some(error)),
    };
    configs.sort_unstable_by(|left, right| left.name.cmp(&right.name));
    Ok(TopicDetails {
        partitions,
        configs,
        config_error,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MessageRequest {
    topic: String,
    partition: i32,
    offset: Option<String>,
    limit: usize,
    #[serde(default)]
    key_contains: Option<String>,
    #[serde(default)]
    value_contains: Option<String>,
    #[serde(default)]
    timestamp_from: Option<i64>,
    #[serde(default)]
    timestamp_to: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    text: String,
    encoding: &'static str,
    total_bytes: usize,
    truncated: bool,
}

fn preview(bytes: &[u8]) -> Preview {
    let total_bytes = bytes.len();
    let slice = &bytes[..total_bytes.min(PREVIEW_BYTES)];
    let truncated = slice.len() < total_bytes;
    let (text, encoding) = match std::str::from_utf8(slice) {
        Ok(text) => (text.to_owned(), "utf8"),
        Err(err) if truncated && err.error_len().is_none() => (
            String::from_utf8_lossy(&slice[..err.valid_up_to()]).into_owned(),
            "utf8",
        ),
        Err(_) => (STANDARD.encode(slice), "base64"),
    };
    Preview {
        text,
        encoding,
        total_bytes,
        truncated,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    offset: String,
    timestamp_ms: Option<i64>,
    key: Option<Preview>,
    value: Option<Preview>,
    headers: Vec<(String, Option<Preview>)>,
    omitted_headers: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePage {
    low: String,
    high: String,
    start: String,
    next_offset: Option<String>,
    timed_out: bool,
    records: Vec<Record>,
}

fn messages(mut config: ClientConfig, request: MessageRequest) -> Result<MessagePage, String> {
    validate_topic(&request.topic)?;
    if request.partition < 0 || !(1..=100).contains(&request.limit) {
        return Err("分区非负，每次读取 1–100 条消息".into());
    }
    if request
        .key_contains
        .as_ref()
        .is_some_and(|value| value.len() > 4096)
        || request
            .value_contains
            .as_ref()
            .is_some_and(|value| value.len() > 4096)
        || request
            .timestamp_from
            .zip(request.timestamp_to)
            .is_some_and(|(from, to)| from > to)
    {
        return Err("消息过滤条件无效".into());
    }
    let requested = request
        .offset
        .map(|offset| {
            offset
                .parse::<i64>()
                .ok()
                .filter(|offset| *offset >= 0)
                .ok_or("Offset 必须为非负整数")
        })
        .transpose()?;
    config
        .set("enable.auto.commit", "false")
        .set("enable.auto.offset.store", "false")
        .set("enable.partition.eof", "true")
        .set(
            "group.id",
            format!("opspier-preview-{}", uuid::Uuid::new_v4()),
        )
        .set("isolation.level", "read_committed")
        .set("auto.offset.reset", "error")
        .set("queued.max.messages.kbytes", "8192");
    let consumer: BaseConsumer = config.create().map_err(client_error)?;
    let (low, high) = consumer
        .fetch_watermarks(&request.topic, request.partition, TIMEOUT)
        .map_err(client_error)?;
    let start = requested.unwrap_or_else(|| high.saturating_sub(request.limit as i64).max(low));
    if start < low || start > high {
        return Err(format!("Offset 超出当前范围 [{low}, {high}]"));
    }
    let mut page = MessagePage {
        low: low.to_string(),
        high: high.to_string(),
        start: start.to_string(),
        next_offset: None,
        timed_out: false,
        records: Vec::new(),
    };
    if start == high {
        return Ok(page);
    }
    let mut partitions = TopicPartitionList::new();
    partitions
        .add_partition_offset(&request.topic, request.partition, Offset::Offset(start))
        .map_err(client_error)?;
    consumer.assign(&partitions).map_err(client_error)?;
    let deadline = Instant::now() + TIMEOUT;
    let mut cursor = start;
    while page.records.len() < request.limit && cursor < high {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            page.timed_out = true;
            break;
        }
        match consumer.poll(remaining) {
            Some(Ok(message)) if message.offset() < high => {
                cursor = message.offset() + 1;
                let timestamp_ms = message.timestamp().to_millis();
                if request
                    .timestamp_from
                    .is_some_and(|from| timestamp_ms.is_none_or(|value| value < from))
                    || request
                        .timestamp_to
                        .is_some_and(|to| timestamp_ms.is_none_or(|value| value > to))
                {
                    continue;
                }
                let key = message.key().map(preview);
                let value = message.payload().map(preview);
                if request.key_contains.as_ref().is_some_and(|filter| {
                    !key.as_ref()
                        .is_some_and(|value| value.text.contains(filter))
                }) || request.value_contains.as_ref().is_some_and(|filter| {
                    !value
                        .as_ref()
                        .is_some_and(|value| value.text.contains(filter))
                }) {
                    continue;
                }
                let mut headers = Vec::new();
                let mut omitted_headers = 0;
                if let Some(source) = message.headers() {
                    omitted_headers = source.count().saturating_sub(8);
                    headers.extend(
                        source
                            .iter()
                            .take(8)
                            .map(|h| (h.key.into(), h.value.map(preview))),
                    );
                }
                page.records.push(Record {
                    offset: message.offset().to_string(),
                    timestamp_ms,
                    key,
                    value,
                    headers,
                    omitted_headers,
                });
            }
            Some(Ok(_)) | Some(Err(KafkaError::PartitionEOF(_))) => {
                cursor = high;
                break;
            }
            Some(Err(error)) => return Err(client_error(error)),
            None => {
                page.timed_out = true;
                break;
            }
        }
    }
    page.next_offset = (cursor < high).then(|| cursor.to_string());
    Ok(page)
}

#[tauri::command]
pub async fn kafka_messages(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    request: MessageRequest,
) -> Result<MessagePage, String> {
    let config = connect(&state, id, revision, false).await?;
    tauri::async_runtime::spawn_blocking(move || messages(config, request))
        .await
        .map_err(|_| "Kafka 消息读取任务已停止")?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProduceRequest {
    topic: String,
    partition: Option<i32>,
    key: Option<String>,
    value: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProduceResult {
    partition: i32,
    offset: i64,
}

async fn produce_message(
    config: ClientConfig,
    request: ProduceRequest,
) -> Result<ProduceResult, String> {
    validate_topic(&request.topic)?;
    if request.partition.is_some_and(|partition| partition < 0)
        || request.value.len() > 8 * 1024 * 1024
        || request
            .key
            .as_ref()
            .is_some_and(|key| key.len() > 8 * 1024 * 1024)
    {
        return Err("消息分区或内容无效，单条消息上限为 8 MiB".into());
    }
    let producer: FutureProducer = config.create().map_err(client_error)?;
    let topic = request.topic;
    let key = request.key.unwrap_or_default();
    let value = request.value;
    let mut record = FutureRecord::to(&topic).payload(value.as_bytes());
    if !key.is_empty() {
        record = record.key(key.as_bytes());
    }
    if let Some(partition) = request.partition {
        record = record.partition(partition);
    }
    match producer
        .send(record, rdkafka::util::Timeout::After(TIMEOUT))
        .await
    {
        Ok(delivery) => Ok(ProduceResult {
            partition: delivery.partition,
            offset: delivery.offset,
        }),
        Err((error, _)) => Err(format!("Kafka 消息发送失败：{error}")),
    }
}

#[tauri::command]
pub async fn kafka_produce(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    request: ProduceRequest,
) -> Result<ProduceResult, String> {
    let config = connect(&state, id, revision, true).await?;
    produce_message(config, request).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumerGroup {
    name: String,
    state: String,
    protocol: String,
    protocol_type: String,
    members: usize,
}

fn consumer_groups(config: ClientConfig) -> Result<Vec<ConsumerGroup>, String> {
    let admin: Admin = config.create().map_err(client_error)?;
    let groups = admin
        .inner()
        .fetch_group_list(None, TIMEOUT)
        .map_err(client_error)?;
    let mut result = groups
        .groups()
        .iter()
        .map(|group| ConsumerGroup {
            name: group.name().to_owned(),
            state: group.state().to_owned(),
            protocol: group.protocol().to_owned(),
            protocol_type: group.protocol_type().to_owned(),
            members: group.members().len(),
        })
        .collect::<Vec<_>>();
    result.sort_unstable_by(|left, right| left.name.cmp(&right.name));
    Ok(result)
}

#[tauri::command]
pub async fn kafka_groups(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
) -> Result<Vec<ConsumerGroup>, String> {
    let config = connect(&state, id, revision, false).await?;
    tauri::async_runtime::spawn_blocking(move || consumer_groups(config))
        .await
        .map_err(|_| "Kafka 消费者组读取任务已停止")?
}

fn valid_group_name(group: &str) -> bool {
    !group.is_empty()
        && group.len() <= 249
        && !group.chars().any(char::is_control)
        && !group.contains('\0')
}

async fn delete_consumer_group(config: ClientConfig, group: String) -> Result<(), String> {
    let admin: Admin = config.create().map_err(client_error)?;
    let result = admin
        .delete_groups(&[group.as_str()], &admin_options())
        .await
        .map_err(client_error)?;
    match result.into_iter().next() {
        Some(Ok(_)) => Ok(()),
        Some(Err((_, error))) => Err(format!("Kafka 删除消费者组失败：{error:?}")),
        None => Err("Kafka 未返回消费者组删除结果".into()),
    }
}

#[tauri::command]
pub async fn kafka_delete_group(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    group: String,
) -> Result<(), String> {
    if !valid_group_name(&group) {
        return Err("消费者组名称无效".into());
    }
    let config = connect(&state, id, revision, true).await?;
    delete_consumer_group(config, group).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AclEntry {
    resource_type: String,
    name: Option<String>,
    pattern_type: String,
    principal: Option<String>,
    host: Option<String>,
    operation: String,
    permission_type: String,
}

fn acl_cstr(value: *const std::os::raw::c_char) -> Option<String> {
    if value.is_null() {
        return None;
    }
    unsafe {
        std::ffi::CStr::from_ptr(value)
            .to_str()
            .ok()
            .map(str::to_owned)
    }
}

fn describe_acls(config: ClientConfig) -> Result<Vec<AclEntry>, String> {
    use rdkafka::bindings::{
        rd_kafka_AclBinding_destroy, rd_kafka_AclBinding_host, rd_kafka_AclBinding_name,
        rd_kafka_AclBinding_operation, rd_kafka_AclBinding_permission_type,
        rd_kafka_AclBinding_principal, rd_kafka_AclBinding_resource_pattern_type,
        rd_kafka_AclBinding_restype, rd_kafka_AclBindingFilter_new, rd_kafka_AclOperation_name,
        rd_kafka_AclOperation_t::RD_KAFKA_ACL_OPERATION_ANY, rd_kafka_AclPermissionType_name,
        rd_kafka_AclPermissionType_t::RD_KAFKA_ACL_PERMISSION_TYPE_ANY,
        rd_kafka_AdminOptions_destroy, rd_kafka_AdminOptions_new,
        rd_kafka_AdminOptions_set_request_timeout, rd_kafka_AdminOptions_t, rd_kafka_DescribeAcls,
        rd_kafka_DescribeAcls_result_acls, rd_kafka_ResourcePatternType_name,
        rd_kafka_ResourcePatternType_t::RD_KAFKA_RESOURCE_PATTERN_ANY, rd_kafka_ResourceType_name,
        rd_kafka_ResourceType_t::RD_KAFKA_RESOURCE_ANY,
        rd_kafka_admin_op_t::RD_KAFKA_ADMIN_OP_DESCRIBEACLS, rd_kafka_event_DescribeAcls_result,
        rd_kafka_event_destroy, rd_kafka_event_error, rd_kafka_queue_destroy, rd_kafka_queue_new,
        rd_kafka_queue_poll, rd_kafka_resp_err_t::RD_KAFKA_RESP_ERR_NO_ERROR,
    };
    let admin: Admin = config.create().map_err(client_error)?;
    let client = admin.inner().native_ptr();
    unsafe {
        let mut error_buffer = vec![0_i8; 256];
        let filter = rd_kafka_AclBindingFilter_new(
            RD_KAFKA_RESOURCE_ANY,
            std::ptr::null(),
            RD_KAFKA_RESOURCE_PATTERN_ANY,
            std::ptr::null(),
            std::ptr::null(),
            RD_KAFKA_ACL_OPERATION_ANY,
            RD_KAFKA_ACL_PERMISSION_TYPE_ANY,
            error_buffer.as_mut_ptr(),
            error_buffer.len(),
        );
        if filter.is_null() {
            return Err("无法创建 Kafka ACL 查询条件".into());
        }
        let options = rd_kafka_AdminOptions_new(client, RD_KAFKA_ADMIN_OP_DESCRIBEACLS);
        let queue = rd_kafka_queue_new(client);
        let valid = !options.is_null()
            && !queue.is_null()
            && rd_kafka_AdminOptions_set_request_timeout(
                options,
                TIMEOUT.as_millis() as i32,
                error_buffer.as_mut_ptr(),
                error_buffer.len(),
            ) == RD_KAFKA_RESP_ERR_NO_ERROR;
        if !valid {
            if !queue.is_null() {
                rd_kafka_queue_destroy(queue);
            }
            if !options.is_null() {
                rd_kafka_AdminOptions_destroy(options);
            }
            rd_kafka_AclBinding_destroy(filter);
            return Err("无法创建 Kafka ACL 查询请求".into());
        }
        rd_kafka_DescribeAcls(
            client,
            filter,
            options as *const rd_kafka_AdminOptions_t,
            queue,
        );
        rd_kafka_AclBinding_destroy(filter);
        rd_kafka_AdminOptions_destroy(options);
        let event = rd_kafka_queue_poll(queue, TIMEOUT.as_millis() as i32 + 1000);
        rd_kafka_queue_destroy(queue);
        if event.is_null() {
            return Err("Kafka ACL 查询超时".into());
        }
        let event_error = rd_kafka_event_error(event);
        if event_error != RD_KAFKA_RESP_ERR_NO_ERROR {
            rd_kafka_event_destroy(event);
            return Err(format!("Kafka ACL 查询失败：{event_error:?}"));
        }
        let result = rd_kafka_event_DescribeAcls_result(event);
        let mut count = 0;
        let bindings = rd_kafka_DescribeAcls_result_acls(result, &mut count);
        let mut output = Vec::with_capacity(count);
        for index in 0..count {
            let acl = *bindings.add(index);
            if acl.is_null() {
                continue;
            }
            output.push(AclEntry {
                resource_type: acl_cstr(rd_kafka_ResourceType_name(rd_kafka_AclBinding_restype(
                    acl,
                )))
                .unwrap_or_default(),
                name: acl_cstr(rd_kafka_AclBinding_name(acl)),
                pattern_type: acl_cstr(rd_kafka_ResourcePatternType_name(
                    rd_kafka_AclBinding_resource_pattern_type(acl),
                ))
                .unwrap_or_default(),
                principal: acl_cstr(rd_kafka_AclBinding_principal(acl)),
                host: acl_cstr(rd_kafka_AclBinding_host(acl)),
                operation: acl_cstr(rd_kafka_AclOperation_name(rd_kafka_AclBinding_operation(
                    acl,
                )))
                .unwrap_or_default(),
                permission_type: acl_cstr(rd_kafka_AclPermissionType_name(
                    rd_kafka_AclBinding_permission_type(acl),
                ))
                .unwrap_or_default(),
            });
        }
        rd_kafka_event_destroy(event);
        output.sort_unstable_by(|left, right| {
            left.name
                .cmp(&right.name)
                .then(left.principal.cmp(&right.principal))
        });
        Ok(output)
    }
}

#[tauri::command]
pub async fn kafka_acls(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
) -> Result<Vec<AclEntry>, String> {
    let config = connect(&state, id, revision, false).await?;
    tauri::async_runtime::spawn_blocking(move || describe_acls(config))
        .await
        .map_err(|_| "Kafka ACL 读取任务已停止")?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScramUser {
    user: String,
    mechanisms: Vec<String>,
    iterations: Vec<i32>,
}

fn scram_mechanism_name(mechanism: rdkafka::bindings::rd_kafka_ScramMechanism_t) -> &'static str {
    match mechanism {
        rdkafka::bindings::rd_kafka_ScramMechanism_t::RD_KAFKA_SCRAM_MECHANISM_SHA_256 => {
            "SCRAM-SHA-256"
        }
        rdkafka::bindings::rd_kafka_ScramMechanism_t::RD_KAFKA_SCRAM_MECHANISM_SHA_512 => {
            "SCRAM-SHA-512"
        }
        _ => "UNKNOWN",
    }
}

fn scram_mechanism(value: &str) -> Option<rdkafka::bindings::rd_kafka_ScramMechanism_t> {
    match value {
        "SCRAM-SHA-256" => {
            Some(rdkafka::bindings::rd_kafka_ScramMechanism_t::RD_KAFKA_SCRAM_MECHANISM_SHA_256)
        }
        "SCRAM-SHA-512" => {
            Some(rdkafka::bindings::rd_kafka_ScramMechanism_t::RD_KAFKA_SCRAM_MECHANISM_SHA_512)
        }
        _ => None,
    }
}

fn scram_users(config: ClientConfig) -> Result<Vec<ScramUser>, String> {
    use rdkafka::bindings::{
        rd_kafka_AdminOptions_destroy, rd_kafka_AdminOptions_new,
        rd_kafka_AdminOptions_set_request_timeout, rd_kafka_DescribeUserScramCredentials,
        rd_kafka_DescribeUserScramCredentials_result_descriptions,
        rd_kafka_UserScramCredentialsDescription_scramcredentialinfo,
        rd_kafka_UserScramCredentialsDescription_scramcredentialinfo_count,
        rd_kafka_UserScramCredentialsDescription_user,
        rd_kafka_admin_op_t::RD_KAFKA_ADMIN_OP_DESCRIBEUSERSCRAMCREDENTIALS,
        rd_kafka_event_DescribeUserScramCredentials_result, rd_kafka_event_destroy,
        rd_kafka_event_error, rd_kafka_queue_destroy, rd_kafka_queue_new, rd_kafka_queue_poll,
        rd_kafka_resp_err_t::RD_KAFKA_RESP_ERR_NO_ERROR,
    };
    let admin: Admin = config.create().map_err(client_error)?;
    let client = admin.inner().native_ptr();
    unsafe {
        let mut error_buffer = vec![0_i8; 256];
        let options =
            rd_kafka_AdminOptions_new(client, RD_KAFKA_ADMIN_OP_DESCRIBEUSERSCRAMCREDENTIALS);
        let queue = rd_kafka_queue_new(client);
        if options.is_null()
            || queue.is_null()
            || rd_kafka_AdminOptions_set_request_timeout(
                options,
                TIMEOUT.as_millis() as i32,
                error_buffer.as_mut_ptr(),
                error_buffer.len(),
            ) != RD_KAFKA_RESP_ERR_NO_ERROR
        {
            if !queue.is_null() {
                rd_kafka_queue_destroy(queue);
            }
            if !options.is_null() {
                rd_kafka_AdminOptions_destroy(options);
            }
            return Err("无法创建 SCRAM 用户查询请求".into());
        }
        rd_kafka_DescribeUserScramCredentials(client, std::ptr::null_mut(), 0, options, queue);
        rd_kafka_AdminOptions_destroy(options);
        let event = rd_kafka_queue_poll(queue, TIMEOUT.as_millis() as i32 + 1000);
        rd_kafka_queue_destroy(queue);
        if event.is_null() {
            return Err("SCRAM 用户查询超时".into());
        }
        let event_error = rd_kafka_event_error(event);
        if event_error != RD_KAFKA_RESP_ERR_NO_ERROR {
            rd_kafka_event_destroy(event);
            return Err(format!("SCRAM 用户查询失败：{event_error:?}"));
        }
        let result = rd_kafka_event_DescribeUserScramCredentials_result(event);
        let mut count = 0;
        let descriptions =
            rd_kafka_DescribeUserScramCredentials_result_descriptions(result, &mut count);
        let mut users = Vec::with_capacity(count);
        for index in 0..count {
            let description = *descriptions.add(index);
            if description.is_null() {
                continue;
            }
            let Some(user) = acl_cstr(rd_kafka_UserScramCredentialsDescription_user(description))
            else {
                continue;
            };
            let credential_count =
                rd_kafka_UserScramCredentialsDescription_scramcredentialinfo_count(description);
            let mut mechanisms = Vec::with_capacity(credential_count);
            let mut iterations = Vec::with_capacity(credential_count);
            for credential_index in 0..credential_count {
                let credential = rd_kafka_UserScramCredentialsDescription_scramcredentialinfo(
                    description,
                    credential_index,
                );
                if credential.is_null() {
                    continue;
                }
                mechanisms.push(
                    scram_mechanism_name(
                        rdkafka::bindings::rd_kafka_ScramCredentialInfo_mechanism(credential),
                    )
                    .to_owned(),
                );
                iterations.push(rdkafka::bindings::rd_kafka_ScramCredentialInfo_iterations(
                    credential,
                ));
            }
            users.push(ScramUser {
                user,
                mechanisms,
                iterations,
            });
        }
        rd_kafka_event_destroy(event);
        users.sort_unstable_by(|left, right| left.user.cmp(&right.user));
        Ok(users)
    }
}

#[tauri::command]
pub async fn kafka_scram_users(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
) -> Result<Vec<ScramUser>, String> {
    let config = connect(&state, id, revision, false).await?;
    tauri::async_runtime::spawn_blocking(move || scram_users(config))
        .await
        .map_err(|_| "SCRAM 用户读取任务已停止")?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScramUserRequest {
    user: String,
    mechanism: String,
    password: Option<String>,
    iterations: Option<i32>,
    delete: bool,
}

fn alter_scram_user(config: ClientConfig, request: ScramUserRequest) -> Result<(), String> {
    use rdkafka::bindings::{
        rd_kafka_AdminOptions_destroy, rd_kafka_AdminOptions_new,
        rd_kafka_AdminOptions_set_request_timeout, rd_kafka_AlterUserScramCredentials,
        rd_kafka_AlterUserScramCredentials_result_response_error,
        rd_kafka_AlterUserScramCredentials_result_responses,
        rd_kafka_UserScramCredentialAlteration_destroy_array,
        rd_kafka_UserScramCredentialDeletion_new, rd_kafka_UserScramCredentialUpsertion_new,
        rd_kafka_admin_op_t::RD_KAFKA_ADMIN_OP_ALTERUSERSCRAMCREDENTIALS,
        rd_kafka_event_AlterUserScramCredentials_result, rd_kafka_event_destroy,
        rd_kafka_event_error, rd_kafka_queue_destroy, rd_kafka_queue_new, rd_kafka_queue_poll,
        rd_kafka_resp_err_t::RD_KAFKA_RESP_ERR_NO_ERROR,
    };
    if request.user.is_empty()
        || request.user.len() > 256
        || request.user.chars().any(char::is_control)
    {
        return Err("SCRAM 用户名无效".into());
    }
    let mechanism = scram_mechanism(&request.mechanism).ok_or("SCRAM 机制无效")?;
    if !request.delete
        && request
            .password
            .as_ref()
            .is_none_or(|value| value.is_empty() || value.len() > 4096)
    {
        return Err("SCRAM 密码无效".into());
    }
    let user = std::ffi::CString::new(request.user).map_err(|_| "SCRAM 用户名无效")?;
    let password = request.password.unwrap_or_default().into_bytes();
    let iterations = request.iterations.unwrap_or(4096);
    if !(4096..=1_000_000).contains(&iterations) {
        return Err("SCRAM iterations 必须在 4096–1000000 之间".into());
    }
    unsafe {
        let alteration = if request.delete {
            rd_kafka_UserScramCredentialDeletion_new(user.as_ptr(), mechanism)
        } else {
            rd_kafka_UserScramCredentialUpsertion_new(
                user.as_ptr(),
                mechanism,
                iterations,
                password.as_ptr(),
                password.len(),
                std::ptr::null(),
                0,
            )
        };
        if alteration.is_null() {
            return Err("无法创建 SCRAM 用户变更".into());
        }
        let mut alterations = vec![alteration];
        let admin: Admin = config.create().map_err(client_error)?;
        let client = admin.inner().native_ptr();
        let mut error_buffer = vec![0_i8; 256];
        let options =
            rd_kafka_AdminOptions_new(client, RD_KAFKA_ADMIN_OP_ALTERUSERSCRAMCREDENTIALS);
        let queue = rd_kafka_queue_new(client);
        if options.is_null()
            || queue.is_null()
            || rd_kafka_AdminOptions_set_request_timeout(
                options,
                TIMEOUT.as_millis() as i32,
                error_buffer.as_mut_ptr(),
                error_buffer.len(),
            ) != RD_KAFKA_RESP_ERR_NO_ERROR
        {
            if !queue.is_null() {
                rd_kafka_queue_destroy(queue);
            }
            if !options.is_null() {
                rd_kafka_AdminOptions_destroy(options);
            }
            rd_kafka_UserScramCredentialAlteration_destroy_array(
                alterations.as_mut_ptr(),
                alterations.len(),
            );
            return Err("无法创建 SCRAM 用户变更请求".into());
        }
        rd_kafka_AlterUserScramCredentials(
            client,
            alterations.as_mut_ptr(),
            alterations.len(),
            options,
            queue,
        );
        rd_kafka_AdminOptions_destroy(options);
        rd_kafka_UserScramCredentialAlteration_destroy_array(
            alterations.as_mut_ptr(),
            alterations.len(),
        );
        let event = rd_kafka_queue_poll(queue, TIMEOUT.as_millis() as i32 + 1000);
        rd_kafka_queue_destroy(queue);
        if event.is_null() {
            return Err("SCRAM 用户变更超时".into());
        }
        let event_error = rd_kafka_event_error(event);
        if event_error != RD_KAFKA_RESP_ERR_NO_ERROR {
            rd_kafka_event_destroy(event);
            return Err(format!("SCRAM 用户变更失败：{event_error:?}"));
        }
        let result = rd_kafka_event_AlterUserScramCredentials_result(event);
        let mut count = 0;
        let responses = rd_kafka_AlterUserScramCredentials_result_responses(result, &mut count);
        if count != 1 || responses.is_null() {
            rd_kafka_event_destroy(event);
            return Err("SCRAM 用户变更未返回结果".into());
        }
        let error = rd_kafka_AlterUserScramCredentials_result_response_error(*responses);
        let output = if error.is_null() {
            Ok(())
        } else {
            Err("Kafka 拒绝 SCRAM 用户变更".into())
        };
        rd_kafka_event_destroy(event);
        output
    }
}

#[tauri::command]
pub async fn kafka_scram_user(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    request: ScramUserRequest,
) -> Result<(), String> {
    let config = connect(&state, id, revision, true).await?;
    tauri::async_runtime::spawn_blocking(move || alter_scram_user(config, request))
        .await
        .map_err(|_| "SCRAM 用户变更任务已停止")?
}

async fn http_context(
    state: &Connections,
    id: String,
    revision: u64,
) -> Result<(KafkaSettings, Option<Vec<u8>>), String> {
    let store = state.store.clone();
    tokio::task::spawn_blocking(move || {
        let resolved = store.resolve(&id, revision)?;
        let ProfileSettings::Kafka(settings) = resolved.profile.settings else {
            return Err("连接类型不是 Kafka".into());
        };
        Ok((settings, resolved.secret))
    })
    .await
    .map_err(|_| "Kafka HTTP 配置读取任务已停止")?
}

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "Kafka HTTP 客户端创建失败".into())
}

fn http_auth(settings: &KafkaSettings, secret: Option<Vec<u8>>) -> Result<Option<String>, String> {
    if !settings.uses_sasl() {
        return Ok(None);
    }
    String::from_utf8(secret.ok_or("此连接尚无密码，请编辑后保存")?)
        .map(Some)
        .map_err(|_| "Kafka 密码格式无效".into())
}

fn path_segment(value: &str) -> String {
    value.bytes().fold(String::new(), |mut output, byte| {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            output.push(byte as char);
        } else {
            output.push_str(&format!("%{byte:02X}"));
        }
        output
    })
}

fn auth_request(
    request: reqwest::RequestBuilder,
    settings: &KafkaSettings,
    auth: Option<&str>,
) -> reqwest::RequestBuilder {
    match auth {
        Some(password) => request.basic_auth(&settings.username, Some(password)),
        None => request,
    }
}

fn http_endpoint(base: &str, path: &str) -> Result<url::Url, String> {
    if !valid_http_endpoint(base) {
        return Err("Kafka HTTP 地址未配置或无效".into());
    }
    url::Url::parse(base)
        .and_then(|url| url.join(path))
        .map_err(|_| "Kafka HTTP 地址无效".into())
}

async fn schema_response(response: reqwest::Response) -> Result<serde_json::Value, String> {
    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|_| "Schema Registry 响应读取失败")?;
    if !status.is_success() {
        return Err(format!("Schema Registry 返回 HTTP {}", status.as_u16()));
    }
    serde_json::from_str(&body).map_err(|_| "Schema Registry 返回了无效 JSON".into())
}

#[tauri::command]
pub async fn kafka_schema_subjects(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
) -> Result<Vec<String>, String> {
    let (settings, secret) = http_context(&state, id, revision).await?;
    let client = http_client()?;
    let auth = http_auth(&settings, secret)?;
    let response = auth_request(
        client.get(http_endpoint(&settings.schema_registry_url, "subjects")?),
        &settings,
        auth.as_deref(),
    )
    .send()
    .await
    .map_err(|_| "Schema Registry 请求失败")?;
    let value = schema_response(response).await?;
    let subjects = value
        .as_array()
        .ok_or("Schema Registry subjects 响应格式无效")?
        .iter()
        .map(|item| {
            item.as_str()
                .map(str::to_owned)
                .ok_or("Schema Registry subject 格式无效")
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(subjects)
}

#[tauri::command]
pub async fn kafka_schema_versions(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    subject: String,
) -> Result<Vec<i64>, String> {
    if subject.is_empty() || subject.len() > 512 || subject.chars().any(char::is_control) {
        return Err("Schema subject 无效".into());
    }
    let (settings, secret) = http_context(&state, id, revision).await?;
    let client = http_client()?;
    let auth = http_auth(&settings, secret)?;
    let path = format!("subjects/{}/versions", path_segment(&subject));
    let response = auth_request(
        client.get(http_endpoint(&settings.schema_registry_url, &path)?),
        &settings,
        auth.as_deref(),
    )
    .send()
    .await
    .map_err(|_| "Schema Registry 请求失败")?;
    let value = schema_response(response).await?;
    value
        .as_array()
        .ok_or("Schema Registry 版本响应格式无效")?
        .iter()
        .map(|item| {
            item.as_i64()
                .ok_or_else(|| "Schema Registry 版本格式无效".to_string())
        })
        .collect()
}

#[tauri::command]
pub async fn kafka_schema_get(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    subject: String,
    version: String,
) -> Result<serde_json::Value, String> {
    if subject.is_empty()
        || subject.len() > 512
        || subject.chars().any(char::is_control)
        || version.is_empty()
        || version.len() > 32
    {
        return Err("Schema subject 或版本无效".into());
    }
    let (settings, secret) = http_context(&state, id, revision).await?;
    let client = http_client()?;
    let auth = http_auth(&settings, secret)?;
    let path = format!(
        "subjects/{}/versions/{}",
        path_segment(&subject),
        path_segment(&version)
    );
    let response = auth_request(
        client.get(http_endpoint(&settings.schema_registry_url, &path)?),
        &settings,
        auth.as_deref(),
    )
    .send()
    .await
    .map_err(|_| "Schema Registry 请求失败")?;
    schema_response(response).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SchemaRegisterRequest {
    subject: String,
    schema: String,
    schema_type: Option<String>,
}

#[tauri::command]
pub async fn kafka_schema_register(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    request: SchemaRegisterRequest,
) -> Result<i64, String> {
    if request.subject.is_empty()
        || request.subject.len() > 512
        || request.subject.chars().any(char::is_control)
        || request.schema.is_empty()
        || request.schema.len() > 1024 * 1024
        || request
            .schema_type
            .as_ref()
            .is_some_and(|value| !["AVRO", "JSON", "PROTOBUF"].contains(&value.as_str()))
    {
        return Err("Schema subject、类型或内容无效".into());
    }
    let (settings, secret) = http_context(&state, id, revision).await?;
    let client = http_client()?;
    let auth = http_auth(&settings, secret)?;
    let path = format!("subjects/{}/versions", path_segment(&request.subject));
    let mut body = serde_json::json!({"schema": request.schema});
    if let Some(schema_type) = request.schema_type {
        body["schemaType"] = schema_type.into();
    }
    let response = auth_request(
        client
            .post(http_endpoint(&settings.schema_registry_url, &path)?)
            .json(&body),
        &settings,
        auth.as_deref(),
    )
    .send()
    .await
    .map_err(|_| "Schema Registry 请求失败")?;
    let value = schema_response(response).await?;
    value
        .get("id")
        .and_then(serde_json::Value::as_i64)
        .ok_or("Schema Registry 未返回版本 ID".into())
}

#[tauri::command]
pub async fn kafka_schema_delete(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    subject: String,
) -> Result<Vec<i64>, String> {
    if subject.is_empty() || subject.len() > 512 || subject.chars().any(char::is_control) {
        return Err("Schema subject 无效".into());
    }
    let (settings, secret) = http_context(&state, id, revision).await?;
    let client = http_client()?;
    let auth = http_auth(&settings, secret)?;
    let path = format!("subjects/{}", path_segment(&subject));
    let response = auth_request(
        client.delete(http_endpoint(&settings.schema_registry_url, &path)?),
        &settings,
        auth.as_deref(),
    )
    .send()
    .await
    .map_err(|_| "Schema Registry 请求失败")?;
    let value = schema_response(response).await?;
    value
        .as_array()
        .ok_or("Schema Registry 删除响应格式无效")?
        .iter()
        .map(|item| item.as_i64().ok_or("Schema Registry 版本格式无效".into()))
        .collect()
}

fn connect_path(name: &str, suffix: &str) -> Result<String, String> {
    if name.is_empty() || name.len() > 512 || name.chars().any(char::is_control) {
        return Err("Kafka Connect 名称无效".into());
    }
    Ok(format!("connectors/{}/{}", path_segment(name), suffix))
}

#[tauri::command]
pub async fn kafka_connectors(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
) -> Result<Vec<String>, String> {
    let (settings, secret) = http_context(&state, id, revision).await?;
    let client = http_client()?;
    let auth = http_auth(&settings, secret)?;
    let response = auth_request(
        client.get(http_endpoint(&settings.connect_url, "connectors")?),
        &settings,
        auth.as_deref(),
    )
    .send()
    .await
    .map_err(|_| "Kafka Connect 请求失败")?;
    let value = schema_response(response).await?;
    value
        .as_array()
        .ok_or("Kafka Connect connectors 响应格式无效")?
        .iter()
        .map(|item| {
            item.as_str()
                .map(str::to_owned)
                .ok_or_else(|| "Kafka Connect connector 名称无效".to_string())
        })
        .collect()
}

async fn connect_get(
    state: &Connections,
    id: String,
    revision: u64,
    name: String,
    suffix: &str,
) -> Result<serde_json::Value, String> {
    let path = connect_path(&name, suffix)?;
    let (settings, secret) = http_context(state, id, revision).await?;
    let client = http_client()?;
    let auth = http_auth(&settings, secret)?;
    let response = auth_request(
        client.get(http_endpoint(&settings.connect_url, &path)?),
        &settings,
        auth.as_deref(),
    )
    .send()
    .await
    .map_err(|_| "Kafka Connect 请求失败")?;
    schema_response(response).await
}

#[tauri::command]
pub async fn kafka_connector_detail(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    name: String,
) -> Result<serde_json::Value, String> {
    connect_get(&state, id, revision, name, "").await
}

#[tauri::command]
pub async fn kafka_connector_config(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    name: String,
) -> Result<serde_json::Value, String> {
    connect_get(&state, id, revision, name, "config").await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectorConfigRequest {
    name: String,
    config: serde_json::Value,
}

#[tauri::command]
pub async fn kafka_connector_put_config(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    request: ConnectorConfigRequest,
) -> Result<serde_json::Value, String> {
    if !request.config.is_object() {
        return Err("Kafka Connect 配置必须是 JSON 对象".into());
    }
    let path = connect_path(&request.name, "config")?;
    let (settings, secret) = http_context(&state, id, revision).await?;
    let client = http_client()?;
    let auth = http_auth(&settings, secret)?;
    let response = auth_request(
        client
            .put(http_endpoint(&settings.connect_url, &path)?)
            .json(&request.config),
        &settings,
        auth.as_deref(),
    )
    .send()
    .await
    .map_err(|_| "Kafka Connect 请求失败")?;
    schema_response(response).await
}

async fn connect_post(
    state: &Connections,
    id: String,
    revision: u64,
    name: String,
    suffix: &str,
) -> Result<(), String> {
    let path = connect_path(&name, suffix)?;
    let (settings, secret) = http_context(state, id, revision).await?;
    let client = http_client()?;
    let auth = http_auth(&settings, secret)?;
    let response = auth_request(
        client.post(http_endpoint(&settings.connect_url, &path)?),
        &settings,
        auth.as_deref(),
    )
    .send()
    .await
    .map_err(|_| "Kafka Connect 请求失败")?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(format!(
            "Kafka Connect 返回 HTTP {}",
            response.status().as_u16()
        ))
    }
}

#[tauri::command]
pub async fn kafka_connector_restart(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    name: String,
) -> Result<(), String> {
    connect_post(&state, id, revision, name, "restart").await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectorTaskRequest {
    name: String,
    task: u32,
}

#[tauri::command]
pub async fn kafka_connector_restart_task(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    request: ConnectorTaskRequest,
) -> Result<(), String> {
    if request.task > 10000 {
        return Err("Kafka Connect task 编号无效".into());
    }
    connect_post(
        &state,
        id,
        revision,
        request.name,
        &format!("tasks/{}/restart", request.task),
    )
    .await
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum TopicMutation {
    Create {
        partitions: i32,
        replication: i32,
        configs: BTreeMap<String, String>,
    },
    Expand {
        partitions: usize,
    },
    Delete {
        confirmation: String,
    },
    Configure {
        key: String,
        value: Option<String>,
    },
}

#[tauri::command]
pub async fn kafka_mutate_topic(
    state: tauri::State<'_, Arc<Connections>>,
    id: String,
    revision: u64,
    topic: String,
    mutation: TopicMutation,
) -> Result<(), String> {
    validate_topic(&topic)?;
    if topic.starts_with("__") {
        return Err("内部 Topic 不支持通过 OpsPier 修改".into());
    }
    let config = connect(&state, id, revision, true).await?;
    mutate_topic(config, topic, mutation).await
}

async fn mutate_topic(
    config: ClientConfig,
    topic: String,
    mutation: TopicMutation,
) -> Result<(), String> {
    let admin: Admin = config.create().map_err(client_error)?;
    let (result, expected_partitions) = match mutation {
        TopicMutation::Create {
            partitions,
            replication,
            configs,
        } => {
            if !(1..=10000).contains(&partitions)
                || !(1..=100).contains(&replication)
                || configs.len() > 100
                || configs
                    .iter()
                    .any(|(key, value)| !valid_config(key, Some(value)))
            {
                return Err("Topic 分区、副本或配置值无效".into());
            }
            let mut new_topic =
                NewTopic::new(&topic, partitions, TopicReplication::Fixed(replication));
            for (key, value) in &configs {
                new_topic = new_topic.set(key, value);
            }
            (
                admin.create_topics([&new_topic], &admin_options()).await,
                Some(partitions as usize),
            )
        }
        TopicMutation::Expand { partitions } => {
            if !(2..=10000).contains(&partitions) {
                return Err("扩容后的总分区数须为 2–10000".into());
            }
            let result = admin
                .create_partitions([&NewPartitions::new(&topic, partitions)], &admin_options())
                .await;
            (result, Some(partitions))
        }
        TopicMutation::Configure { key, value } => {
            let target = topic.clone();
            let key_to_write = key.clone();
            let value_to_write = value.clone();
            let admin = tauri::async_runtime::spawn_blocking(move || {
                configure_topic(&admin, &target, &key_to_write, value_to_write.as_deref())?;
                Ok::<_, String>(admin)
            })
            .await
            .map_err(|_| "Kafka Topic 配置任务已停止")??;
            return read_config_change(&admin, &topic, &key, value.as_deref()).await;
        }
        TopicMutation::Delete { confirmation } => {
            if topic != confirmation {
                return Err("删除 Topic 时须重新输入准确的 Topic 名称".into());
            }
            (admin.delete_topics(&[&topic], &admin_options()).await, None)
        }
    };
    let result =
        result.map_err(|error| format!("{}。请刷新 Topic 确认状态。", client_error(error)))?;
    match result.into_iter().next() {
        Some(Ok(_)) => tauri::async_runtime::spawn_blocking(move || {
            read_partition_change(&admin, &topic, expected_partitions)
        })
        .await
        .map_err(|_| "Kafka Topic 读回任务已停止")?,
        Some(Err((_, error))) => Err(format!(
            "Kafka 未确认 Topic 操作：{error:?}。请刷新 Topic 确认状态。"
        )),
        None => Err("未收到 Kafka 操作结果，请刷新集群确认状态".into()),
    }
}

const READBACK_PENDING: &str = "Broker 已确认变更，暂未读回预期结果，请刷新 Topic 确认状态";

fn read_partition_change(
    admin: &Admin,
    topic: &str,
    expected: Option<usize>,
) -> Result<(), String> {
    use rdkafka::bindings::rd_kafka_resp_err_t::RD_KAFKA_RESP_ERR_UNKNOWN_TOPIC_OR_PART;
    let deadline = Instant::now() + TIMEOUT;
    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if let Ok(metadata) = admin.inner().fetch_metadata(Some(topic), remaining) {
            let found = metadata.topics().iter().find(|item| item.name() == topic);
            let matched = match expected {
                Some(count) => found
                    .is_some_and(|item| item.error().is_none() && item.partitions().len() == count),
                None => found.is_some_and(|item| {
                    item.error() == Some(RD_KAFKA_RESP_ERR_UNKNOWN_TOPIC_OR_PART)
                }),
            };
            if matched {
                return Ok(());
            }
        }
        std::thread::sleep(
            Duration::from_millis(100).min(deadline.saturating_duration_since(Instant::now())),
        );
    }
    Err(READBACK_PENDING.into())
}

async fn read_config_change(
    admin: &Admin,
    topic: &str,
    key: &str,
    expected: Option<&str>,
) -> Result<(), String> {
    use rdkafka::admin::ConfigSource;
    let deadline = Instant::now() + TIMEOUT;
    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if let Ok(config) = describe_topic_config(admin, topic, remaining).await
            && let Some(entry) = config.entries.iter().find(|entry| entry.name == key)
        {
            let dynamic = matches!(entry.source, ConfigSource::DynamicTopic);
            if match expected {
                Some(value) => {
                    dynamic && (entry.is_sensitive || entry.value.as_deref() == Some(value))
                }
                None => !dynamic,
            } {
                return Ok(());
            }
        }
        tokio::time::sleep(
            Duration::from_millis(100).min(deadline.saturating_duration_since(Instant::now())),
        )
        .await;
    }
    Err(READBACK_PENDING.into())
}

fn valid_config(key: &str, value: Option<&str>) -> bool {
    !key.is_empty()
        && key.len() <= 256
        && !key.chars().any(char::is_whitespace)
        && !key.contains('\0')
        && value.is_none_or(|value| value.len() <= 8192 && !value.contains('\0'))
}

fn configure_topic(
    admin: &Admin,
    topic: &str,
    key: &str,
    value: Option<&str>,
) -> Result<(), String> {
    use rdkafka::bindings::{
        rd_kafka_AdminOptions_destroy, rd_kafka_AdminOptions_new,
        rd_kafka_AdminOptions_set_request_timeout, rd_kafka_AlterConfigOpType_t as Op,
        rd_kafka_ConfigResource_add_incremental_config, rd_kafka_ConfigResource_destroy,
        rd_kafka_ConfigResource_error, rd_kafka_ConfigResource_new,
        rd_kafka_IncrementalAlterConfigs, rd_kafka_IncrementalAlterConfigs_result_resources,
        rd_kafka_ResourceType_t::RD_KAFKA_RESOURCE_TOPIC,
        rd_kafka_admin_op_t::RD_KAFKA_ADMIN_OP_INCREMENTALALTERCONFIGS, rd_kafka_error_code,
        rd_kafka_error_destroy, rd_kafka_event_IncrementalAlterConfigs_result,
        rd_kafka_event_destroy, rd_kafka_event_error, rd_kafka_queue_destroy, rd_kafka_queue_new,
        rd_kafka_queue_poll, rd_kafka_resp_err_t::RD_KAFKA_RESP_ERR_NO_ERROR,
    };
    use std::{ffi::CString, ptr};

    if !valid_config(key, value) {
        return Err("Kafka 配置键或值无效".into());
    }
    let cstring =
        |value: &str| CString::new(value).map_err(|_| "Kafka Topic 或配置包含无效字符".to_string());
    let topic = cstring(topic)?;
    let key = cstring(key)?;
    let value = value.map(cstring).transpose()?;
    let (operation, value_ptr) = match &value {
        Some(value) => (Op::RD_KAFKA_ALTER_CONFIG_OP_TYPE_SET, value.as_ptr()),
        None => (Op::RD_KAFKA_ALTER_CONFIG_OP_TYPE_DELETE, ptr::null()),
    };
    let client = admin.inner().native_ptr();
    let timeout_ms = TIMEOUT.as_millis() as i32;

    // The client owns the Kafka handle. librdkafka copies the request inputs and retains the
    // queue before returning from submission. The result resources borrow from the event.
    unsafe {
        let mut resource = rd_kafka_ConfigResource_new(RD_KAFKA_RESOURCE_TOPIC, topic.as_ptr());
        if resource.is_null() {
            return Err("无法创建 Kafka Topic 配置请求".into());
        }
        let error = rd_kafka_ConfigResource_add_incremental_config(
            resource,
            key.as_ptr(),
            operation,
            value_ptr,
        );
        if !error.is_null() {
            let code = rd_kafka_error_code(error);
            rd_kafka_error_destroy(error);
            rd_kafka_ConfigResource_destroy(resource);
            return Err(format!("Kafka 拒绝配置变更：{code:?}"));
        }

        let options = rd_kafka_AdminOptions_new(client, RD_KAFKA_ADMIN_OP_INCREMENTALALTERCONFIGS);
        let queue = rd_kafka_queue_new(client);
        let submitted = !queue.is_null()
            && !options.is_null()
            && rd_kafka_AdminOptions_set_request_timeout(options, timeout_ms, ptr::null_mut(), 0)
                == RD_KAFKA_RESP_ERR_NO_ERROR;
        if submitted {
            rd_kafka_IncrementalAlterConfigs(client, &mut resource, 1, options, queue);
        }
        rd_kafka_ConfigResource_destroy(resource);
        if !options.is_null() {
            rd_kafka_AdminOptions_destroy(options);
        }
        let event = if submitted {
            rd_kafka_queue_poll(queue, timeout_ms + 1000)
        } else {
            ptr::null_mut()
        };
        if !queue.is_null() {
            rd_kafka_queue_destroy(queue);
        }
        if event.is_null() {
            return Err("未收到 Kafka 配置变更结果，请刷新 Topic 确认状态".into());
        }

        let event_error = rd_kafka_event_error(event);
        let outcome = if event_error != RD_KAFKA_RESP_ERR_NO_ERROR {
            Err(format!(
                "Kafka 配置变更失败：{event_error:?}。请刷新 Topic 确认状态。"
            ))
        } else {
            let response = rd_kafka_event_IncrementalAlterConfigs_result(event);
            let mut count = 0;
            let resources = if response.is_null() {
                ptr::null_mut()
            } else {
                rd_kafka_IncrementalAlterConfigs_result_resources(response, &mut count)
            };
            if count == 1 && !resources.is_null() && !(*resources).is_null() {
                let resource_error = rd_kafka_ConfigResource_error(*resources);
                if resource_error == RD_KAFKA_RESP_ERR_NO_ERROR {
                    Ok(())
                } else {
                    Err(format!("Kafka 拒绝配置变更：{resource_error:?}"))
                }
            } else {
                Err("Kafka 没有返回 Topic 配置结果，请刷新 Topic 确认状态".into())
            }
        };
        rd_kafka_event_destroy(event);
        outcome
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(bootstrap_servers: String) -> KafkaSettings {
        KafkaSettings {
            bootstrap_servers,
            security_protocol: "PLAINTEXT".into(),
            sasl_mechanism: String::new(),
            username: String::new(),
            ca_file: String::new(),
            read_only: true,
            schema_registry_url: String::new(),
            connect_url: String::new(),
        }
    }

    #[test]
    fn profile_and_preview_are_bounded() {
        assert!(settings("kafka-1:9092,[::1]:9092".into()).valid());
        for invalid in [
            "https://kafka:9092",
            "user@kafka:9092",
            "kafka:0",
            "kafka:65536",
            "::1:9092",
            "kafka:9092,",
        ] {
            assert!(!settings(invalid.into()).valid(), "{invalid}");
        }
        assert!(validate_topic("kafka.topic-1_a").is_ok());
        assert!(validate_topic("..").is_err());
        assert!(validate_topic("kafka/topic").is_err());

        let mut data = vec![b'x'; PREVIEW_BYTES - 1];
        data.extend_from_slice("中".as_bytes());
        let rendered = preview(&data);
        assert!(rendered.truncated);
        assert_eq!(rendered.encoding, "utf8");
        assert_eq!(rendered.text.len(), PREVIEW_BYTES - 1);
        assert_eq!(preview(&[0xff]).encoding, "base64");
    }

    #[tokio::test]
    #[ignore = "requires a disposable Kafka broker listening on loopback"]
    async fn isolated_broker_topic_lifecycle() {
        use crate::profiles::{CredentialChange, ProfileDraft};
        use rdkafka::producer::{BaseProducer, BaseRecord, Producer};

        let bootstrap = std::env::var("OPSPIER_KAFKA_TEST_BROKER").unwrap();
        assert!(
            bootstrap
                .strip_prefix("127.0.0.1:")
                .is_some_and(|port| port.parse::<u16>().is_ok())
        );
        let settings = settings(bootstrap);
        let config = settings.client(None).unwrap();
        let initial = cluster(config.clone()).unwrap();
        assert!(initial.cluster_id.is_some());
        assert_eq!(initial.controller_id, Some(1));
        assert_eq!(initial.brokers.len(), 1);

        let temp = tempfile::tempdir().unwrap();
        let connections = Connections::open(temp.path().join("profiles.json")).unwrap();
        let profile = connections
            .store
            .save(
                ProfileDraft {
                    id: None,
                    expected_revision: None,
                    name: "Kafka smoke".into(),
                    settings: ProfileSettings::Kafka(settings),
                },
                CredentialChange::Remove,
            )
            .unwrap()
            .profile
            .unwrap();
        assert!(
            connect(&connections, profile.id.clone(), profile.revision, true)
                .await
                .is_err()
        );
        assert!(
            connect(&connections, profile.id, profile.revision, false)
                .await
                .is_ok()
        );

        let topic = format!("opspier-smoke-{}", uuid::Uuid::new_v4());
        mutate_topic(
            config.clone(),
            topic.clone(),
            TopicMutation::Create {
                partitions: 1,
                replication: 1,
                configs: BTreeMap::from([
                    ("retention.ms".into(), "600000".into()),
                    ("segment.bytes".into(), "1048576".into()),
                ]),
            },
        )
        .await
        .unwrap();

        let producer: BaseProducer = config.create().unwrap();
        producer
            .send(
                BaseRecord::to(&topic)
                    .partition(0)
                    .key("演示")
                    .payload(&[0xff, 1]),
            )
            .unwrap();
        producer
            .send(
                BaseRecord::to(&topic)
                    .partition(0)
                    .key("第二条")
                    .payload("你好"),
            )
            .unwrap();
        producer.flush(TIMEOUT).unwrap();

        let page = messages(
            config.clone(),
            MessageRequest {
                topic: topic.clone(),
                partition: 0,
                offset: Some("0".into()),
                limit: 1,
                key_contains: None,
                value_contains: None,
                timestamp_from: None,
                timestamp_to: None,
            },
        )
        .unwrap();
        assert_eq!(page.low, "0");
        assert_eq!(page.high, "2");
        assert_eq!(page.next_offset.as_deref(), Some("1"));
        assert_eq!(page.records[0].value.as_ref().unwrap().encoding, "base64");
        let tail = messages(
            config.clone(),
            MessageRequest {
                topic: topic.clone(),
                partition: 0,
                offset: None,
                limit: 1,
                key_contains: None,
                value_contains: None,
                timestamp_from: None,
                timestamp_to: None,
            },
        )
        .unwrap();
        assert_eq!(tail.records[0].value.as_ref().unwrap().text, "你好");

        mutate_topic(
            config.clone(),
            topic.clone(),
            TopicMutation::Configure {
                key: "retention.ms".into(),
                value: Some("120000".into()),
            },
        )
        .await
        .unwrap();
        let admin: Admin = config.create().unwrap();
        let resource = ResourceSpecifier::Topic(&topic);
        let options = AdminOptions::new().request_timeout(Some(TIMEOUT));
        let describe = || async {
            admin
                .describe_configs([&resource], &options)
                .await
                .unwrap()
                .remove(0)
                .unwrap()
        };
        let configured = describe().await;
        let entries = configured.entry_map();
        assert_eq!(entries["retention.ms"].value.as_deref(), Some("120000"));
        assert_eq!(entries["segment.bytes"].value.as_deref(), Some("1048576"));

        mutate_topic(
            config.clone(),
            topic.clone(),
            TopicMutation::Configure {
                key: "retention.ms".into(),
                value: None,
            },
        )
        .await
        .unwrap();
        let reset = describe().await;
        assert_ne!(
            reset.entry_map()["retention.ms"].value.as_deref(),
            Some("120000")
        );
        assert_eq!(
            reset.entry_map()["segment.bytes"].value.as_deref(),
            Some("1048576")
        );

        mutate_topic(
            config.clone(),
            topic.clone(),
            TopicMutation::Expand { partitions: 2 },
        )
        .await
        .unwrap();
        let expanded = cluster(config.clone()).unwrap();
        assert_eq!(
            expanded
                .topics
                .iter()
                .find(|item| item.name == topic)
                .unwrap()
                .partitions,
            2
        );
        assert!(
            mutate_topic(
                config.clone(),
                topic.clone(),
                TopicMutation::Delete {
                    confirmation: "different-topic".into(),
                }
            )
            .await
            .is_err()
        );
        mutate_topic(
            config.clone(),
            topic.clone(),
            TopicMutation::Delete {
                confirmation: topic.clone(),
            },
        )
        .await
        .unwrap();
        assert!(
            !cluster(config)
                .unwrap()
                .topics
                .iter()
                .any(|item| item.name == topic)
        );
    }
}

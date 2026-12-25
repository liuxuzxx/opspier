export type KafkaProtocol = 'PLAINTEXT' | 'SSL' | 'SASL_PLAINTEXT' | 'SASL_SSL';
export type KafkaSettings = {
  driver: 'kafka';
  bootstrapServers: string;
  securityProtocol: KafkaProtocol;
  saslMechanism: '' | 'PLAIN' | 'SCRAM-SHA-256' | 'SCRAM-SHA-512';
  username: string;
  caFile: string;
  readOnly: boolean;
  schemaRegistryUrl: string;
  connectUrl: string;
};

export type KafkaConsumerGroup = {
  name: string;
  state: string;
  protocol: string;
  protocolType: string;
  members: number;
};

export type KafkaTopic = {
  name: string;
  partitions: number;
  replicationFactor: number | null;
  underReplicated: number;
  unavailable: number;
};

export type KafkaCluster = {
  clusterId: string | null;
  controllerId: number | null;
  brokers: {id: number; host: string; port: number}[];
  topics: KafkaTopic[];
};

export type KafkaBrokerDetails = {
  id: number;
  host: string;
  port: number;
  clusterId: string | null;
  controller: boolean;
  topicCount: number;
  partitionCount: number;
  leaderCount: number;
  replicaCount: number;
  isrCount: number;
  configs: {name: string; value: string | null; source: string; readOnly: boolean; sensitive: boolean}[];
  configError: string | null;
};

export type KafkaDetails = {
  partitions: {id: number; leader: number; replicas: number[]; isr: number[]; error: string | null}[];
  configs: {name: string; value: string | null; source: string; readOnly: boolean; sensitive: boolean}[];
  configError: string | null;
};

export type KafkaPreview = {
  text: string;
  totalBytes: number;
  encoding: 'utf8' | 'base64';
  truncated: boolean;
};

export type KafkaPage = {
  low: string;
  high: string;
  start: string;
  nextOffset: string | null;
  timedOut: boolean;
  records: {
    offset: string;
    timestampMs: number | null;
    key: KafkaPreview | null;
    value: KafkaPreview | null;
    headers: [string, KafkaPreview | null][];
    omittedHeaders: number;
  }[];
};

export type KafkaMutation =
  | {action: 'create'; partitions: number; replication: number; configs: Record<string, string>}
  | {action: 'expand'; partitions: number}
  | {action: 'delete'; confirmation: string}
  | {action: 'configure'; key: string; value: string | null};

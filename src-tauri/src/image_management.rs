use serde::{Deserialize, Serialize};
use std::{io::ErrorKind, path::Path, process::Stdio, time::Duration};
use tauri::State;
use tokio::{io::AsyncWriteExt, process::Command, sync::Mutex, time::timeout};
use url::Url;

const INSPECTION: Duration = Duration::from_secs(20);
const TRANSFER: Duration = Duration::from_secs(900);
const PROXY_VARIABLES: [&str; 8] = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "all_proxy",
];

#[derive(Default)]
pub struct ImageOperations(Mutex<()>);

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Runtime {
    Docker,
    Podman,
    Containerd,
}

#[derive(Deserialize)]
pub struct ImageEngine {
    runtime: Runtime,
    namespace: Option<String>,
}

#[derive(Default, Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryProxy {
    #[serde(default)]
    http_proxy: String,
    #[serde(default)]
    https_proxy: String,
    #[serde(default)]
    no_proxy: String,
}

impl RegistryProxy {
    fn validate(mut self) -> Result<Self, String> {
        for value in [&mut self.http_proxy, &mut self.https_proxy] {
            *value = value.trim().to_owned();
            if value.is_empty() {
                continue;
            }
            let url = Url::parse(value).map_err(|_| "代理地址格式无效")?;
            if !matches!(url.scheme(), "http" | "https")
                || url.host().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
                || !matches!(url.path(), "" | "/")
                || url.query().is_some()
                || url.fragment().is_some()
                || value.len() > 2048
                || value.chars().any(char::is_whitespace)
            {
                return Err("代理地址应为 HTTP/HTTPS 主机和端口，连接认证请通过运行时配置".into());
            }
        }
        self.no_proxy = self.no_proxy.trim().to_owned();
        if self.no_proxy.len() > 2048
            || self.no_proxy.chars().any(char::is_control)
            || self.no_proxy.contains('@')
            || self.no_proxy.contains('"')
        {
            return Err("NO_PROXY 格式无效".into());
        }
        Ok(self)
    }

    fn specified(&self) -> bool {
        !self.http_proxy.is_empty() || !self.https_proxy.is_empty() || !self.no_proxy.is_empty()
    }

    fn configured(&self) -> bool {
        !self.http_proxy.is_empty() || !self.https_proxy.is_empty()
    }

    fn set_environment(&self, command: &mut Command) {
        for variable in PROXY_VARIABLES {
            command.env_remove(variable);
        }
        for (key, lower, value) in [
            ("HTTP_PROXY", "http_proxy", &self.http_proxy),
            ("HTTPS_PROXY", "https_proxy", &self.https_proxy),
            ("NO_PROXY", "no_proxy", &self.no_proxy),
        ] {
            if !value.is_empty() {
                command.env(key, value).env(lower, value);
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalImage {
    reference: Option<String>,
    repository: String,
    tag: String,
    id: String,
    digest: String,
    size: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageTransferResult {
    reference: String,
    transport: &'static str,
}

impl ImageEngine {
    fn namespace(&self) -> Result<&str, String> {
        let name = self.namespace.as_deref().unwrap_or("default");
        if name.is_empty()
            || name.len() > 128
            || !name.as_bytes()[0].is_ascii_alphanumeric()
            || !name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
        {
            return Err("containerd namespace 格式无效".into());
        }
        Ok(name)
    }

    fn command(&self) -> Result<Command, String> {
        let mut command = match self.runtime {
            Runtime::Docker => Command::new("docker"),
            Runtime::Podman => {
                let mut command = Command::new("podman");
                command.arg("--remote=false");
                command
            }
            Runtime::Containerd => {
                let mut command = Command::new("nerdctl");
                command.args(["--namespace", self.namespace()?]);
                command
            }
        };
        command.stdin(Stdio::null());
        Ok(command)
    }

    async fn ensure_local(&self) -> Result<(), String> {
        if let Runtime::Docker = self.runtime {
            let endpoint = docker_endpoint().await?;
            if !(endpoint.starts_with("unix://") || endpoint.starts_with("npipe://")) {
                return Err("镜像工作区需要本地 Docker context".into());
            }
        }
        Ok(())
    }

    async fn transfer_archive(
        &self,
        source: &str,
        target: Option<&str>,
        proxy: &RegistryProxy,
    ) -> Result<String, String> {
        let folder = tempfile::tempdir().map_err(|_| "无法创建镜像传输临时目录")?;
        let archive = folder.path().join("image.tar");
        if let Some(target) = target {
            let mut export = self.command()?;
            export.args(["save", "-o"]).arg(&archive).arg(target);
            output(export, TRANSFER, "导出待推送镜像").await?;
            registry_copy(
                proxy,
                archive_reference(&archive, target)?,
                format!("docker://{target}"),
            )
            .await?;
            return Ok(target.to_owned());
        }
        let (remote, reference) = pull_references(source);
        registry_copy(
            proxy,
            format!("docker://{remote}"),
            archive_reference(&archive, &reference)?,
        )
        .await?;
        let mut import = self.command()?;
        import.args(["load", "-i"]).arg(&archive);
        output(import, TRANSFER, "导入已拉取镜像").await?;
        Ok(reference)
    }
}

fn archive_reference(path: &Path, reference: &str) -> Result<String, String> {
    let path = path
        .to_str()
        .filter(|s| !s.contains(':'))
        .ok_or("镜像临时目录路径无法用于传输")?;
    Ok(format!("docker-archive:{path}:{reference}"))
}

async fn registry_copy(
    proxy: &RegistryProxy,
    source: String,
    target: String,
) -> Result<(), String> {
    let mut command = Command::new("skopeo");
    proxy.set_environment(&mut command);
    command.args(["copy", "--retry-times", "1"]);
    command.args([source, target]);
    output(command, TRANSFER, "仓库镜像传输（需要 Skopeo）")
        .await
        .map(|_| ())
}

async fn docker_endpoint() -> Result<String, String> {
    if !std::env::var("DOCKER_CONTEXT").is_ok_and(|value| !value.is_empty()) {
        if let Ok(endpoint) = std::env::var("DOCKER_HOST") {
            if !endpoint.is_empty() {
                return Ok(endpoint);
            }
        }
    }
    let mut command = Command::new("docker");
    command.args([
        "context",
        "inspect",
        "--format",
        "{{.Endpoints.docker.Host}}",
    ]);
    Ok(output(command, INSPECTION, "读取 Docker context")
        .await?
        .trim()
        .to_owned())
}

async fn docker_proxy() -> Result<RegistryProxy, String> {
    let mut command = Command::new("docker");
    command.args([
        "info",
        "--format",
        "[{{json .HTTPProxy}},{{json .HTTPSProxy}},{{json .NoProxy}}]",
    ]);
    let reply = output(command, INSPECTION, "读取 Docker 守护进程代理").await?;
    let values: [Option<String>; 3] =
        serde_json::from_str(&reply).map_err(|_| "Docker 返回的代理信息无效")?;
    let [http_proxy, https_proxy, no_proxy] = values.map(Option::unwrap_or_default);
    Ok(RegistryProxy {
        http_proxy,
        https_proxy,
        no_proxy,
    })
}

fn same_proxy(left: &RegistryProxy, right: &RegistryProxy) -> bool {
    left.http_proxy.trim_end_matches('/') == right.http_proxy.trim_end_matches('/')
        && left.https_proxy.trim_end_matches('/') == right.https_proxy.trim_end_matches('/')
        && left.no_proxy == right.no_proxy
}

async fn use_native(
    engine: &ImageEngine,
    enabled: bool,
    proxy: &RegistryProxy,
) -> Result<bool, String> {
    match engine.runtime {
        Runtime::Podman => Ok(true),
        Runtime::Containerd => Ok(enabled && !proxy.specified()),
        Runtime::Docker if enabled && !proxy.specified() => Ok(true),
        Runtime::Docker => {
            let active = docker_proxy().await?;
            Ok(if enabled {
                same_proxy(&active, proxy)
            } else {
                !active.configured()
            })
        }
    }
}

fn command_error(operation: &str, data: &[u8]) -> String {
    let message = String::from_utf8_lossy(data).to_ascii_lowercase();
    let reason = if message.contains("rootless containerd not running") {
        "当前用户的 containerd 服务未启动，请检查 nerdctl 连接"
    } else if message.contains("rootless mode")
        && message.contains("executable file not found")
        && (message.contains("newuidmap") || message.contains("newgidmap"))
    {
        "Podman rootless 模式缺少 UID/GID 映射工具，请检查 newuidmap 和 newgidmap"
    } else if message.contains("permission denied") || message.contains("access denied") {
        "权限不足，请检查本地运行时权限或仓库推送权限"
    } else if message.contains("unauthorized") || message.contains("authentication required") {
        "仓库鉴权失败，请先使用当前运行时登录目标仓库"
    } else if message.contains("timeout") || message.contains("deadline exceeded") {
        "连接超时，请检查仓库或代理"
    } else if message.contains("certificate") || message.contains("tls") {
        "TLS 校验失败，请检查仓库证书和代理配置"
    } else if message.contains("manifest unknown") || message.contains("not found") {
        "镜像或标签不存在"
    } else if message.contains("connect") || message.contains("dial tcp") {
        "无法连接运行时、仓库或代理"
    } else {
        "命令执行失败，请检查运行时状态、镜像名称和仓库配置"
    };
    format!("{operation}：{reason}")
}

async fn output(mut command: Command, limit: Duration, operation: &str) -> Result<String, String> {
    command.stdin(Stdio::null()).kill_on_drop(true);
    let result = timeout(limit, command.output())
        .await
        .map_err(|_| format!("{operation}超时"))?
        .map_err(|error| {
            if error.kind() == ErrorKind::NotFound {
                format!(
                    "{operation}需要的命令未安装：{}",
                    command.as_std().get_program().to_string_lossy()
                )
            } else {
                format!("无法启动{operation}")
            }
        })?;
    if !result.status.success() {
        return Err(command_error(operation, &result.stderr));
    }
    String::from_utf8(result.stdout).map_err(|_| format!("{operation}返回了无效文本"))
}

fn tagged_reference(source: &str) -> Result<&str, String> {
    let value = source.trim();
    if value.is_empty()
        || value.len() > 512
        || !value.as_bytes()[0].is_ascii_alphanumeric() && !value.starts_with('[')
        || value.contains("://")
        || value.contains("//")
        || !value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-/:@[]".contains(&c))
    {
        return Err("镜像名称、标签或摘要格式无效".into());
    }
    Ok(value)
}

fn registry_host(value: &str) -> Result<&str, String> {
    let value = value.trim();
    let example = Url::parse(&format!("https://{value}")).map_err(|_| "目标仓库域名格式无效")?;
    if value.is_empty()
        || value.len() > 260
        || !value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-:[]".contains(&c))
        || example.host().is_none()
        || example.port() == Some(0)
        || !(value.contains('.') || value.contains(':') || value.eq_ignore_ascii_case("localhost"))
    {
        return Err("输入目标仓库域名，可包含端口，例如 registry.example.com:5000".into());
    }
    Ok(value)
}

fn is_registry(head: &str) -> bool {
    head.contains('.') || head.contains(':') || head.eq_ignore_ascii_case("localhost")
}

#[tauri::command]
pub fn images_target_reference(source: String, registry: String) -> Result<String, String> {
    let source = tagged_reference(&source)?;
    if source.contains('@') {
        return Err("推送需要具有本地标签的镜像".into());
    }
    let registry = registry_host(&registry)?.to_ascii_lowercase();
    let path = match source.split_once('/') {
        Some((head, tail)) if is_registry(head) => tail,
        _ => source,
    };
    let final_segment = path.rsplit('/').next().unwrap_or("");
    if final_segment.is_empty() || final_segment.ends_with(':') {
        return Err("镜像名称或标签不能为空".into());
    }
    let tag = if final_segment.contains(':') {
        ""
    } else {
        ":latest"
    };
    Ok(format!("{registry}/{path}{tag}"))
}

fn pull_references(source: &str) -> (String, String) {
    let (name, digest) = source
        .split_once('@')
        .map_or((source, None), |(name, digest)| (name, Some(digest)));
    let remote = match name.split_once('/') {
        Some((head, _)) if is_registry(head) => source.to_owned(),
        Some(_) => format!("docker.io/{source}"),
        None => format!("docker.io/library/{source}"),
    };
    let name = remote.split('@').next().unwrap_or(&remote);
    let tagged = name
        .rsplit('/')
        .next()
        .is_some_and(|part| part.contains(':'));
    let local = if tagged {
        name.to_owned()
    } else if let Some(digest) = digest {
        format!("{name}:{}", digest.replace(':', "-"))
    } else {
        format!("{name}:latest")
    };
    (remote, local)
}

fn image_rows(reply: &str) -> Result<Vec<LocalImage>, String> {
    reply
        .lines()
        .filter(|line| !line.is_empty())
        .map(|line| {
            let fields: Vec<_> = line.split('\t').collect();
            let [repository, tag, id, digest, size] = fields.as_slice() else {
                return Err("运行时返回的镜像列表格式无效".into());
            };
            let reference = (!repository.is_empty()
                && *repository != "<none>"
                && !tag.is_empty()
                && *tag != "<none>")
                .then(|| format!("{repository}:{tag}"));
            Ok(LocalImage {
                reference,
                repository: (*repository).to_owned(),
                tag: (*tag).to_owned(),
                id: (*id).to_owned(),
                digest: (*digest).to_owned(),
                size: (*size).to_owned(),
            })
        })
        .collect()
}

#[tauri::command]
pub fn images_validate_proxy(proxy: RegistryProxy) -> Result<RegistryProxy, String> {
    proxy.validate()
}

#[tauri::command]
pub async fn images_list(engine: ImageEngine) -> Result<Vec<LocalImage>, String> {
    engine.ensure_local().await?;
    let mut command = engine.command()?;
    command.args([
        "images",
        "--digests",
        "--no-trunc",
        "--format",
        "{{.Repository}}\t{{.Tag}}\t{{.ID}}\t{{.Digest}}\t{{.Size}}",
    ]);
    if !matches!(engine.runtime, Runtime::Containerd) {
        command.arg("--all");
    }
    image_rows(&output(command, INSPECTION, "读取本地镜像").await?)
}

#[tauri::command]
pub async fn images_pull(
    state: State<'_, ImageOperations>,
    engine: ImageEngine,
    reference: String,
    use_proxy: bool,
    proxy: RegistryProxy,
) -> Result<ImageTransferResult, String> {
    let reference = tagged_reference(&reference)?;
    let proxy = if use_proxy {
        proxy.validate()?
    } else {
        RegistryProxy::default()
    };
    let _guard = state.0.lock().await;
    engine.ensure_local().await?;
    if !use_native(&engine, use_proxy, &proxy).await? {
        let reference = engine.transfer_archive(reference, None, &proxy).await?;
        return Ok(ImageTransferResult {
            reference,
            transport: "registry",
        });
    }
    let mut command = engine.command()?;
    if let Runtime::Podman = engine.runtime {
        if !use_proxy || proxy.specified() {
            proxy.set_environment(&mut command);
        }
    }
    let source = if matches!(engine.runtime, Runtime::Podman) {
        pull_references(reference).0
    } else {
        reference.to_owned()
    };
    command.args(["pull", &source]);
    output(command, TRANSFER, "拉取镜像").await?;
    Ok(ImageTransferResult {
        reference: source,
        transport: "runtime",
    })
}

#[tauri::command]
pub async fn images_push(
    state: State<'_, ImageOperations>,
    engine: ImageEngine,
    source: String,
    registry: String,
    use_proxy: bool,
    proxy: RegistryProxy,
) -> Result<ImageTransferResult, String> {
    let target = images_target_reference(source.clone(), registry)?;
    let source = tagged_reference(&source)?;
    let proxy = if use_proxy {
        proxy.validate()?
    } else {
        RegistryProxy::default()
    };
    let _guard = state.0.lock().await;
    engine.ensure_local().await?;
    let native = use_native(&engine, use_proxy, &proxy).await?;
    if !native {
        let mut skopeo = Command::new("skopeo");
        skopeo.arg("--version");
        output(skopeo, INSPECTION, "检查镜像传输工具").await?;
    }
    let mut tag = engine.command()?;
    tag.args(["tag", source, &target]);
    output(tag, INSPECTION, "创建本地目标标签").await?;
    let push = async {
        if !native {
            engine
                .transfer_archive(source, Some(&target), &proxy)
                .await?;
        } else {
            let mut command = engine.command()?;
            if matches!(engine.runtime, Runtime::Podman) && (!use_proxy || proxy.specified()) {
                proxy.set_environment(&mut command);
            }
            command.args(["push", &target]);
            output(command, TRANSFER, "推送镜像").await?;
        }
        Ok::<_, String>(())
    }
    .await;
    push.map_err(|e| format!("本地目标标签已创建。{e}"))?;
    Ok(ImageTransferResult {
        reference: target,
        transport: if native { "runtime" } else { "registry" },
    })
}

#[tauri::command]
pub async fn images_apply_docker_proxy(
    state: State<'_, ImageOperations>,
    proxy: RegistryProxy,
) -> Result<(), String> {
    if !cfg!(target_os = "linux") {
        return Err("守护进程代理设置支持 Linux Docker Engine 的系统服务".into());
    }
    let proxy = proxy.validate()?;
    let _guard = state.0.lock().await;
    if !matches!(
        docker_endpoint().await?.as_str(),
        "unix:///var/run/docker.sock" | "unix:///run/docker.sock"
    ) {
        return Err("守护进程代理设置需要连接本机的 Docker 系统服务".into());
    }
    let mut command = Command::new("pkexec");
    command.args([
        "/usr/bin/python3",
        "-I",
        "-c",
        include_str!("image_docker_proxy.py"),
    ]);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|_| "应用 Docker 代理需要系统 PolicyKit")?;
    let mut input = child.stdin.take().ok_or("无法传递 Docker 代理配置")?;
    input
        .write_all(&serde_json::to_vec(&proxy).map_err(|_| "代理设置无法读取")?)
        .await
        .map_err(|_| "无法传递 Docker 代理配置")?;
    drop(input);
    let result = timeout(Duration::from_secs(210), child.wait_with_output())
        .await
        .map_err(|_| "Docker 代理配置等待超时，请查看 Docker 服务状态")?
        .map_err(|_| "无法确认 Docker 代理配置执行结果")?;
    if !result.status.success() {
        let error = String::from_utf8_lossy(&result.stderr);
        return Err(match error.trim() {
            "OPSPIER_CONFIG" => "Docker 配置无法写入或校验，原配置保留",
            "OPSPIER_RESTORED" => "Docker 重启失败，已恢复原配置",
            "OPSPIER_INEFFECTIVE" => "新代理未生效，已恢复原配置，请检查 Docker 启动参数和服务环境",
            "OPSPIER_RECOVERY" => "Docker 重启失败，恢复操作也未完成，请检查系统服务",
            _ => "Docker 代理配置未应用，请检查系统授权和 Docker 服务",
        }
        .into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(source: &str, registry: &str) -> Result<String, String> {
        images_target_reference(source.to_owned(), registry.to_owned())
    }

    #[test]
    fn replaces_only_registry_and_preserves_tag_case() {
        assert_eq!(
            target("old.example:5000/team/sub/image:Tag-1", "new.example:9443").unwrap(),
            "new.example:9443/team/sub/image:Tag-1"
        );
        assert_eq!(
            target("team/image:test", "new.example").unwrap(),
            "new.example/team/image:test"
        );
        assert_eq!(
            target("nginx", "new.example").unwrap(),
            "new.example/nginx:latest"
        );
        assert_eq!(
            target("[2001:db8::1]:5000/a/b:tag..test", "[2001:db8::2]:5000").unwrap(),
            "[2001:db8::2]:5000/a/b:tag..test"
        );
    }

    #[test]
    fn rejects_flags_urls_credentials_and_digest_only_pushes() {
        for (source, registry) in [
            ("--help", "new.example"),
            ("cache/team:tag", "https://new.example"),
            ("cache/team:tag", "user:secret@new.example"),
            ("cache/team:tag", "new.example/path"),
            ("cache/team@", "new.example"),
            ("", "new.example"),
        ] {
            assert!(target(source, registry).is_err(), "{source} {registry}");
        }
    }

    #[test]
    fn canonicalizes_archive_references_without_replacing_a_digest_with_latest() {
        assert_eq!(
            pull_references("nginx:alpine"),
            (
                "docker.io/library/nginx:alpine".into(),
                "docker.io/library/nginx:alpine".into()
            )
        );
        assert_eq!(
            pull_references("team/nginx"),
            (
                "docker.io/team/nginx".into(),
                "docker.io/team/nginx:latest".into()
            )
        );
        let digest = format!("sha256:{}", "a".repeat(64));
        let source = format!("private.example:4443/team/nginx@{digest}");
        let (remote, local) = pull_references(&source);
        assert_eq!(remote, source);
        assert_eq!(
            local,
            format!("private.example:4443/team/nginx:sha256-{}", "a".repeat(64))
        );
    }

    #[test]
    fn parses_command_rows_and_keeps_untagged_images_visible() {
        let rows = image_rows(concat!(
            "registry.example/team/app\tv1\tsha256:aaa\tsha256:bbb\t2MB\n",
            "<none>\t<none>\tsha256:ccc\t\t",
        ))
        .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(
            rows[0].reference.as_deref(),
            Some("registry.example/team/app:v1")
        );
        assert_eq!(rows[0].digest, "sha256:bbb");
        assert_eq!(rows[1].reference, None);
        assert!(image_rows("[unexpected output]").is_err());
    }

    #[test]
    fn reports_missing_podman_id_mapping_tools() {
        for helper in ["newuidmap", "newgidmap"] {
            let stderr = format!(
                "Error: command required for rootless mode with multiple IDs: exec: \"{helper}\": executable file not found in $PATH"
            );
            assert_eq!(
                command_error("读取本地镜像", stderr.as_bytes()),
                "读取本地镜像：Podman rootless 模式缺少 UID/GID 映射工具，请检查 newuidmap 和 newgidmap"
            );
        }
        assert_eq!(
            command_error("拉取镜像", b"manifest unknown: manifest not found"),
            "拉取镜像：镜像或标签不存在"
        );
    }

    #[test]
    fn per_task_proxy_clears_inherited_settings_and_keeps_bypass_rules() {
        let proxy = RegistryProxy {
            http_proxy: " http://proxy.example:8080 ".into(),
            https_proxy: "https://proxy.example:8443".into(),
            no_proxy: "localhost,.corp".into(),
        }
        .validate()
        .unwrap();
        let mut command = Command::new("skopeo");
        proxy.set_environment(&mut command);
        let env: std::collections::BTreeMap<_, _> = command
            .as_std()
            .get_envs()
            .map(|(key, value)| {
                (
                    key.to_string_lossy().into_owned(),
                    value.map(|v| v.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert_eq!(
            env["HTTP_PROXY"].as_deref(),
            Some("http://proxy.example:8080")
        );
        assert_eq!(
            env["https_proxy"].as_deref(),
            Some("https://proxy.example:8443")
        );
        assert_eq!(env["NO_PROXY"].as_deref(), Some("localhost,.corp"));
        assert_eq!(env["ALL_PROXY"], None);

        RegistryProxy::default().set_environment(&mut command);
        assert_eq!(
            command
                .as_std()
                .get_envs()
                .filter(|(_, value)| value.is_none())
                .count(),
            PROXY_VARIABLES.len()
        );
        assert!(
            RegistryProxy {
                http_proxy: "http://account:secret@proxy.example:8080".into(),
                ..RegistryProxy::default()
            }
            .validate()
            .is_err()
        );
    }
}

use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Mutex};
use tokio::sync::watch;
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pair {
    pub enabled: bool,
    pub name: String,
    pub value: String,
}
#[derive(Default, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Auth {
    #[default]
    None,
    Basic {
        username: String,
        password: String,
    },
    Bearer {
        token: String,
    },
    ApiKey {
        name: String,
        value: String,
        location: String,
    },
}
#[derive(Default, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Body {
    #[default]
    None,
    Raw {
        text: String,
        #[serde(rename = "contentType", default = "text_plain")]
        content_type: String,
    },
    Json {
        text: String,
    },
    Urlencoded {
        fields: Vec<Pair>,
    },
    Multipart {
        fields: Vec<MultipartField>,
    },
}
fn text_plain() -> String {
    "text/plain".into()
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MultipartField {
    pub enabled: bool,
    pub name: String,
    pub value: String,
    pub file_path: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HttpRequest {
    pub run_id: String,
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub query: Vec<Pair>,
    #[serde(default)]
    pub headers: Vec<Pair>,
    #[serde(default)]
    pub auth: Auth,
    #[serde(default)]
    pub body: Body,
    #[serde(default = "timeout_default")]
    pub timeout_ms: u64,
}
fn timeout_default() -> u64 {
    30000
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Header {
    pub name: String,
    pub value: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponse {
    pub run_id: String,
    pub status: u16,
    pub status_text: String,
    pub headers: Vec<Header>,
    pub body: String,
    pub body_encoding: String,
    pub elapsed_ms: u64,
    pub bytes: usize,
    pub truncated: bool,
}
#[derive(Default)]
struct Runs {
    active: HashMap<String, watch::Sender<bool>>,
    retired: std::collections::VecDeque<String>,
}
#[derive(Default)]
pub struct HttpService {
    runs: Mutex<Runs>,
}
struct RunGuard<'a> {
    service: &'a HttpService,
    id: String,
}
impl Drop for RunGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut runs) = self.service.runs.lock() {
            runs.active.remove(&self.id);
            remember(&mut runs, &self.id);
        }
    }
}
fn remember(runs: &mut Runs, id: &str) {
    if !runs.retired.iter().any(|v| v == id) {
        runs.retired.push_back(id.into());
    }
    while runs.retired.len() > 256 {
        runs.retired.pop_front();
    }
}
impl HttpService {
    pub async fn execute(&self, request: HttpRequest) -> Result<HttpResponse, String> {
        validate(&request)?;
        let mut canceled = {
            let mut runs = self.runs.lock().map_err(|_| "HTTP状态不可用")?;
            if runs.active.contains_key(&request.run_id) || runs.retired.contains(&request.run_id) {
                return Err("HTTP请求已取消、已结束或标识重复，请使用新的请求标识".into());
            }
            if runs.active.len() >= 4 {
                return Err("最多同时执行4个HTTP请求".into());
            }
            let (tx, rx) = watch::channel(false);
            runs.active.insert(request.run_id.clone(), tx);
            rx
        };
        let _guard = RunGuard {
            service: self,
            id: request.run_id.clone(),
        };
        let timeout = request.timeout_ms;
        tokio::select! {biased; _=canceled.changed()=>Err("HTTP请求已取消；服务端可能已处理请求".into()), result=tokio::time::timeout(std::time::Duration::from_millis(timeout),execute_request(request))=>result.map_err(|_|"HTTP请求超时；服务端可能已处理请求".to_owned())?}
    }
    pub fn cancel(&self, id: &str) -> Result<(), String> {
        if uuid::Uuid::parse_str(id).is_err() {
            return Err("HTTP请求标识无效".into());
        }
        let mut runs = self.runs.lock().map_err(|_| "HTTP状态不可用")?;
        if let Some(signal) = runs.active.get(id) {
            let _ = signal.send(true);
        } else {
            remember(&mut runs, id);
        }
        Ok(())
    }
}
const INVALID: &str = "HTTP请求字段无效或超过上限";
const NETWORK: &str = "HTTP连接或响应失败，请检查目标、网络及TLS证书；服务端可能已处理请求";
const BODY_LIMIT: usize = 2 * 1024 * 1024;
const FILE_LIMIT: u64 = 32 * 1024 * 1024;
const RESPONSE_LIMIT: usize = 8 * 1024 * 1024;
fn pair_size(pairs: &[Pair], limit: usize) -> Result<(), String> {
    if pairs.len() > 256
        || pairs
            .iter()
            .filter(|v| v.enabled)
            .map(|v| v.name.len().saturating_add(v.value.len()))
            .sum::<usize>()
            > limit
    {
        return Err(INVALID.into());
    }
    Ok(())
}
fn header(
    name: &str,
    value: &str,
) -> Result<(reqwest::header::HeaderName, reqwest::header::HeaderValue), String> {
    let name = reqwest::header::HeaderName::from_bytes(name.as_bytes()).map_err(|_| INVALID)?;
    let value = reqwest::header::HeaderValue::from_str(value).map_err(|_| INVALID)?;
    if matches!(name.as_str(), "content-length" | "transfer-encoding") {
        return Err("请求长度与传输编码由HTTP客户端生成".into());
    }
    Ok((name, value))
}
fn checked_url(value: &str) -> Result<url::Url, String> {
    if value.len() > 16384 || value.chars().any(char::is_control) {
        return Err(INVALID.into());
    }
    let url = url::Url::parse(value).map_err(|_| INVALID)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("HTTP地址必须是无内嵌账号密码的HTTP或HTTPS地址".into());
    }
    Ok(url)
}
fn validate(r: &HttpRequest) -> Result<(), String> {
    if uuid::Uuid::parse_str(&r.run_id).is_err()
        || !(1..=300000).contains(&r.timeout_ms)
        || !matches!(
            r.method.as_str(),
            "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS"
        )
    {
        return Err(INVALID.into());
    }
    checked_url(&r.url)?;
    pair_size(&r.query, 65536)?;
    pair_size(&r.headers, 65536)?;
    for p in r.headers.iter().filter(|p| p.enabled) {
        header(&p.name, &p.value)?;
    }
    let auth_size = match &r.auth {
        Auth::None => 0,
        Auth::Basic { username, password } => {
            if username.contains(':')
                || username
                    .chars()
                    .chain(password.chars())
                    .any(char::is_control)
            {
                return Err(INVALID.into());
            }
            username.len() + password.len()
        }
        Auth::Bearer { token } => {
            header("authorization", &format!("Bearer {token}"))?;
            token.len()
        }
        Auth::ApiKey {
            name,
            value,
            location,
        } => {
            if !matches!(location.as_str(), "header" | "query") || name.is_empty() {
                return Err(INVALID.into());
            }
            if location == "header" {
                header(name, value)?;
            }
            name.len() + value.len()
        }
    };
    if auth_size > 65536 {
        return Err(INVALID.into());
    }
    let conflict = match &r.auth {
        Auth::Basic { .. } | Auth::Bearer { .. } => Some("authorization"),
        Auth::ApiKey { name, location, .. } if location == "header" => Some(name.as_str()),
        _ => None,
    };
    if conflict.is_some_and(|name| {
        r.headers
            .iter()
            .any(|h| h.enabled && h.name.eq_ignore_ascii_case(name))
    }) {
        return Err("认证设置与手动Header重复，请保留一种".into());
    }
    match &r.body {
        Body::None => {}
        Body::Raw { text, content_type } => {
            if text.len() > BODY_LIMIT {
                return Err(INVALID.into());
            }
            header("content-type", content_type)?;
        }
        Body::Json { text } => {
            if text.len() > BODY_LIMIT || serde_json::from_str::<serde_json::Value>(text).is_err() {
                return Err("JSON请求体无效或超过2MiB上限".into());
            }
        }
        Body::Urlencoded { fields } => pair_size(fields, BODY_LIMIT)?,
        Body::Multipart { fields } => {
            if fields.len() > 256
                || fields
                    .iter()
                    .filter(|v| v.enabled)
                    .map(|v| v.name.len() + v.value.len())
                    .sum::<usize>()
                    > BODY_LIMIT
            {
                return Err(INVALID.into());
            }
            for field in fields.iter().filter(|v| v.enabled) {
                if field.name.is_empty()
                    || field.name.chars().any(char::is_control)
                    || field.file_path.as_ref().is_some_and(|p| {
                        p.len() > 4096
                            || p.chars().any(char::is_control)
                            || !std::path::Path::new(p).is_absolute()
                    })
                {
                    return Err("multipart字段或文件路径无效，请显式选择本地文件".into());
                }
            }
        }
    }
    Ok(())
}
async fn execute_request(r: HttpRequest) -> Result<HttpResponse, String> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use tokio::io::AsyncReadExt;
    let started = std::time::Instant::now();
    let mut url = checked_url(&r.url)?;
    {
        let mut query = url.query_pairs_mut();
        for p in r.query.iter().filter(|v| v.enabled) {
            query.append_pair(&p.name, &p.value);
        }
        if let Auth::ApiKey {
            name,
            value,
            location,
        } = &r.auth
        {
            if location == "query" {
                query.append_pair(name, value);
            }
        }
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(std::time::Duration::from_millis(r.timeout_ms))
        .build()
        .map_err(|_| "无法初始化HTTP客户端")?;
    let mut headers = reqwest::header::HeaderMap::new();
    for h in r.headers.iter().filter(|v| v.enabled) {
        let (name, value) = header(&h.name, &h.value)?;
        headers.append(name, value);
    }
    let mut builder = client.request(
        reqwest::Method::from_bytes(r.method.as_bytes()).map_err(|_| INVALID)?,
        url,
    );
    match &r.auth {
        Auth::None => {}
        Auth::Basic { username, password } => {
            builder = builder.basic_auth(username, Some(password));
        }
        Auth::Bearer { token } => {
            builder = builder.bearer_auth(token);
        }
        Auth::ApiKey {
            name,
            value,
            location,
        } => {
            if location == "header" {
                let (name, value) = header(name, value)?;
                headers.append(name, value);
            }
        }
    }
    let custom_type = headers.contains_key(reqwest::header::CONTENT_TYPE);
    builder = builder.headers(headers);
    match r.body {
        Body::None => {}
        Body::Raw { text, content_type } => {
            if !custom_type {
                builder = builder.header(reqwest::header::CONTENT_TYPE, content_type);
            }
            builder = builder.body(text);
        }
        Body::Json { text } => {
            if !custom_type {
                builder = builder.header(reqwest::header::CONTENT_TYPE, "application/json");
            }
            builder = builder.body(text);
        }
        Body::Urlencoded { fields } => {
            let pairs: Vec<_> = fields
                .into_iter()
                .filter(|v| v.enabled)
                .map(|v| (v.name, v.value))
                .collect();
            builder = builder.form(&pairs);
        }
        Body::Multipart { fields } => {
            if custom_type {
                return Err(
                    "multipart的Content-Type边界由客户端生成，请移除手动Content-Type".into(),
                );
            }
            let mut form = reqwest::multipart::Form::new();
            let mut total = 0u64;
            for field in fields.into_iter().filter(|v| v.enabled) {
                if let Some(path) = field.file_path {
                    let before = tokio::fs::metadata(&path)
                        .await
                        .map_err(|_| "无法检查所选multipart文件")?;
                    if !before.is_file() || before.len() > FILE_LIMIT.saturating_sub(total) {
                        return Err("multipart仅接受普通文件且文件总量不得超过32MiB".into());
                    }
                    let mut options = tokio::fs::OpenOptions::new();
                    options.read(true);
                    // A file replaced by a FIFO must not strand a blocking worker after cancellation.
                    #[cfg(unix)]
                    options.custom_flags(libc::O_NONBLOCK);
                    let file = options
                        .open(&path)
                        .await
                        .map_err(|_| "无法读取所选multipart文件")?;
                    let metadata = file
                        .metadata()
                        .await
                        .map_err(|_| "无法检查所选multipart文件")?;
                    if !metadata.is_file() || metadata.len() > FILE_LIMIT.saturating_sub(total) {
                        return Err("multipart仅接受普通文件且文件总量不得超过32MiB".into());
                    }
                    let mut bytes = Vec::new();
                    file.take(FILE_LIMIT - total + 1)
                        .read_to_end(&mut bytes)
                        .await
                        .map_err(|_| "无法读取所选multipart文件")?;
                    total += bytes.len() as u64;
                    if total > FILE_LIMIT {
                        return Err("multipart文件总量超过32MiB".into());
                    }
                    let name = std::path::Path::new(&path)
                        .file_name()
                        .and_then(|v| v.to_str())
                        .unwrap_or("file")
                        .to_owned();
                    form = form.part(
                        field.name,
                        reqwest::multipart::Part::bytes(bytes).file_name(name),
                    );
                } else {
                    form = form.text(field.name, field.value);
                }
            }
            builder = builder.multipart(form);
        }
    }
    let mut response = builder.send().await.map_err(|_| NETWORK)?;
    let status = response.status();
    let mut response_headers = Vec::new();
    let mut header_bytes = 0;
    for (name, value) in response.headers() {
        header_bytes += name.as_str().len() + value.as_bytes().len();
        if header_bytes > 128 * 1024 {
            return Err("HTTP响应Header超过128KiB上限".into());
        }
        response_headers.push(Header {
            name: name.as_str().into(),
            value: String::from_utf8_lossy(value.as_bytes()).into(),
        });
    }
    let mut bytes = Vec::new();
    let mut truncated = false;
    while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
        let left = RESPONSE_LIMIT - bytes.len();
        if chunk.len() > left {
            bytes.extend_from_slice(&chunk[..left]);
            truncated = true;
            break;
        }
        bytes.extend_from_slice(&chunk);
    }
    let (body, body_encoding) = match String::from_utf8(bytes.clone()) {
        Ok(text) => (text, "utf8".into()),
        Err(_) => (STANDARD.encode(&bytes), "base64".into()),
    };
    Ok(HttpResponse {
        run_id: r.run_id,
        status: status.as_u16(),
        status_text: status.canonical_reason().unwrap_or("").into(),
        headers: response_headers,
        body,
        body_encoding,
        elapsed_ms: started.elapsed().as_millis().min(u64::MAX as u128) as u64,
        bytes: bytes.len(),
        truncated,
    })
}
#[tauri::command]
pub async fn http_execute(
    service: tauri::State<'_, HttpService>,
    request: HttpRequest,
) -> Result<HttpResponse, String> {
    service.execute(request).await
}
#[tauri::command]
pub fn http_cancel(service: tauri::State<'_, HttpService>, run_id: String) -> Result<(), String> {
    service.cancel(&run_id)
}
pub mod library;
#[cfg(test)]
mod tests;

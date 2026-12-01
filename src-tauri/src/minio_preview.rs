//! Preview text through IPC and stream media from MinIO using a per-preview loopback URL.
use super::{INVALID, MinioService, PAGE_TIMEOUT, Runtime, bounded, sdk_error};
use axum::{
    Router,
    body::Body,
    extract::{Path, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use futures::StreamExt;
use minio::s3::{response_traits::HasEtagFromHeaders, types::S3Api};
use serde::Serialize;
use std::{net::SocketAddr, sync::Arc};
use uuid::Uuid;

const TEXT_LIMIT: usize = 1024 * 1024;
const IMAGE_LIMIT: u64 = 25 * 1024 * 1024;
const UNSUPPORTED: &str = "此文件格式暂不支持预览，可下载后打开";
const READ_FAILED: &str = "预览读取失败，请刷新对象后重试";

#[derive(Clone, Copy, PartialEq)]
enum Format {
    Text,
    Image(&'static str),
    Video(&'static str),
}

fn format(key: &str) -> Option<Format> {
    use Format::{Image, Text, Video};
    let (_, extension) = key.rsplit('/').next()?.rsplit_once('.')?;
    Some(match extension.to_ascii_lowercase().as_str() {
        "txt" | "log" | "md" | "xml" | "yaml" | "yml" | "json" | "csv" | "tsv" | "ini" | "conf"
        | "properties" | "toml" | "sql" => Text,
        "png" => Image("image/png"),
        "jpg" | "jpeg" => Image("image/jpeg"),
        "gif" => Image("image/gif"),
        "webp" => Image("image/webp"),
        "bmp" => Image("image/bmp"),
        "ico" => Image("image/x-icon"),
        "avif" => Image("image/avif"),
        "mp4" | "m4v" => Video("video/mp4"),
        "webm" => Video("video/webm"),
        "ogv" => Video("video/ogg"),
        "mov" => Video("video/quicktime"),
        _ => return None,
    })
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Preview {
    Text { content: String, truncated: bool },
    Image { id: String, url: String },
    Video { id: String, url: String },
}

#[derive(Clone)]
pub(super) struct Media {
    pub(super) session_id: String,
    runtime: Arc<Runtime>,
    bucket: String,
    key: String,
    etag: Option<String>,
    size: u64,
    mime: &'static str,
}

#[derive(Debug, PartialEq)]
struct ByteRange {
    start: u64,
    end: u64,
}
impl ByteRange {
    fn from_header(value: &str, size: u64) -> Option<Self> {
        let (start, end) = value.strip_prefix("bytes=")?.split_once('-')?;
        let last = size.checked_sub(1)?;
        if start.is_empty() {
            let length = end.parse::<u64>().ok()?;
            return (length > 0).then_some(Self {
                start: size.saturating_sub(length),
                end: last,
            });
        }
        let start = start.parse::<u64>().ok()?;
        let end = if end.is_empty() {
            last
        } else {
            end.parse::<u64>().ok()?.min(last)
        };
        (start <= end).then_some(Self { start, end })
    }
    fn len(&self) -> u64 {
        self.end - self.start + 1
    }
}

impl MinioService {
    async fn open_preview(
        &self,
        session_id: &str,
        bucket: &str,
        key: &str,
    ) -> Result<Preview, String> {
        let format = format(key).ok_or(UNSUPPORTED)?;
        let runtime = self.get(session_id)?;
        let metadata = bounded(
            runtime
                .client
                .stat_object(bucket, key)
                .map_err(|_| INVALID)?
                .region(Some(runtime.region()?))
                .build()
                .send(),
        )
        .await?;
        let size = metadata.size().map_err(|_| READ_FAILED)?;
        let etag = metadata.etag().ok().map(|tag| format!("\"{tag}\""));
        if format == Format::Text {
            return read_text(&runtime, bucket, key, etag, size).await;
        }
        let mime = match format {
            Format::Image(_) if size > IMAGE_LIMIT => {
                return Err("图片超过 25 MiB，请下载后查看".into());
            }
            Format::Image(mime) | Format::Video(mime) => mime,
            Format::Text => unreachable!(),
        };
        let address = self
            .preview_listener
            .get_or_try_init(|| self.start_preview_listener())
            .await?;
        let id = Uuid::new_v4().to_string();
        let mut state = self.state.lock().map_err(|_| READ_FAILED)?;
        if !state.sessions.contains_key(session_id) {
            return Err("MinIO 连接已关闭".into());
        }
        if state.previews.len() >= 32 {
            return Err("预览窗口已达上限，请关闭其它预览后重试".into());
        }
        state.previews.insert(
            id.clone(),
            Media {
                session_id: session_id.into(),
                runtime,
                bucket: bucket.into(),
                key: key.into(),
                etag,
                size,
                mime,
            },
        );
        let url = format!("http://{address}/preview/{id}");
        Ok(if matches!(format, Format::Image(_)) {
            Preview::Image { id, url }
        } else {
            Preview::Video { id, url }
        })
    }

    async fn start_preview_listener(&self) -> Result<SocketAddr, String> {
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|_| "无法启动本地媒体预览")?;
        let address = listener.local_addr().map_err(|_| "无法启动本地媒体预览")?;
        let app = Router::new()
            .route("/preview/{id}", get(media_response))
            .with_state((Arc::clone(&self.state), format!("{address}")));
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Ok(address)
    }

    fn close_preview(&self, session_id: &str, id: &str) {
        if let Ok(mut state) = self.state.lock() {
            if state
                .previews
                .get(id)
                .is_some_and(|preview| preview.session_id == session_id)
            {
                state.previews.remove(id);
            }
        }
    }
}

async fn read_text(
    runtime: &Runtime,
    bucket: &str,
    key: &str,
    etag: Option<String>,
    size: u64,
) -> Result<Preview, String> {
    let truncated = size > TEXT_LIMIT as u64;
    let limit = size.min(TEXT_LIMIT as u64);
    if size == 0 {
        return Ok(Preview::Text {
            content: String::new(),
            truncated: false,
        });
    }
    let bytes = tokio::time::timeout(PAGE_TIMEOUT, async {
        let response = runtime
            .client
            .get_object(bucket, key)
            .map_err(|_| INVALID)?
            .region(Some(runtime.region()?))
            .match_etag(etag)
            .length(truncated.then_some(limit))
            .build()
            .send()
            .await
            .map_err(sdk_error)?;
        let (mut stream, length) = response.into_boxed_stream().map_err(sdk_error)?;
        if length != limit {
            return Err(READ_FAILED.into());
        }
        let mut bytes = Vec::with_capacity(limit as usize);
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|_| READ_FAILED)?;
            if bytes.len() + chunk.len() > limit as usize {
                return Err(READ_FAILED.into());
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.len() as u64 != limit {
            return Err(READ_FAILED.into());
        }
        Ok::<_, String>(bytes)
    })
    .await
    .map_err(|_| "预览加载超时")??;
    let content = String::from_utf8_lossy(&bytes)
        .trim_start_matches('\u{feff}')
        .to_owned();
    Ok(Preview::Text { content, truncated })
}

type MediaState = (Arc<std::sync::Mutex<super::ServiceState>>, String);

async fn media_response(
    State((state, host)): State<MediaState>,
    Path(id): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    // The URL is a short-lived capability, and requests must address the loopback listener itself.
    if headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        != Some(host.as_str())
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let preview = state
        .lock()
        .ok()
        .and_then(|state| state.previews.get(&id).cloned());
    let Some(preview) = preview else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut builder = Response::builder()
        .header(header::CONTENT_TYPE, preview.mime)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::ACCEPT_RANGES, "bytes");
    let range = if let Some(value) = headers.get(header::RANGE) {
        let parsed = value
            .to_str()
            .ok()
            .and_then(|v| ByteRange::from_header(v, preview.size));
        let Some(parsed) = parsed else {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{}", preview.size))
                .body(Body::empty())
                .unwrap();
        };
        builder = builder.status(StatusCode::PARTIAL_CONTENT).header(
            header::CONTENT_RANGE,
            format!("bytes {}-{}/{}", parsed.start, parsed.end, preview.size),
        );
        Some(parsed)
    } else {
        None
    };
    let length = range.as_ref().map_or(preview.size, ByteRange::len);
    builder = builder.header(header::CONTENT_LENGTH, length);
    if method == Method::HEAD || length == 0 {
        return builder.body(Body::empty()).unwrap();
    }
    match preview.stream(range, length).await {
        Ok(body) => builder.body(body).unwrap(),
        Err(()) => StatusCode::BAD_GATEWAY.into_response(),
    }
}

impl Media {
    async fn stream(&self, range: Option<ByteRange>, length: u64) -> Result<Body, ()> {
        let request = self
            .runtime
            .client
            .get_object(&self.bucket, &self.key)
            .map_err(|_| ())?
            .region(Some(self.runtime.region().map_err(|_| ())?))
            .match_etag(self.etag.clone())
            .offset(range.as_ref().map(|value| value.start))
            .length(range.as_ref().map(ByteRange::len))
            .build();
        let response = bounded(request.send()).await.map_err(|_| ())?;
        let (stream, received_length) = response.into_boxed_stream().map_err(|_| ())?;
        if received_length != length {
            return Err(());
        }
        Ok(Body::from_stream(stream))
    }
}

#[tauri::command]
pub async fn minio_preview(
    service: tauri::State<'_, MinioService>,
    session_id: String,
    bucket: String,
    key: String,
) -> Result<Preview, String> {
    service.open_preview(&session_id, &bucket, &key).await
}

#[tauri::command]
pub fn minio_close_preview(
    service: tauri::State<'_, MinioService>,
    session_id: String,
    id: String,
) {
    service.close_preview(&session_id, &id);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn media_ranges_cover_open_closed_and_suffix_ranges() {
        assert_eq!(
            ByteRange::from_header("bytes=2-", 5),
            Some(ByteRange { start: 2, end: 4 })
        );
        assert_eq!(
            ByteRange::from_header("bytes=2-9", 5),
            Some(ByteRange { start: 2, end: 4 })
        );
        assert_eq!(
            ByteRange::from_header("bytes=-2", 5),
            Some(ByteRange { start: 3, end: 4 })
        );
        assert_eq!(ByteRange::from_header("bytes=5-", 5), None);
        assert_eq!(ByteRange::from_header("bytes=2-1", 5), None);
        assert_eq!(ByteRange::from_header("bytes=0-1,3-4", 5), None);
        assert_eq!(ByteRange::from_header("bytes=0-", 0), None);
    }
    #[test]
    fn format_uses_the_last_extension_and_never_serves_active_documents() {
        assert!(matches!(format("目录/配置.YAML"), Some(Format::Text)));
        assert!(matches!(
            format("a.b/X.JPEG"),
            Some(Format::Image("image/jpeg"))
        ));
        assert!(matches!(
            format("a.b/视频.mp4"),
            Some(Format::Video("video/mp4"))
        ));
        for key in [
            "vector.svg",
            "site.html",
            "movies.mp4/file",
            "image.png.exe",
        ] {
            assert!(format(key).is_none());
        }
    }
}

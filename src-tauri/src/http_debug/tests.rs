use super::*;
use crate::{
    credential_tests::MemoryBackend, credentials::CredentialStore, profiles::ProfileStore,
};
use std::sync::{Arc, atomic::Ordering};
fn request(url: &str) -> HttpRequest {
    serde_json::from_value(
        serde_json::json!({"runId":uuid::Uuid::new_v4().to_string(),"method":"GET","url":url}),
    )
    .unwrap()
}
async fn fixture() -> (String, tokio::task::JoinHandle<()>) {
    use axum::{Router, body::to_bytes, extract::Request, response::IntoResponse, routing::any};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app=Router::new().fallback(any(|request:Request|async move{let path=request.uri().path().to_owned();if path=="/slow"{tokio::time::sleep(std::time::Duration::from_secs(2)).await;}if path=="/redirect"{return (axum::http::StatusCode::FOUND,[("location","/target")],"redirect").into_response();}if path=="/large"{return vec![b'x';8*1024*1024+10].into_response();}if path=="/binary"{return vec![0xffu8,0,0xfe].into_response();}let method=request.method().to_string();let query=request.uri().query().unwrap_or("").to_owned();let auth=request.headers().get("authorization").and_then(|v|v.to_str().ok()).unwrap_or("").to_owned();let content_type=request.headers().get("content-type").and_then(|v|v.to_str().ok()).unwrap_or("").to_owned();let bytes=to_bytes(request.into_body(),40*1024*1024).await.unwrap();axum::Json(serde_json::json!({"method":method,"query":query,"auth":auth,"contentType":content_type,"body":String::from_utf8_lossy(&bytes)})).into_response()}));
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (url, task)
}
#[tokio::test]
async fn native_http_preserves_pairs_auth_json_and_does_not_follow_redirects() {
    let (url, task) = fixture().await;
    let s = HttpService::default();
    let mut r = request(&format!("{url}/echo?x=one"));
    r.method = "POST".into();
    r.query = vec![Pair {
        enabled: true,
        name: "x".into(),
        value: "two words".into(),
    }];
    r.auth = Auth::Basic {
        username: "fixture".into(),
        password: "test".into(),
    };
    r.body = Body::Json {
        text: "{\"中文\":1}".into(),
    };
    let response = s.execute(r).await.unwrap();
    let v: serde_json::Value = serde_json::from_str(&response.body).unwrap();
    assert_eq!(v["method"], "POST");
    assert_eq!(v["query"], "x=one&x=two+words");
    assert_eq!(v["auth"], "Basic Zml4dHVyZTp0ZXN0");
    assert_eq!(v["body"], "{\"中文\":1}");
    assert_eq!(
        s.execute(request(&format!("{url}/redirect")))
            .await
            .unwrap()
            .status,
        302
    );
    task.abort();
}
#[tokio::test]
async fn native_http_round_trips_repeated_headers_without_collapsing_values() {
    use axum::{Router, extract::Request, response::IntoResponse, routing::any};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = Router::new().fallback(any(|request: Request| async move {
        let received: Vec<_> = request
            .headers()
            .get_all("x-repeat")
            .iter()
            .map(|value| value.to_str().unwrap())
            .collect();
        let mut response = axum::Json(received).into_response();
        response
            .headers_mut()
            .append("x-repeat-result", "one".parse().unwrap());
        response
            .headers_mut()
            .append("x-repeat-result", "two".parse().unwrap());
        response
    }));
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut args = request(&url);
    args.headers = [
        ("X-Repeat", "first:with-colon"),
        ("x-repeat", "second"),
        ("X-Repeat", ""),
    ]
    .into_iter()
    .map(|(name, value)| Pair {
        enabled: true,
        name: name.into(),
        value: value.into(),
    })
    .collect();

    let response = HttpService::default().execute(args).await.unwrap();
    assert_eq!(
        serde_json::from_str::<Vec<String>>(&response.body).unwrap(),
        ["first:with-colon", "second", ""]
    );
    let result: Vec<_> = response
        .headers
        .iter()
        .filter(|header| header.name == "x-repeat-result")
        .map(|header| header.value.as_str())
        .collect();
    assert_eq!(result, ["one", "two"]);
    task.abort();
}
#[tokio::test]
async fn unsafe_inputs_never_echo_request_material() {
    let s = HttpService::default();
    for mut r in [
        request("https://private:secret@example.test"),
        request("file:///private"),
        request("http://127.0.0.1:1/private-secret"),
    ] {
        r.headers.push(Pair {
            enabled: true,
            name: "x-test".into(),
            value: "secret\r\ninjected: yes".into(),
        });
        let e = s.execute(r).await.err().unwrap();
        assert!(!e.contains("private") && !e.contains("secret") && !e.contains("injected"));
    }
}
#[tokio::test]
async fn cancellation_timeout_and_response_limits_are_bounded() {
    let (url, task) = fixture().await;
    let s = HttpService::default();
    let r = request(&format!("{url}/slow"));
    let id = r.run_id.clone();
    let (result, cancel) = tokio::join!(s.execute(r), async {
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        s.cancel(&id).unwrap();
    });
    let _ = cancel;
    assert!(result.is_err());
    let mut r = request(&format!("{url}/slow"));
    r.timeout_ms = 20;
    assert!(s.execute(r).await.is_err());
    let large = s.execute(request(&format!("{url}/large"))).await.unwrap();
    assert!(large.truncated);
    assert_eq!(large.bytes, 8 * 1024 * 1024);
    let binary = s.execute(request(&format!("{url}/binary"))).await.unwrap();
    assert_eq!(binary.body_encoding, "base64");
    assert_eq!(binary.body, "/wD+");
    task.abort();
}
#[test]
fn library_uses_only_vault_material_and_revision_checks() {
    let root = tempfile::tempdir().unwrap();
    let backend = Arc::new(MemoryBackend::default());
    let store = ProfileStore::open(
        root.path().join("profiles.json"),
        Arc::new(CredentialStore::with_backend(backend.clone())),
    )
    .unwrap();
    let saved = library::save(
        &store,
        None,
        None,
        "Collection".into(),
        serde_json::json!({"secret":"fixture-only-secret","large":"x".repeat(70000)}),
    )
    .unwrap();
    assert_eq!(library::list(&store).unwrap().len(), 1);
    let text = std::fs::read_to_string(root.path().join("profiles.json")).unwrap();
    assert!(!text.contains("fixture-only-secret") && !text.contains("large"));
    assert_eq!(
        library::load(&store, &saved.id, 1).unwrap().document["secret"],
        "fixture-only-secret"
    );
    assert!(
        library::save(
            &store,
            Some(saved.id),
            Some(0),
            "stale".into(),
            serde_json::json!({})
        )
        .is_err()
    );
    backend.reject.store(true, Ordering::SeqCst);
    assert!(
        library::save(
            &store,
            None,
            None,
            "No vault".into(),
            serde_json::json!({"secret":"never-plaintext"})
        )
        .is_err()
    );
    assert!(
        !std::fs::read_to_string(root.path().join("profiles.json"))
            .unwrap()
            .contains("never-plaintext")
    );
}
#[tokio::test]
async fn methods_forms_api_keys_and_explicit_multipart_files_round_trip() {
    let (url, task) = fixture().await;
    let s = HttpService::default();
    for method in ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] {
        let mut r = request(&format!("{url}/echo"));
        r.method = method.into();
        assert_eq!(s.execute(r).await.unwrap().status, 200);
    }
    let mut r = request(&format!("{url}/echo"));
    r.method = "POST".into();
    r.auth = Auth::ApiKey {
        name: "token".into(),
        value: "a b".into(),
        location: "query".into(),
    };
    r.body = Body::Urlencoded {
        fields: vec![Pair {
            enabled: true,
            name: "a".into(),
            value: "b c".into(),
        }],
    };
    let result = s.execute(r).await.unwrap();
    let v: serde_json::Value = serde_json::from_str(&result.body).unwrap();
    assert_eq!(v["query"], "token=a+b");
    assert_eq!(v["body"], "a=b+c");
    let file = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(file.path(), b"owned-file-content").unwrap();
    let mut r = request(&format!("{url}/echo"));
    r.method = "POST".into();
    r.body = Body::Multipart {
        fields: vec![MultipartField {
            enabled: true,
            name: "upload".into(),
            value: String::new(),
            file_path: Some(file.path().to_string_lossy().into()),
        }],
    };
    let result = s.execute(r).await.unwrap();
    let v: serde_json::Value = serde_json::from_str(&result.body).unwrap();
    assert!(v["body"].as_str().unwrap().contains("owned-file-content"));
    assert!(
        v["contentType"]
            .as_str()
            .unwrap()
            .starts_with("multipart/form-data; boundary=")
    );
    task.abort();
}
#[tokio::test]
async fn invalid_json_relative_files_and_file_budget_are_rejected_without_leaking_paths() {
    let s = HttpService::default();
    let f = tempfile::NamedTempFile::new().unwrap();
    f.as_file().set_len(32 * 1024 * 1024 + 1).unwrap();
    for body in [
        Body::Json {
            text: "{broken".into(),
        },
        Body::Multipart {
            fields: vec![MultipartField {
                enabled: true,
                name: "file".into(),
                value: String::new(),
                file_path: Some("private-file-relative".into()),
            }],
        },
        Body::Multipart {
            fields: vec![MultipartField {
                enabled: true,
                name: "file".into(),
                value: String::new(),
                file_path: Some(f.path().to_string_lossy().into()),
            }],
        },
    ] {
        let mut r = request("http://127.0.0.1:1");
        r.body = body;
        let e = s.execute(r).await.err().unwrap();
        assert!(!e.contains("private") && !e.contains(f.path().to_str().unwrap()));
    }
}
#[tokio::test]
async fn concurrency_is_rejected_and_cancel_before_start_prevents_a_late_send() {
    let (url, task) = fixture().await;
    let s = Arc::new(HttpService::default());
    let id = uuid::Uuid::new_v4().to_string();
    s.cancel(&id).unwrap();
    let mut r = request(&format!("{url}/echo"));
    r.run_id = id;
    assert!(s.execute(r).await.is_err());
    let mut handles = vec![];
    let mut ids = vec![];
    for _ in 0..4 {
        let r = request(&format!("{url}/slow"));
        ids.push(r.run_id.clone());
        let cloned = s.clone();
        handles.push(tokio::spawn(async move { cloned.execute(r).await }));
    }
    tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    assert!(s.execute(request(&format!("{url}/echo"))).await.is_err());
    for id in ids {
        s.cancel(&id).unwrap();
    }
    for handle in handles {
        assert!(handle.await.unwrap().is_err());
    }
    assert_eq!(
        s.execute(request(&format!("{url}/echo")))
            .await
            .unwrap()
            .status,
        200
    );
    task.abort();
}
#[cfg(unix)]
#[tokio::test]
async fn multipart_rejects_a_fifo_before_open_can_wait_for_a_peer() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("fifo");
    let cpath = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(cpath.as_ptr(), 0o600) }, 0);
    let release_path = path.clone();
    let release = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(100));
        let _peer = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(release_path)
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(30));
    });
    let mut r = request("http://127.0.0.1:1");
    r.timeout_ms = 30;
    r.body = Body::Multipart {
        fields: vec![MultipartField {
            enabled: true,
            name: "file".into(),
            value: String::new(),
            file_path: Some(path.to_str().unwrap().into()),
        }],
    };
    let error = HttpService::default().execute(r).await.err().unwrap();
    release.join().unwrap();
    assert!(
        error.contains("普通文件"),
        "a special file must be rejected before opening instead of timing out"
    );
}
#[tokio::test]
async fn raw_body_respects_explicit_content_type_and_network_errors_are_redacted() {
    let (url, task) = fixture().await;
    let s = HttpService::default();
    let mut r = request(&format!("{url}/echo"));
    r.method = "POST".into();
    r.headers = vec![Pair {
        enabled: true,
        name: "Content-Type".into(),
        value: "application/custom".into(),
    }];
    r.body = Body::Raw {
        text: "literal text".into(),
        content_type: "text/plain".into(),
    };
    let reply = s.execute(r).await.unwrap();
    let body: serde_json::Value = serde_json::from_str(&reply.body).unwrap();
    assert_eq!(body["contentType"], "application/custom");
    assert_eq!(body["body"], "literal text");
    task.abort();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    drop(listener);
    let mut r = request(&format!("http://{addr}/private-secret"));
    r.auth = Auth::Bearer {
        token: "synthetic-token".into(),
    };
    let error = s.execute(r).await.err().unwrap();
    assert!(
        !error.contains("private-secret")
            && !error.contains("synthetic-token")
            && !error.contains(&addr.to_string())
    );
}
#[test]
fn library_load_does_not_invent_a_durability_confirmation_and_removal_honors_revision() {
    let root = tempfile::tempdir().unwrap();
    let store = ProfileStore::open(
        root.path().join("profiles.json"),
        Arc::new(CredentialStore::with_backend(Arc::new(
            MemoryBackend::default(),
        ))),
    )
    .unwrap();
    let saved = library::save(
        &store,
        None,
        None,
        "one".into(),
        serde_json::json!({"version":1}),
    )
    .unwrap();
    let loaded =
        serde_json::to_value(library::load(&store, &saved.id, saved.revision).unwrap()).unwrap();
    assert!(loaded.get("durabilityConfirmed").is_none());
    let next = library::save(
        &store,
        Some(saved.id.clone()),
        Some(saved.revision),
        "two".into(),
        serde_json::json!({"version":2}),
    )
    .unwrap();
    assert_eq!(next.revision, 2);
    assert!(library::remove(&store, &saved.id, 1).is_err());
    library::remove(&store, &saved.id, 2).unwrap();
    assert!(library::list(&store).unwrap().is_empty());
    assert!(library::load(&store, &saved.id, 2).is_err());
}

use super::*;
use std::{
    io::{BufRead, BufReader},
    process::{Child, ChildStdout, Command as ProcessCommand, Stdio},
};

struct Fixture {
    process: Child,
    output: BufReader<ChildStdout>,
    port: u16,
    fingerprint: String,
}
impl Fixture {
    fn new() -> Self {
        Self::with_trace(None)
    }
    fn with_trace(trace: Option<&std::path::Path>) -> Self {
        Self::with_options(trace, Duration::ZERO)
    }
    fn with_options(trace: Option<&std::path::Path>, password_delay: Duration) -> Self {
        Self::start(trace, password_delay, None)
    }
    fn with_sftp(root: &Path) -> Self {
        Self::start(None, Duration::ZERO, Some(root))
    }
    fn start(trace: Option<&Path>, password_delay: Duration, sftp_root: Option<&Path>) -> Self {
        let mut command = ProcessCommand::new("python3");
        command.arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../tests/fixtures/ssh_server.py"
        ));
        if let Ok(path) = std::env::var("AIC_OPS_FIXTURE_PYTHON_PATH") {
            command.env("PYTHONPATH", path);
        }
        command.env(
            "AIC_OPS_FIXTURE_PASSWORD_DELAY",
            password_delay.as_secs_f64().to_string(),
        );
        if let Some(root) = sftp_root {
            command.env("AIC_OPS_FIXTURE_SFTP_ROOT", root);
        }
        if let Some(trace) = trace {
            command.env("AIC_OPS_FIXTURE_TRACE", trace);
        }
        let mut process = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let output = BufReader::new(process.stdout.take().unwrap());
        let mut fixture = Self {
            process,
            output,
            port: 0,
            fingerprint: String::new(),
        };
        fixture.read_info();
        fixture
    }
    fn read_info(&mut self) {
        let mut line = String::new();
        self.output.read_line(&mut line).unwrap();
        let value: serde_json::Value = serde_json::from_str(&line).expect(
            "start isolated fixture; install tests/fixtures/requirements.txt into fixture cache",
        );
        self.port = value["port"].as_u64().unwrap() as u16;
        self.fingerprint = value["fingerprint"].as_str().unwrap().into();
    }
    fn rotate(&mut self) {
        self.process
            .stdin
            .as_mut()
            .unwrap()
            .write_all(b"rotate\n")
            .unwrap();
        self.read_info();
    }
    fn endpoint(&self) -> Endpoint {
        Endpoint {
            host: "127.0.0.1".into(),
            port: self.port,
            username: "fixture-user".into(),
        }
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}
fn password_request(token: String) -> ConnectRequest {
    ConnectRequest {
        token,
        trust_host: true,
        password: Some("fixture-only".into()),
        private_key: None,
        private_key_path: None,
        passphrase: None,
        cols: 120,
        rows: 36,
    }
}
fn until(service: &SshService, id: &str, text: &str) -> Vec<u8> {
    let deadline = Instant::now() + Duration::from_secs(12);
    let mut bytes = vec![];
    while Instant::now() < deadline {
        let page = service.poll(id).unwrap();
        assert!(page.queued_bytes <= MAX_OUTPUT);
        bytes.extend(page.data);
        if String::from_utf8_lossy(&bytes).contains(text) {
            return bytes;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    panic!("isolated SSH output deadline exceeded");
}
#[test]
fn protocol_idle_ssh_session_sends_keepalives_without_typing_into_the_pty() {
    let directory = tempfile::tempdir().unwrap();
    let trace_path = directory.path().join("events.jsonl");
    let fixture = Fixture::with_trace(Some(&trace_path));
    let service = SshService::default();
    let probe = service.probe(fixture.endpoint()).unwrap();
    let id = service.connect(password_request(probe.token)).unwrap();
    until(&service, &id, "READY 中文😀\r\n");

    // libssh2 may send its first keepalive immediately. Require another during idle time.
    let deadline =
        Instant::now() + Duration::from_secs(u64::from(SSH_KEEPALIVE_INTERVAL_SECONDS) + 12);
    loop {
        let page = service.poll(&id).unwrap();
        assert_eq!(page.status, "connected");
        assert!(
            page.data.is_empty(),
            "keepalive must not write into the terminal"
        );
        let trace = std::fs::read_to_string(&trace_path).unwrap_or_default();
        if trace
            .lines()
            .filter(|line| line.contains("\"event\": \"keepalive\""))
            .count()
            >= 2
        {
            assert!(!trace.contains("\"event\": \"echo\""));
            break;
        }
        assert!(
            Instant::now() < deadline,
            "fixture did not receive periodic SSH keepalive"
        );
        std::thread::sleep(Duration::from_millis(100));
    }

    service
        .send(&id, Command::Input(b"still-connected\n".to_vec()))
        .unwrap();
    until(&service, &id, "still-connected\r\n");
    service.disconnect(&id).unwrap();
}

#[test]
fn protocol_password_authentication_can_outlast_the_handshake_timeout() {
    let fixture = Fixture::with_options(None, Duration::from_secs(9));
    let service = SshService::default();
    let probe = service.probe(fixture.endpoint()).unwrap();
    let id = service.connect(password_request(probe.token)).unwrap();
    until(&service, &id, "READY");
    service.disconnect(&id).unwrap();
}

#[test]
fn draft_password_authentication_can_outlast_the_handshake_timeout() {
    let fixture = Fixture::with_options(None, Duration::from_secs(9));
    let service = SshService::default();
    let target = TestTarget {
        endpoint: fixture.endpoint(),
        authentication: "password".into(),
        private_key_path: None,
    };
    let addresses = [SocketAddr::from(([127, 0, 0, 1], fixture.port))];
    let deadline = || Instant::now() + Duration::from_secs(5);
    let probe = service
        .test_probe_resolved(target.clone(), &addresses, deadline())
        .unwrap();
    service
        .test_authenticate_resolved(
            TestAuthRequest {
                target,
                token: probe.token,
                trust_host: true,
                password: Some("fixture-only".into()),
                passphrase: None,
            },
            &addresses,
            deadline(),
        )
        .unwrap();
}

#[test]
fn protocol_password_pty_unicode_resize_backpressure_and_exit() {
    let fixture = Fixture::new();
    let service = SshService::default();
    let probe = service.probe(fixture.endpoint()).unwrap();
    assert!(!probe.trusted);
    assert_eq!(probe.fingerprint, fixture.fingerprint);
    let id = service
        .connect(password_request(probe.token.clone()))
        .unwrap();
    assert!(service.connect(password_request(probe.token)).is_err());
    assert_eq!(
        String::from_utf8(until(&service, &id, "READY")).unwrap(),
        "READY 中文😀\r\n"
    );
    service
        .send(&id, Command::Input("回显😀\n".as_bytes().to_vec()))
        .unwrap();
    assert!(
        String::from_utf8(until(&service, &id, "回显😀"))
            .unwrap()
            .contains("回显😀")
    );
    service.send(&id, Command::Resize(91, 27)).unwrap();
    service
        .send(&id, Command::Input(b"size\n".to_vec()))
        .unwrap();
    until(&service, &id, "SIZE 91 27");
    service
        .send(&id, Command::Input(b"flood\n".to_vec()))
        .unwrap();
    std::thread::sleep(Duration::from_millis(350));
    let mut bytes = until(&service, &id, "FLOOD-END");
    if !String::from_utf8_lossy(&bytes).contains("STDERR-END") {
        bytes.extend(until(&service, &id, "STDERR-END"));
    }
    assert_eq!(bytes.iter().filter(|c| **c == b'x').count(), 1024 * 1024);
    service
        .send(&id, Command::Input(b"exit\n".to_vec()))
        .unwrap();
    for _ in 0..200 {
        if service.poll(&id).unwrap().status == "disconnected" {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(service.poll(&id).unwrap().status, "disconnected");
    service.disconnect(&id).unwrap();
    assert!(service.poll(&id).is_err());
}
#[test]
fn protocol_key_auth_and_host_changes_are_checked_before_authentication() {
    let mut fixture = Fixture::new();
    let service = SshService::default();
    let mut refused = password_request(service.probe(fixture.endpoint()).unwrap().token);
    refused.trust_host = false;
    assert!(service.connect(refused).is_err());
    let mut wrong = password_request(service.probe(fixture.endpoint()).unwrap().token);
    wrong.password = Some("wrong-fixture-password".into());
    assert_eq!(
        service.connect(wrong).unwrap_err(),
        "SSH密码认证失败，服务器拒绝认证"
    );
    let probe = service.probe(fixture.endpoint()).unwrap();
    assert!(probe.trusted);
    let output = ProcessCommand::new("openssl")
        .args(["genrsa", "-traditional", "2048"])
        .stderr(Stdio::null())
        .output()
        .unwrap();
    assert!(output.status.success());
    let mut request = password_request(probe.token);
    request.password = None;
    request.private_key = Some(String::from_utf8(output.stdout).unwrap());
    let id = service.connect(request).unwrap();
    until(&service, &id, "READY");
    service.disconnect(&id).unwrap();
    let pending = service.probe(fixture.endpoint()).unwrap();
    fixture.rotate();
    assert!(
        service
            .connect(password_request(pending.token))
            .err()
            .unwrap()
            .contains("指纹")
    );
    assert!(
        service
            .probe(fixture.endpoint())
            .err()
            .unwrap()
            .contains("指纹")
    );
}

#[test]
fn protocol_explicit_private_key_file_and_encrypted_rsa_passphrase() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    let service = SshService::default();
    let directory = std::env::temp_dir().join(format!("aic-ops-test-key-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&directory).unwrap();
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700)).unwrap();
    let path = directory.join("fixture-rsa.pem");
    // Keys are generated for this fixture, never logged, and removed after use.
    for encrypted in [false, true] {
        let mut command = ProcessCommand::new("openssl");
        command.args(["genrsa", "-traditional"]);
        if encrypted {
            command.args(["-aes256", "-passout", "stdin"]);
        }
        let mut child = command
            .arg("2048")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(b"fixture-key-passphrase\n")
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        std::fs::write(&path, output.stdout).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let mut request = password_request(service.probe(fixture.endpoint()).unwrap().token);
        request.password = None;
        request.private_key_path = Some(path.to_str().unwrap().into());
        request.passphrase = encrypted.then(|| "fixture-key-passphrase".into());
        let result = service.connect(request);
        std::fs::remove_file(&path).unwrap();
        let id = result.expect("explicit generated RSA path must authenticate");
        until(&service, &id, "READY");
        service.disconnect(&id).unwrap();
    }
    std::fs::remove_dir(directory).unwrap();
}

#[test]
fn draft_test_authenticates_without_channel_shell_pin_or_registered_session() {
    let path = std::env::temp_dir().join(format!("ops-ssh-probe-{}", uuid::Uuid::new_v4()));
    let fixture = Fixture::with_trace(Some(&path));
    let service = SshService::default();
    let target = TestTarget {
        endpoint: fixture.endpoint(),
        authentication: "password".into(),
        private_key_path: None,
    };
    let addresses = vec![std::net::SocketAddr::from(([127, 0, 0, 1], fixture.port))];
    let probe = service
        .test_probe_resolved(
            target.clone(),
            &addresses,
            Instant::now() + Duration::from_secs(5),
        )
        .unwrap();
    let request = TestAuthRequest {
        target: target.clone(),
        token: probe.token,
        trust_host: true,
        password: Some("fixture-only".into()),
        passphrase: None,
    };
    service
        .test_authenticate_resolved(request, &addresses, Instant::now() + Duration::from_secs(5))
        .unwrap();
    assert!(service.sessions.lock().unwrap().is_empty());
    assert!(service.pins.lock().unwrap().is_empty());
    let deadline = Instant::now() + Duration::from_secs(2);
    let trace = loop {
        let text = std::fs::read_to_string(&path).unwrap_or_default();
        if text.contains("authentication") {
            break text;
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    };
    assert!(trace.contains("true"));
    for event in ["channel", "pty", "shell"] {
        assert!(!trace.contains(event));
    }
    std::fs::remove_file(path).unwrap();
}
#[test]
fn draft_test_challenge_refuses_changed_target_and_requires_fingerprint_confirmation() {
    let fixture = Fixture::new();
    let service = SshService::default();
    let target = TestTarget {
        endpoint: fixture.endpoint(),
        authentication: "password".into(),
        private_key_path: None,
    };
    let addresses = vec![std::net::SocketAddr::from(([127, 0, 0, 1], fixture.port))];
    for changed in [true, false] {
        let probe = service
            .test_probe_resolved(
                target.clone(),
                &addresses,
                Instant::now() + Duration::from_secs(5),
            )
            .unwrap();
        let mut other = target.clone();
        if changed {
            other.endpoint.host = "localhost".into();
        }
        let request = TestAuthRequest {
            target: other,
            token: probe.token,
            trust_host: changed,
            password: Some("fixture-only".into()),
            passphrase: None,
        };
        assert!(
            service
                .test_authenticate_resolved(
                    request,
                    &addresses,
                    Instant::now() + Duration::from_secs(5)
                )
                .is_err()
        );
    }
    assert!(service.sessions.lock().unwrap().is_empty());
    assert!(service.pins.lock().unwrap().is_empty());
}

#[test]
fn draft_key_authentication_works_without_opening_an_interactive_session() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    let service = SshService::default();
    let root = std::env::temp_dir().join(format!("ops-draft-key-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&root).unwrap();
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
    let path = root.join("key.pem");
    let output = ProcessCommand::new("openssl")
        .args(["genrsa", "-traditional", "2048"])
        .stderr(Stdio::null())
        .output()
        .unwrap();
    assert!(output.status.success());
    std::fs::write(&path, output.stdout).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    let target = TestTarget {
        endpoint: fixture.endpoint(),
        authentication: "key".into(),
        private_key_path: Some(path.to_str().unwrap().into()),
    };
    let addresses = vec![std::net::SocketAddr::from(([127, 0, 0, 1], fixture.port))];
    let probe = service
        .test_probe_resolved(
            target.clone(),
            &addresses,
            Instant::now() + Duration::from_secs(5),
        )
        .unwrap();
    service
        .test_authenticate_resolved(
            TestAuthRequest {
                target,
                token: probe.token,
                trust_host: true,
                password: None,
                passphrase: None,
            },
            &addresses,
            Instant::now() + Duration::from_secs(5),
        )
        .unwrap();
    assert!(service.sessions.lock().unwrap().is_empty());
    assert!(service.pins.lock().unwrap().is_empty());
    std::fs::remove_dir_all(root).unwrap();
}
#[test]
fn draft_test_rechecks_changed_fingerprint_before_authentication() {
    let mut fixture = Fixture::new();
    let service = SshService::default();
    let target = TestTarget {
        endpoint: fixture.endpoint(),
        authentication: "password".into(),
        private_key_path: None,
    };
    let addresses = vec![std::net::SocketAddr::from(([127, 0, 0, 1], fixture.port))];
    let probe = service
        .test_probe_resolved(
            target.clone(),
            &addresses,
            Instant::now() + Duration::from_secs(5),
        )
        .unwrap();
    fixture.rotate();
    assert!(
        service
            .test_authenticate_resolved(
                TestAuthRequest {
                    target,
                    token: probe.token,
                    trust_host: true,
                    password: Some("fixture-only".into()),
                    passphrase: None
                },
                &addresses,
                Instant::now() + Duration::from_secs(5)
            )
            .err()
            .unwrap()
            .contains("指纹")
    );
    assert!(service.sessions.lock().unwrap().is_empty());
}
#[test]
fn draft_ssh_handshake_deadline_closes_a_stalled_transport() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut bytes = vec![];
        stream.read_to_end(&mut bytes).is_ok()
    });
    let endpoint = Endpoint {
        host: "127.0.0.1".into(),
        port: address.port(),
        username: "fixture".into(),
    };
    let started = Instant::now();
    assert!(
        handshake_resolved(
            &endpoint,
            &[address],
            Instant::now() + Duration::from_millis(100)
        )
        .is_err()
    );
    assert!(started.elapsed() < Duration::from_secs(1));
    assert!(server.join().unwrap());
}

#[test]
fn sftp_downloads_a_file_and_a_tree_and_preserves_existing_files() {
    let remote = tempfile::tempdir().unwrap();
    let local = tempfile::tempdir().unwrap();
    fs::create_dir_all(remote.path().join("tree/nested")).unwrap();
    fs::create_dir(remote.path().join("tree/empty")).unwrap();
    fs::write(remote.path().join("single.bin"), b"abc").unwrap();
    fs::write(remote.path().join("tree/nested/中文.bin"), [0, 1, 255]).unwrap();
    let fixture = Fixture::with_sftp(remote.path());
    let service = SshService::default();
    let probe = service.probe(fixture.endpoint()).unwrap();
    let request = password_request(probe.token);
    let login = request.password.clone();
    let id = service.connect(request).unwrap();
    let destination = local.path().to_str().unwrap().to_owned();
    let download = |path: &str| {
        service.download(
            fixture.endpoint(),
            login.clone(),
            None,
            None,
            path.into(),
            destination.clone(),
        )
    };

    let file = download("/single.bin").unwrap();
    assert_eq!((file.files, file.bytes), (1, 3));
    assert_eq!(Path::new(&file.local_path), local.path().join("single.bin"));
    assert_eq!(fs::read(local.path().join("single.bin")).unwrap(), b"abc");
    let tree = download("/tree/").unwrap();
    assert_eq!((tree.files, tree.bytes), (1, 3));
    assert!(local.path().join("tree/empty").is_dir());
    assert_eq!(
        fs::read(local.path().join("tree/nested/中文.bin")).unwrap(),
        [0, 1, 255]
    );

    fs::write(remote.path().join("single.bin"), b"new").unwrap();
    assert!(download("/single.bin").err().unwrap().contains("同名"));
    assert!(download("/tree").err().unwrap().contains("同名"));
    assert_eq!(fs::read(local.path().join("single.bin")).unwrap(), b"abc");
    assert!(download("/missing").is_err());
    assert_eq!(fs::read_dir(local.path()).unwrap().count(), 2);

    let uploaded = service
        .upload(
            fixture.endpoint(),
            login,
            None,
            None,
            vec![file.local_path],
            "/tree".into(),
        )
        .unwrap();
    assert_eq!((uploaded.files, uploaded.bytes), (1, 3));
    assert_eq!(
        fs::read(remote.path().join("tree/single.bin")).unwrap(),
        b"abc"
    );
    service.disconnect(&id).unwrap();
}

#[cfg(unix)]
#[test]
fn sftp_directory_failure_publishes_no_partial_download() {
    let remote = tempfile::tempdir().unwrap();
    let local = tempfile::tempdir().unwrap();
    fs::create_dir(remote.path().join("tree")).unwrap();
    fs::write(remote.path().join("tree/good.txt"), b"data").unwrap();
    std::os::unix::fs::symlink("good.txt", remote.path().join("tree/link.txt")).unwrap();
    std::os::unix::fs::symlink("tree", remote.path().join("linked-tree")).unwrap();
    let fixture = Fixture::with_sftp(remote.path());
    let service = SshService::default();
    let probe = service.probe(fixture.endpoint()).unwrap();
    let request = password_request(probe.token);
    let login = request.password.clone();
    let id = service.connect(request).unwrap();

    let result = service.download(
        fixture.endpoint(),
        login.clone(),
        None,
        None,
        "/tree".into(),
        local.path().to_str().unwrap().into(),
    );

    assert!(result.err().unwrap().contains("符号链接"));
    let link = service.download(
        fixture.endpoint(),
        login,
        None,
        None,
        "/linked-tree/".into(),
        local.path().to_str().unwrap().into(),
    );
    assert!(link.is_err());
    assert_eq!(fs::read_dir(local.path()).unwrap().count(), 0);
    service.disconnect(&id).unwrap();
}

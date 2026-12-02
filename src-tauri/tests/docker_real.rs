#![cfg(all(feature = "external-fixtures", target_os = "linux"))]

use opspier::image_management::{ImageEngine, images_list};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::process::Command;

#[tokio::test]
async fn docker_images_match_local_daemon_inventory() {
    let endpoint =
        std::env::var("DOCKER_HOST").expect("set DOCKER_HOST to the local Docker socket");
    assert!(
        endpoint.starts_with("unix://"),
        "DOCKER_HOST must point to a local Unix socket"
    );
    assert!(
        std::env::var("DOCKER_CONTEXT").map_or(true, |context| context.is_empty()),
        "unset DOCKER_CONTEXT so both commands use DOCKER_HOST"
    );

    let engine: ImageEngine = serde_json::from_value(json!({"runtime": "docker"})).unwrap();
    let images = images_list(engine)
        .await
        .expect("OpsPier Docker image list");

    let mut docker = Command::new("docker");
    docker
        .args([
            "image",
            "ls",
            "--all",
            "--digests",
            "--no-trunc",
            "--format",
            "{{json .}}",
        ])
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(20), docker.output())
        .await
        .expect("Docker CLI image list timed out")
        .expect("read Docker CLI image inventory");
    assert!(output.status.success(), "Docker CLI image list failed");
    let stdout = String::from_utf8(output.stdout).expect("UTF-8 Docker image inventory");
    let mut expected: Vec<_> = stdout
        .lines()
        .map(|line| {
            let row: Value = serde_json::from_str(line).expect("Docker CLI image row");
            let repository = row["Repository"].as_str().expect("image repository");
            let tag = row["Tag"].as_str().expect("image tag");
            let reference = match (repository, tag) {
                ("" | "<none>", _) | (_, "" | "<none>") => None,
                _ => Some(format!("{repository}:{tag}")),
            };
            json!({
                "reference": reference,
                "repository": repository,
                "tag": tag,
                "id": row["ID"],
                "digest": row["Digest"],
                "size": row["Size"],
            })
        })
        .collect();
    let mut actual: Vec<_> = images
        .into_iter()
        .map(|image| serde_json::to_value(image).expect("serialize OpsPier image row"))
        .collect();

    assert!(
        !expected.is_empty(),
        "the local Docker daemon needs at least one image"
    );
    actual.sort_by_cached_key(Value::to_string);
    expected.sort_by_cached_key(Value::to_string);
    assert_eq!(actual.len(), expected.len(), "image row count");
    assert!(actual == expected, "OpsPier and Docker image fields differ");
    println!("Verified {} Docker image rows", actual.len());
}

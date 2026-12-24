# OpsPier

[简体中文](README.zh-CN.md) · [Download](https://github.com/liuxuzxx/opspier/releases)

OpsPier is a desktop operations workbench for SSH, Kubernetes, Nacos, MySQL, Apache Doris, MinIO, and Kafka. Keep connections organized and switch between terminals, resources, and developer tools in one window.

![OpsPier HTTP request debugger showing a sample JSON health response](refs/README/img-2.png)

## Download for Linux x86_64

Get the packages and `SHA256SUMS-linux-x86_64.txt` from [GitHub Releases](https://github.com/liuxuzxx/opspier/releases). The packages target Ubuntu 22.04 and compatible Linux desktops.

| Package | How to start |
| --- | --- |
| Portable `.tar.gz` | Extract it and run `./OpsPier` inside the extracted directory. |
| AppImage | Make the file executable and run it. |
| Debian `.deb` | Install it with `sudo apt install ./<package>.deb` and open OpsPier from the application menu. |

To verify a downloaded package, run `sha256sum --ignore-missing -c SHA256SUMS-linux-x86_64.txt` in the download directory.

## What you can do

- **SSH and SFTP** — Open password- or key-authenticated terminals, verify host fingerprints, split terminal panes, and upload or download files and directories from the terminal menu.
- **Kubernetes and Nacos** — Browse cluster resources, YAML, and pod logs. Open an interactive terminal with your local `kubectl`. Manage Nacos configurations, services, and instances, with confirmations and read-back checks for changes.
- **MySQL and Apache Doris** — Browse schemas and indexes, run read-only SQL, cancel queries, and export results to CSV.
- **MinIO** — Browse buckets and folders, preview objects, and upload, download, or delete files.
- **Kafka** — Open saved clusters, inspect brokers and topic partitions, and browse messages by offset. Writable connections can create and delete topics, increase partition counts, and update individual topic settings.
- **Container images** — Browse and search local Docker, Podman, or containerd images. Pull an image, or replace its registry and push it in one action while preserving its path and tag.
- **HTTP and developer tools** — Debug HTTP requests with tabs, collections, and environments. Import cURL or local OpenAPI descriptions. Format and convert common data formats, inspect JSON trees, test regular expressions, and preview Markdown.

Saved connection credentials use the system credential store.

The image workspace uses the local Docker or Podman CLI, or `nerdctl` for containerd. Independent proxy and direct transfers use `skopeo` when the runtime controls registry networking. Applying the Docker daemon proxy supports the Linux Docker system service and asks before restarting it.

## Screenshots

### SSH file transfers

![OpsPier SSH terminal with the SFTP operations menu open](refs/README/img-1.png)

### Developer toolbox

![OpsPier developer toolbox formatting sample JSON](refs/README/img-3.png)

## Development

OpsPier uses Tauri 2, Rust, React, TypeScript, and Vite.

```bash
npm ci
npm test
npm run build
cargo test --manifest-path src-tauri/Cargo.toml --locked
```

The native build needs CMake and the [Tauri Linux prerequisites](https://v2.tauri.app/start/prerequisites/). See the [Linux release guide](scripts/release/README.md) for packaging and SSH test dependencies.

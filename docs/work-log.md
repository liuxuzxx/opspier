# OpsPier 开发接续记录

## 2026-12-02T18:34+08:00 · 补验镜像管理本机 Docker 集成

- 在 `feature/1.2.0-image-management` 分支的 `e377044` 基线上增加可单独运行的本机 Docker 清单验证。
- 镜像管理专项单元测试通过，包括 Rust 6 项、前端 2 项和 Docker 代理配置及回滚 3 项。Rust 默认全量测试 152 项通过。
- 在 218 的 Docker Engine 29.8.2 上，OpsPier 入口返回的 90 条镜像列表记录与 Docker CLI 的名称、标签、ID、摘要和大小逐条一致。本轮 Docker 集成为只读清单验证。
- 已配置 Linux 构建依赖时，在仓库运行 `env -u DOCKER_CONTEXT DOCKER_HOST=unix:///var/run/docker.sock cargo test --manifest-path src-tauri/Cargo.toml --locked --features external-fixtures --test docker_real -- --nocapture` 可复跑。拉取、换仓库推送和按次代理的测试仓库联调见[镜像管理验收记录](opspier-1.2.0-image-management.md)。

## 2026-12-02T18:25+08:00 · 完成镜像管理 1.2.0 接续验证

- 在 `feature/1.2.0-image-management` 分支的 `6b4f4c6` 基线上复核了版本号、Podman rootless 缺少 UID/GID 映射工具的提示、回归测试和验收记录。
- 用 `OPSPIER_SYSROOT` 接入已有 1.2.0 Linux SDK，使用 `AIC_OPS_FIXTURE_PYTHON_PATH` 指向包含 Paramiko 5.1.0 的本地 SSH 测试依赖，完整 Rust 测试 152 项通过。首轮 11 项 SSH 测试的夹具启动失败由缺少 Paramiko 引起，补齐后全量复测通过。
- 本次复跑前端 154 项、代理辅助脚本 3 项和发布辅助脚本 8 项均通过。前端生产构建、版本一致性、Rust 格式和 Git 差异检查通过。
- 已有 Debian 包元数据为 `ops-pier`、`1.2.0`、`amd64`，SHA-256 与镜像管理验收文档一致。
- 本次接续记录随 1.2.0 改动提交到当前开发分支。后续发布按发布流程执行。

## 2026-12-02T14:29+08:00 · 接续镜像管理 1.2.0

- 开发分支是 `feature/1.2.0-image-management`，当前提交为 `6b4f4c6`。
- 已核对工作区中待提交的 1.2.0 版本号更新、Podman rootless 缺少 UID/GID 映射工具的错误提示及其测试、中文 README 和[镜像管理验收记录](opspier-1.2.0-image-management.md)。镜像管理验收记录包含上次桌面安装和运行时联调结果。
- 本次复跑前端测试 154 项通过。版本一致性检查与 `git diff --check` 通过。
- 2026-12-02T14:32+08:00 补记。前端生产构建通过，代理辅助脚本 3 项和发布辅助脚本 8 项测试通过。现有 1.2.0 Debian 包的 SHA-256 与验收文档一致。
- 用 `rustc --test` 独立复跑现有 Podman UID/GID 映射错误提示用例并通过，覆盖两种映射工具缺失和镜像标签找不到的提示。
- 全量 Rust 测试在编译 `glib-sys` 时停在环境依赖，当前开发机的 `pkg-config` 找不到 `glib-2.0.pc`，`OPSPIER_SYSROOT` 也未配置。接续时可使用仓库 `build-env.sh` 支持的 SDK，或在已有完整桌面构建依赖的环境复跑 `cargo test --manifest-path src-tauri/Cargo.toml --locked`。
- 1.2.0 的版本号、Podman 提示、镜像管理验收文档和本次接续记录均留在当前分支工作区，待整理为提交。

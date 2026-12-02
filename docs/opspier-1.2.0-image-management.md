# OpsPier 1.2.0 本地镜像管理

## 版本与工作目录

- 目标版本为 `1.2.0`。
- 在主机 `172.16.81.218` 的 `/media/liuxu/data/code/github/opspier` 内开发和验证。需要切换开发内容时，在该目录内切换 Git 分支，无需新增工作树或并列源码目录。
- 当前开发分支为 `feature/1.2.0-image-management`，镜像功能从提交 `6b4f4c6` 接续。

## 需求与验收

| 需求 | 验收条件 |
| --- | --- |
| 浏览和搜索本地镜像 | 用户能在「容器镜像」工作区选择 Docker、Podman 或 containerd，并按镜像名、标签、ID 或摘要搜索。containerd 支持切换 namespace。 |
| 拉取镜像 | 输入镜像引用后可拉取到所选本地运行时，可为这一次传输选择是否使用代理，拉取成功后可在列表找到镜像。 |
| 更换仓库后推送 | 选择带标签的本地镜像，输入目标仓库，预览目标引用后打标签并推送。保留镜像路径和原标签。 |
| 管理传输代理 | 拉取和推送可分别选择代理或直连。将设置应用到 Linux Docker 守护进程时，界面要求确认服务重启。重启或生效检查失败时，恢复原配置。 |
| 显示运行时错误 | 运行时不可用或权限不足时显示可操作的提示。Podman rootless 缺少 `newuidmap` 或 `newgidmap` 时提示检查 UID/GID 映射工具。 |

## 任务

- [x] 接入容器镜像工作区，实现列表、搜索、拉取、换仓库推送和按次代理。
- [x] 在统一工作目录中保留 Podman rootless 提示修正和对应回归测试。
- [x] 核对前端镜像搜索、代理处理和 Rust 自动测试结果。
- [x] 在开发主机用应用相同的 Docker 列表参数验证本地镜像可读取。
- [x] 在可用的 Podman 和 containerd 环境分别验证列表和搜索，并在 containerd 验证 namespace 切换。
- [x] 使用测试镜像仓库验证直连和代理下的拉取、换仓库推送，并确认镜像在本地和目标仓库的状态。
- [x] 将应用版本从 `1.1.4` 更新到 `1.2.0` 并检查版本一致性。覆盖前端包、Tauri 配置、Rust 包和对应锁文件。
- [x] 构建并安装 `1.2.0` Linux 安装包，从桌面界面复测本地镜像列表、搜索和传输，记录验收结果。

## 验收结果（2026-12-02）

- 在 Ubuntu 26.04 x86_64 开发机生成 `OpsPier_1.2.0_amd64.deb`，通过 `dpkg` 安装到独立根目录，再从包内启动桌面应用。包元数据为 `ops-pier`、`1.2.0`、`amd64`。
- 桌面界面读取并搜索 Docker、隔离 Podman 和隔离 containerd 镜像。将 containerd namespace 从 `default` 切到 `opspier-fixture` 后，列表显示新 namespace 的镜像。
- 使用两个回环地址上的 TLS 测试仓库和本地 CONNECT 代理验证 Docker 镜像传输。代理和直连分别从源仓库拉取、预览目标引用、换仓库打标签并推送。通过代理连接记录、Docker 本地镜像检查和目标仓库查询核对传输结果。
- 桌面界面验证 Docker 守护进程的重启确认与取消。重启失败和代理未生效时的配置恢复由 Python 测试模拟验证。
- 前端 154 项、Rust 152 项、Python 代理辅助脚本 3 项和发布辅助脚本 8 项测试通过。前端生产构建与版本一致性检查通过。
- 本次 Debian 包的 SHA-256 为 `8a37190520ea9582cdf10e32403b1050ed0848b4a8c7ff78b533bcc9fdfa4d39`。

## 代码入口

- [镜像工作区](../src/ImagePanel.tsx)
- [本地运行时和镜像传输](../src-tauri/src/image_management.rs)
- [Docker 守护进程代理](../src-tauri/src/image_docker_proxy.py)

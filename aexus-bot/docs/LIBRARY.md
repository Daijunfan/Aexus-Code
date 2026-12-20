# Library 资料库、文件预览与云主机管理

Aexus Bot 的 **`Library`（资料库）** 主视图（顶栏顺序：`Library` | `Bots` | `News`）统一管理本软件的所有存储空间、文件夹书架、Saved Clips 收藏剪藏、工作区文件浏览、基础文件预览、全局搜索与 SSH 云主机管理。

## 存储全景与核心存储域

`library.overview` 按物理域统计磁盘占用、文件数、最近活跃文件、大文件排行及类型分布：

1. **Employee Workspaces**：集中本地工作空间（默认 `~/Aexus-bot-workspaces/<员工目录>`，可配置）与云端绑定目录。
2. **Private Chat Storage（与工作空间完全解耦）**：保存于 Mac 本机 `~/.aexus-bot/direct/<employeeId>/` 的私聊账本与附件，清空私聊存储（`direct.clear`）绝不影响员工工作区或原生会话。
3. **Groups & Channels**：群共享工作区、已发布群附件及频道归档。
4. **Shared Workspace**：跨成员共享中转目录（`~/.aexus-bot/Shared`）。
5. **Cloud Hosts**：已登记 SSH/VM 主机配置、密钥及状态目录（`~/.aexus-bot/cloud-hosts`，支持从历史 `plugin-access.json` 中的 `cloud-hosts` 授权迁移至 `host-access.json`）。

## 主要功能区

- **Folder Shelf & Storage Overview（文件夹书架与存储全景）**：按文件夹书架、Saved Clips 与工作区组织资料，直观查看各存储域占用、文件类型分布与近期活跃文件。
- **All Files & Basic File Viewer（全部文件与基础文件预览）**：全屏分栏文件树与可视化画廊，支持 PDF、Markdown、HTML、图片、代码与文本的内联预览/查看、编辑、重命名、回收站撤销与 Finder 定位。
- **Super Search（超级搜索）**：`library.search` 实时检索文件名（`files`）、文本正文行片段（`content`，含行号）、私聊/群组/频道消息与附件（`conversations`）以及云主机（`hosts`），支持多域过滤、类型、员工、云主机、体积与时间窗口筛选。
- **Cloud Hosts（云主机管理）**：SSH 与虚拟机配置管理、凭据加密存储与查看（`host.credentials`）、指纹扫描与信任、远端 SFTP 文件浏览器（`host.files`）、多标签 `@xterm/xterm` 交互终端（`host.terminal-*`）、单次远端命令（`host.exec`）及逐主机员工权限（`host.access`）。

## 权限模型与 CLI 入口

- **完整 CLI 入口**：`agents library overview`、`agents library search`、`agents host resources / access / files / ...`（支持位置参数、`--flag value`、`--flag=value`、`@file.json` 与 `--json`）。
- **用户 / Secretary**：拥有全部存储浏览、`library.overview`、`library.search`、Cloud Hosts 全量管理及员工逐主机授权权（`host.access`）。
- **普通员工 / Manager / Governor**：`library.overview`、`library.search`、`host.access` 默认仅对用户/Secretary 开放；普通员工经用户或 Secretary 授权后，可通过 `agents host resources` + `agents host ...` 操作已授权或绑定的云主机。读取本文档不授予任何执行权限。

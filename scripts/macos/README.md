# macOS 安装授权

应用由固定的本地签名证书签名，证书私钥留在登录钥匙串。公开的证书指纹保存在 `~/.config/aexus-code/signing.json`。

`~/.local/share/aexus-code/keychain-access` 是固定签名的本地安装助手。它仅从 `Aexus Code Keychain Bridge` 读取 Aexus 的原有加密密钥，通过匿名管道交给安装版应用。安装版在 Node 模式中调用 `keychain-storage.node`，用同一把密钥恢复自己的 Safe Storage 记录并立即校验读取。所有钥匙串操作均关闭系统交互，整个过程不创建窗口，也不保存登录密码。

Bridge 记录本身由登录钥匙串加密，仅授权 Aexus 应用及固定的本地签名助手读取。它保留更新前后的同一把加密密钥，使已保存的扩展凭据可以继续解密。安装时应用必须已退出。

通过 `scripts/aexus-install.sh` 安装。安装助手及其签名身份必须保持稳定；不要在未迁移现有 Bridge 授权的情况下重新编译覆盖助手。C / Objective-C 文件为安装助手的源码，首次授权迁移在本机完成，不打包进编辑器，也不读取其他服务的凭据。

## 本地更新与会话恢复

完成打包后运行 `./scripts/aexus-install.sh`。应用未启动时直接安装。应用运行时，安装器先验证签名，把新包复制到用户私有目录，再交由一次性的 macOS 后台作业处理。终端显示 `Update queued` 只代表已排队。

作业通过当前安装版的 ADE 接口读取各窗口的页面、未发送草稿和 Agent 活动。连续两次页面一致、无未发送草稿（编辑器脏改动、Chat 草稿、Webview 输入框文字/粘贴图片），且没有绑定在当前应用进程树内的运行中会话，才会请求正常退出。脱离应用独立运行的常驻 Antigravity Hub 守护进程（`aexus.ade.persistentAntigravityHub`）、远端 SSH 会话及外部终端/桌面会话会在换包重启期间持续运行不被打断；应用重启后自动重连恢复。退出被取消或超时则保留当前安装，不强制结束进程。用户主动退出时会安装，但不会擅自重开窗口。

正常退出时工作台保存布局和编辑器。换包后后台重新打开应用，核对页面名、顺序、当前页、各页的会话 URI 和选中的会话。采用工作台的窗口恢复设置，建议保留默认值 `window.restoreWindows = all`。未发送的草稿由各自插件管理。更新器不会重发消息，也不会迁移执行中的插件进程。

日志位于 `~/.local/state/aexus-code/update/update.log`，更新前的页面与会话标识位于同目录的 `pages.json`。看到 `Restored pages and session IDs verified.` 表示应用报告的布局与更新前一致。恢复不一致时保留现场供核查。

# Dot & Grok 的 Chrome 网页中转

在 Aexus 的 **Chats → Dot & Grok** 中查看会话、历史、发送消息和附件。提供方页面在安装 **Aexus Bot Chats Relay** 的 Chrome 用户资料中打开。本机 Core 使用同一账户已经登录的官方网页控件。旧原生应用接口、桌面执行组件、钥匙串读取和原生凭据回退均已移除。

- Dot 使用 [ChatGPT 的 Dots 网页](https://chatgpt.com/dots)。
- Grok Bot 使用 [Grok 官网的 Bots 侧栏](https://grok.com/release-notes/oct-03-2026)。是否显示 Bot 由 Chrome 当前账户的订阅与访问权限决定。

## 首次使用与迁移

1. 在安装中转扩展的 Chrome 用户资料中登录提供方。Aexus 默认通过本机回环端口 `19528` 连接该扩展。
2. 进入 Chats 的 Dot & Grok，刷新网页目录，然后打开对应的 Bot 条目。目录反映页面当前实际展示的对象。折叠、懒加载或未开放的对象不计入完整账户总数。
3. 已有 Aexus 会话按准确的原生标识或已关联链接复用。无法核实对应关系时，在原会话内选择「关联 Chrome 会话」，粘贴该 Bot 官方网页的完整地址。更新链接保留 Aexus 会话 ID、历史、权限、外观和工作区。
4. 从旧扩展升级时，页面提示重新加载 **Aexus Bot Chats Relay** 后再刷新。Chrome 退出、切换账户、页面无法访问或网页缺少对应控件时，Core 明确报错，输入和本地历史可继续查看。

## 发送与文件

- `direct.send` 与 `chat.send/post` 都经过同一 Chrome 中转。已明确授权的操作者从本地会话传入正文或已选附件。后台标签只操作能核实地址和控件的 Bot 页面。
- 一次提交只点一次网页发送。网页出现新的用户消息后记录送达确认。确认丢失时保存不确定状态，按原 `clientMessageId` 查询，先核对网页历史再决定下一步。
- 历史只同步网页中可识别身份的对话消息。既有本地记录保留，网站未渲染的历史分页或无法辨识的消息不会被承诺已导入。
- 出站文件经过网页起始输入区提供的附件能力，待网页确认附件后提交。入站文件读取会话里的同站下载链接。Dot 消息中直接显示的图片按消息 ID 同步到原消息，保存在本机后可预览和放大；Chrome 无法读取图片时可在原网页查看。旧版私有文件 ID 仍留在历史记录，需从官方网页下载原件。
- `bot.profile.actions` 指明网页中核实到的操作。停止按钮存在时可在 Chrome 执行停止。创建、改名、成员变更、重置和删除等尚无可靠网页控件时，API 返回明确的不可用原因。

## CLI

```sh
agents bot catalog --json
agents bot browser-inspect --provider dots --json
agents bot browser-link --id LOCAL_ID --expected-revision 1 --url 'https://chatgpt.com/dots/...' --json
agents bot browser-reload --json
```

`bot.browser-open` 是显式在 Chrome 中打开所选会话或平台入口的辅助操作。日常收发从 Aexus 发起。 `bot.update` 只修改本地别名。`bot.delete` 只断开 Aexus 的本地连接，保留原会话和工作区。`bot.restore` 恢复保存的本地记录，原员工授权需重新授予。

中转方式约束的是 Aexus 的调用路径。自动读取网页输出仍受对应服务的账户与使用条款约束。 [OpenAI 使用条款](https://openai.com/policies/terms-of-use/) · [Grok 可接受使用政策](https://x.ai/legal/acceptable-use-policy)

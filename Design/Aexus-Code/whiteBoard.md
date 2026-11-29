3.White Board

说明：
白板用于项目与部门内的异步信息沉淀与跨机文件共享，可存储两类条目：1. 消息（信息）、2. 文件。拥有写权限的成员均可发布消息、上传文件。
核心规则：
部门一板制：当白板与部门绑定时，一个部门最多只能拥有一块白板。
上下文防爆机制：
• 消息轻重分离：消息列表默认仅保存并展示“一句话描述 + 详情指针 ID”，需要查看长文正文时再凭 ID 单独拉取。
• 文件只下载不直读：文件不提供在线内容查看接口（防止二进制流或大文件撑爆上下文），仅提供统一的下载保存至指定路径接口。
• 留言自适应内联：白板内定向留言若在 300 字以内直接内联返回全文，无需详情指针 ID；超过 300 字则自动转为指针模式，需凭留言 ID 拉取全文。
文件独立备份与跨主机动态存储：
• 白板保存上传文件的完整独立备份，即使原工作区文件被删除，白板中的备份依然可用，且与 Ticket 私聊存储物理隔离。
• 控制逻辑中心唯一常驻本地 Mac；白板元数据与文件备份可存储在本地 Mac 数据中心或远程云主机（云端默认路径为该主机 Home 下的 ~/.ade_store/{project_id}_{whiteboard_id}/，本地 Mac 数据中心仅保存远端指针），支持运行期动态调整存储目标主机（新数据写入新位置，历史数据按原指针透明读取）。
• 下载文件时 CLI 接口完全统一，控制中心自动识别文件存储位置与调用方所在主机，透明执行本机复制或经本地 Mac 跨主机传输。
角色定向留言与被动未读感知：
• 支持向同一白板内的任意角色（含 Manager）发送纯文本留言（不可留言附件文件；如需共享文件，先将文件上传至白板，再留言告知对方查看指定文件）。
• 调用针对某块白板的任意操作接口时，返回结果默认附带当前角色在该白板的 unread_count（未读留言数量）。

#功能清单
一、白板发现、权限与标签池管理
查看可用白板列表：查询自身有权限使用的全部白板，返回 [白板ID, 白板名称] 列表。
查看自身白板权限：查询自身在指定白板中的操作权限。
查看白板成员与权限：查询指定白板的全部可访问成员及其各自权限（可查看他人权限）。
创建与删除白板：所有者创建白板时可绑定部门（一部门限一板）、指定初始存储主机并设定初始标签类别；所有者可删除白板。
查看标签类别：查询指定白板当前支持的全部标签类别。
动态增删标签类别：白板所有者可在运行期间随时新增或删除标签类别。
二、消息与文件的读写、筛选与管控
发布消息：有写权限的成员发布消息（含一句话描述与可选详述），自行判断标注 1~5 星重要程度，并可选打上白板已有标签。
上传文件：有写权限的成员上传本地文件备份，填写一句话描述、标注 1~5 星重要程度及可选标签。
多维组合查看条目列表（三合一查询）：统一查询白板中的消息与文件摘要列表，支持组合以下条件（置顶条目优先展示）：
• 排序方式：按时间排序，或按 1~5 星重要程度排序；
• 筛选条件：限制返回条数、指定发布成员、指定标签类别、指定条目类型（消息/文件）、指定具体星级或星级区间（如 1-3 星）。
拉取详细消息：凭条目 ID 取出某条消息的完整详细正文。
下载备份文件：凭条目 ID 将白板备份文件下载保存至当前机器的指定路径（跨云端与本机接口统一）。
编辑与删除自身条目：成员可编辑、删除自己发布的消息与文件，并可给自己的消息或文件打标签。
所有者全局条目管理：白板所有者可对白板内任意消息和文件统一执行 打标签、调整星级、置顶/取消置顶、删除 操作。
三、白板角色留言
发送角色留言：向该白板内任意成员（含 Manager）发送定向文本留言（<=300 字直接内联，>300 字生成详情指针）。
查看本白板未读留言：读取当前白板中发给自己的未读留言列表。
查看单条留言详情：凭留言 ID 读取超过 300 字的长留言完整内容。
查看全局未读留言汇总：跨所有白板查看自己收到的未读留言汇总列表。



下面按与前两章完全统一的体例，给出 3. White Board 的 #字段设计 与全套 ade_wb_* #API设计，可直接贴入你的主设计文档：

#字段设计

说明：

⚬ 白板条目（BoardItem）统一承载“消息（msg）”与“文件（file）”两类数据，共享星级、标签、置顶等属性。
⚬ 控制逻辑中心固定在本地 Mac；每条消息详述和备份文件在后台均记录其实际落盘的 { storage_host, path } 指针（云端默认路径为 ~/.ade_store/{project_id}_{board_id}/），运行期动态切换白板 storage_host 时，新数据写入新主机，历史数据仍按原指针透明读取。
⚬ 针对指定 board_id 执行的任意 CLI 接口（删除白板除外），返回 JSON 顶层一律默认携带当前调用者在该白板的 unread_count（未读留言数）。

一、白板主体（Whiteboard）

board_id (string | 系统生成，只读)：白板全局唯一 ID。
project_id (string | 系统注入，只读)：归属的项目 ID。
name (string | 必填，所有者可编辑)：白板名称。
owner_id (string | 创建时锁定，只读)：白板所有者（创建该白板的 Agent 会话 ID）。
dept_id (string | null | 创建时选填，只读)：关联的部门 ID（一个部门最多只能绑定一块白板；未绑定部门或部门解散后为 null）。
storage_host (string | 创建时选填，支持动态调整)：当前白板新写入数据的默认存储主机，"local" 表示本地 Mac 数据中心，云端填对应云主机 IP（未指定时默认跟随创建者所在主机）。
tag_categories (string[] | 创建时选填，所有者可动态增删)：当前白板允许打上的标签类别池。
created_at (int | 系统生成，只读)：创建时间戳（毫秒）。

二、白板条目（BoardItem，含消息与文件）

item_id (string | 系统生成，只读)：条目唯一 ID（消息列表中的详情获取与文件下载均凭此 ID 操作）。
board_id (string | 系统绑定，只读)：所属白板 ID。
item_type ("msg" | "file" | 创建时锁定，只读)：条目类型（"msg" 为消息，"file" 为备份文件）。
author_id (string | 系统验签填入，只读)：发布该条目的 Agent 会话 ID。
summary (string | 必填，作者可编辑)：一句话简短描述（列表查询默认仅返回此摘要，避免撑爆上下文）。
stars (1 | 2 | 3 | 4 | 5 | 必填，作者及白板所有者可修改)：重要程度星级（1~5 星整数）。
tags (string[] | 选填，作者及白板所有者可修改，默认 [])：已绑定的标签数组（元素须存在于当前白板的 tag_categories 中）。
is_pinned (boolean | 白板所有者可修改，默认 false)：是否置顶（列表查询时置顶条目始终排在非置顶条目之前）。
has_detail (boolean | 系统维护，只读)：仅 item_type == "msg" 有效；标识是否存在附加长文本详述（为 true 时凭 item_id 拉取详细正文）。
file_meta (object | null | 系统维护，只读)：仅 item_type == "file" 有效，记录备份文件的 {"filename": string, "size_bytes": int}；消息条目固定为 null。
created_at / updated_at (int | 系统维护，只读)：发布时间与最后修改时间戳。

三、角色定向留言（BoardNote）

note_id (string | 系统生成，只读)：留言唯一 ID。
board_id (string | 系统绑定，只读)：所属白板 ID。
from_id (string | 系统验签填入，只读)：留言发送方 Agent 会话 ID。
to_id (string | 发送方必填)：留言接收方 Agent 会话 ID（须为对该白板拥有访问权限的成员，含 Manager）。
content_preview (string | 系统生成，只读)：当留言全文 <= 300 字时直接存放完整留言内容；当 > 300 字时存放前 300 字截断预览。
has_detail (boolean | 系统生成，只读)：<= 300 字时为 false（免指针直接读完）；> 300 字时为 true（需凭 note_id 调接口拉取完整全文）。
is_read (boolean | 系统维护，默认 false)：接收方是否已读（调用查看未读留言接口后自动置为 true）。
created_at (int | 系统生成，只读)：留言发送时间戳。

#API设计

零、总览

查看自身可使用的白板列表：ade_wb_list
查看自身在指定白板中的权限：ade_wb_my_perm
查看指定白板全部成员及各自权限：ade_wb_members
创建白板（支持绑定部门、设初始标签与存储位置）：ade_wb_create
动态调整白板配置（改名、动态切换存储位置）：ade_wb_config
删除白板：ade_wb_delete
查看白板标签类别列表：ade_wb_tags
动态增删白板标签类别（所有者）：ade_wb_tag_manage
发布白板消息：ade_wb_post_msg
上传白板备份文件：ade_wb_upload_file
多维组合查询消息与文件列表（三合一 + 标签/星级区间筛选）：ade_wb_items
根据 ID 拉取消息详细内容：ade_wb_get_msg
根据 ID 下载备份文件至指定路径（跨云端与本地统一接口）：ade_wb_download
编辑自身发布的消息或文件：ade_wb_edit_item
删除条目（自身条目或所有者删任意条目）：ade_wb_delete_item
所有者管控任意消息或文件（打标签、调星级、置顶）：ade_wb_manage_item
向白板内任意角色发送留言：ade_wb_note_send
查看当前白板给自己的未读留言：ade_wb_note_unread
根据 ID 查看超长留言详细内容：ade_wb_note_detail
查看自身跨所有白板的未读留言汇总：ade_wb_unread_all

一、全局调用契约与鉴权准则

⚬ 两级权限校验（对齐第 2 章）：控制中心先校验调用者是否通过部门归属享有该白板权限，通过即放行；未通过则校验是否存在第 2 章 ade_wb_grant 单独授权（创建者本人固定为 "owner"，默认拥有全部读写与管理权限；拥有写权限默认包含读权限）。
⚬ 默认回带未读留言数：凡带 <board_id> 的接口（除 ade_wb_delete 外），成功返回 JSON 均包含 "unread_count": <整数>。
⚬ 跨机透明文件与长文本路由：所有读写/下载接口在本地与云主机上参数完全一致；控制中心自动对比存储指针所在主机与调用者所在主机，自动完成本机复制或经本地 Mac 跨主机流转。

二、白板管理、权限与标签接口

查看可用白板列表：ade_wb_list

⚬ 调用格式：ade_wb_list
⚬ 成功返回：
{
"ok": true,
"boards": [
{"board_id": "wb_01", "name": "后端部公共白板"},
{"board_id": "wb_02", "name": "联调临时白板"}
]
}


查看自身在白板中的权限：ade_wb_my_perm

⚬ 调用格式：ade_wb_my_perm <board_id>
⚬ 成功返回：
{"ok": true, "board_id": "wb_01", "permission": "read_write", "unread_count": 2}


查看白板全部成员与权限：ade_wb_members

⚬ 调用格式：ade_wb_members <board_id>（具备只读及以上权限即可查看全部成员及各自权限）
⚬ 成功返回：
{
"ok": true,
"board_id": "wb_01",
"unread_count": 2,
"members": [
{"agent_id": "agent_l2_back", "name": "后端主管", "permission": "owner"},
{"agent_id": "agent_l3_api", "name": "接口开发", "permission": "read_write"},
{"agent_id": "agent_l3_guest", "name": "测试协查", "permission": "read"}
]
}


创建白板：ade_wb_create

⚬ 调用格式：
ade_wb_create \
--name "<白板名称>" \
[--dept <dept_id>] \
[--host <local|ip>] \
[--tags <tag1,tag2,...>]

⚬ 校验规则：若指定 --dept，调用者须拥有该部门管理权，且该部门当前尚未绑定任何白板（违反则报 ERR_DEPT_BOARD_EXISTS）；--host 不传默认跟随调用者所在主机。
⚬ 成功返回：{"ok": true, "board_id": "wb_01", "storage_host": "10.0.1.12", "unread_count": 0}

动态调整白板配置：ade_wb_config

⚬ 调用格式：ade_wb_config <board_id> [--name "<新名称>"] [--host <local|ip>]（仅白板所有者可调用；修改 --host 动态切换后续新写入数据的存储位置）
⚬ 成功返回：{"ok": true, "board_id": "wb_01", "storage_host": "local", "unread_count": 0}

删除白板：ade_wb_delete

⚬ 调用格式：ade_wb_delete <board_id>（仅白板所有者可调用，清理元数据及对应备份目录）
⚬ 成功返回：{"ok": true, "board_id": "wb_01"}

查看白板标签类别：ade_wb_tags

⚬ 调用格式：ade_wb_tags <board_id>（只读及以上可用）
⚬ 成功返回：{"ok": true, "board_id": "wb_01", "tags": ["API契约", "实验结论", "待修Bug"], "unread_count": 0}

动态增删标签类别：ade_wb_tag_manage

⚬ 调用格式：ade_wb_tag_manage <board_id> --action <add|remove> --tags <tag1,tag2,...>（仅白板所有者可用；remove 时同步从已有条目上剥离被删标签）
⚬ 成功返回：{"ok": true, "board_id": "wb_01", "tags": ["API契约", "实验结论"], "unread_count": 0}

三、消息与文件的读写、多维筛选与管控接口

发布消息：ade_wb_post_msg

⚬ 调用格式：
ade_wb_post_msg <board_id> \
--summary "<一句话消息描述>" \
--stars <1|2|3|4|5> \
[--tags <tag1,tag2,...>] \
[--detail "<详细内容>" | --detail-stdin | --detail-file <路径>]

⚬ 校验规则：需具备写权限；--tags 中的标签须存在于当前白板的 tag_categories 中；传入 --detail* 时落盘存储并置 has_detail = true。
⚬ 成功返回：{"ok": true, "board_id": "wb_01", "item_id": "itm_101", "unread_count": 0}

上传备份文件：ade_wb_upload_file

⚬ 调用格式：
ade_wb_upload_file <board_id> \
--file <当前机器待上传文件路径> \
--summary "<一句话文件说明>" \
--stars <1|2|3|4|5> \
[--tags <tag1,tag2,...>]

⚬ 行为说明：需具备写权限；控制中心将文件完整复制备份至当前白板配置的 storage_host 存储区，后续原路径文件即使被删改也不影响白板备份。
⚬ 成功返回：{"ok": true, "board_id": "wb_01", "item_id": "itm_102", "unread_count": 0}

多维组合查看消息与文件列表：ade_wb_items
将按时间、按星级、按成员、按标签、按星级区间合并为统一的强检索接口（只读及以上可用）。

⚬ 调用格式：
ade_wb_items <board_id> \
[--sort <time|stars>] \
[--limit <正整数>] \
[--author <agent_id>] \
[--tag <tag_name>] \
[--type <all|msg|file>] \
[--stars <N | M-N>]

⚬ 参数说明：
⚬ --sort：默认 "time"（最新在前）；传 "stars" 则按星级从高到低排（同星级按时间降序）。无论哪种排序，is_pinned == true 的置顶条目均排在最前面。
⚬ --stars：支持精确星级（如 --stars 5）或闭区间范围（如 --stars 1-3）。
⚬ --author、--tag、--type、--limit 可任意叠加取交集过滤。
⚬ 成功返回：
{
"ok": true,
"board_id": "wb_01",
"unread_count": 1,
"items": [
{
"item_id": "itm_101",
"item_type": "msg",
"author_id": "agent_l2_back",
"summary": "鉴权模块 v2 接口字段变更说明",
"stars": 5,
"tags": ["API契约"],
"is_pinned": true,
"has_detail": true,
"file_meta": null,
"created_at": 1764060000000
},
{
"item_id": "itm_102",
"item_type": "file",
"author_id": "agent_l3_api",
"summary": "压测基准配置样本",
"stars": 3,
"tags": ["实验结论"],
"is_pinned": false,
"has_detail": false,
"file_meta": {"filename": "bench_cfg.yaml", "size_bytes": 4096},
"created_at": 1764060500000
}
]
}


根据 ID 取出详细消息：ade_wb_get_msg

⚬ 调用格式：ade_wb_get_msg <board_id> <item_id>（只读及以上可用，仅针对 item_type  "msg" 且 has_detail  true 的条目）
⚬ 成功返回：
{"ok": true, "board_id": "wb_01", "item_id": "itm_101", "detail": "...完整详细消息正文...", "unread_count": 1}


下载备份文件至指定路径：ade_wb_download
文件不提供在线查看接口，统一通过此命令落盘至调用者机器指定路径（只读及以上可用）。

⚬ 调用格式：
ade_wb_download <board_id> <item_id> --dest <保存目标文件或目录路径>

⚬ 行为说明：控制中心自动识别该文件备份所在的 storage_host 与当前调用 Agent 所在的 host，自动执行本机复制或经本地 Mac 跨主机流式传输。
⚬ 成功返回：
{"ok": true, "board_id": "wb_01", "item_id": "itm_102", "saved_path": "/abs/path/to/bench_cfg.yaml", "unread_count": 1}


编辑自身消息或文件：ade_wb_edit_item

⚬ 调用格式：
ade_wb_edit_item <board_id> <item_id> \
[--summary "<新摘要>"] \
[--stars <1|2|3|4|5>] \
[--tags <tag1,tag2,...>] \
[--detail "<新详述>" | --detail-stdin | --detail-file <路径>] \
[--file <替换上传的新文件路径>]

⚬ 校验规则：需具备写权限，且调用者必须是该条目的 author_id 本人（消息可改 --detail*，文件可传 --file 更新备份）。
⚬ 成功返回：{"ok": true, "board_id": "wb_01", "item_id": "itm_101", "unread_count": 0}

删除消息或文件：ade_wb_delete_item

⚬ 调用格式：ade_wb_delete_item <board_id> <item_id>
⚬ 校验规则：该条目的 author_id 本人（需具备当前写权限）可删除自己的条目；白板所有者（owner_id）可删除白板内任意成员的消息与备份文件。
⚬ 成功返回：{"ok": true, "board_id": "wb_01", "item_id": "itm_101", "unread_count": 0}

所有者全局管控条目（置顶 / 调星级 / 打标签）：ade_wb_manage_item
白板所有者对任意消息或文件统一执行置顶、星级调整与标签设置。

⚬ 调用格式：
ade_wb_manage_item <board_id> <item_id> \
[--pin <true|false>] \
[--stars <1|2|3|4|5>] \
[--tags <tag1,tag2,...>]

⚬ 校验规则：仅白板 owner_id 可调用，对 "msg" 与 "file" 统一生效。
⚬ 成功返回：{"ok": true, "board_id": "wb_01", "item_id": "itm_102", "unread_count": 0}

四、角色定向留言接口

给白板内任意角色留言：ade_wb_note_send

⚬ 调用格式：
ade_wb_note_send <board_id> --to <target_agent_id> (--text "<留言文本>" | --stdin)

⚬ 校验与行为：调用者与 --to 目标（含 Manager）均须对该白板拥有访问权限；仅限文本，不可附带文件；文本长度 <= 300 字时直接内联保存（has_detail = false），> 300 字时截取前 300 字作为预览并将完整正文存入详情存储（has_detail = true）。
⚬ 成功返回：{"ok": true, "board_id": "wb_01", "note_id": "nt_301", "has_detail": false, "unread_count": 0}

查看本白板给自己的未读留言：ade_wb_note_unread

⚬ 调用格式：ade_wb_note_unread <board_id>
⚬ 行为说明：返回当前白板中 to_id == 当前调用者 且未读的全部留言，并将这些留言自动标记为 is_read = true（返回中的 unread_count 随之归零）。<= 300 字的留言直接在 content_preview 中完整呈现。
⚬ 成功返回：
{
"ok": true,
"board_id": "wb_01",
"unread_count": 0,
"notes": [
{
"note_id": "nt_301",
"from_id": "agent_l3_api",
"content_preview": "压测配置已上传为白板文件 itm_102，请下载核对参数。",
"has_detail": false,
"created_at": 1764060600000
}
]
}


查看单条长留言详细信息：ade_wb_note_detail

⚬ 调用格式：ade_wb_note_detail <board_id> <note_id>（仅留言发送方或接收方可调用，用于读取 has_detail == true 的超 300 字长留言全文）
⚬ 成功返回：
{"ok": true, "board_id": "wb_01", "note_id": "nt_302", "content": "...超300字的完整留言正文...", "unread_count": 0}


查看自身所有白板的未读留言汇总：ade_wb_unread_all

⚬ 调用格式：ade_wb_unread_all（仅汇总未读概览，不自动清空已读状态，需进入对应白板调用 ade_wb_note_unread 读取核销）
⚬ 成功返回：
{
"ok": true,
"total_unread": 3,
"boards": [
{"board_id": "wb_01", "name": "后端部公共白板", "unread_count": 2},
{"board_id": "wb_02", "name": "联调临时白板", "unread_count": 1}
]
}


五、统一错误码定义

错误码	触发场景
ERR_BOARD_NOT_FOUND	指定的 board_id 不存在或已被删除
ERR_WB_FORBIDDEN	调用者既不属于白板绑定部门的有效成员，也未被单独授予对应读/写权限
ERR_WB_NOT_OWNER	非白板所有者尝试执行增删标签类别、置顶、改他人星级、删他人条目或删改白板配置
ERR_DEPT_BOARD_EXISTS	创建白板绑定部门时，该部门已存在绑定白板（违反一部门一板制）
ERR_INVALID_TAG	打标签时使用了不在该白板 tag_categories 类别池中的未定义标签
ERR_ITEM_NOT_AUTHOR	非所有者成员尝试调用 ade_wb_edit_item 或 ade_wb_delete_item 操作他人发布的条目
ERR_FILE_NOT_READABLE	对 item_type == "file" 的文件条目调用 ade_wb_get_msg（文件必须走 ade_wb_download）
ERR_NOTE_TARGET_INVALID	ade_wb_note_send 指定的接收方对该白板无访问权限

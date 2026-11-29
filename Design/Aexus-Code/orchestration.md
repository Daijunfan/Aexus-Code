2.Orchestration总览

说明：
本节定义员工节点的拓扑结构、生命周期与部门权限管理。本机（标识为 local）与远程云主机统一抽象，接口完全一致。

核心规则：

严格单向管辖：仅允许上级操作下级，下级操作上级直接报权限错误。
同级通信约束：同级员工之间禁止传递 Ticket，仅可通过上级角色中转或通过白板共享信息。
部门树与嵌套规则：
⚬ 可将某员工设为部门根节点，其树下所有下属（含后续新建的下属）默认自动归入该部门并享有对应权限。
⚬ 部门支持多层嵌套，但同一部门的所有成员必须位于该部门根节点的同一棵子树下。
严禁跨部门管理：除全局顶级负责人，以及包裹了目标小部门的外层大部门负责人外，严禁任何跨部门管理行为（其他部门负责人或无部门的非顶级负责人，即使职级更高也不可操作其他部门员工）。
白板两级鉴权机制：
⚬ 若白板归属某部门，该部门成员默认享有读写权限（部门拥有者可调整部门内的白板权限配置）。
⚬ 控制中心校验白板操作权限时，先验证部门归属权限，通过即放行；未通过时再验证单独授予的个人权限。
⚬ 删除部门后，原成员自动失去该部门赋予的白板权限，需手动重新单独授权。

#功能清单

一、主机与引擎探测

查看云主机列表：查询当前 project_id 下保存的云主机列表，返回 [名称, IP] 数组。
查看已安装引擎：查询指定云主机或本机（local）已安装的 Coding Agent 引擎列表。
查看模型与思考程度：查询指定云主机或本机上某已安装引擎支持的候选模型列表及思考程度选项。

二、员工拓扑查询与节点管理
查看下属员工：按 BFS 遍历查询自身下属（含直接下属），支持指定遍历深度（如 depth=1, 2...）及多部门交集筛选（如筛选同时属于某几个部门的员工），返回 [职级(LN), 员工ID, 名称, 职责简介] 数组。
新增员工节点：指定主机 IP（本机填 local）、引擎、模型、思考程度、职级（须严格低于创建者）、名称、职责简介、直属上级 ID（默认挂在调用者自身名下）。若上级已处于部门中，新员工自动归入对应部门。
编辑员工节点信息：校验目标节点存在后，修改员工信息（含引擎、所选模型、思考程度等）；若该会话已启动并产生上下文（Session 已激活），则禁止更改引擎。
调整员工归属关系：职级锁死不可变，仅修改挂载的直属上级（如删除中间节点前先将其下属改挂至其他合规上级名下）。校验要求：新上级职级须严格高于被移动员工；操作者须为新上级本人，或职级同时严格高于被移动员工与新上级，且符合不跨部门管理约束。
删除员工节点：校验删除后不会导致任何下属悬空；与该员工关联的活跃 Ticket 自动移入无名列表并冻结（禁止再通过 ade_edit 传递）。

三、部门划分与白板权限管理
创建部门：将指定员工设为新部门根节点，其树下下属自动归属该部门。
编辑部门信息：修改自身拥有部门的名称、部门内白板权限等配置（前提是目标白板已划分进该部门）。
删除部门：解散指定部门，失效的部门白板权限需后续手动单独授权。
移出 / 移入部门：保持员工原有的上下级树归属关系不变，仅剥夺或恢复其在该部门的成员权利；移入前提是该员工位于该部门根节点的子树下。
查看部门成员：员工查询自身当前所在部门的全部成员信息，支持多部门交集筛选，返回 [职级(LN), 员工ID, 名称, 职责简介] 数组。
查看部门拓扑信息：查询自身及下属员工所属的部门列表（支持多重嵌套部门），并展示部门之间的包含关系。
单独授予白板权限：向自身下级员工单独授予读或写某块白板的权限（仅限操作者自己创建的白板）。


#字段设计

说明：

⚬ 所有实体均自动绑定所属项目的 project_id，跨项目完全隔离。
⚬ 职级统一以正整数 level 存储，展示为 "L<level>"（如 1 对应 "L1"，2 对应 "L2"；数值越小职级越高）。
⚬ 员工的部门归属由其所在汇报树的部门根节点动态推导，结合 excluded_dept_ids 判定是否享有该部门权利，避免移动节点或删除部门时产生脏数据。

一、员工节点（AgentNode）

agent_id (string | 系统生成，只读)：员工会话全局唯一 ID。
project_id (string | 系统注入，只读)：归属的项目 ID。
level (int | 创建时指定，锁死只读)：职级序号（展示为 L1, L2...，数值越小职级越高；创建时须严格低于创建者职级，即 新员工level > 创建者level）。
is_top_role (boolean | 系统标记，只读)：是否为项目全局顶级负责人（根节点为 true，享有跨部门管理权限）。
parent_id (string | null | 创建时指定，可通过归属接口修改)：直属上级员工 ID；顶级负责人为 null。
name (string | 必填，可编辑)：员工名称。
role_summary (string | 必填，可编辑)：一句话职责简介。
host (string | 创建时锁定，只读)：运行主机标识，本机固定为 "local"，远程云主机为其 IP 地址。
engine (string | 条件可编辑)：Coding Agent 引擎名称；当 session_started 为 false 时可修改，变为 true 后锁死只读。
model (string | 必填，可编辑)：当前选用的模型名称（须属于该主机对应引擎的模型列表）。
effort (string | 必填，可编辑)：当前思考程度档位（须属于该引擎支持的思考程度列表）。
session_started (boolean | 系统维护，只读，默认 false)：该员工会话是否已启动并产生上下文。
excluded_dept_ids (string[] | 系统维护，默认 [])：该员工已被“移出”（保留树归属但剥夺部门成员权利）的部门 ID 列表。

二、部门对象（Department）

dept_id (string | 系统生成，只读)：部门唯一 ID。
project_id (string | 系统注入，只读)：归属的项目 ID。
name (string | 必填，可编辑)：部门名称。
root_agent_id (string | 创建时锁定，只读)：部门根节点员工 ID；同一部门的所有成员必须位于该节点的子树下。
parent_dept_id (string | null | 系统自动推导，只读)：沿 root_agent_id 向上查找最近的外层包裹部门 ID（无外层部门则为 null），体现部门间的嵌套包含关系。
board_permissions (Record<string, "read" | "write" | "read_write"> | 可编辑)：划分进本部门的白板权限映射表（键为 board_id；白板归入部门时默认值为 "read_write"，可由部门拥有者调整）。

三、白板单独授权记录（BoardGrant）

board_id (string | 必填)：目标白板 ID（须为授权者本人创建的白板）。
agent_id (string | 必填)：被授权的下级员工 ID。
permission ("read" | "write" | "read_write" | 必填)：单独授予的操作权限（控制中心鉴权时先查部门权限，未通过再查此记录）。
granted_by (string | 系统填入，只读)：授权人 Agent ID。

#API设计

零、总览

查看当前项目的云主机列表：ade_host_list
查看本机或云主机已安装的引擎：ade_engine_list
查看指定引擎的模型列表与思考程度：ade_model_list
按深度 BFS 查看下属员工（支持多部门筛选）：ade_agent_list
新增员工节点：ade_agent_create
编辑员工节点信息：ade_agent_edit
调整员工归属关系（改挂上级）：ade_agent_move
删除员工节点（防下属悬空 + 冻结关联 Ticket）：ade_agent_delete
创建部门：ade_dept_create
编辑自身拥有的部门信息：ade_dept_edit
删除部门：ade_dept_delete
将员工移出 / 移入部门：ade_dept_member
查看所在部门全部成员（支持多部门筛选）：ade_dept_members
查看自身及下属的部门列表与包含关系：ade_dept_info
单独授予下级白板读写权限：ade_wb_grant

一、全局调用契约与管辖校验准则

⚬ 身份与返回约定：与 1. Ticket 完全一致，身份由会话环境变量自动识别；成功退出码 0 输出 {"ok": true, ...}，失败退出码 1 输出 {"ok": false, "code": "...", "error": "..."}。
⚬ 通用管辖权限判定（所有管理写接口前置执行）：调用者 Caller 操作目标员工 Target 时，必须同时满足：
上下级约束：Target 位于 Caller 的下属子树中，且 Caller.level < Target.level（数字更小代表职级更高）。
不跨部门约束：若 Caller.is_top_role == false，则不得存在任何包含 Target 却不包含 Caller 的独立外层部门（即无部门负责人或其他部门负责人不可跨入别的部门管理，除非 Caller 自身持有包裹该小部门的外层大部门）。

二、主机与引擎探测接口

查看云主机列表：ade_host_list

⚬ 调用格式：ade_host_list
⚬ 成功返回：
{
"ok": true,
"hosts": [
{"name": "gpu-node-01", "ip": "10.0.1.12"},
{"name": "cpu-builder", "ip": "10.0.1.15"}
]
}


查看已安装引擎：ade_engine_list

⚬ 调用格式：ade_engine_list --host <local|ip>
⚬ 成功返回：
{
"ok": true,
"host": "local",
"engines": ["claude-code", "codex", "gemini-cli"]
}


查看模型列表与思考程度：ade_model_list

⚬ 调用格式：ade_model_list --host <local|ip> --engine <engine>
⚬ 成功返回：
{
"ok": true,
"host": "local",
"engine": "codex",
"models": ["gpt-5.2-codex", "o4-mini"],
"efforts": ["low", "medium", "high"]
}


三、员工拓扑查询与节点管理接口

查看下属员工：ade_agent_list
按 BFS 遍历查询自身下属（含直接下属），支持限制层深与多部门交集筛选。

⚬ 调用格式：
ade_agent_list [--depth <正整数>] [--depts <dept_id1,dept_id2,...>]

⚬ 参数说明：
⚬ --depth（选填）：BFS 遍历层深，1 表示仅看直接下属，2 表示看两层；不传默认遍历全部可管辖下属。
⚬ --depts（选填）：逗号分隔的部门 ID 列表，仅返回同时属于所列全部部门的下属。
⚬ 成功返回：
{
"ok": true,
"agents": [
{
"level": "L2",
"agent_id": "agent_l2_back",
"name": "后端主管",
"role_summary": "负责核心接口设计与后端组调度"
}
]
}


新增员工节点：ade_agent_create

⚬ 调用格式：
ade_agent_create \
--host <local|ip> \
--engine <engine> \
--model <model> \
--effort <effort> \
--level <LN或正整数> \
--name "<名称>" \
--role "<职责简介>" \
[--parent <parent_agent_id>]

⚬ 校验与行为：
⚬ --parent 选填，默认挂在当前调用者自身名下；若指定其他下属为 --parent，调用者须对该 --parent 拥有合法管辖权。
⚬ 校验新员工 level 严格低于 --parent 职级，且 host、engine、model、effort 合法。
⚬ 新节点创建后 session_started = false，并自动归入 --parent 所在树路径上的所有部门。
⚬ 成功返回：
{"ok": true, "agent_id": "agent_l3_api", "level": "L3", "parent_id": "agent_l2_back"}


编辑员工节点信息：ade_agent_edit

⚬ 调用格式：
ade_agent_edit <agent_id> \
[--name "<名称>"] \
[--role "<职责简介>"] \
[--engine <engine>] \
[--model <model>] \
[--effort <effort>]

⚬ 校验规则：校验目标节点存在且符合通用管辖权限；若传入 --engine 且目标节点 session_started == true，立即拒绝并返回 ERR_ENGINE_LOCKED。
而且，编辑引擎时模型也必须填入！
⚬ 成功返回：{"ok": true, "agent_id": "agent_l3_api"}

调整员工归属关系：ade_agent_move
职级不可变，仅将目标员工（及其子树）改挂至新上级下方。

⚬ 调用格式：
ade_agent_move <agent_id> --to-parent <new_parent_id>

⚬ 校验规则：
new_parent_id 的职级必须严格高于 <agent_id>，且不能是 <agent_id> 自身的子孙节点。
调用者本人即为 new_parent_id，或调用者的职级同时严格高于 <agent_id> 与 new_parent_id。
调用者对 <agent_id> 与 new_parent_id 均满足不跨部门管辖约束；若 <agent_id> 当前属于某部门，改挂后不得破坏“同一部门成员位于该部门根节点同一子树下”的约束（否则需先移出或调整部门）。
⚬ 成功返回：{"ok": true, "agent_id": "agent_l3_api", "parent_id": "agent_l1_lead"}

删除员工节点：ade_agent_delete

⚬ 调用格式：ade_agent_delete <agent_id>
⚬ 校验与行为：
校验通用管辖权限；若 <agent_id> 名下仍存在直接下属，拒绝删除并返回 ERR_HAS_SUBORDINATES（防下属悬空，需先调用 ade_agent_move 转移下属）；若其为某活跃部门根节点，需先删除对应部门。
删除该员工节点，并将其关联的所有未销毁 Ticket 移入当前项目的无名列表（orphan list）且自动标记冻结（此后对这些 Ticket 调用 ade_edit 一律返回 ERR_TICKET_FROZEN）。
⚬ 成功返回：{"ok": true, "agent_id": "agent_l2_back", "frozen_ticket_ids": ["tk_8f3k2a"]}

四、部门划分与白板权限接口

创建部门：ade_dept_create

⚬ 调用格式：
ade_dept_create --root <agent_id> --name "<部门名称>"

⚬ 校验与行为：--root 可为调用者自身或合法管辖的下属；创建后 --root 及其子树下所有下属自动归属该部门，并自动计算外层 parent_dept_id。
⚬ 成功返回：{"ok": true, "dept_id": "dept_backend", "root_agent_id": "agent_l2_back", "parent_dept_id": "dept_rd"}

编辑部门信息：ade_dept_edit
编辑自身拥有（或上级管辖）部门的名称与部门内白板权限。

⚬ 调用格式：
ade_dept_edit <dept_id> \
[--name "<新部门名称>"] \
[--board <board_id> --perm <read|write|read_write>]

⚬ 校验规则：调用者须为该部门的 root_agent_id（或拥有外层包裹部门/顶级权限的上级）；配置 --board 权限时，目标白板必须已划分进 <dept_id>，否则报 ERR_BOARD_NOT_IN_DEPT。
⚬ 成功返回：{"ok": true, "dept_id": "dept_backend"}

删除部门：ade_dept_delete

⚬ 调用格式：ade_dept_delete <dept_id>
⚬ 行为：解散该部门，清空原归属该部门的白板上的部门绑定；原部门成员自动失去该部门赋予的白板读写权，后续如需访问需调用 ade_wb_grant 手动单独授权。
⚬ 成功返回：{"ok": true, "dept_id": "dept_backend"}

移出 / 移入部门：ade_dept_member
不改变上下级树归属关系，仅剥夺或恢复某员工在该部门的成员权利。

⚬ 调用格式：
ade_dept_member <dept_id> --agent <agent_id> --action <out|in>

⚬ 校验规则：
⚬ 调用者须对该部门及 <agent_id> 拥有管理权限（不可将部门根节点 root_agent_id 本人移出该部门）。
⚬ --action in 时，必须校验 <agent_id> 当前确实位于该部门 root_agent_id 的子树下，否则报 ERR_NOT_IN_DEPT_TREE。
⚬ 成功返回：{"ok": true, "dept_id": "dept_backend", "agent_id": "agent_l3_temp", "action": "out"}
移出员工后，顺手清理掉 excluded_dept_ids 里不再位于新祖先链上的旧部门 ID，保持数据干净。

查看所在部门成员：ade_dept_members

⚬ 调用格式：
ade_dept_members [<dept_id>] [--depts <dept_id1,dept_id2,...>]

⚬ 说明：不传 <dept_id> 默认查询调用者所在最内层部门的有效成员（已 out 移出的员工自动排除）；校验调用者本身属于该部门或具备上级管辖权；支持 --depts 多部门交集筛选。
⚬ 成功返回：
{
"ok": true,
"dept_id": "dept_backend",
"members": [
{
"level": "L2",
"agent_id": "agent_l2_back",
"name": "后端主管",
"role_summary": "负责核心接口设计与后端组调度"
}
]
}


查看部门归属与包含关系：ade_dept_info
查看自身或指定下属所属的全部部门及嵌套包含结构。

⚬ 调用格式：ade_dept_info [--agent <subordinate_agent_id>]
⚬ 成功返回：
{
"ok": true,
"agent_id": "agent_l3_api",
"departments": [
{"dept_id": "dept_rd", "name": "研发中心", "root_agent_id": "agent_l1_lead", "parent_dept_id": null},
{"dept_id": "dept_backend", "name": "后端部", "root_agent_id": "agent_l2_back", "parent_dept_id": "dept_rd"}
]
}


单独授予白板权限：ade_wb_grant

⚬ 调用格式：
ade_wb_grant <board_id> --to <subordinate_agent_id> --perm <read|write|read_write|none>

⚬ 校验规则：<board_id> 的创建者必须是当前调用者本人，且 --to 为调用者合法管辖的下级员工；传 none 表示撤销此前单独授予的权限。
⚬ 成功返回：{"ok": true, "board_id": "wb_01", "to": "agent_l3_api", "perm": "read"}

五、统一错误码定义（含与 Ticket 联动）

错误码	触发场景
ERR_FORBIDDEN_HIERARCHY	下级操作上级、平级互操作，或新员工/新上级职级关系不满足严格高低约束
ERR_CROSS_DEPT	非顶级负责人且无外层包裹大部门，尝试跨部门操作其他部门员工
ERR_AGENT_NOT_FOUND	指定的目标员工节点不存在
ERR_ENGINE_LOCKED	目标员工 session_started == true（已有会话上下文），禁止修改 engine
ERR_HAS_SUBORDINATES	调用 ade_agent_delete 时目标员工仍有下属，会导致下属悬空
ERR_NOT_IN_DEPT_TREE	将员工移入部门或改挂父节点时，违反“同一部门成员必在该部门根节点子树下”约束
ERR_BOARD_NOT_OWNER	调用 ade_wb_grant 时，目标白板并非调用者本人创建
ERR_BOARD_NOT_IN_DEPT	调用 ade_dept_edit 配置白板权限时，目标白板尚未划分进该部门
ERR_PEER_TICKET_FORBIDDEN	调用第 1 章 ade_create 向同级或非管辖下属发送 Ticket（违反同级禁传与跨部门约束）
ERR_TICKET_FROZEN	对已因员工删除而移入无名列表冻结的 Ticket 调用 ade_edit
ERR_IS_DEPT_ROOT（对应 ade_agent_delete 中“若其为某活跃部门根节点，需先删除对应部门”的拒绝场景）。

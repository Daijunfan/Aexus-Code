1.Ticket:
#Ticket总览
说明：
Ticket只负责传递私聊信息。
Ticket不与事件绑定，与各种管理事件完全解耦。
不阻塞，控制中心必须立刻返回结果：发送成功还是失败。
Ticket与Ticket之间是没有任何联系的。
控制中心能够查看当前的令牌挂存在哪个员工下。
在启动Agent引擎会话的时候，就默认注入身份信息ID，控制中心能进行权限判断。

• 同级禁传约束：同级员工之间禁止直接传递 Ticket，仅可通过上级角色中转或通过白板共享信息。
• 跨主机动态存储与透明中转：
• 控制中心唯一常驻本地 Mac，统一负责权限校验与路由调度；所有 CLI 接口对本机与云端 Agent 完全统一无感。
• 详述文件（detail）存储规则：若通信双方位于同一台云主机，文件默认就地存储在该云主机的 ~/.ade_store/{project_id}_tickets/{ticket_id}/ 下，本地 Mac 数据中心仅保存远端路径指针；若双方均在本地，则存储在本地 Mac 数据中心；若双方为一云一本地或分处两台不同云主机，默认存储在本地 Mac 数据中心（支持动态修改配置存储至指定云主机），跨机读写时由本地 Mac 控制中心自动透明中转。
• 动态切换免迁移：每条详述记录独立记录落盘时的 { storage_host, path } 指针；运行期动态调整存储位置仅作用于后续新写入的数据，历史数据仍按原指针透明读取。
当然，这个需要用户在每一个project页面对白板进行配置，只给用户提供接口即可。配置后需要一段时间的传送。如果改到云端，本地的就删了。改到本地，云端的就删了。

(以下所说的Agent都指的是一个Agent session)
1.一次Ticket的传递代表一个新的任务。
2.Ticket的等级与创建该Ticket的员工一致。
3.Ticket不能传给比Ticket等级高的员工
4.传递的令牌，控制中心还需要在前面加上这句系统提示词 （双引号里面，一个符号不差）再交给对应的Agent：
“[系统提示词: 此消息是来自Agent {...}的Ticket] ”

注意，括号里面的内容是系统根据Ticket的from字段填写的。
5.通过project_id 控制中心就能在后台查询到Ticket归属哪个项目的任务页面。
6.经过权限校验后才能将消息发送给对应的Agent
7.同一个Ticket只能在两个员工之间传递，如果想把信息传给手下其他的员工，需要创建新的Ticket。


#字段设计：
字段设计
说明：
• 所有字段均受控访问，非全部由 Agent 填写，亦不可直接篡改，仅允许通过系统提供的 CLI / API 操作。
• 仅当 need_return 为 false 时，当前持有者才允许销毁该 Ticket。
字段定义：
ticket_id (string | 系统生成，只读)：当前令牌的全局唯一 ID。
project_id (string | 系统注入，只读)：当前令牌归属的项目 ID，控制中心据此关联对应的项目任务页面。
creator_id (string | 首棒锁定，只读)：创建该 Ticket 的 Agent 会话 ID。
ticket_level (int | 首棒继承，只读)：Ticket 的权限等级，固定与创建该 Ticket 的员工等级一致。
from_id (string | 系统验签填入，只读)：本次发出此 Ticket 的 Agent 会话 ID（由控制中心根据会话环境变量自动识别填充）。
to_id (string | 发送方必填)：本次接收此 Ticket 的目标 Agent 会话 ID。
delivery_mode ("queue" | "steer" | 发送方选填，默认 "queue")：消息投递策略；控制中心结合目标会话当前运行状态，决定将此 Ticket 加入队列等待（"queue"）还是强制直接插话发送（"steer"）。
need_return (boolean | 发送方必填)：接收者在完成本次任务后是否需要将此令牌回传；若为 false，接收者在完成任务后直接调用接口销毁该令牌。
current_task (object | 发送方必填)：本次传递所下发的当前任务载荷。
• 9.1 task_id (string | 系统生成，只读)：本次单棒任务的唯一 ID。
• 9.2 task_type ("dev" | "test" | "bugfix" | string | 发送方必填)：任务类型，支持预设枚举（开发、测试、修 bug）或自定义类型字符串。
• 9.3 task_title (string | 发送方必填)：一句话任务标题。
• 9.4 task_comment (object | 发送方必填)：任务描述信息。
• 9.4.1 summary (string | 发送方必填)：简短任务描述正文。
• 9.4.2 has_detail_ref (True/False系统托管/选填，默认 False)：判断是否还有详细信息，此详细信息需要通过Ticket的以及Task的ID来查看，此设计目的在于避免把过于庞大的文本塞入Ticket。
10.has_history_ref (True/False，在第一次归档后，就变成True)：与第9类似，Agent可以通过Ticket的ID查询历史的任务记录。
#API设计

零、总览

1.创建并提交新 Ticket (创建Ticket，控制中心自动发送)
2.销毁自己持有的Ticket (持有并不是创建，只要别人发给你的，就是你现在正持有的，当然这个会经过校验)
3.编辑并提交自己持有的Ticket （控制中心将自动归档编辑前的Ticket，并且自动发送编辑后的Ticket）
4.查看自身挂存的 Ticket 列表 (只返回id、当前任务的标题和一句话描述)
5.根据Ticket的ID查看单张 Ticket 完整信息 （不包含指针里面的信息）
6.查看详细任务描述，这里既要填入Ticket的ID，也要填入Task的ID。
7.查询某个Ticket历史任务链 （填入）（对于每一个Task只返回id、当前任务的标题和一句话描述， 作为数组打包一起返回。）
具体参考下方实现

一、全局调用契约

⚬ 命名规范：CLI 命令统一以 ade_ 开头，共 3 个写操作接口、4 个只读查询接口。
⚬ 自动身份识别：所有接口均无需传入调用者自身的 Agent ID 或 project_id。CLI 自动携带会话启动时注入的身份环境变量请求控制中心，由控制中心自动识别调用方、填充只读字段并完成权限校验。
⚬ 非阻塞立即返回：所有写接口在控制中心完成同步权限校验、数据更新与投递调度（入队或插话）后立刻返回，绝不阻塞等待目标 Agent 执行。
⚬ 标准输出与退出码：
⚬ 成功：进程退出码 0，输出 JSON：{"ok": true, ...}
⚬ 失败：进程退出码 1，输出 JSON：{"ok": false, "code": "<错误码>", "error": "<失败原因>"}

二、写操作接口

创建并提交新 Ticket：ade_create
创建一张新 Ticket，控制中心校验通过后自动挂存至目标员工名下并立即发送。
不能给自己建双人 Ticket），违反直接返 ERR_INVALID_ARGS！！！

⚬ 调用格式：
ade_create \
--to <to_agent_id> \
--type <dev|test|bugfix|自定义字符串> \
--title "<一句话任务标题>" \
--summary "<简短任务描述>" \
--need-return <true|false> \
[--mode <queue|steer>] \
[--detail "<详细文本>" | --detail-stdin | --detail-file <文件路径>]

⚬ 参数说明：
⚬ --to（必填）：目标接收 Agent ID（无需填写 from，由控制中心自动填入当前会话 ID）。
⚬ --type、--title、--summary、--need-return（必填）：对应 current_task 与回传要求。
⚬ --mode（选填）：投递模式，可选 "queue" 或 "steer"，默认 "queue"。
⚬ --detail / --detail-stdin / --detail-file（三选一，选填）：附加详细任务描述。传入非空内容时，控制中心以 (ticket_id, task_id) 托管存储并将 has_detail_ref 置为 true；未传则默认 false。注意，本质上会把传的内容保存成一份复制的文件存储在数据中心。数据中心不会只存储一个文件路径。如果是一句话或描述也会自动生成文件存储在数据中心，下同。

⚬ 控制中心行为：
校验调用者与 --to 属于同一 project_id，且目标员工等级不高于调用者等级（即 ticket_level）。
生成 ticket_id 与首棒 task_id，锁定 creator_id = 当前Agent、ticket_level = 当前Agent等级、has_history_ref = false，锁定双人通信组合为 {creator_id, to_id}。
将该 Ticket 挂存至 to_id 名下，拼接系统提示词前缀后按 delivery_mode 发送给 to_id。
⚬ 成功返回：
{
"ok": true,
"ticket_id": "tk_8f3k2a",
"task_id": "tsk_001"
}


销毁自己持有的 Ticket：ade_destroy
销毁当前挂存在自己名下且无需回传的 Ticket。

⚬ 调用格式：
ade_destroy <ticket_id>

⚬ 控制中心行为：
校验 <ticket_id> 存在，且当前正挂存在调用者名下（谁收到并持有，谁才有权操作）。
校验该 Ticket 当前的 need_return 必须为 false；若为 true 则直接拒绝销毁。
从当前员工的挂存列表中移除并销毁该 Ticket。
⚬ 成功返回：
{
"ok": true,
"ticket_id": "tk_8f3k2a"
}


编辑并提交自己持有的 Ticket：ade_edit
对当前持有的 Ticket 写入新一棒任务并提交；无需填写 from 与 to，控制中心自动归档编辑前的任务并自动发送给绑定的另一方员工。

⚬ 调用格式：
ade_edit <ticket_id> \
--type <dev|test|bugfix|自定义字符串> \
--title "<本次新任务一句话标题>" \
--summary "<本次简短任务描述>" \
--need-return <true|false> \
[--mode <queue|steer>] \
[--detail "<详细文本>" | --detail-stdin | --detail-file <文件路径>]

⚬ 参数说明：
⚬ <ticket_id>（必填，位置参数）：当前挂存在自身名下的 Ticket ID。
⚬ 免填路由字段：不提供 --from 和 --to。控制中心自动令 from_id = 当前调用者，并根据规则 7 双人绑定关系自动推导出唯一的对端员工填入 to_id。
⚬ 其余任务与投递参数同 ade_create。
⚬ 控制中心行为（原子执行）：
校验 <ticket_id> 当前挂存在调用者名下，且自动推导出的对端员工等级不高于 ticket_level（规则 3）。
将编辑前的 current_task 追加归档至该 Ticket 的历史任务链中，并将 has_history_ref 置为 true。
生成新的 task_id 覆写 current_task（若传入详细描述则托管并置 has_detail_ref = true，否则置 false），更新 from_id、to_id、need_return、delivery_mode。
将挂存归属转移至对端 to_id 名下，拼接系统提示词前缀后按 delivery_mode 自动发送。
⚬ 成功返回：
{
"ok": true,
"ticket_id": "tk_8f3k2a",
"task_id": "tsk_002",
"to_id": "agent_l1_lead"
}


三、只读查询接口

查看自身挂存的 Ticket 列表：ade_list
查询当前挂存在自己名下的所有 Ticket 精简列表。

⚬ 调用格式：
ade_list

⚬ 成功返回（仅返回 ticket_id、当前任务 task_title 与 summary 数组）：
{
"ok": true,
"tickets": [
{
"ticket_id": "tk_8f3k2a",
"task_title": "实现会话环境变量鉴权中间件",
"summary": "按白板约定的字段完成鉴权拦截，并通过单测。"
}
]
}


查看单张 Ticket 完整信息：ade_get
根据 ticket_id 查看除指针展开内容外的全部 10 项标准字段。

⚬ 调用格式：
ade_get <ticket_id>

⚬ 校验规则：仅该 Ticket 绑定的两名当事员工有权查看。
⚬ 成功返回：
{
"ok": true,
"ticket": {
"ticket_id": "tk_8f3k2a",
"project_id": "proj_alpha",
"creator_id": "agent_l1_lead",
"ticket_level": 1,
"from_id": "agent_l1_lead",
"to_id": "agent_l2_backend",
"delivery_mode": "queue",
"need_return": true,
"current_task": {
"task_id": "tsk_001",
"task_type": "dev",
"task_title": "实现会话环境变量鉴权中间件",
"task_comment": {
"summary": "按白板约定的字段完成鉴权拦截，并通过单测。",
"has_detail_ref": true
}
},
"has_history_ref": false
}
}


查看详细任务描述：ade_detail
当 has_detail_ref 为 true（或需查阅历史某棒详述）时，凭 ticket_id 与 task_id 拉取详细文本。

⚬ 调用格式：
ade_detail <ticket_id> <task_id>

⚬ 校验规则：仅该 Ticket 绑定的两名当事员工有权查看；若对应任务未附带详细描述则返回 ERR_DETAIL_NOT_FOUND。
⚬ 成功返回：
{
"ok": true,
"ticket_id": "tk_8f3k2a",
"task_id": "tsk_001",
"detail": "...完整的长文本详细描述..."
}


查询 Ticket 历史任务链：ade_history
当 has_history_ref 为 true 时，凭 ticket_id 查询已归档的所有历史 Task 数组。

⚬ 调用格式：
ade_history <ticket_id>

⚬ 校验规则：仅该 Ticket 绑定的两名当事员工有权查看。
⚬ 成功返回（按归档时间升序打包返回，每项仅含 task_id、task_title、summary）：
{
"ok": true,
"ticket_id": "tk_8f3k2a",
"tasks": [
{
"task_id": "tsk_001",
"task_title": "实现会话环境变量鉴权中间件",
"summary": "按白板约定的字段完成鉴权拦截，并通过单测。"
}
]
}


四、统一错误码定义

错误码	触发场景
ERR_UNAUTHORIZED	会话身份凭证缺失或无效，无法识别当前调用 Agent
ERR_TICKET_NOT_FOUND	指定的 ticket_id 不存在或已被销毁
ERR_FORBIDDEN	调用查询接口时，调用者不属于该 Ticket 绑定的两名当事员工
ERR_CROSS_PROJECT	ade_create 指定的 --to 目标不存在，或不属于同一 project_id
ERR_LEVEL_EXCEEDED	目标接收员工的等级高于 ticket_level（违反规则 3）
ERR_NOT_HOLDER	调用 ade_edit 或 ade_destroy 时，该 Ticket 当前未挂存在调用者名下
ERR_RETURN_REQUIRED	调用 ade_destroy 时，该 Ticket 的 need_return 为 true，禁止销毁
ERR_DETAIL_NOT_FOUND	调用 ade_detail 时，指定的 (ticket_id, task_id) 不存在或无详细描述
ERR_INVALID_ARGS	必填参数缺失，或布尔值/delivery_mode 参数格式不合法

五、控制中心投递消息拼接模板

控制中心在 ade_create 或 ade_edit 校验通过后，严格按规则 4 将前缀字面量 "[系统提示词: 此消息是来自Agent {...}的Ticket] "（花括号内替换为真实 from_id）置于最前，投递给接收方 Agent：

[系统提示词: 此消息是来自Agent {agent_l1_lead}的Ticket]
ticket_id: tk_8f3k2a | task_id: tsk_001 | task_type: dev | need_return: true
has_detail_ref: true | has_history_ref: false
task_title: 实现会话环境变量鉴权中间件
summary: <简短任务描述>

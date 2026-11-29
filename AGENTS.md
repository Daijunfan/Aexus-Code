# VS Code Agents Instructions

## Aexus Code 安装硬性规则

只保留最新的一个 Aexus Code 应用包，唯一保留位置为 `/Applications/Aexus Code.app`。安装新版时如检测到正在运行的旧版 Aexus Code，直接强制退出并覆盖安装到 `/Applications/Aexus Code.app`，无需等待手动退出。安装与校验成功后，立即删除旧版、备份、构建输出和测试运行目录中的重复应用包，不保留回滚副本。构建或测试临时生成的应用包在任务结束前必须清理。通过 `scripts/aexus-install.sh` 安装，全程后台处理，不主动打开窗口。源码、用户设置和已安装扩展不是旧应用包，不得随应用清理删除。

验收不得触发应用窗口、浏览器、登录或钥匙串授权提示。打包后的 APP 会把传入的 `runner.cjs` 当作待打开文件，不得用这种方式尝试隐藏窗口。安装版只做不启动界面的检查；需要真实面板验证时，使用确保窗口不可见的源码运行时。授权密码不得写入代码、配置、日志或文档。

## 代理协作规则

主代理亲自负责所有架构设计、关键思考、核心实现与主线验收。可调度基于 DeepSeek 低思考强度的子代理（如 `claude --print --effort low --disallowedTools Agent`）后台并行处理机械杂活以提高效率，但严禁交由其审计或思考：必须在主代理思考清楚后，仅下发有明确起始和结束节点的具体任务（例如在指定文件中编写或修改指定函数/单测，明确名称、参数、返回值与断言，只说明做什么）。子代理运行期间主代理必须继续推进核心工作，严禁空等。测试 ADE 本身时同样优先布置轻量级任务。

This file provides instructions for AI coding agents working with the VS Code codebase.

For detailed project overview, architecture, coding guidelines, and validation steps, see the [Copilot Instructions](.github/copilot-instructions.md).

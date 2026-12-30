# 作品说明：ai-match-agent · 辅导员工作流智能体

> 对应版本：v0.5.0（2026-12-27 文档更新）  
> 仓库：<https://github.com/123liyechen/ai-match-agent>  
> 赛道：智能体创新应用赛道（赛道一）  
> 选题方向：学生工作赋能（方向 1）  
> 当前实现范围：第一个工作流“通知与群消息分发” + 最小 SQLite 台账

## 1. 一句话

**一条上级群里的杂乱通知，交给 Agent 后，变成任务卡、目标群、分群文案，等导员本人确认后再发到目标群，并留下可追溯的台账。**

它不是“会聊天的 QQ 机器人”，也不是一个只会按关键词转发的群发脚本。

## 2. 问题与场景

辅导员每天在 QQ 群接收大量上级通知，需要判断：

- 这条是不是正式通知；
- 截止时间、涉及对象、要做什么；
- 应该发给哪些年级群、班级群或学生干部群；
- 每个群要不要换一种说法；
- 发出去之后怎么留痕、怎么查。

现有做法是人工阅读、复制、改文案、逐个群发送，容易漏、容易错发，也很难追溯。本项目把这段工作做成一个可插拔的辅导员工作流，目标用户是辅导员，第一版场景是“上级群通知分发”。

## 3. 交付形态

本作品是 **以 DSH（DeepSeek Harness）为运行时的辅导员工作流 Agent**，作品主体是仓库中的 DSH Host 插件 `@counselor/notification-workflow`。

- DSH 是第三方运行时，提供 Agent 循环、模型调用、会话、工具系统；
- 官方 `@tencent-connect/dsh-qqbot` 和 `@tencent-connect/qqbot-nodejs` 是第三方 QQ 官方接入依赖；
- 本项目自研的是通知分发工作流、工具、路由、审批、幂等、状态机、SQLite 台账和测试。

交付评审时请阅读仓库和文档，并优先用仓库自带的一键脚本 [scripts/setup.ps1](../scripts/setup.ps1) 与 [scripts/start.ps1](../scripts/start.ps1)（见 [README 第 3.0 节](../README.md)）在干净的 Windows 环境部署专属 profile `counselor` 并启动「辅导员工作流智能体」；`start.ps1` 启动后第一屏是品牌首页「AI Match Agent · 辅导员工作流智能体」（本机确认台扩展的只读首页，提供进入 DSH 对话、提交通知、查看待确认/最近任务的入口），DSH 仍作为底层运行时进入对话。不需要把整台电脑的 DSH profile、真实凭据和运行数据库当作作品提交。作品不依赖修改 DSH 安装目录或官方插件源码。

## 4. 它如何工作

```text
上级 QQ 群的非 @ 通知
        │
        ▼
官方 @tencent-connect/dsh-qqbot（QQ 通道）
        │
        ▼
DSH 本机运行时
        │
        ▼
本项目 DSH Host 插件 @counselor/notification-workflow
        │
        ├─ 确定性入口守卫：只看授权来源群；非通知静默忽略，不回复群
        ├─ 模型：判断是否通知 + 结构化抽取
        ├─ 本地规则：目标群路由
        ├─ 模型：为每个群生成不同文案
        ├─ pending_confirmation（待确认，尚未发送）
        ├─ 导员 QQ 私聊确认卡（本地回环确认页作为备用）
        ├─ 导员本人确认：回复“确认发送 六位码”
        ├─ 官方 SDK REST：向目标群发送
        └─ SQLite：记录任务、修订、批准、发送回执
```

关键点：

1. **模型不能直接调用“发送”工具。** `notify_prepare` 等工具只创建或修改待确认任务；没有模型可调用的 `notify_confirm`、`notify_send`、`notify_retry`。
2. **真实发送必须经导员本人确认。** QQ 私聊确认校验授权导员的 c2c 来源；桌面会话、群聊和其他人的私聊调用确认真实发送会被拒绝。
3. **来源群保持安静。** 入口守卫在模型步骤之前接管，非通知不调用群模型、不落任务、不回复群。
4. **原文来源可查。** 通知分发保留原通知片段、发文单位和标题；导员定向群发则逐字保留导员原文，不经过抽取改写。
5. **发送结果可追溯。** 每个目标群一次发送尝试都有 `send_log`；失败、未知、部分成功不会伪装成成功，已成功目标不会因为重试重复发送。

## 5. 哪些是自研，哪些是第三方

| 组件 | 作用 | 来源 |
|---|---|---|
| DSH `0.3.0-rc.4` | Agent 运行时、模型接入、会话和工具系统 | DSH，第三方底座（MIT） |
| `@tencent-connect/dsh-qqbot@0.5.6` | QQ 官方机器人通道 | 腾讯官方，第三方依赖（MIT） |
| `@tencent-connect/qqbot-nodejs@1.1.0` | QQ 官方 REST 发送客户端 | 腾讯官方，第三方依赖（MIT） |
| 当前 DSH 配置的模型 | 通知语义判断、字段抽取、分群文案 | 第三方模型服务；凭据不随仓库提交 |
| `@counselor/notification-workflow@0.3.3` | 通知分发工作流、确定性入口守卫、路由、9 个 `notify_*` 工具、确认、幂等、SQLite 台账、确认台、测试、文档 | **本项目自研，MIT** |

自研代码主要在 [index.js](../index.js)、[src/](../src)、[tests/](../tests)、[scripts/](../scripts) 和 [config/](../config) 模板中；详细模块见 [IMPLEMENTATION.md](IMPLEMENTATION.md)。第三方依赖和许可见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。

本项目没有使用 NapCat、Lagrange、OneBot 等第三方个人 QQ 协议；真实发送使用 QQ 官方机器人 API。

## 6. 已验证的结果（截至 2026-12-21）

- **自动化测试 60 项通过**：`node --test --test-isolation=none --test-reporter=spec tests/*.test.mjs`。
- **v0.3.3 真实复测通过（2026-12-20）**：来源群闲聊被静默忽略；新虚构通知生成待确认任务；导员本人私聊确认后，三个目标群均收到消息；来源群会话没有模型步骤或 assistant 回复。详见 [VERIFICATION.md 第 12 节](VERIFICATION.md)。
- **真实 QQ 已验证范围**：上级群通知分发、导员本人私聊定向群发正常路径、三目标不同文案发送。只读 SQLite 快照（2026-12-21）：QQ `sent` 任务 **7** 个、`cancelled` 1 个、旧 mock `pending_confirmation` 2 个；真实 `send_log sent` **11** 条。真实发送仅发生在用户授权的临时群，通知都是虚构数据。
- **离线演示可用**：`node scripts/demo.mjs` 不连接 QQ、不调用真实模型，明确标记 replay/mock；适合评委快速看完整流程。
- **路由评测 20/20**：仅指“在预给抽取字段上的确定性规则”结果，不是实时模型识别准确率，不能当作模型质量评测。

更多证据和口径见 [docs/VERIFICATION.md](VERIFICATION.md)。

## 7. 当前边界（未完成，不要过度宣称）

1. 本版只实现**第一个工作流“通知与群消息分发”**，并预留最小台账；完整台账/周报页面、催办、其他工作流、多导员会签尚未实现。
2. 真实入站 QQ 原始 `msg_id` 幂等尚未接入；当前防重键是 DSH 消息 id（`dsh-msg:*`），跨重启/平台重投的真实防重仍是待办。
3. 真实 QQ 的频控、权限不足、超长、断网、部分失败等失败分支目前只有模拟/自动测试，不等于真实平台验收。
4. 模型质量与安全评测还需要 20–30 条虚构/脱敏通知和干扰样本的统计；当前确定性入口闸门是保守规则，可能漏掉不规范通知，可用 `#通知` 显式触发。
5. 当前只支持纯文本通知；图片、附件、语音、合并转发等不自动识别。
6. 当前是 Windows 本机、单导员确认、无公网部署版本；没有做完整移动端、云端或多用户同步。

这些限制在 [README 第 6 节](../README.md) 和 [VERIFICATION.md](VERIFICATION.md) 中有更详细说明。

## 8. 如何复现

环境：Windows，Node.js >=24（DSH `0.3.0-rc.4` 建议 `^24.22.3 || >=26.13.1`），DSH `0.3.0-rc.4`，官方 `dsh-qqbot@0.5.6`、`qqbot-nodejs@1.1.0`。

一键部署与启动（专属 profile `counselor` + 专属 preset「辅导员工作流智能体」）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1   # 依赖检查 / 初始化 profile / 安装插件与 preset
powershell -ExecutionPolicy Bypass -File scripts\start.ps1   # 启动，第一屏为品牌首页，再进入辅导员工作流智能体
```

离线验证（不连接真实 QQ）：

```powershell
Set-Location <本仓库目录>
node scripts/demo.mjs
node scripts/eval-routing.mjs
node --test --test-isolation=none --test-reporter=spec tests/*.test.mjs
```

真实 QQ 复现需要：在 QQ 开放平台创建/绑定官方机器人；准备授权的临时测试群；群主开放“获取群内全部消息”和目标群“允许机器人主动发言”；用 [README 第 3.0 节](../README.md) 的脚本安装本项目插件与专属 profile。真实群路由可通过品牌首页「绑定群聊」向导自动生成：本机生成短时绑定码，由授权导员在对应群 `@新机器人` 发送固定绑定指令，后台按官方信封的真实 `group_openid`、授权 sender 和绑定码校验后原子写入并热加载 `config/routes.local.json`；不调用模型。也可继续手工配置。扫码绑定、AppSecret、群权限与真实 OpenID 均由用户本人完成，脚本不代填、不代扫、不自动发送。

真实路由 OpenID、AppID/AppSecret、模型凭据、SQLite 和日志都不在公开仓库中；不要用真实学生数据或未授权的群做测试。

**没有预装 Node/pnpm 的评审电脑**：首次部署可在仓库根目录加 `-AutoInstall`（可配合 `-RuntimeDir '<本地可写目录>'`）自动下载官方 SHA-256 校验的便携 Node 与 pnpm 到用户级目录，不修改系统全局 Node、不需要管理员权限；成功登记后后续 `start.ps1` 自动复用该运行时，无需手设 PATH。该功能需要网络，`-DryRun` 只预览。详见 [README 第 3.0 节](../README.md) 与 [VERIFICATION 第 16 节](VERIFICATION.md)；QQ 扫码/授权仍必须用户本人完成。

## 9. AI 使用与团队贡献说明

本作品开发过程中使用 DeepSeek Harness 中的 AI 编程助手参与需求梳理、方案讨论、代码实现、测试编写和文档整理；团队负责需求与范围决策、真实 QQ 群的授权、真实验收和最终提交。所有代码和验证结果以仓库内容及 [VERIFICATION.md](VERIFICATION.md) 为准。

v0.4.0 的一键脚本与专属 profile/preset（本次打包/入口新能力）在 Claude Code 中完成；DSH profile/preset/bundle 的格式依据官方 npm 已发布包（`@deepseek-ai/dsh@0.3.0-rc.4`、`@tencent-connect/dsh-qqbot@0.5.6`、`@tencent-connect/qqbot-nodejs@1.1.0`）内的补丁文件与文档核对，未修改 DSH 安装目录或官方插件代码。v0.5.0 的品牌化首页/入口同样在 Claude Code 中完成：首页是本地确认台（回环 HTTP）的只读扩展，未修改 DSH 安装目录或官方插件代码。原始 v0.5.0 的「自动打开首页」当时未做端到端验证；后续独立验收发现了 Node engines 误判、未绑定被标为混合模式、启动端口冲突/参数未下传等问题，修复与回归见 [VERIFICATION.md 第 15 节](VERIFICATION.md)（包括隔离环境真实启动、演示模式、端口传递和 Edge 自动打开的实测）。真实 QQ 绑定后的展示与真实发送仍未由该回归重新验收。

团队成员名单、具体分工和最终 AI 使用说明以《作品信息表》的填写为准。

## 10. 评审导航

- 先看本文件：作品定位、自研边界、验证状态、已知限制。
- 想看怎么运行：看 [README.md](../README.md)。
- 想看技术细节：看 [docs/IMPLEMENTATION.md](IMPLEMENTATION.md)。
- 想看真实验证、测试口径和事故修复：看 [docs/VERIFICATION.md](VERIFICATION.md)。
- 想看第三方来源与许可：看 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
- 想看代码：看 [index.js](../index.js)、[src/workflow.mjs](../src/workflow.mjs)、[src/notice-gate.mjs](../src/notice-gate.mjs)、[src/dsh-tools.mjs](../src/dsh-tools.mjs)、[tests/](../tests)。

## 11. 提交前待团队核对

- [ ] 团队成员名单、分工、指导老师在《作品信息表》中填写并与本文件口径一致。
- [x] 一键安装/启动脚本（`scripts/setup.ps1`、`scripts/start.ps1`）与专属 profile/preset（`deploy/counselor-preset`）已补齐；v0.5.0 品牌首页已加，`start.ps1` 启动后第一屏为「AI Match Agent」首页。README 第 3.0 节与本文件第 8 节已写明入口；独立验收后的缺陷修复与隔离回归见 VERIFICATION 第 15 节。真实 QQ 群聊的完整验收（含扫码绑定、真实发送）由项目团队在授权临时群完成，公开仓库不复现真实凭据/群数据。
- [ ] 2–3 分钟演示视频与演示脚本已准备。
- [ ] 提交包不包含 `data/`、`config/routes.local.json`、真实 OpenID/msg_id、AppSecret、模型 API Key 或本地 profile。
- [ ] 提交前按 [README](../README.md) 与 [VERIFICATION.md](VERIFICATION.md) 的最新口径再核对一次数字和“已验证/未验证”边界。

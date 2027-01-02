# 验证记录

日期：2026-12-19 起（本机 Windows，时区 Asia/Shanghai）；范围是模拟通知、虚构临时群和模拟/官方接口发送，未使用真实学生资料。本文按时间追加：第 1–5 节保留初版 mock 阶段历史，第 6 节 v0.1.0 真实 QQ 基线，第 7–8 节 v0.2.0/v0.2.1 群入口守卫，第 9–10 节 v0.3.0 导员定向与真实验收，第 11 节 v0.3.2 多目标实发成功与 v0.3.3 修复，第 12 节 v0.3.3 真实复测通过，第 13–14 节为 v0.4.0/v0.5.0 原始验证记录，第 15 节为 onboarding 验收缺陷修复的回归，第 16 节为便携运行时自动安装，**第 17 节为群聊绑定码/网页向导的最新实现（尚未真实 QQ 端到端验收）**。较早段落里的“待复测”“当时数量”“未验证”为当时记录；与最新节冲突之处以后者为准。

## 1. 自动化测试

在 `D:\dsh\counselor-workflow` 实际执行：

```powershell
node --test --test-isolation=none --test-reporter=spec tests/*.test.mjs
```

结果：**29 项，通过 29，失败 0**（最终代码与测试全部重跑；PowerShell 默认输出代码页曾造成终端乱码，设置 `[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)` 后中文正常）。测试在单进程运行以适应当前受限环境；测试临时目录在 `data/` 创建，成功结束清理。

| 测试文件 | 项数 | 覆盖 |
|---|---:|---|
| `tests/core.test.mjs` | 17 | 完整模拟准备与零发送；非通知忽略；来源幂等；确认后发送与重复确认；并发双击；取消；目标/文案修订与旧版本失效；模型补新增群文案；超长拒绝；部分失败仅重试失败项；全未知；权限预检；进程中断恢复；模糊截止；台账视图；路由配置编辑生效；20 条评测 |
| `tests/plugin.test.mjs` | 5 | DSH LLM 公开 `stream` 调用的抽取/文案；坏 JSON/重复文案重试；模型终止错误归一；真实插件入口六个工具/无确认发送工具/假 LLM 全链路；非 mock 配置拒绝 |
| `tests/review-server.test.mjs` | 7 | 实际回环 HTTP 的卡片显示与安全头；未保存修改拒绝并保留输入；保存→v2→旧链接 404→旧版本 409→新版本确认模拟发送；取消后只读；空群/空文案校验；手动新增干扰群并发送；部分失败提示与只重试；存储型 XSS 转义 |

关键断言摘要：

- 准备后 `pending_confirmation`、模拟适配器尝试 0 次、`send_log` 0 行；确认前不能发送。
- 正确确认后仅三个建议群（2025级本科生群、2025级研究生群、本科生班长群）各一条模拟回执，干扰群 2024 级未收到；`send_log` 含 `msg_id`、`sent_at`、`operator`、目标群、批准版本。
- 同一确认重放/两次并发确认：适配器总尝试仍 3 次，不重复成功；唯一索引兜底。
- 编辑后旧令牌 404、新令牌提交旧 revision 409、仅修订后的目标群/文案被发送。
- 部分失败：成功率/失败率组合下只有 `RATE_LIMITED` 的群从 attempt 1 变为 attempt 2 success；成功群仍只 1 次尝试；`NETWORK_UNCERTAIN` 群永远保持 attempt 1 unknown；再点重试被明确拒绝。
- 进程中断：把 `sending` 人工置入 SQLite 后启动恢复变成 `unknown/PROCESS_INTERRUPTED`，未尝试群可显式恢复，unknown 群不重发。
- 权限标志 false 时目标群在调用适配器前被拦截，记录 `PROACTIVE_NOT_ALLOWED`；其他群仍发送，最终部分成功并明确提示。
- 超本地长度限制的文案在修订阶段 `COPY_TOO_LONG` 拒绝，版本不变、零发送。
- 页面无 `<script>`；注入的 `<img onerror>`、`<iframe>`、`<svg onload>`、脚本/属性在 HTML 中均转义；CSP/安全头存在。

`scripts/demo.mjs` 也实际运行成功：可重复的模拟端到端流程打印 v1→v2、两个审批动作（edited/approved）、三个 `mock-msg-*`、干扰群 0 条、SQLite 计数 tasks=1/revisions=2/approvals=2/send_log=3/sent=3；结果保存在 `data/demo/`（可随时重跑重建）。该演示的 `model.kind` 为 `replay`、`simulated=true`，输出不是实时模型结果。

## 2. 确定性路由评测

```powershell
node scripts/eval-routing.mjs
```

结果：**20/20 = 100.0%** 精确目标群集合匹配（含 1 条“全体教职工”无自动目标群负例、多个跨年级/班长组合）。原始样例在 `config/routing-cases.json`，均为人工虚构。

**口径限制**：样例的抽取字段（涉及对象、动作）是预先给定的，只评本地 `routes.json` 规则；不是对实时模型在 20 条真实通知上的抽取/路由端到端准确率。不把它外推到真实通知。

## 3. DSH 安装与实时模型冒烟

### 3.1 安装与加载

- 运行中版本由 Host Inspect `Runtime.getVersion` 返回 `0.3.0-rc.4`；已核对安装 manifest。
- 安装前 `desktop` profile 依赖和插件列表无 `@tencent-connect/dsh-qqbot`；环境变量无 QQ 凭据。没有进行真实 QQ 群操作。
- `plugin_manager.install_bundle(target="D:\dsh\counselor-workflow")` 返回 `application:"applied"`、`enabled:true`、`bundle:"@counselor/notification-workflow"`、`version:"0.1.0"`、`warnings:[]`。
- 加载后本会话立即出现六个新工具：`notify_prepare`、`notify_status`、`notify_revise`、`notify_cancel`、`notify_review_link`、`notify_routes`；没有确认/发送/重试工具。实际调用 `notify_routes` 返回了可编辑文件路径、4 个目标群 + 1 个源群和 5 条规则。
- 插件内嵌确认台 `GET http://127.0.0.1:43110/health` 返回 `{"ok":true,"service":"counselor-notification-review","simulated":true,"mode":"mock"}`。

### 3.2 真实模型链路（不是回放）

通过新注册的 `notify_prepare` 实际传入 `samples/notice-refresh.txt` 原文（虚构通知），`source_group_id=mock:source-upper-office`、`source_msg_id=live-smoke-20261219-001`。工具在 DSH Runner 中执行，插件使用当前 `agentDefaultModel` 选择 `deepseek-account/deepseek-flash`，通过 `ctx.llm.stream` 完成实时抽取与三群文案生成，最终返回待确认任务 `task_c47deee67c904da0`：

- 模型元数据：`kind="dsh-llm"`、`provider="deepseek-account"`、`model="deepseek-flash"`、`promptVersion="notify-prompts-v1"`。
- 抽出标题《关于开展2027年寒假“返家乡”社会实践项目申报的通知》；发文单位“学生工作部（处） 校团委”；主要截止 `2026-12-28T17:00:00+08:00`；涉及对象 2025级全日制本科生、2025级全日制研究生、各班班长；4 条动作。
- 模型正确保留了重要不确定性：注明还有班长 12 月 24 日 12:00 汇总节点、1 月 5 日只是立项公布、原文未给具体邮箱、联系人是模拟信息（共 4 条）——没有把立项公布时间错当主截止，没有编造邮箱地址。
- 本地规则映射出且仅映射出 `g-2025-undergrad`、`g-2025-grad`、`g-cadres` 三个模拟目标群；`g-2024-undergrad` 干扰群未被选中。
- 三个实际生成的最终文案（含统一来源行）分别 **310/700、240/380、345/520** 字，内容和篇幅明显不同：本科生版亲切完整；研究生版简洁条目；班长版以转发/汇总/提醒三项任务为主。逐条人工审阅未见凭空的邮箱地址/联系方式；仍可能含“以学院通知为准”之类保守表达，正式对外应由导员核对。
- `notify_status(task_id)` 实际调用返回“待导员确认（尚未发送）｜v1｜模拟发送”，三个群均“尚未尝试发送”。
- 只读检查 SQLite：该任务 `pending_confirmation`、`approved_at=NULL`、`send_log` 0 行、只有 `prepared` 系统事件；未替导员确认或调用模拟发送。
- 实时任务本地卡片 GET 返回 HTTP 200，页面含“DSH 实时模型”和“模拟发送 · 不连接真实 QQ”。该任务保留在插件数据 `data/workflow.sqlite`，供用户在 DSH 运行期间打开卡片体验；最终交付说明给出本地链接。

**限制**：这是 1 条虚构通知的实时冒烟成功，不代表 20+ 条真实/脱敏通知的统计准确率、延迟或成本；模型调用由 DSH 账号完成，未测裸 API key 直连、未验证额度/计费。

## 4. 界面真实渲染检查

受限环境下先尝试过命令行 headless 浏览器，资源授权后用真实 Chrome 引擎渲染本机页面并人工查看 PNG：

- `docs/screenshots/review-pending.png`：离线演示待确认卡片，含原文与抽取、截止高亮、不确定信息、三条规则依据、三个已选群文案编辑区、未选干扰群手动入口、三个动作按钮。
- `docs/screenshots/review-sent.png`：同一个离线演示任务在修订 v2 由模拟导员确认并 mock 发送后的只读结果，含三群模拟 msg_id/时间/操作人/批准版本、锁定文案折叠区、操作时间线。

这两张截图是 **replay 模拟演示** 的界面，不是实时模型任务截图，更不是真实 QQ 回执。实时模型任务的卡片只用 HTTP GET 检查了内容/标识，未另截图片。自动化测试中的确认/重试 HTTP 动作运行在随机端口的同实现测试服务上；对插件内嵌的实时待确认任务只做了 GET，未代用户确认。

## 5. 未验证清单（不要误读为已完成）

- 真实 QQ 机器人安装、凭据绑定、认证；源群全量 `GROUP_MESSAGE_CREATE` 非 @ 接收；目标群主动发言权限；真实跨群发送；其他群未误收；真实 msg_id/时间戳。
- 任何真实 QQ 发送适配器、真实平台错误码/频控/字节长度/幂等语义；本机只有 mock。
- 官方 `@tencent-connect/dsh-qqbot` 在本项目的实际集成、QQ 私聊审批按钮；本轮只用其公开仓库作资料参考。
- 20 条实时模型端到端抽取准确率、真实通知鲁棒性/幻觉率、模型延迟成本；只有 1 条实时冒烟和 20 条预给定路由评测。
- 图片/附件/语音/转发/超长输入、周报、催办、回执、多导员登录/权限；均不在第一版。
- 跨真实网络/断电的精确一次投递；设计上已知不可保证，采用 unknown 不重发。mock 的进程中断恢复与并发是已测的。
- DSH 插件管理页中该行的标题/图标原位渲染：安装返回 applied、bundle 的 locale/icon 资源存在，但本轮未对插件管理页面做实际截图核对；实际渲染核对的是本地确认卡片。

## 6. v0.1.0 实现更新：真实 QQ 与私聊确认（2026-12-20）

以上第 1–5 节保留了初版 mock 阶段的历史记录；本节为最终入库版本的验证补充，冲突处以本节及根目录 [CHANGELOG.md](../CHANGELOG.md) 为准。

- 官方 `@tencent-connect/dsh-qqbot@0.5.6` 已扫码绑定并在线；关闭 `requireMention` 后实际验证了“上级群1”的非 @ 消息和“下级群1（各班班长群）”的测试消息进入独立 DSH QQ 会话。官方 `model-prefs.json` 映射反查得到真实来源/目标的 `group_openid`，保存在被忽略的本地路由文件中。
- 真实模型 `deepseek-account/deepseek-flash` 实时处理模拟通知并生成 `下级群1（各班班长群）` 文案；真实 `QqBotAdapter` 调用官方 SDK REST 发送，官方 `send_log` 记录 3 条真实 `sent` 回执（真实 QQ msg_id 只在本机 SQLite 中，不提交到公开仓库）。
- 网页确认一次后，机器人已能主动向官方插件白名单里的导员 c2c OpenID 发送纯文本确认卡（msgId 记录在 `events/approval_prompt_sent`，只存 OpenID 哈希）。导员 QQ 私聊回复 6 位纯数字 `确认发送 …` 后，同一状态机真实发送并记录 `approvals.source='qq-private-chat'`；两次私聊确认均 `sent`，其中最后一次为 6 位数字确认码 `709443`。未确认前 `send_log=0`。
- 从主桌面会话调用 `notify_private_confirm` 已被实际拒绝（`PRIVATE_APPROVAL_DENIED`），验证授权来源隔离；群聊/无 Agent 身份的单测同样拒绝。
- `node --test --test-isolation=none --test-reporter=dot tests/*.test.mjs`：42 项通过。新增覆盖：官方 SDK 主动群文本与私聊文本；错误分类（429/401/403/400 过长/5xx/网络未知/缺 msg_id/非结构化异常）；不启第二个 WebSocket；凭据重绑重建；mock+QQ 混合路由不误标模拟；数字确认码格式/稳定性、错误码、取消、自然语言单任务确认与多任务必须带码；无本地文件时真实路由测试自动跳过。
- `node scripts/eval-routing.mjs` 仍为 20/20（只评确定性路由，输入抽取字段预先给定，不是实时模型准确率）。
- 公开仓库脱敏检查：`config/routes.json`、`config/routes.mock.json` 只含虚构 `mock:`；真实 OpenID 只在被 `.gitignore` 排除的 `config/routes.local.json` 与本机运行数据。测试中的来源/目标/导员标识均为明显虚构值。

仍未验证/未完成：官方群访问范围尚未从“所有人”收紧到两个临时群的严格白名单；非通知在 QQ 群内真正的静默过滤仍依赖 Agent 行为，需要确定性的接入层过滤；真实多目标群、真实频控/断线/超长错误、私聊修改文案后重新确认的实时链路尚未实测；实时模型大规模准确率与周报工作流未实现。**真实发送仍未达到生产可交付状态，只在用户授权的两个临时群验证。**

## 7. v0.2.0 实现更新：确定性群入口与访问白名单（2026-12-20）

本节是当前最新验证口径；与第 6 节末尾“群范围仍开放/静默仍靠模型”的旧待办冲突时，以本节为准。

### 7.1 已在本机核对/完成

- **交接与基线核对**：仓库起点 `main`/`v0.1.0` 为 `54b42b6`，工作树干净且与 `origin/main` 同步；health 返回 `ok:true,simulated:false,mode:"mock+qq"`；本机 SQLite 仍是 3 条真实 `sent` 任务+3 条真实成功 `send_log`，旧 mock pending 未触碰；本轮未产生任何新的真实 QQ 群发送、未确认/重试历史任务。
- **官方 QQ 群访问白名单（P0-1）**：用官方 `@tencent-connect/dsh-qqbot@0.5.6` 自身 `lib/setup/persist.js` 的 `updateProfileConfig` 事务写入本机 desktop profile。读回核对：`c2cMode=allowlist` 且导员 c2c 名单数 1；`groupMode=allowlist`、`groupAllow` 数 2 且集合精确等于 `routes.local.json` 的两个授权临时群（未在输出中打印 OpenID）；`commandMode=disabled`。写入后插件经 HMR 重载；运行中的 `include:im-qqbot` 和 `include:counselor-notification-workflow` 均为 `fiberPhase:"active"`。官方 QQ 插件/RPC 配置未修改代码，本机凭据未读出到日志/聊天。
- **确定性入口守卫（P0-2）**：`index.js` 在 Host 根上下文注册全局 `agent/pre-step`。`src/notice-gate.mjs` 对 QQ 群来源只做确定性解析/闸门；任何群回合都返回 `{kind:'enter',messages:[]}`、不调用 next/模型，直接 `service.prepare` 仅用于规则放行的正式通知候选或 `#通知` 显式触发；通过后新任务才走既有真实私聊确认。非 QQ 源群/闲聊/格式异常/缺少稳定 DSH 消息 id 都在模型前忽略；私聊/未知会话原样 next。实现依据为安装版 DSH `0.3.0-rc.4` 的 `agent/pre-step` 契约：空 enter 首步以 completed 结束且无 step/start/模型调用；官方 QQ 插件仅在 assistant 文本或异常失败时发群消息，因此正常忽略不会触发它的 blocked 失败提示。
- **自动化测试**：`node --test --test-isolation=none --test-reporter=spec tests/*.test.mjs` 实际 **52 项通过，0 失败**（v0.1.0 为 42 项；新增 `tests/ingress.test.mjs` 10 项，`tests/plugin.test.mjs` 增加守卫注册/global 选项断言）。入口测试覆盖：官方信封当前消息解析/历史拒绝；正式样例通过而闲聊、接收测试、广告、普通口令、提示注入被拒；`#通知` 剥离前缀；源群通知直接 prepare→私聊确认调用→返回空 enter；闲聊/目标群/格式错误不调模型/不 prepare/不通知/不 next；模型拒绝、重复、模拟、私聊失败、模型异常都不回落群回复；来源映射异常 fail-closed；c2c 原样放行；真实 WorkflowService+回放模型+mock adapter 集成与同 DSH 消息 id 重复不重抽。测试标识均为明显虚构值。
- **运行中的项目插件**：重新组装后 `plugin_disposed → review_server_started → plugin_ready` 新日志出现 `qqGroupIngress:"deterministic-empty-turn"`，health 仍正常 `mock+qq`。检查运行数据无新增真实发送。
- **文档**：README、实现说明、第三方说明、CHANGELOG 与版本号同步为 v0.2.0；真实名单/凭据/msg_id/DB 仍未写入仓库。

### 7.2 v0.2.0 未验证 / 下一步实测（不声称已完成）

- **没有新的真实 QQ 群入站/发送实测**：本轮只在本机配置/重载/自动测试与运行数据只读核对，没有让用户发新群消息、没有替用户确认发送、没有发测试群消息。因此“真实 QQ 群里新闲聊确实无模型调用且无任何气泡；新通知仍能私聊到导员并确认发送”必须在临时群由用户配合实测后才可标记现场验收。
- **真实在线 WS 的持续在线状态**：官方插件配置写入后 fiber active、health 正常；本轮未发真实消息验证官方连接消息收发的端到端握手，不能把 active 当成已验证新消息送达。
- **真实入站 QQ msg_id 幂等**：当前只用 DSH `UserMessage.id` 生成 `dsh-msg:*`，不是平台原 msg_id；官方插件 0.5.6 未把原 msg_id 暴露在 `agent/pre-step` 的用户消息中。真实重投/重启后防重待接入层扩展。
- **规则闸门质量**：自动测试是给定规则样例，不是真实模型统计评测；未覆盖的正式写法可能被漏掉（可 `#通知` 显式触发），像通知的边界广告可能交模型复核。尚未做 20–30 条脱敏/虚构样本的实时模型抽取/路由/安全评测。
- **真实多目标/失败分支/私聊修订取消**：仍只有单真实目标群的三次成功发送基线；真实多群不同文案与隔离、频控/权限/过长/断网/重启、私聊取消零发送、修订后旧码失效重发新卡、重复确认不重发均未新实测；相关行为仍由既有模拟/单元测试覆盖。
- 周报/其他工作流、图片/附件/语音自动识别、多导员公网部署均未实现；比赛提交前仍需脱敏和 demo 脚本打磨。真实 QQ 仍只允许用户授权的临时群，且每次真实发送必须由导员本人确认。

## 8. v0.2.1 真实群验收事故与修复：守卫必须 prepend 到 waterfall 最外层（2026-12-20）

本节是当前最新现场口径；v0.2.0 第 7 节“空 enter 不调模型”的结论在“守卫是最外层”时才成立，v0.2.0 实测未满足这个前提。

### 8.1 用户报告的现象与本机证据

- 用户在授权临时群实测 v0.2.0。约 18:55（Asia/Shanghai）在来源群“上级群1”发虚构模拟通知后，工作流本身行为正常：`workflow.jsonl` 出现 `extract_started` → `prepared`（新真实任务、`adapter_kind=qq`、`pending_confirmation`、来源路由 `qq-src-upper-1`、`reason=formal_title`、`source_msg_id` 前缀 `dsh-msg:`）→ `qq_group_notice_accepted` → `approval_prompt_sent`；SQLite 新任务未审批、未写任何新 `send_log`。随后用户本人通过授权私聊发 `取消发送 <码>`，私聊 Agent 调 `notify_private_cancel` 成功，任务变 `cancelled`、`send_log` 仍只有历史 3 条 sent。也就是说**真实通知入口/私聊确认/取消状态机正常，真实发送仍只有历史三次**。
- 但来源群 DSH 会话同一回合在通知被处理后又出现 `step/start` 与新的 `assistant/message`，文本正是用户看到的“目前没有新的操作需要处理。两条通知任务仍处于‘待导员确认’状态……”。这条 assistant 是群会话旧历史产生的自由文本，并非私聊确认卡被错发，也不是工作流新建的通知文案。
- 同一时段还发现目标群“下级群1”在重载后的第一条“收到，谢谢老师！”也触发了同类泄漏：群会话出现 `step/start` 和 assistant“已就绪。请告诉我需要继续做什么。”；第二次同群闲聊才以空回合 completed 静默。工作流日志对两群消息分别记录了 `qq_group_ignored`（非源群 `not_allowed_source`；来源群则因为通知候选正常受理），所以模型调用来自 DSH 群会话，不是工作流模型抽取/文案调用之外的意外发送；`send_log` 无新增，未向目标群发送任务文案。

### 8.2 根因

- 读取官方 QQ 会话 `.zstd`（多帧解压，只读临时群会话）显示：通知触发的新 turn 中，原始入站 UserMessage 已被认领移除，但随后出现 `ptc-mode`、`time-context`、`runtime-context`、工具更新等系统提醒作为进入步骤的 user-role 消息；**没有把原始通知再次提交给群模型**。群 Agent 的模型基于旧会话历史与提醒生成了泛泛的状态回复。
- 核对安装版 DSH `0.3.0-rc.4` 源码：`agent/pre-step` 是 Cordis `waterfall`；多个内建监听器会包裹 `next()` 并在下游接受后追加/维护上下文（如 PTC 环境提醒、时间上下文、技能/工具提醒等），返回非空 `messages`。v0.2.0 的入口守卫用普通 `ctx.on` 注册，位于部分内建监听器内层；守卫返回的空 `enter` 被外层继续加工成“只有系统提醒、没有原通知”的非空步骤，于是 loop 调模型。第二次同群回合没有首批注入，空 enter 才真正保持空，所以看起来“第二条才安静”。这解释了为什么仅靠单测/内层契约推断不够：必须保证守卫是整条 waterfall 的最外层。

### 8.3 v0.2.1 修复与已验证范围

- `index.js` 改为 `ctx.on('agent/pre-step', ingress.handle, { global: true, prepend: true })`；`tests/plugin.test.mjs` 增加 `options.prepend === true` 断言。Cordis `prepend` 把 hook 放到队首；最外层守卫不调用 next 直接返回空 `enter`，内层任何提醒/上下文注入都不会运行，loop 首步 completed，不启动模型或产生 assistant 文本。
- 全量自动测试再次实际运行：**52 项通过，0 失败**（其中插件守卫注册断言同时检查 global 与 prepend）。`node scripts/eval-routing.mjs` 未改代码，仍为 20/20 口径。
- 项目插件已再次通过 `plugin_manager set_plugin` 重载：`workflow.jsonl` 在 `2026-12-20T11:00:19.435Z`/`.437Z` 记录 `review_server_started`/`plugin_ready`（`qqGroupIngress:"deterministic-empty-turn"`），health 实际返回 `ok:true, simulated:false, mode:"mock+qq", adapters:["mock","qq"]`。版本号/文档/标签更新为 `v0.2.1`。
- 现状数据：tasks = qq sent 3、qq cancelled 1（本次用户取消的新任务）、mock pending_confirmation 2；send_log status=sent 仍 3。本轮没有新增任何真实发送或真实目标群通知文案发送。

### 8.4 仍需用户复测（v0.2.1 不能仅凭单测宣称现场已修复）

- 请 v0.2.1 重载后的首条群消息复测冷恢复路径：在目标群或来源群先发一句闲聊，预期群内完全没有任何新 assistant 气泡；对应群 DSH 会话新一轮不应出现 `step/start`/`request/header`/`assistant/message`，仅 `turn/start` →（可选 inbox 认领）→ `turn/end completed`；`workflow.jsonl` 有对应 `qq_group_ignored`，tasks/send_log 不增。首次复测尤其重要，因为事故只在重载后首回合注入时出现。
- 再发新的虚构正式通知（或 `#通知 ...`）应只生成新 pending 并私聊导员，群内同样无回复；只有用户本人在私聊明确回复新确认码才会真实发送，桌面 Agent 不代确认。若复测仍泄漏，立即停止宣称静默完成，保留会话/工作流日志继续排查新增的 prepend 外层监听器；不要通过放宽官方访问范围或改成 `reject` 绕过。
- 真实入站 QQ 原始 msg_id 幂等、多目标隔离、真实失败分支、私聊修订/取消/重复确认、20–30 条实时模型质量评测仍是后续待办。

## 9. v0.2.1 真实复测通过；v0.3.0 导员本人私聊定向群发（2026-12-20）

### 9.1 v0.2.1 最外层守卫真实群复测：通过

- 用户在 v0.2.1 重载后继续在授权临时群实测并反馈“成功了”。只读核对：19:00:19（UTC 11:00:19）项目插件重载后，两个 QQ 群会话的新回合均只有 `agent/inbox/spliced` → `turn/start` → 认领/收回 splice → `turn/end completed`，**没有 `step/start`、注入 context、`assistant/message`**；工作流日志 19:05:16 对非源群记录 `qq_group_ignored not_allowed_source`。
- 19:05:25（UTC 11:05:25）来源群新模拟通知被 `service.prepare` 正常受理：`extract_started` → `prepared`（真实模型/真实 qq，新任务真实 pending）→ `qq_group_notice_accepted reason=formal_title` → 11:05:32 `approval_prompt_sent`。用户本人随后在私聊确认，11:05:46 `confirmed` → `send_attempt_started` → 11:05:47 `send_succeeded` → `dispatch_finished`。没有群回复气泡。
- 只读 SQLite 核对：当前 tasks 为 qq `sent` **4**、qq `cancelled` 1（用户此前取消的 v0.2.0 验收任务）、mock pending 2；`send_log` 为 qq `sent` **4**。本次是此前 3 次真实成功后的第 4 次，有真实回执并存于本机。**结论：最外层 prepend 修复经过真实冷恢复首回合复测，静默与正常通知确认真实发送均成功。**

### 9.2 v0.3.0 导员本人私聊定向群发：已实现，60 项自动测试通过，尚未真实发送验收

- 新需求：导员本人私聊给机器人“要发的原文 + 明确目标群”，由机器人发到指定群；不是上级群通知，不应被当成上级通知抽取/改写/规则路由。
- 实现：第九个工具 `notify_prepare_direct({message_text,target_groups})` 仅授权导员 c2c 可执行；`WorkflowService.prepareCounselorDirect` 使用当前路由 target 白名单，按群全名/简称/括号别名/id 确定性解析，未知/歧义/来源群/未授权主动发言拒绝；正文只规范换行/trim 后逐字锁定，不调用工作流抽取/文案模型、不追加来源行，超群 `maxChars` 直接拒绝不让模型压缩；真实 pending 只私聊回“导员定向群发待本人确认”卡（完整原文/目标群/字数/确认取消口令），不直接发送。导员本人确认码后沿用 `confirmFromPrivateChat`/幂等/发送日志；私聊取消零发送；修订定向任务不调用模型并精确锁定新原文，旧版本失效。
- 自动验证：`node --test --test-isolation=none --test-reporter=spec tests/*.test.mjs` 实际 **60 项通过，0 失败**（原 52 + `tests/direct.test.mjs` 8；`plugin.test.mjs` 更新为九工具并断言新工具非授权 c2c 拒绝）。覆盖原文逐字/无来源行/无模型调用、别名解析与拒绝、超长/空正文/缺适配器、卡片/确认前零发送/确认后逐字发到唯一指定 fake adapter/重复确认不重发、取消/修订只发新版/新增群沿用原文、工具授权与模拟路由/私聊卡失败零发送。测试用虚构适配器/OpenID/群标识。
- **未验证**：尚未在真实 QQ 私聊以 v0.3.0 发一条“发到各班班长群：……”触发 c2c Agent 调新工具，未做真实定向群发；不能把上述自动测试说成现场验收。下一步按 README/HANDOFF 的私聊指令复测：确认卡正文逐字与导员原文一致+确认前目标群无消息+导员本人确认后仅指定目标群收到并记回执；真实多条 pending 要带码、修订/取消后旧卡失效也需复测。此前 v0.2.1 的真实成功仅覆盖上级通知→确认→发送，不覆盖导员定向。真实入站 msg_id 幂等、20–30 条实时模型评测及真实多目标/失败分支仍待做。

## 10. v0.3.1 真实验收记录：导员本人私聊定向群发正常路径通过（2026-12-20）

- 用户反馈 v0.3.0 导员定向功能“完成了”。只读核对授权导员 c2c 会话 `.zstd`（不输出真实标识）与工作流日志/SQLite：用户在真实私聊里给出了明确目标“下级群1”和一段虚构短会提醒正文。c2c Agent 先调 `notify_routes {}`，随后正确调用新工具 `notify_prepare_direct`，参数 `target_groups:["下级群1"]`，`message_text` 只包含导员要求发的正文（不含“请把下面这条消息发到……”指令，也不含助手解释）。
- 实际事件：UTC 11:16:18.319 新任务创建；`prepared_direct`（taskKind 快照 `counselor-direct`、model `counselor-direct`、simulated false、targets 1）→ 11:16:19 `approval_prompt_sent`（机器人向授权私聊发真实定向确认卡）。Agent 第一次收到用户单独发确认码时没有替用户确认，而是要求明确说“确认发送 六位码”；随后用户本人发送“确认发送 六位码”，c2c Agent 调 `notify_private_confirm` → 11:16:44 `confirmed`（actor 导员、approval source `qq-private-chat`）→ `send_attempt_started` → 11:16:45 `send_succeeded` → `dispatch_finished`。无群内群发回复。
- 只读 SQLite 核对新任务：`taskKind=counselor-direct`、`model.kind=counselor-direct`、`status=sent`、目标唯一为真实配置的“下级群1（各班班长群）”（adapter qq，maxChars 600），delivery `copyOrigin=counselor-original`，`text` 与导员给出的正文逐字相同（仅规范换行），没有“来源：”来源行，43/600 字；批准记录 `approved/actor=导员/source=qq-private-chat`；send_log 有真实 msg_id、operator=导员、status=sent。当前 tasks：qq sent=**5**（原4 + 本次定向1）、qq cancelled=1、mock pending=2；`send_log` 5 条 sent。
- **结论**：导员本人私聊→c2c Agent→定向确认卡→本人明确确认→真实目标群发送的正常路径已真实验收通过。仍未真实验收：定向取消零发送、定向修订新卡/旧版本失效、多目标原文群发与隔离、超长拒绝、真实失败恢复；这些有自动测试但不可称现场通过。真实入站 QQ 原始 msg_id 幂等、20–30 条实时模型/安全评测、真实平台失败分支仍未完成。本版仅更新验收记录/文档与版本号，没有运行时逻辑改动。

## 11. v0.3.2 三目标真实验收成功；v0.3.3 修复 HMR 后其他 prepend 监听器再次越过守卫（2026-12-20）

### 11.1 真实三目标通知发送成功

- 用户授权把新建“下级群2”“下级群3”加入官方白名单（通过 DSH 设置页配对码与 QQ 窗口 computer use；官方弹窗显示2项新增，最终 `groupAllow` 4项）。本机 ignored 路由增加两个 `qq` target，并把临时规则扩展到三个目标；公开仓库仍只含 mock 模板。
- 用户随后在“上级群1”发送新的虚构“期末诚信教育主题班会”通知。`workflow.jsonl`：UTC 14:15:53 `extract_started` → 14:16:02 `prepared`（新真实任务） → 14:16:04 `approval_prompt_sent` → 14:16:37 `confirmed` → 14:16:39/40/41 三次 `send_succeeded` → `dispatch_finished status=sent`。SQLite 当前 qq tasks `sent`=6（此前5条 + 本次1条三目标任务）、qq `cancelled`=1、mock pending=2；`send_log`=8条 `sent`（此前5 + 本次3），全部真实 adapter=qq，均带本机 msg_id。多目标真实发送已成功，三个目标各有一条回执；只读快照核对：该任务恰好3个目标（下级群1/2/3），三份正文是不同的模型文案（228/263/188字，copyOrigin=model，均含来源行），每目标各有1条 sent 回执、operator=导员、带本机 msg_id。

### 11.2 再次泄漏：来源群出现旧任务状态总结

- 用户在“上级群1”观察到机器人又发消息：“状态更新：您之前确认的寒假安全教育主题班会通知已发送成功。任务：[旧真实任务编号]……”等旧任务状态总结。该消息不是工作流卡片/新通知文案，也没有新增来源群发送记录（workflow `send_log` 仅目标群投递）。
- 读取来源群 DSH 会话 `.zstd`：turn5（UTC14:15:53 起）原始新通知入 inbox 并认领后，守卫正常 `service.prepare` 生成新任务并发私聊确认卡；但 14:16:04 仍出现 `step/start`，进入步骤的 user-role 只有 `time-context`、`runtime-context`（以及 developer tool-addition `notify_prepare_direct`），**没有原始群消息**。模型 14:16:05 调 `notify_status` 按旧任务编号查询已发送任务，14:16:07 生成上述状态总结，官方 QQ 插件作为群回复发出。工作流新任务本身没串到旧任务，实际新增发送是上述正确的三个目标。

### 11.3 根因与 v0.3.3 修复

- v0.2.1 修复（`{global:true,prepend:true}`）曾在当次运行通过真实复测，但只解决**注册当时**的顺序。安装版 DSH `dsh-time-context`、`dsh-tool-todo`、`dsh-action-cards` 等内建监听器也以 `{prepend:true}` 注册 `agent/pre-step`，会在重载/HMR 时比本项目更晚 unshift 到队首。21:33 配置变更后的重载使本守卫被压回内层；外层包裹 `next()` 后把空 enter 追加上下文成非空步骤，循环再次调用模型。这说明一次性“当前最外层”假设不够稳，必须保证每次分发前仍是最外层。
- v0.3.3 `index.js`：保存唯一守卫 disposer；每次全局 `agent/inbox/inserted`（新输入落 inbox，早于 wakeDriver）及 `agent/status: running`（wakeDriver 启动后、pre-step 前）时释放旧注册，再以 `{global:true,prepend:true}` 重新注册同一 handler 到队首。不修改其他插件；不依赖一次加载顺序。`tests/plugin.test.mjs` 增加重排断言（初始1个有效守卫/inserted 旧失效仍1个 prepend/idle 不重排/running 再替换），全量 **60项通过**。
- 项目插件已重载：UTC14:22:06.565 `plugin_disposed` → `.757 review_server_started/plugin_ready`，health `ok:true,simulated:false,mode:"mock+qq"`。**在本节记录时，修复后尚无新真实群回合验证；后续 v0.3.3 已由用户真实复测通过，见第 12 节。**

### 11.4 关于“取消上级群机器人的发言权限”

- 方向正确：来源群只需要接收，不需要发送，平台层若可设置只读/禁言机器人是最强的纵深防御之一。但它**不能当作本次根因的唯一修复**：泄漏是由群消息触发的被动回复，不是主动群推；若 QQ 侧的开关仅限制“允许机器人主动发言”，可能不影响被动回复。应保留应用层 v0.3.3 修复并复测；平台权限能否在保留接收全部消息的同时禁止所有 bot 回复须以 QQ 实际选项与真实验证为准，未验证前不宣称仅靠权限即可解决。

## 12. v0.3.3 真实复测通过（2026-12-20）

### 12.1 复测结果

- 项目插件在 `2026-12-20T14:22:06.565Z` 重载（`plugin_disposed` → `review_server_started`/`plugin_ready`），health 返回 `ok:true, simulated:false, mode:"mock+qq"`。
- 用户在授权来源临时群先发一条闲聊：`2026-12-20T14:26:18.830Z` 工作流日志记录 `qq_group_ignored reason=too_short`；没有生成任务，也没有群内回复。
- 随后用户发送一条新的虚构正式通知：`14:26:29.597Z extract_started` → `14:26:39.339Z prepared` / `qq_group_notice_accepted reason=formal_title` → `14:26:40.465Z approval_prompt_sent` → 导员本人在私聊中 `14:27:02.870Z confirmed` → 三个目标依次 `send_succeeded`（`14:27:04.450Z`、`14:27:05.669Z`、`14:27:06.942Z`）→ `14:27:06.944Z dispatch_finished status=sent`。
- 只读核对授权来源群 DSH 会话：重载后的新群回合只有 inbox / turn start / turn end，没有 `step/start`、`assistant/message` 或群内 assistant 文本；工作流 `send_log` 只记录目标群的发送回执。此结论来自用户真实复测和本机只读日志/会话核对。
- 只读 SQLite 快照（2026-12-21 查询）：QQ `sent` 任务 `7`、QQ `cancelled` `1`、旧 mock `pending_confirmation` `2`；`send_log` 中真实 QQ `sent` `11` 条。真实发送仅发生在授权临时群和虚构通知上；真实 OpenID、AppID/AppSecret、msg_id 和原数据库未写入本文档或公开仓库。
- 结论：v0.3.3 的“每次输入/回合前动态把守卫重新置顶到最外层”修复经过真实复测；来源群保持静默，新通知经导员本人确认后成功发送到三个目标。第 11.3 节“尚无新真实群回合验证”的当时记录由本节更新。

### 12.2 仍未验证

- 真实入站 QQ 原始 `msg_id` 的幂等/跨重启防重、真实平台失败分支（频控、权限不足、过长、断网、部分失败/未知）、导员定向任务的取消/修订/多目标原文/超长拒绝等异常分支，仍只有自动或模拟测试覆盖。
- 20–30 条脱敏/虚构通知的实时模型质量与安全评测尚未完成；确定性路由 20/20 只评预给定抽取字段上的规则，不等于实时模型准确率。

## 13. v0.4.0 打包/入口新增（2026-12-21）：一键脚本与专属 profile/preset 的静态验证

本节记录本轮（打包/入口新能力）实际做了什么验证、什么未验证；运行时工作流 `src/`、`index.js` 未改动。

### 13.1 已做（静态，本机）

- 新增 `scripts/setup.ps1`、`scripts/start.ps1`：均通过 Windows PowerShell 5.1 语法解析（UTF-8 带 BOM）；`setup.ps1 -DryRun` 控制流正确——正确解析 Node 版本并对不满足 DSH engines（`^24.22.3 || >=26.13.1`）的 `v24.16.0` 给出警告、正确报告本机缺少 pnpm 并给出可执行安装提示，未静默失败。
- 新增 `deploy/counselor-preset/cordis.patch.yml`：通过 js-yaml 解析；preset 声明与 `agent-preset-registry` 覆盖的结构逐字段对照官方 DSH `0.3.0-rc.4` 已发布包内的 `@deepseek-ai/dsh-web-app/presets/{standard,minimal}.patch.yml`、`cordis.patch.yml` 以及 loader 补丁方言文档，未发明不存在的配置项。
- 引用的插件包名（`@deepseek-ai/dsh-agent-preset`、`@deepseek-ai/dsh-persona`、`@deepseek-ai/dsh-compaction-basic`、`@deepseek-ai/dsh-command-compact`）经核对均为 DSH `0.3.0-rc.4` 安装自带的依赖；本 preset bundle 无第三方依赖。
- 官方 QQ 通道安装方式核对：`@tencent-connect/dsh-qqbot@0.5.6` 官方 `install.sh`/`cordis.patch.yml` 确认其通过 `dsh plugin --profile <name> add @tencent-connect/dsh-qqbot` 安装并自动加入 bundle 层；其行 `id=im-qqbot`、凭据经扫码后由插件自身写入 profile，脚本不代写。

### 13.2 未验证（如实，不宣称已完成）

- **未在真实 DSH 环境执行安装/启动**：本机未安装 pnpm 与 DSH，未执行 `dsh plugin --profile counselor add …`、未执行 `dsh --profile counselor` 启动、未打开 Web UI、未扫码绑定 QQ。`scripts/setup.ps1` 与 `scripts/start.ps1` 的实际端到端效果、专属 preset 在 UI 中的可选/默认行为，仍需评委机器实测。
- 现有 60 项自动化测试与 `node scripts/demo.mjs` 未在本机重跑（本会话权限策略拦截了对克隆外部仓库代码的运行，且本机 Node 为 v24.16.0）；本轮未改动 `src/`、`index.js`、`tests/`，应不影响既有 60 项结果，但请按第 1 节自行确认。
- `config/plugin.example.json` 的 `dataDir`/`routesFile` 相对路径释义未在 DSH 内实测；其解析逻辑（相对仓库根）以 `index.js` 的 `resolveFromRoot` 为准。

## 14. v0.4.0 实装验证 + v0.5.0 品牌首页（2026-12-27）

本节记录：本轮在真实 Windows 本机补做了 v0.4.0 的安装/启动验证（第 13.2 节列出的"未在真实 DSH 环境安装/启动"已在本机补做），并新增 v0.5.0 品牌首页的验证。运行时工作流 `src/workflow.mjs` 的状态机/守卫/发送逻辑未改动（仅新增只读 `homeStats()`）。

### 14.1 环境（本机实测）

- Node `v26.15.1`（winget 升级，满足 DSH engines `>=26.13.1`）；npm `11.21.3`；pnpm `12.31.0`（`npm install -g pnpm`）。
- `scripts/setup.ps1` 实跑通过：DSH `0.3.0-rc.4` 下载、专属 profile `counselor` 创建、安装官方 `@tencent-connect/dsh-qqbot@0.5.6`、`@tencent-connect/qqbot-nodejs@1.1.0`、本项目插件与专属 preset（本地 link）。
- `npx @deepseek-ai/dsh@0.3.0-rc.4 --profile counselor` 实启通过：Web UI 监听 `127.0.0.1:3080`，本机确认台监听 `127.0.0.1:43110`，终端打印带 token 的地址。

### 14.2 已做（v0.5.0 品牌首页）

- 新增 `src/workflow.mjs` 只读 `homeStats()`；`src/review-ui.mjs` 新增 `renderHome()` 与首页样式；`src/review-server.mjs` 的 `/` 路由改为渲染首页（按已注册适配器判定演示/真实/混合，读 `homeStats()` 显示待确认数与最近任务）；`index.js`/`scripts/review-server.mjs` 透传 `dshUrl`；`scripts/start.ps1` 加 `--no-open` 与就绪后自动打开首页的后台观察器。
- 全量 **61 项自动化测试通过**（60 通过 + 1 跳过本机真实路由项；新增 1 项首页测试：模式标注、待确认/最近任务只读、空状态、不泄露源群 id/消息 id/task id）。`node scripts/demo.mjs` 本机重跑通过。
- 首页在 DSH 插件路径下真实渲染通过（`--profile counselor --no-open` 启动后 `curl 127.0.0.1:43110/`）：品牌「AI Match Agent」、模式=演示（未绑定 QQ 前 mock 为真）、待确认=0、空状态正确。
- 实测 DSH Web UI 裸地址 `http://127.0.0.1:3080/` 无 token 返回 401（浏览器信任墙）；带 `?token=` 返回 303。因此首页「进入 Agent 对话」链接到可配置的 `dshUrl`（默认裸地址）并如实注明 token 从终端获取。

### 14.3 未验证（如实，不宣称已完成）

- `scripts/start.ps1` 的"等确认台就绪后自动打开浏览器首页"动作只做了 PowerShell 语法解析，未在真实 DSH 启动流程中端到端验证（DSH 为长驻服务，本机内存受限未长期运行）。
- 未扫码绑定 QQ、未做真实发送；真实 QQ 模式下的首页模式标注（含 `qq` 适配器）仅由既有单测覆盖，未在真实绑定后实测。
- 首页「进入 Agent 对话」的 token 未做无缝透传（DSH 带 token 的入口 URL 只在其自身 `webserver/entry-url` 服务内，本轮未读取）；首页如实提示用户从终端复制。

## 15. onboarding 验收缺陷修复（2026-12-27）

本节记录独立验收报告（v0.5.0 onboarding）所列缺陷的修复与回归；不改通知状态机、确认/发送权限、真实 QQ 凭据或真实群数据。修复在独立 git worktree `D:\dsh\ai-match-agent-fix` 进行；证据在本地 `ai-match-agent-test-evidence-v050`（不入库）。

### 15.1 自动化与静态检查

- `node --test --test-isolation=none --test-reporter=spec tests/*.test.mjs`：**63 项 / 62 通过 / 1 跳过（本机真实路由项，隔离工作树无 `routes.local.json`）/ 0 失败**。新增两项：
  - QQ 适配器 `isAvailable()` 按实时凭据判断；缺凭据、异常、无法同步确认的异步返回均为不可用，且不实例化 SDK 客户端、不发网络请求。
  - 真实回环确认台回归：mock + 已登记但未绑定的 qq 适配器 → `/health` `simulated:true, mode:"mock", adapters:["mock"]`、首页「演示模式」；写入假凭据后同进程下一次请求变为 `simulated:false, mode:"mock+qq"`、首页「混合模式」；撤销后恢复演示。`instanceId` 只回传启动器传入值。
- 两份 `.ps1` 保持 UTF-8 BOM 并通过 Windows PowerShell 5.1 Parser 语法检查。实跑 `scripts\setup.ps1 -DryRun`（临时空 `DSH_HOME`）：Node v26.8.2 明确 WARNING 不满足 engines，随后继续预览；打印「仅预览，未实际创建 profile」，临时目录未创建。

### 15.2 端口冲突、参数传递与失败退出

- 真实占用环境（原始 43110/PID10572、当时用户自建 3080/PID20644）：修复后的 `start.ps1` 无参会以退出码 1 报「DSH Web UI 端口 3080 已被占用；未启动新实例」；仅 `-Port 3090` 时以退出码 1 报「确认台端口 43110 已被占用」，不会拉起子进程或打开旧确认台；`-Port 3090 -ReviewPort 3090` 直接拒绝同端口。原监听未变化。
- 用假 `npx.cmd`（仅写回参数/环境并退出，不启动产品）验证：成功退出码 0，收到 `ARGS=--yes @deepseek-ai/dsh@0.3.0-rc.4 --profile counselor --no-open --port 3090`、`COUNSELOR_REVIEW_PORT=43112`、`COUNSELOR_DSH_URL=http://127.0.0.1:3090`、32 位 hex `COUNSELOR_REVIEW_INSTANCE`；假 npx 退出码 7 时脚本退出码 7，打印「DSH 启动失败（退出码 7）」。

### 15.3 隔离 profile 真实启动回归

- 新建一次性 `DSH_HOME=D:\dsh\fix-e2e-dsh-home`（不动真实 `C:\Users\ASUS\.dsh`）；修复后 `setup.ps1` 实装 22.3 s 成功：警告 Node v26.8.2 engines，同时创建临时 counselor、安装同版本官方 QQ 包及链接到修复工作树的本项目插件/preset。临时 profile 未扫码、无绑定。
- 清空继承的 `DSH_*`/`COUNSELOR_*` 后，运行修复后的 `scripts\start.ps1 -Port 3090 -ReviewPort 43112`：临时实例只监听 3090/43112；DSH 终端输出 3090 的带 token 地址（日志已脱敏）。首轮发现并修复了 `start.ps1` 未向子进程传 `DSH_PROFILE/DSH_PROFILE_DIR` 时插件会退回 `desktop` 的隐患；重跑后 `plugin_ready`：`port:43112, requestedPort:43112, adapters:["mock","qq"], qqConfigured:false, routesFile:"routes.json", dataDir:"D:\\dsh\\ai-match-agent-fix\\data"`。
- 重跑真实 `GET http://127.0.0.1:43112/health`：`{"ok":true,"service":"counselor-notification-review","simulated":true,"mode":"mock","adapters":["mock"],"instanceId":"<32位hex>"}`。虽然 qq 适配器对象已登记，但未绑定不计入可用能力。真实首页 HTTP 200：标题正确、显示「演示模式 · 本地模拟，不连接真实 QQ」、待确认 0/空状态，两枚导航链接均为 `http://127.0.0.1:3090`（不是默认 3080）。
- 自动打开：就绪日志 21:08:43 左右；Edge 新 renderer PID23456 于 **21:08:43** 创建；本机 Edge 历史的测试 URL 记录于 **21:08:43.877816+08:00** 新增 `http://127.0.0.1:43112/`、标题正确（累计 visits=2，含首轮隔离运行）。修复后的 watcher 只认自己随机实例的 `/health`，不是任何 `{ok:true}`。测试后仅停止自建临时实例，3080/43111 的用户实例与原始 43110 不受影响；未发真实 QQ 消息、未调用模型。

### 15.4 仍未验证

- 未用真实 QQ 机器人重新绑定/发送验收本次修复；`isAvailable()` 的凭据存在/缺失动态分支已由单测与真实未绑定启动覆盖，不代表已重新验证真实平台发送。尚未实现首次使用的路由自动发现/配置向导；真实群配置仍是本机忽略文件与导员显式确认的边界。
- 多轮实时模型质量、真实 QQ 绑定后的首页展示与真实发送仍不在本次缺陷回归范围。

## 16. 可选自动安装便携 Node/pnpm（2026-12-30）

本节验证 `setup.ps1 -AutoInstall [-RuntimeDir <目录>]` 与 `start.ps1` 自动复用；不改通知状态机、模型凭据或真实 QQ 配置。测试只写自建目录 `D:\dsh\ai-match-auto-test`、隔离 `DSH_HOME` 与进程级/测试用 `LOCALAPPDATA`；真实 `%LOCALAPPDATA%\ai-match-agent` 测试结束时不存在，原始 `43110` 进程未停。

### 16.1 离线回归与失败分支

- 新增 `tests/runtime.ps1`（命令 `npm run test:runtime` 或 `powershell -NoProfile -ExecutionPolicy Bypass -File tests/runtime.ps1`）：**通过**。覆盖 Node engines 版本矩阵（24.22.2/24.22.3、26.13.0/26.13.1、25/27/23 等）、默认/自定义目录解析（空格、中文、`%LOCALAPPDATA%`）、拒绝盘符根、runtime.json 与 locator 往返、没有真实二进制时不改 PATH、无效版本在下载前拒绝、已存在的非托管 `node\` 目录被拒绝且用户文件保留。
- 三份 PowerShell 脚本为 UTF-8 BOM 且 Windows PowerShell 5.1 Parser 语法错误 0。真实 `%LOCALAPPDATA%\ai-match-agent` 未生成；隔离测试用 `LOCALAPPDATA` 才写 locator。
- 最小 PATH（仅 System32 等，无 Node/npm/pnpm）且未指定 `-AutoInstall`：exit 1，明确提示缺 npx 并告知可用 `-AutoInstall`，未安装/写文件。只给 `-RuntimeDir` 不给 `-AutoInstall`：exit 1 明确说明用途。`-AutoInstall -RuntimeDir <未由本脚本管理的已有目录>`：exit 1 报「目标目录已存在且不是本脚本管理的 Node 运行时」，保留其 `keep.txt`，未覆盖。
- 无 Node/npm/pnpm 的 PATH 下 `setup.ps1 -AutoInstall -RuntimeDir ... -DryRun`：exit 0，只打印将下载 Node 24.24.0、校验 SHA-256、用 npm 安装 pnpm 12.4.2 到指定路径的计划；runtimeDir/DSH_HOME 均未创建，未联网下载。

### 16.2 真实下载、校验与指定目录安装

- 官方 `https://nodejs.org/dist/index.json` 查到最新 24.x LTS 为 v24.24.0；正式安装前读取官方 `SHASUMS256.txt` 并对 `node-v24.24.0-win-x64.zip`（约 37.9 MB）校验 SHA-256 后解压。实际便携安装到带空格与中文的 `D:\dsh\ai-match-auto-test\My Runtime 运行环境`：`node.exe --version` = v24.24.0，pnpm 由其自带 npm 安装，`pnpm.cmd --version` = 12.4.2；`runtime.json` 记录了版本与路径，locator 指向测试目录。重复调用 runtime 安装函数 0.9 s 完成、直接复用，不重复下载。
- **从零自动安装入口实跑**：移走测试 locator、指定第二个带空格的自定义目录 `D:\dsh\ai-match-auto-test\Fresh Auto Installed Dir`，PATH 仅 System32 等，有隔离但已存在的 `DSH_HOME`。`setup.ps1 -AutoInstall -RuntimeDir <第二个目录>` **exit 0，64.8 s**：输出 Node v24.24.0 已自动安装、满足 engines；pnpm 12.4.2 已自动安装；随后 DSH CLI 0.3.0-rc.4 正常、复用已有隔离 counselor profile、依赖操作幂等完成。结果目录含 `node\`、`pnpm\`、`.npm-cache\`、`runtime.json`，locator 更新到第二个目录。首次实现遇到 Windows PowerShell 把 npm 的 stderr `notice` 当终止错误，已改为检查真实退出码后重测通过。
- 使用已登记的托管运行时跑完整 `setup.ps1 -AutoInstall -RuntimeDir <第一个目录>`：exit 0（259.5 s，含首次下载 DSH/QQ 包并创建隔离 counselor profile），证明已登记运行时被自动识别：Node v24.24.0、pnpm 路径指向自定义目录，后续重复运行幂等。

### 16.3 最小 PATH 的后续启动（不需重复设置环境变量）

- 清空继承的 `DSH_HOME` 后仅设为隔离值、`LOCALAPPDATA` 指向测试目录、PATH 仍只有 System32 等；只运行 `scripts\start.ps1 -Port 3090 -ReviewPort 43112`，用户无需手动 PATH/版本参数。输出显示「使用已登记的便携运行时」；随后实际 Node 进程 PID34244 的 `ExecutablePath` 为 `...\My Runtime 运行环境\node\node.exe`，监听 3090/43112（原始 43110 保持）。`/health` 200：`ok:true, simulated:true, mode:"mock", adapters:["mock"]`；真实首页 200 显示演示模式、空状态、对话链接正确指向 3090。Edge 历史的测试 URL `http://127.0.0.1:43112/` 新增本次 12:59:45 访问，验证自动打开。
- 第二个自动安装目录生效后，locator 指向 `Fresh Auto Installed Dir`；再次同命令启动，输出「使用已登记的便携运行时：...\Fresh Auto Installed Dir」，新 Node 进程 PID32064 的 `ExecutablePath` 确为该目录的 `node.exe`，`/health` 200 `simulated:true, mode:"mock"`。测试后已停止两个隔离实例，仅原始 43110 监听保留。测试工具环境日志出现一条 DSH 自己创建临时 spill 目录的 EPERM 噪声，但监听、页面和插件均正常。

### 16.4 边界

- 实际自动下载只在 Windows x64 上验证；ARM64 分支按官方架构命名实现但未在 ARM 设备实跑。未人为模拟下载中断/磁盘满/杀毒删除的每种失败；下载失败、哈希不匹配、版本校验、非托管目录和无权限错误路径均有明确 throw，失败时不会写入可用运行时标记。代理/企业 TLS 环境取决于系统 PowerShell 下载能力。
- 运行时目录仅保存 Node/pnpm 与安装缓存；真实用户配置/QQ 绑定/路由/台账仍不在该目录。`start.ps1` 本身不下载，必须先完成 `setup.ps1 -AutoInstall`。本轮没有发真实 QQ 消息或调用模型。

## 17. 群聊绑定码自动配置路由与网页向导（2026-12-30）

本节记录 `src/route-binding.mjs`、入口绑定分支、`/bind` 向导与 `index.js` 热切换；没有改通知抽取、发送状态机或确认权限。真实 QQ 平台的绑定码 @消息端到端仍需在授权测试群验收；本节为确定性代码、真实回环 HTTP 与守卫集成测试。

### 17.1 自动化结果

- `node --test --test-isolation=none --test-reporter=spec tests/*.test.mjs`：**69 项 / 68 通过 / 1 跳过（隔离环境无本机真实路由映射文件）/ 0 失败**。新增 `tests/route-binding.test.mjs` **6 项全部通过**，原 63 项无回归。
- 新测试覆盖：
  1. 指令解析：真实 mention `<@...>`/`@名称` 前缀、全角归一化、来源/三种固定受众、错误语法/受众/名称/超长/HTML 字符拒绝；普通消息返回 `null` 继续原路径。
  2. 主流程：未知群中授权导员发送合法口令后自动落盘 `routes.local.json`，来源/目标字段与 audience 正确；同码依次绑定 2 个来源、本科生 2 个目标、研究生/班长各 1 个目标；同受众多目标合并到同一规则 targets；重复绑定幂等不重复写；`onRoutesCommitted` 被调用（生产绑定把 `service.routesFile` 热切到本地文件）；状态接口只含本机 id/名称/角色，不泄露真实 `group_openid`。
  3. 安全拒绝：无活动码、错码、冒名发送者、非法受众/名称、同群改角色、异群重名、重新生成后旧码、超时过期、同一发送者+群一分钟 20 次错误后限流，全部不改文件；授权、群 ID 与码都不会写入日志（测试断言日志不含明文码/openid）。损坏 JSON 原样保留不覆盖；状态报告 routesError。
  4. 入口守卫集成：未知群绑定口令即使没有路由文件也不调用 `next`/模型/`prepare`；只有来源没有目标时普通通知记 `binding_incomplete` 静默不放行；绑定来源+目标后同一群普通正式通知进入原 `prepare` 并私聊通知；错误码口令不进入模型；绑定口令不再走 `not_allowed_source` 普通分支。
  5. 绑定网页：真实回环 HTTP 的 `/bind` 200，CSP 含 `script-src 'nonce-<随机>'`、`connect-src 'self'`，inline script 经 `new Function` 解析通过；仅 script-src 使用 nonce，没有 `unsafe-inline` 脚本；`Set-Cookie` 为 HttpOnly/SameSite=Strict/Path=/bind；无会话 `/bind/status` 401；错误 CSRF 403；跨源 Origin 403；正确 start 返回活动码与到期时间；绑定后 status 实时显示已绑定来源且不回传 openid；cancel 后码失效但已保存路由保留。主页带 `href="/bind">绑定群聊` 入口，其他原页面仍无脚本。
- PowerShell 运行时回归 `npm run test:runtime` 与本功能无关，最终也会一起复跑；离线 demo 保持通过。

### 17.2 行为与安全口径（实现事实）

- 绑定码默认 8 位（去除易混字符的 CSPRNG 字母数字）、10 分钟 TTL，仅存本机内存。一个码用于本次多群配置；重新生成/结束/过期后旧码无效；成功写入的路由不因码过期或结束而丢失。重启实例会清空活动码但保留已写路由，重新生成即可添加群。
- 只有当前 profile 官方 QQ 配置的授权导员 openid（`getAuthorizedCounselorOpenIds`）被接受；发送者来自官方信封解析出的 senderId，群 openid 来自官方会话映射，均不使用聊天文字中的自称。来源群可以有多个，每种目标受众可以有多个群，一个群只允许一个角色；同名群（忽略大小写/空白归一化）拒绝。
- 写入前读取并 `normalizeRoutes` 校验现有本地文件；相同内容/角色重复命令返回 `already_bound`。新文件不存在则从空规则开始，不混入 mock 群；写入采用同目录临时文件 + fsync + rename，再回读校验。成功后仅把运行中 `WorkflowService.routesFile` 指向本地文件以热生效；模型工具、通知守卫和首页读取同一 service。
- 网页生成码/取消接口需要 HttpOnly SameSite=Strict 的 `/bind` 会话 cookie + 页面内 CSRF token；限制 Host 为回环地址，Origin 存在时必须同源；状态接口不回传 openid/绑定码哈希。向导仅显示已绑定的来源/目标名称、受众与 `routesReady`；不提供删除/重新分类已有群（重新分类需人工维护本地文件，后续按需增加）。
- 已知边界：未实现绑定页的图形浏览器点击自动化（当前测试为真实 HTTP + HTML/JS 语法/API 流程）；真实 QQ 账号 openid 是否与群消息 senderId 一致、以及官方插件 mention 剥离后的实际信封，已有此前真实消息抓取和解析器支持，但本轮未让真实导员在新版向导中完成绑定发送验收。普通通知建议在至少一个来源+一个目标都绑定后发送。

## 18. 旧/损坏 `counselor` profile 的安全修复与部署故障排查（2027-01-02）

本节只改部署/恢复路径：新增 `scripts/profile.ps1`、`tests/profile.ps1`、`tests/fake-dsh-cli.cjs`，加固 `scripts/setup.ps1`，并在 README 第 3.0 节第 5 小节补充面向评委的排查步骤。未改通知守卫、模型调用、确认/发送状态机、真实路由、SQLite 台账或真实 QQ 渠道配置。

### 18.1 根因与隔离实跑环境

- 交接记录的另一台 Windows 测试机真实报错为 `dsh: cannot resolve profile bundle "@counselor/notification-workflow" ...`；其旧 `counselor\package.json` 的 `@counselor/*` `link:` 指向旧仓库。原 `setup.ps1` 仅凭 `package.json` 存在就跳过 profile 检查，导致旧链接留到第 4 步才被 DSH 校验发现。
- 本机复现/验收环境：Windows PowerShell `5.1.26100.10248`、托管 Node `v24.24.0`、pnpm `12.4.2`、官方 npm 缓存包 `@deepseek-ai/dsh@0.3.0-rc.4`。为隔离并避免工具沙箱对真实 npm 缓存/外部进程启动的 EPERM，实跑使用临时 `npx.cmd` 包装器把同一官方 DSH `lib/bin.js` 交给托管 Node；不修改项目脚本的安装逻辑。
- 所有真实 DSH 实跑只使用临时 `DSH_HOME`、临时 `LOCALAPPDATA` 与临时 npm 缓存；没有读取、修改、复制、删除或重命名本机真实 `desktop` / `counselor` profile，也没有启动真实确认台、绑定真实 QQ、调用模型或发送消息。测试“绑定保留”只在临时 profile 写入明确标注 `LOCAL-ONLY-FAKE-BINDING` 的注释和标记文件，不是实际 QQ 凭据。
- 本地证据日志保存在仓库外 `D:\dsh\ai-match-agent-profile-repair-evidence-20270102`；未复制任何真实凭据。

### 18.2 隔离复现与修复前后（真实 DSH CLI）

1. 在全新临时 `DSH_HOME` 用原版 `setup.ps1` 完成首次部署（退出码 0），得到真实 DSH profile：两个 `@counselor/*` 依赖为当前仓库 `link:D:/...`，`node_modules\@counselor` 为两个可解析 Junction。
2. 仅在该临时 profile 中把两个 manifest 依赖改为不存在的旧中文/旧盘路径，移除/改坏两个 Junction（一项目标不存在、一项失效）。原版 `setup.ps1` 重跑仍打印“profile 已存在，跳过重建”，随后在第 4 步以退出码 1 失败。该环境的 pnpm `12.4.2` 在缺失目录链接上先触发了递归栈溢出，没有复现另一台测试机的完整错误文本；把临时 manifest 只改回当前路径、保留缺失链接后直接运行真实 DSH `plugin --profile counselor install`，得到与交接一致的 `cannot resolve profile bundle "@counselor/notification-workflow"` 诊断。两条观察都确认故障发生在部署/依赖解析阶段，不涉及 QQ 发送。
3. 对照实验：只把临时 manifest 的两个 `link:` 与两个 Junction 修回当前仓库，再运行**原版** `setup.ps1`，退出码恢复 0，DSH 正常核对四个组件。证明是本地依赖链接导致，而非 Node/pnpm 版本或网络。
4. **最终代码自动修复实跑**：把临时 profile 再次改成旧路径（项目插件指向另一个仍存在的旧目录、preset 为悬空 Junction），运行最终 `setup.ps1`：退出码 0；第 3 步列出旧路径/错误目标 → 先备份到临时 `backups\ai-match-agent\counselor-<时间>` → 修复两个 Junction → 第 4 步真实 DSH 重装/核对 → 打印「部署后自检通过」。备份内 `package.json` 与修复前哈希相同、`cordis.patch.yml` 与假绑定标记均存在；修复后 `cordis.patch.yml` 与标记文件哈希/内容未变，`node_modules`、`.plugin-manager` 不在备份内，两个链接均解析 `package.json`。证据：`real-dsh-05-new-setup-auto-repair.log`。
5. **缺 bundle 登记实跑**：在真实 DSH 的已安装临时 profile 中只删掉 `dsh.profile.bundles` 里的 `@counselor/notification-workflow`（依赖和 Junction 仍完好）。最终脚本把它识别为可修复登记缺失，先备份再插回 `@tencent-connect/dsh-qqbot` 之后、`@counselor/agent-preset` 之前，退出码 0、顺序恢复、补丁文件哈希不变。证据：`real-dsh-07-final-code-missing-bundle-repair.log`。该场景曾暴露“只有本地 bundle 缺失、没有链接问题时会被误判为续装”的缺陷，已改为依赖已存在即进入安全补登记，并由自动回归覆盖。
6. **路径含空格与中文实跑**：把最终脚本、preset 与插件 manifests 复制到 `...\仓库 路径 with spaces\ai-match-agent`，使用全新临时 profile 运行真实 DSH：首次部署退出码 0，manifest 的 `link:` 正确保存中文/空格当前路径，两个 Junction 解析通过（`real-dsh-08-chinese-space-path-fresh-setup.log`）。再将其临时 profile 改为旧 manifest + 错误/悬空 Junction，最终脚本自动备份并修复、DSH 安装与后置自检退出码 0；修复后路径仍为含空格/中文的当前仓库，旧 manifest 能在备份中找到，补丁哈希未变（`real-dsh-09-chinese-space-auto-repair.log`）。
7. **最终代码健康重跑**：修复后的临时 profile 再运行 `setup.ps1`，退出码 0，输出「本地组件完好，复用」和「部署后自检通过」，不新增备份（`real-dsh-06-final-code-healthy-rerun.log`）。首次基线日志为 `real-dsh-01-fresh-baseline.log`，手工修复对照为 `real-dsh-03-manual-repair-then-original-setup.log`。

### 18.3 自动回归（离线）

- `npm.cmd run test:profile`（等价于 `powershell -NoProfile -ExecutionPolicy Bypass -File tests/profile.ps1`）：**116 条断言全部通过，退出码 0**。测试只写系统临时目录并在结束时沿目录枚举清理，不跟随 Junction；不联网，不读真实 profile。
  - 纯 helper 场景：完好 profile 只读无备份；旧路径 + 错误/悬空 Junction 修复与备份；仅 manifest 过期且不动已正确 Junction；仅 Junction 错误/缺失；仅漏登记本地 bundle（含相对顺序恢复）；仅有模板的未完成 profile 判为续装且修复器拒绝；截断 JSON；`dependencies` 形状错误；`@counselor` 位置为普通目录时拒绝删除。所有链接夹具仓库路径含空格和中文。
  - 备份/保留断言：备份在 `backups\ai-match-agent\<profile>-<时间>`，含原始 manifest 字节、`cordis.patch.yml`、额外根状态文件；不含 `node_modules` 与 `.plugin-manager`。修复不改补丁字节/标记内容，保留无关依赖、bundle 顺序、布尔/中文字段；截断 JSON 仅备份不改原件。
  - 真实 `setup.ps1` 子进程（从含空格/中文的复制仓库运行；PATH 首位为只模拟 profile 初始化、等价 `plugin add`/Junction 与 bundle 校验的离线假 DSH CLI）：首次无 profile 装齐四组件；健康重跑幂等无备份且 manifest/补丁哈希不变；旧路径+错误/悬空 Junction 自动备份/修复后继续装并自检；模板/上次中断的 profile 输出「上次安装未完成」并续装成功；截断 JSON 时非零退出、原文件与补丁不变、生成字节一致的备份、不调用任何 `plugin` 命令、错误指向 README。假 CLI 永不下载、不调用真实 DSH/QQ/模型。
- `npm.cmd run test:runtime`：**通过，退出码 0**（原有便携运行时离线回归无回归）。
- `npm.cmd run test`：**69 项 / 68 通过 / 1 跳过（隔离环境无真实 routes.local）/ 0 失败**，退出码 0；未改 JavaScript 运行时，结果与交接基线一致。
- PowerShell 5.1 语法解析：`scripts/setup.ps1`、`scripts/profile.ps1`、`tests/profile.ps1` 均 0 错误；UTF-8 BOM 保留，确保 Windows PowerShell 5.1 正确解析中文字符串。`node scripts/demo.mjs` 离线回放 + mock 演示退出码 0，未连接真实 QQ/真实模型。

### 18.4 边界与未验证项

- 未做真实 QQ 下发/扫码验收；本次“保留真实绑定”是指不重建 profile、不写 `cordis.patch.yml`、原样复制到备份，并用临时假绑定内容做哈希/内容验证。真实 `desktop`/真实 `counselor` 凭据未用于测试，换机后的实际 QQ 平台重新授权状态仍以官方设置页为准。
- 已验证的目录链接形态为本机 pnpm/Windows 产生的 Junction（含悬空 Junction）及 PowerShell `New-Item -ItemType Junction`；代码也识别目录 Symlink，但未单独在需要管理员/开发者模式的真实目录 Symlink 上实跑。
- 对无法解析的 manifest、错误结构、普通目录占用、非 `link:` 声明选择拒绝自动修改并留证，不会尝试任意 YAML/JSON 数据恢复；未注入磁盘满、权限拒绝、杀进程等修复中途故障。修复函数在 manifest 写入后失败会尝试从备份恢复 manifest；所有自动修复在任何改动前先完整备份。
- 未测试其他 Windows/PowerShell 版本、ARM64 或真实 QQ 群；JS 的 1 项跳过继续如实保留，不算通过。真实 DSH 实跑仅验证部署/修复解析与组件安装，不宣称完整聊天或发送链路在本轮重新验收。

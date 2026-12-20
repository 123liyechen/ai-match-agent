# 实现说明

对应项目：辅导员工作流智能体第一版“通知与群消息分发”。当前版本 **v0.2.1**，更新于 2026-12-20。验证结果另见 [VERIFICATION.md](VERIFICATION.md)。本文描述当前代码；v0.1.0 的 mock/真实 QQ 基线历史保留在 [CHANGELOG.md](../CHANGELOG.md)。

## 1. 边界与取舍

- 定位是“一个总控 Agent + 可插拔工作流”，QQ 机器人只是渠道；本轮只深做通知与群消息分发，提供供后续周报复用的最小台账，不做完整周报页、催办、回执或图片/附件/语音识别。
- 只允许官方 QQ 路线：官方 `@tencent-connect/dsh-qqbot@0.5.6` 负责群/私聊接入；官方 `@tencent-connect/qqbot-nodejs@1.1.0` 用于 REST 发送；不使用 NapCat/Lagrange/OneBot 等第三方个人协议。本项目不复制、不修改官方插件/SDK 源码，不写 DSH 安装目录或 `app.asar`。
- 真实 QQ 发送必须经导员本人确认：正常路径是 QQ 私聊六位数字确认码，备用是仅回环的本机确认台；没有无人确认自动群发，也没有模型可直接调用的发送/确认/重试工具。
- 真实群只限用户授权的临时测试群、虚构通知和假数据。真实群 OpenID 只在被忽略的 `config/routes.local.json`，真实凭据只在 DSH profile；运行 DB/日志/msg_id 不入公开仓库。

## 2. 两种入口与总体数据流

### 2.1 真实 QQ 群自动入口（v0.2.x；v0.2.1 修复注册外层）

```text
官方 dsh-qqbot 群 WebSocket 事件（已过官方 access/mention 等中间件）
  → 官方 handleInbound 对该群 DSH Agent followup 一条 UserMessage（含官方文本信封）
  → 本项目 index.js 以 {global:true, prepend:true} 注册在最外层的 agent/pre-step waterfall
      → resolveQqSessionOrigin({agentId}) 只读官方 model-prefs：scope=group
      → 本插件入口守卫接管：process(payload, origin) 后固定返回 {kind:'enter', messages:[]}
          → 不在 routes.currentRoutes().groups 的 adapter=qq + kind=source 白名单：静默忽略
          → parseOfficialQqGroupMessage：只取当前消息正文，解析失败/缺 DSH 消息 id：静默忽略
          → classifyInboundNotice：未通过确定性闸门：静默忽略（无模型、无任务、无回复）
          → 通过：service.prepare({rawText, sourceGroupId, sourceGroupName, sourceMsgId:'dsh-msg:<id>', sourceSenderId})
              → 当前 DSH 模型判定/抽取 → 确定性路由 → 分群文案 → SQLite pending_confirmation
              → 真实任务：runtime.notifyCounselor(taskId) 经官方 SDK 发导员 QQ 私聊纯文本确认卡
              → 任何异常只记分类日志；不回退成群回复
      → 群 Agent 回合得到空 messages：DSH 不打 step/start、不调 LLM、以 completed 结束
      → 官方 QQ 插件收不到 assistant 文本/tool 错误文本：群内静默
```

- c2c（导员私聊）或未知的非群来源：`handle` 原样 `return next()`，私聊确认/取消 Agent 和桌面会话不受影响。
- 所有 QQ 群回合都由守卫接管，包括白名单目标群和非来源群；即便以后路由改变，也不让群模型自由回复。来源映射读取异常时也返回空回合（fail-closed），不回落模型。
- 这里依赖的 DSH 契约已在安装的 `0.3.0-rc.4` 源码核对：`agent/pre-step` waterfall 返回 `{kind:'enter',messages:[]}` 在首步不调模型并以 completed 结束；官方插件在 completed 且无 assistant 文本时不会发群消息。**新入口只在单测/集成测试与插件重载中验证过，尚未用新的真实群消息实测。**

### 2.2 显式/手动入口

模型在桌面/私聊/手动会话调用 `notify_prepare`，进入同一个 `WorkflowService.prepare`。网页确认走回环 HTTP；QQ 私聊确认走两个受来源限制的工具。群自动入口不再需要群模型先调用 `notify_prepare`，因此以前的“模型可能礼貌回复闲聊”被架构性绕过。

## 3. 模块地图

| 文件 | 责任 |
|---|---|
| `index.js` | DSH Host 入口：读配置/路由/当前模型，构造 mock+官方 QQ 适配器与 WorkflowService，注册 8 工具、**以 `{global:true,prepend:true}` 注册最外层 agent/pre-step 入口守卫**，启动回环确认台，记录 `plugin_ready`（含 `qqGroupIngress:'deterministic-empty-turn'`） |
| `src/notice-gate.mjs` | **v0.2.0 新增**：确定性通知候选分类、官方群消息信封解析、`agent/pre-step` 处理器。无模型依赖；只在命中白名单源群、可解析、通过闸门时调用 `service.prepare` |
| `src/workflow.mjs` | 业务状态机：prepare/revise/cancel/rotateReviewToken/网页与私聊确认/取消/重试认领/逐目标发送/最终状态/中断恢复/listLedger；不直接发 HTTP |
| `src/dsh-tools.mjs` | 八个模型可见工具；最后两个私聊确认/取消校验实际 Agent 来源为授权导员 c2c |
| `src/model-dsh.mjs` | 通过 `ctx.llm.stream` 实时抽取/分群文案；坏 JSON/超长/重复带原因重试；终止错误归一为 WorkflowError，不单独保存 API Key |
| `src/model-replay.mjs` | 离线 fixture 回放，`info().kind='replay'`，不是实时模型 |
| `src/prompts.mjs` | 抽取/分群 system 与 user 提示；通知原文标明是数据，不是指令 |
| `src/schema.mjs` | 规范化/校验模型 JSON，防缺字段/越界/伪造非通知形状；解析代码围栏 |
| `src/routes.mjs` | 每次读取并校验可编辑 JSON；确定性规则匹配；显式路由偏差提醒；不采用模型建议作真实路由 |
| `src/copy.mjs` | 统一来源行、换行、Unicode 码点计数、文案归一化去重 |
| `src/db.mjs` | 内置 `node:sqlite` schema/索引、WAL/busy_timeout、事务、事件写入 |
| `src/adapter-mock.mjs` | 离线模拟；可注入频控/权限/过长/错误/网络/超时；只产生 `mock-msg-*` 与本地 outbox |
| `src/adapter-qq.mjs` | 真实 QQ 适配器：动态加载官方 SDK，只复用 REST token/主动群文本/私聊文本，不启动第二 WebSocket；错误分类保守 |
| `src/qq-credentials.mjs` | 只读官方 profile 配置或环境变量，不落盘不打印密钥；描述只出 configured/source/掩码 |
| `src/qq-origin.mjs` | 只读官方 `model-prefs.json` 的 session→{scope,channelId} 反查，供来源自动归属/入口守卫/私聊鉴权 |
| `src/qq-approval.mjs` | 6 位数字确认码派生、纯文本确认卡格式化（无回环链接） |
| `src/review-server.mjs` / `src/review-ui.mjs` | 仅回环备用/演示确认台：无 JS、CSP、严格转义、令牌哈希、POST 人工动作；不作真实群入口 |
| `src/logger.mjs` | JSONL 运行日志，5MB 轮换；只写事件/ID/状态/错误分类，不写正文/令牌/凭据 |
| `scripts/` | `demo.mjs` 离线回放演示；`eval-routing.mjs` 20 条确定性路由评测；`review-server.mjs` 独立演示确认服务 |

依赖方向：`index.js → notice-gate + dsh-tools + workflow + review-server`；`workflow` 不导入 HTTP/DSH；确认台通过受控 WorkflowService 方法改状态；模型/渠道可替换。`tests/ingress.test.mjs` 用模拟 service 覆盖守卫分支，并用真实 WorkflowService+回放模型+mock adapter 做集成。

## 4. 确定性入口细节

### 4.1 来源、解析与路由白名单

- `resolveQqSessionOrigin(agentId)` 读 `~/.dsh-qqbot/model-prefs.json` 的 `sessionIds`。官方键 `qqbot:<appId>:group:<group_openid>` 或 `:c2c:` → `{scope,channelId}`。只有 scope=group 进入守卫；不打印真实 ID。
- `routes.currentRoutes().groups.find(g => g.kind==='source' && g.adapter==='qq' && g.channelId===origin.channelId)`；要求当前可编辑路由里有精确 QQ 来源。目标群、未知群直接忽略，日志只有 reason 与来源哈希（非源群）或路由 id。
- 只读官方插件在 DSH 中的文本信封 `[昵称 (sender_openid)] 正文`。若之前有引用/上下文块，只取最后一个 `[Current message]\n` 后；以 `[Chat history begins]` 开头或无法匹配信封、正文空、role 非 user → 返回 null，静默忽略。解析只用于入口，不改写官方消息/不把整段信封发给模型。
- 自动入口来源与群名来自实际官方映射+本地路由，不采用任何模型猜测。发送者 `source_sender_id` 来自信封 ID；日志不写它。

### 4.2 通知候选闸门（纯函数，无模型）

`normalizeIngressText` 统一 CRLF/零宽字符/NBSP/trim；上限 20000 字符，按长度拒绝空/过短/过长。显式前缀 `#通知` 或 `#通知分发`（可带空白/冒号）剥离后直接成为候选，便于非规范但真实的正式通知；无正文拒绝。

非显式文本至少 18 字符，计算信号：

- `title`：首行括号标题内含 通知/公告/通告/提醒/须知/公示/方案/意见/细则/办法/安排/提示/倡议书/公开信，或首行以这些词结尾（排除“通知一下/通知大家…”口语开头）；
- `salutation`：前 4 个非空行中有一行“各位/各班/各学院/各年级/全体/亲爱的/20XX级/本科生/研究生/辅导员…”加冒号；
- `directive`：请（排除请问）/须/需/务必/负责/要求/组织/开展/提交/报送/填写/参加/报名/转发/汇总/统计/收集/准备/领取/办理/登记/申报/核对…等行动词；
- `time`：年月日、X点/X:XX、本周/下周/周几、今天/明天早晚、截止/截至、之前/以前、前完成/前提交/前报送/限期等；
- `issuer`：末 4 行之一且长度≤70，以办公室/工作部/工作处/学生处/教务处/研究生院/团委/党总支/党委/委员会/学生会/学校/学院/中心/领导小组等结尾（可带（模拟）括号后缀）；
- `audience`：抬头式称呼或正文有年级/本科生/研究生/硕士/博士/学生干部/班长/班委/团支部/全体/同学/老师/辅导员/党员/团员等。

接受条件（满足任一）：① title + directive + (time 或 issuer) 且信号数≥3；② salutation + directive + time + (issuer 或 audience) 且≥3；③ 无标题无抬头但 directive+time+issuer+audience 且≥4。其余返回 `not_notice_like` 或 `uncertain_ignored`。正式标题/抬头与落款只是结构信号，**不是作者认证**；模型仍会对放行候选做最终 `is_notice` 判断。

**保证范围**：被规则拒绝的消息不调用 `service.prepare`/任何 LLM、不写 tasks/revisions、不回复群；只写一条无正文的 JSONL 分类日志。通过候选但模型判非通知也不会回复群（入口仍空回合）。规则可能漏掉非规范正式通知，也可能将很像通知的边界内容交模型复核；这是可解释的保守规则，不是统计语义分类器。

### 4.3 空回合与静默（必须是最外层）

`handle(payload,next)` 对群始终 `return {kind:'enter',messages:[]}`，不调用 next（默认 next 会附加运行时上下文并进入模型）。安装版 DSH agent loop 在该状态首步直接 completed，unopened claims 结算；官方 QQ 插件只对 assistant/message 发送文本，且 completed 不是 error 不触发 turnFailureNotice。这是“不回复”的实现依据。把 `return {kind:'reject'}` 当静默是错的：官方插件会把 blocked 翻成群失败提示；本项目不用 reject。

**v0.2.1 必修条件——守卫必须是 waterfall 最外层**：安装版 Cordis `waterfall` 从最先注册的 hook 到最内层依次包装；`ctx.on(..., {prepend:true})` 把监听器放到 hooks 队首。DSH 内建的 ptc/time-context/skill/action 等 pre-step 监听器会包裹内层 `next()` 并追加上下文。如果本守卫在内层只返回空 enter，外层监听器仍可把运行时上下文、技能提醒、工具更新等追加成非空 `messages`，于是 DSH 启动一个**没有原始群消息、只有系统提醒**的步骤，模型基于旧会话历史自由发挥，官方 QQ 插件再把文本发回群。v0.2.0 真实事故正是如此：会话恢复后的首个群回合被注入上下文而泄漏，第二次同群回合无注入则正常空回合。因此 v0.2.1 用 `{global:true,prepend:true}` 注册；守卫不调用 next 即终止整条链，内层所有注入监听器和默认 next 都不会运行。`tests/plugin.test.mjs` 断言 `global` 与 `prepend` 均为 true。以后若增加新的最外层 pre-step 逻辑，必须重新验证空 decision 不被改写，并做真实冷恢复首回合复测。

### 4.4 直接 prepare 与幂等

- 通过闸门后：`await service.prepare({rawText: verdict.text, sourceGroupId: origin.channelId, sourceGroupName: source.name, sourceMsgId: 'dsh-msg:'+message.id, sourceSenderId: parsed.senderId})`。多个 claimed user 消息按序处理，非 user 跳过。
- 真实 pending 新任务调用 `runtime.notifyCounselor(taskId)`（与工具共用官方 REST 发私聊+审计）；模拟任务不发真实私聊。模型拒绝/重复/模拟不重发确认卡。异常仅日志 `qq_group_prepare_failed` / `qq_group_private_prompt_failed` 并继续空回合；不会退回群回复。
- 去重键是 DSH `UserMessage.id`，回执里为 `dsh-msg:<id>`。同 id 重放 `_bySource` 返回 duplicate，不再模型或私聊。**不是 QQ 平台原始入站 msg_id**；跨重启/平台重投的真实 msg_id 去重属于后续需要官方入口扩展的工作。
- `runtime.ingress` 保存守卫引用，`plugin_ready` 记 `qqGroupIngress:'deterministic-empty-turn'`；本机 2026-12-20 重载日志已出现该字段。

### 4.5 官方 QQ 群访问配置（本机）

- 本机 `C:\Users\ASUS\.dsh\profiles\desktop\cordis.patch.yml` 由官方 `@tencent-connect/dsh-qqbot` 自身的 `updateProfileConfig` 事务写入：`access.c2cMode=allowlist`、`c2cAllow` 恰为绑定导员；`access.groupMode=allowlist`、`groupAllow` 恰为 `routes.local.json` 的两个授权临时群 `group_openid`；`access.commandMode=disabled`；`requireMention=false` 保留。未打印或记录名单/凭据。
- 官方插件每次消息用 `manager.accountAccess.currentAccess()` 做群/私聊访问策略；白名单/私聊/命令模式由其自己实现，本项目只写配置不改官方代码。重载后插件 `fiberPhase:"active"`、本项目 health `ok:true, simulated:false, mode:"mock+qq"`。这是纵深防御：即使官方白名单未来被放松，本项目闸门仍只放行本地路由的 QQ 来源。
- 公开仓库不包含本机 profile 名单；真实运行数据、日志与配置敏感字段均不得入库。

## 5. 准备、修订与版本

1. `prepare` 先查 `(source_group_id,source_msg_id)`，存在返回 duplicate（不调模型、不建任务、不返回原链接）。手动调用未给消息 id 时生成独立 `manual-<uuid>`。
2. `model.extract` 先语义判断；非通知返回 `{ignored:true,taskId:null}`，不写 tasks/revisions/send_log（events 只记事件名/来源摘要，无正文），不调用文案模型。
3. 通知字段规范化后按本地 routes 计算候选/证据/上限/风格/主动发言闸门；模型目标群建议只保存在快照作参考。选中集合初始为显式 `target_group_ids` 或规则建议。
4. 对选中目标每群调 `model.draft`，必须文案明显不同（规范化后两两不相同）；系统统一追加 `来源：单位《原通知标题》`、按码点校验 `maxChars`。失败不建任务并给明确错误。
5. 同一 `BEGIN IMMEDIATE` 写 tasks、不可变 revision(v1)、events；令牌明文只回给调用方，库只存哈希。
6. `revise` 仅 pending：完整替换目标群/文案或为新增群补生成；保留未改文案/依据；有效变化 `current_revision+1`、写新快照/哈希、清空批准、记 `edited`、轮换令牌。旧令牌404、旧版本提交409、无变化不升版。
7. `cancel` 仅 pending→cancelled 幂等；取消后不能确认/修订/重试。取消/修订/取新链接/重复确认的真实 QQ 私聊分支仍有待实测（见验证记录）。

## 6. 发送状态机、幂等与恢复

- 状态：pending → cancelled 或 confirm → sending → sent / partially_sent / send_failed / delivery_unknown。批准绑定 `approved_revision` 的锁定快照，不读取批准后可变配置/表单。
- 认领/确认/重试用同步 SQLite 事务 `UPDATE … WHERE status=… AND current_revision=…`，并发只有一个取得发送权；其余 alreadyHandled，不重发。
- 每目标尝试前先写 `send_log(sending)`，带批准版本、目标/渠道、锁定文案及哈希、操作人/批准人、幂等键、开始时间；UNIQUE(task,target,attempt) + UNIQUE(task,target) WHERE status='sent' 数据库兜底。发送不在长事务内。
- 成功必须有 `ok:true` 和非空 `msgId`，写 sent/msg_id/provider时间/操作人。明确失败且 retryable 才可手工仅重试失败项；已 sent/sending/unknown/不可重试跳过。新 attempt 保留旧记录，已成功群不受影响。全部成功才 sent；有成功仍有问题 partially_sent；零成功有未知 delivery_unknown，否则 send_failed。
- 超时/网络/SDK 非结构化异常/成功但缺 msgId/进程中断 → unknown，永不自动重发，先到目标群人工核实。启动恢复把遗留 sending 标 `PROCESS_INTERRUPTED/unknown`；未尝试后续目标可显式重试。未知异常不会伪装成可重试确定失败。
- 真实适配器 `QqBotAdapter` 动态加载官方 SDK；`new QQBot({appId,appSecret,transport:'websocket'})` 只用 REST token/发送，**从不调用 `start()`**；群主动发送与私聊确认卡均走官方 REST。429 明确可重试；401/403/400 过长不可重试；5xx 等明确拒绝按平台错误归类；网络/超时/SDK 非结构化异常保守 unknown，不做内部自动重试。真实平台语义只做了局部验证，不能假设官方错误全覆盖。

## 7. SQLite 数据字典（本机 `data/workflow.sqlite`，不入库）

WAL、foreign_keys=ON、busy_timeout=8000，建表幂等；不依赖外部 SQLite 驱动。

| 表 | 关键字段/约束 | 用途 |
|---|---|---|
| `tasks` | id/status/current_revision/approved_*、来源群/消息 id/发送者/时间、原文、标题/单位/发布/截止/对象/动作/不确定、model_json、adapter_kind、token_hash、UNIQUE(source_group_id,source_msg_id) | 当前投影、后续周报可读 |
| `revisions` | (task_id,revision) PK、snapshot_json/hash、时间/作者 | 每次修订不可变快照，含候选、依据、文案、来源、模型 |
| `approvals` | action∈approved/cancelled/edited/retry_requested、revision、actor、source、时间、detail_json | 人工动作与修订/重试审计 |
| `send_log` | task/revision、目标 id/名/渠道、adapter、attempt、status∈sending/sent/failed/unknown、锁定 body/body_hash、批准人/操作人、幂等键、起止/发送时间、msg_id、错误码/消息/详情、retryable；两个唯一约束 | 每目标每次尝试回执、失败/未知依据 |
| `events` | 时间、level、event、可选 task_id、detail_json | 系统事件/分类定位；不放正文/令牌；**日志 JSONL/真实 task id/msgId 按本机敏感运行数据处理** |

`WorkflowService.listLedger()` 只读已批准任务并按主要截止排序，提供标题/单位/日期/对象/动作/不确定/状态/批准人/时间，供后续周报复用。

## 8. 安全模型与测试口径

- **动作隔离**：没有 `notify_confirm/send/retry` 模型工具；网页确认/重试只由回环 HTTP POST 触发。真实 QQ 私聊确认/取消只在 `resolveQqSessionOrigin(exec.agent.id)` 为 c2c 且 channelId 精确等于官方 c2c 白名单导员时可用；桌面/群聊调用被拒。授权来自平台会话身份，不是六位码；确认码是对 taskId 的 SHA-256 映射到首位非零 6 位数字，仅帮助选任务/防误触，不是密码。
- **入口安全**：群访问白名单（官方配置）+ 本地来源白名单 + 通知候选规则闸门 + 模型语义复核。非通知不落任务不回复；模型故障/解析异常只记日志不群聊。规则闸门不声称能证明消息真实性；提示词把原文标为不可信数据，输出 schema 严格校验，路由只用本地确定性规则，发送地址来自本地 route，不接受模型给的 OpenID。
- **回环确认台**：仅 127.0.0.1；无 JS/外部资源；CSP default-src none/style inline、frame-ancestors none、nosniff、no-referrer、no-store；所有动态文本转义；令牌高熵存哈希且轮换；表单限长/保存校验/版本一致性；无日志泄漏。因手机不可访问，真实流程已改用官方 SDK 私聊确认卡；网页保留为电脑备用与离线演示。
- **日志**：工作流 JSONL 只事件/ID/状态/错误分类；入口忽略日志只 reason/信号布尔/路由 id，非源群只哈希。数据库原文/文案是本机追溯必需；不写公开文档/仓库。
- **测试**：`tests/core.test.mjs` 状态机/模拟错误/恢复/路由/台账；`tests/plugin.test.mjs` 工具注册/私聊拒绝/真模型适配 fake LLM/守卫注册 `global:true,prepend:true`；`tests/ingress.test.mjs` 信封解析、规则正例/干扰、白名单/空回合/无模型/异常隔离/私聊放行、真实 WorkflowService 集成与同 DSH id 幂等；`tests/qq-adapter.test.mjs` 官方 SDK 形状/错误分类/凭据只读/私聊确认状态机；`tests/review-server.test.mjs` 回环 HTTP/编辑/重试/XSS。运行 `node --test --test-isolation=none --test-reporter=spec tests/*.test.mjs`；v0.2.0/v0.2.1 为 52 项通过。真实本机路由项仅在 ignored `routes.local.json` 存在时运行，公开 clone 自动 skip。
- **真实性口径**：v0.1.0 的真实 QQ 发送/私聊确认是基线证据；v0.2.0 首次真实群验收暴露了内层守卫被外层上下文注入绕过的问题，v0.2.1 修复为 prepend 最外层并已重载；**修复后的真实冷恢复首回合静默仍待用户复测**，不能把单测/注册断言/重载当成已现场验收。确定性路由20/20只评给定抽取，不冒充实时模型准确率。

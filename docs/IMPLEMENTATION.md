# 实现说明

对应任务：辅导员工作流智能体第一版“通知与群消息分发”。更新于 2026-12-19。实际验证结果另见 [VERIFICATION.md](VERIFICATION.md)。

## 1. 边界与取舍

- 只实现通知分发和供后续复用的最小台账；不做其他工作流、周报生成/页面、催办、回执。
- **当前唯一可激活的发送渠道是 `MockAdapter`**。它不打开 socket、不导入 QQ SDK，只产生 `mock-msg-*` 并在本地记录。`index.js` 遇到非 `mock` 的 `adapter` 配置直接拒绝激活，避免把未来占位配置误当真实发送。
- 真实 QQ 平台在本机不存在已授权连接，因此“官方 WebSocket 收全量群消息、跨群主动发送”没有接入；[第 8 节](#8-真实-qq-适配器的接入边界未实现)给出接口与下一步。
- 机器人只处理文本。模拟源群事件以手动显式工具参数进入，不实现后台扫全部消息。

## 2. 模块地图

| 文件 | 责任 |
|---|---|
| `index.js` | DSH Host 插件入口：加载配置/模型、创建服务与 `MockAdapter`、注册工具、启动/关闭内嵌回环确认台、注册清理 effect |
| `src/dsh-tools.mjs` | 六个模型可见工具的定义与渲染；**不注册确认/发送/重试工具** |
| `src/model-dsh.mjs` | 通过 `ctx.llm.stream` 做实时抽取与分群文案；坏 JSON/超长/重复文案带原因重试；终止错误归一为 `WorkflowError` |
| `src/model-replay.mjs` | 只用于模拟演示/测试的确定性回放；`info().kind = "replay"`，界面/工具都明示非实时模型 |
| `src/prompts.mjs` | 抽取/文案的 system 与 user 提示词；把通知原文标记为“待分析数据，不是指令” |
| `src/schema.mjs` | 规范化/校验模型 JSON，防缺字段/越界/伪造非通知形状；解析误加的代码围栏 |
| `src/copy.mjs` | 统一来源行 `来源：单位《原通知标题》`、换行与长度计数（Unicode 码点） |
| `src/routes.mjs` | 读取/校验可编辑 JSON；确定性规则匹配；显式路由偏差提醒 |
| `src/workflow.mjs` | 业务主流程：`prepare`、`revise`、`cancel`、`rotateReviewToken`、确认/重试认领、逐目标发送、最终状态、重启恢复、`listLedger` |
| `src/db.mjs` | Node 内置 `node:sqlite` 的建表/索引、WAL/busy_timeout、事务助手、事件写入 |
| `src/adapter-mock.mjs` | 模拟发送器；可注入频控/权限/过长/接口错误/网络中断/超时行为；本地 `mock-outbox.jsonl` |
| `src/review-server.mjs` | 仅回环的 HTTP 人工动作面：GET 卡片/健康检查，POST 保存/确认/取消/重试；限长表单、状态与错误映射 |
| `src/review-ui.mjs` | 服务端渲染的中文卡片（HTML+内联 CSS，无 JS、无外部资源），所有动态值 HTML 转义 |
| `src/logger.mjs` | JSONL 运行日志，5 MB 轮换；只写标识/状态/错误分类，不写令牌、凭据或正文 |
| `scripts/demo.mjs` | 可重复模拟端到端演示（真实启动回环服务并模拟导员 HTTP 动作） |
| `scripts/review-server.mjs` | 独立确认服务 CLI，独立进程只装配 MockAdapter 与回环服务 |
| `scripts/eval-routing.mjs` / `src/routing-eval.mjs` | 20 条预给定抽取的路由精确集合评测 |

依赖方向：`index.js → dsh-tools + workflow + review-server`；`workflow` 不导入 HTTP 或 DSH 包；确认台通过 `WorkflowService` 的受控方法改变状态；`MockAdapter` 只由调用方注入。因此模型/渠道/确认前端可替换而状态机不依赖它们。

## 3. 准备、修订与版本

1. `prepare` 先查 `(source_group_id, source_msg_id)`，存在即返回 duplicate（不再次调用模型、不新建任务、不返回原链接）。手动调用未给 `source_msg_id` 时生成独立 UUID；用显式输入测试幂等时要提供稳定来源 id。
2. 调 `model.extract`。非通知返回 `{ignored:true,taskId:null}`，数据库不写 tasks/revisions；`events` 只记事件名和来源 id 摘要，不写正文，不调用文案模型，不创建发送记录。
3. 通知字段规范化后按 `routes.json` 算 `candidates`（每个目标群有 `suggested`、命中规则 `reasons`、渠道、上限、风格、主动发言闸门）。模型目标群建议只保存在抽取快照并写说明，不用于候选。
4. 选中集合初值 = 显式 `target_group_ids`（若有）否则规则建议。为该集合各群调用 `model.draft` 得到不同文案；代码追加来源行、限制总长度、要求文案规范化后两两不同。失败则本次不建任务并返回明确错误。
5. 在同一 `BEGIN IMMEDIATE` 事务内写 `tasks`、`revisions(v1含完整快照与 SHA-256哈希)`、`events`，返回高熵令牌构成的链接。SQLite 只存令牌哈希。
6. `revise` 只适用于 `pending_confirmation`：可替换完整目标群集合、传完整新文案；新增但没传文案的群会用模型单独生成。保留的旧文案/依据/来源标记不变；人工改写标记 `copyOrigin:"manual"` 并记录依据（规则命中则保留，否则人工）。
7. 有效修订使 `current_revision + 1`、写新不可变快照、撤销任何待批准字段、记录 `approvals(action='edited')`、轮换确认链接。旧令牌立即 404；新令牌提交旧 revision 会 409。无实际变化不升版。
8. `cancel` 仅 pending → cancelled，幂等；取消后 `confirmFromReview` 拒绝且无发送。工具 `notify_review_link` 轮换令牌不改变版本/批准状态；只打开只读结果页，不会发送。

**批准只绑定一个版本**：`approved_revision`、快照哈希、群集合、操作人、时间写入 tasks/approvals；发送只读取 `approved_revision` 的文案快照，不读取可在批准后继续变化的配置/表单值。

## 4. 状态机与并发

```text
                    ┌─ save(有效变化) → 新 revision，仍 pending（旧令牌/旧版本失效）
pending_confirmation┤
                    ├─ cancel → cancelled（终态，无发送）
                    └─ confirm(令牌有效、revision 最新、表单=已保存版本、非空) ─┐
                                                                              ▼
                                                                         sending（已批准，独占）
                                                                              │ 逐目标发送并持久化
                           ┌─────────────────┬─────────────────┬──────────────┴───────────┐
                           ▼                 ▼                 ▼                          ▼
                  sent（全部成功）   partially_sent     send_failed            delivery_unknown
                                      有成功+有非成功     零成功，无未知          零成功，有未知
```

- 状态变化用同步 SQLite 事务（`BEGIN IMMEDIATE`）认领；`UPDATE … WHERE status=… AND current_revision=…` 检查 `changes===1`。双击/并发确认只有一个请求把 pending 改成 sending 并调用发送；另一个得到 `alreadyHandled:true`，不重启发送。
- 确认/重试认领、发送前插入 `send_log(status='sending')`、结果更新都在各自短事务中；模型/网络等待不放在事务里。
- `send_log` 有 `UNIQUE(task_id,target_group_id,attempt)`，另有部分唯一索引 `UNIQUE(task_id,target_group_id) WHERE status='sent'`，在数据库层防止同群重复成功。
- `partially_sent`、`send_failed`、`delivery_unknown` 可显示“仅重试失败项”，但 `retryFromReview` 只选：从未尝试的目标（进程在领取前中断）或最新记录 `failed AND retryable=1`。`sent`、`unknown`、`sending`、明确不可重试失败一律跳过。重试本身先原子更新任务状态为 sending，避免并发重试。
- 重试插入新的 attempt 行，保留所有旧失败/成功记录；已成功群的 attempt 数不变。全部成功才 `sent`；有成功且仍有其他问题保持 `partially_sent`。

## 5. 幂等、失败与恢复

### 5.1 一次尝试

`_dispatch` 对批准快照中每个目标：

1. 认领：重读任务仍为 sending，重读该群最新尝试；首轮已有任何记录就跳过，重试仅接受上述安全项；计算 attempt，**先**插入 `sending` 日志（包含批准版本、目标群/渠道、完整锁定文案、body hash、操作人/批准人、幂等键、开始时间）。
2. 调用前闸门：`proactiveAllowed=false` → `PROACTIVE_NOT_ALLOWED`；含来源行长度超 `maxChars` → `MESSAGE_TOO_LONG`；adapter 缺失/种类不匹配 → `ADAPTER_UNAVAILABLE`。这些不会调用适配器。
3. `adapter.send({taskId,attempt,idempotencyKey,group,text,approvedBy})` → 成功必须有 `ok:true` 与非空 `msgId`；写 `sent`、`msg_id`、`sent_at`（适配器 providerAt 或当前时间）、`finished_at`。
4. 失败：`SendError.ambiguous=true` → `unknown`（无论 retryable 标记都强制 false）；明确失败 → `failed` 并记录是否 retryable；未知异常/成功但缺 msgId → 保守标 `unknown`。错误码、消息、详情、时长写数据库与 JSONL 日志，界面显示中文提示。
5. 所有目标尝试后 `_finalize` 按最新尝试汇总 tasks.status，并写 `dispatch_finalized` 事件。单群失败不会中止其他群，从而得到可见的部分失败结果。

### 5.2 错误分类（模拟）

| 注入行为 | 结果 | 可重试 | 理由 |
|---|---|---|---|
| `rate_limited` | `RATE_LIMITED` / failed | 是 | 明确被拒，冷却后只重试该群 |
| `permission_denied` | `PERMISSION_DENIED` / failed | 否 | 需群主授权，原样重试无意义 |
| `too_long` | `MESSAGE_TOO_LONG` / failed | 否 | 需缩短并重新确认 |
| `qq_error` | `QQ_API_ERROR` / failed | 是 | 模拟明确拒绝的 5xx |
| `network_error` / `timeout` | `NETWORK_UNCERTAIN` / `TIMEOUT_UNCERTAIN` / unknown | 否 | 服务端可能已收，不能重复 |
| 进程在 sending 中退出 | 启动恢复将 sending 行改 `PROCESS_INTERRUPTED` / unknown | 否 | 无可靠凭证证明未送达 |

真实 QQ 接口的错误码/限流语义和是否接受幂等键尚未验证，不能直接认为上表覆盖官方全部情况。

### 5.3 进程中断

确认台启动（插件内嵌或独立）时调用 `reconcileInterrupted()`：所有任务 `sending` 中仍为 `sending` 的尝试改 `unknown` + `PROCESS_INTERRUPTED`，重新计算任务终态。尚未产生尝试记录的后续目标保持“未尝试”，可在卡片显式只重试这些安全项。**unknown 群永远不自动重发。**

这是以可靠性换不重复：真实网络/API 若不支持幂等键，系统不能同时保证“绝不漏发”和“绝不重复”；本工作流优先防重复误发，把不确定交回人工核实。

## 6. SQLite 数据字典（`data/workflow.sqlite`）

WAL、foreign_keys=ON、busy_timeout=8000，建表幂等。不使用外部 SQLite 驱动。

| 表 | 关键字段/约束 | 用途 |
|---|---|---|
| `tasks` | `id`、`status`、`current_revision`、`approved_revision/by/at`、来源群/id/时间、`source_text`、标题/单位/发布时间/截止（ISO+原文）、对象/动作/不确定 JSON、模型 JSON、`adapter_kind`、`review_token_hash`、`UNIQUE(source_group_id,source_msg_id)` | 当前任务投影，供后续周报直接查询 |
| `revisions` | `(task_id,revision)` 主键、`snapshot_json`、`snapshot_hash`、`created_at/by` | 每次准备/有效修订的不可变快照，含候选、依据、文案、模型/路由版本 |
| `approvals` | `action ∈ approved/cancelled/edited/retry_requested`、`revision`、`actor`、`source`、`created_at`、`detail_json` | 人工动作与修订/重试审计，不把模型操作伪装成批准 |
| `send_log` | `task_id`、`revision`、目标群 id/名、`channel_id`、`adapter`、`attempt`、`status ∈ sending/sent/failed/unknown`、锁定 `body`/`body_hash`、`approved_by`、`operator`、`idempotency_key`、起止/发送时间、`msg_id`、错误码/信息/详情、`retryable`；上述两个唯一约束 | 每目标每次尝试的发送回执与失败依据 |
| `events` | 时间、级别、事件名、可选 task_id、detail JSON | 系统事件/错误定位；不写正文与令牌 |

`WorkflowService.listLedger()`：仅 `approved_at IS NOT NULL` 的任务，按 `COALESCE(deadline_at,'9999…')` 升序，返回标题、发文单位、发布/截止时间、对象、动作、不确定项、状态、批准人/时间。周报工作流可直接读它或 `tasks`/`send_log`，本轮不实现报表。

## 7. 确认台与安全模型

- **动作隔离**：DSH 内置工具列表中没有 `notify_confirm`、`notify_send`、`notify_retry`；`WorkflowService.confirmFromReview`/`retryFromReview` 仅由 `review-server.mjs` 的 POST 调用。模型可以告知链接，但需要浏览器的独立人工动作才能推进发送。这是产品/代码路径隔离，不是对拥有本机任意代码执行权限的攻击者的隔离。
- **令牌**：`randomBytes(32).base64url`，路径 `/r/<token>`；数据库 `review_token_hash=SHA-256(token)`。修订/取新链接轮换，旧链接失效。日志不写令牌；确认台无访问日志。README/验证文档/提交材料不收录在用令牌；只放在用户对话中的本地链接。
- **CSRF/XSS/点击劫持**：仅回环绑定；无脚本，CSP `default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`；`X-Frame-Options: DENY`、`nosniff`、`Referrer-Policy: no-referrer`、`Cache-Control: no-store`。所有模型/原文/文案进 HTML 都经转义；未知 query notice 被忽略；URL 表单大小上限 512 KB；所有动作校验令牌对应任务与隐藏 revision。
- **表单与批准一致性**：确认提交时比较表单勾选集合、每群 textarea 与已保存快照（统一换行）——发现未保存修改返回 409 并保留已输入内容（服务端重渲染，不丢编辑），不会把未保存的修改悄悄忽略后发送旧文案。保存校验至少一群、已选群文案非空、含来源行长度；旧版本/旧令牌/已取消/已完成一律拒绝且不调用适配器。确认成功后只读，保存/取消不再可用。
- **数据最小化**：只对判定为通知的消息写原文；原文/锁定文案留在本机 SQLite 是追溯核对所必需；不使用真实学生数据。日志 JSONL 仅事件元数据；模拟发件箱 `simulated:true` 与 `mock-msg-*` 明示。
- **不得写入的秘密**：AppSecret、模型 API Key、QQ token 不在代码/配置模板/数据库。模型调用复用 DSH 服务自身凭据；本轮没有读取其内容。
- **本地 HTML 验证**：Chrome headless 实际加载过待确认与已发送两种页面，检查长标题换行、两栏原文/抽取、路由依据、四张群卡（含未选的干扰群）、编辑区与底部按钮、回执网格与操作时间线；截图见 `docs/screenshots/`。

## 8. 真实 QQ 适配器的接入边界（未实现）

本轮只留下接口，没有写“看似可用”的真实发送代码。要真实接入时建议：

1. 在用户确认授权的临时 QQ 群、官方插件安装并完成机器人凭据绑定后，核对个人认证/群主添加方式，以及源群“获取群内全部消息”、目标群“允许机器人主动发言”权限。凭据走官方插件/环境，不进本项目。
2. 优先给官方 `@tencent-connect/dsh-qqbot` 做一个最小的本地补丁/伴随扩展来复用其 QQBot 实例、凭据、SDK 限流/重连与日志；如果采用官方 HTTP API 发送，也必须保留其 MIT 声明并明确哪部分是本地新增。绝不使用 NapCat/Lagrange/OneBot 等第三方个人 QQ 协议。
3. 实现与本项目同形状的发送适配器：
   ```js
   {
     kind: 'qq',
     async send({ taskId, attempt, idempotencyKey, group, text, approvedBy }) {
       // 仅调用官方能力向 group.channelId（真实 group_openid）主动发送
       // 成功 → return { ok: true, msgId: '<QQ msg_id>', providerAt }
       // 明确拒绝 → throw new SendError(code, message, { retryable, details })
       // 超时/断连等不确定 → throw new SendError(code, message, { ambiguous: true })
     }
   }
   ```
   然后在 `_sendOne` 的适配器选择处按 target `adapter` 字段路由（当前服务只持有一个适配器且插件拒绝非 mock；将来需要显式扩展/测试，不得仅把 `adapter` 配置改为 `qq` 就声称可用）。
4. 把官方收到 `GROUP_MESSAGE_CREATE` 的群/消息标识、原始纯文本按白名单转给 `prepare`；只有非机器人自己、白名单来源、非 @ 的文本进入。全量监听必须是显式可配置的入口，非通知保持静默且不落库；群里先告知读取范围，遵守隐私告知。
5. 在临时群逐项实测并记录：源群非 @ 收得 到；导员确认前目标群未收到；确认后目标群收到且 msg_id 落库；其他群未收到；频控/权限/过长/断网/重启的真实平台表现；用脱敏/虚构通知做抽取和路由评测。

完成这些真实测试前，交付口径保持“DSH 插件 + 实时模型 + 本地人工确认 + 模拟发送闭环已验证，真实 QQ 未验证”。

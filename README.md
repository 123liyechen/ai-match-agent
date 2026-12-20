# 辅导员工作流 · 通知与群消息分发（第一版垂直切片）

这是“辅导员工作流智能体”的第一个可插拔工作流：把上级群通知变成**经导员确认、发到正确目标群、并有据可查的任务**。它不是一个独立群发脚本——工作流注册为 DSH Host 插件，复用当前 DSH 会话模型、SQLite 台账，并支持 QQ 私聊确认或本机网页确认，后续周报可以直接读取这里产生的任务。

> **v0.1.0 当前状态（2026-12-20）**：本机已完成真实 QQ 临时群验证——官方 `@tencent-connect/dsh-qqbot@0.5.6` 收到“上级群1”的非 @ 文本，工作流用实时模型抽取、路由并生成“下级群1（各班班长群）”文案，再通过官方 `@tencent-connect/qqbot-nodejs` 私聊发送确认卡；导员回复 6 位数字确认码后真实发送成功并记录 QQ `msg_id`。模拟适配器继续用于离线演示/自动测试。所有真实发送仍必须由导员本人确认，没有无人确认自动群发。

![导员待确认卡片](docs/screenshots/review-pending.png)

## 1. 现在交付了什么

| 能力 | 状态 | 证据 |
|---|---|---|
| DSH Host 插件 `@counselor/notification-workflow@0.1.0` | 已安装到当前 `desktop` profile，`application: applied`，八个 `notify_*` 工具（含仅限授权导员私聊使用的确认/取消工具） | [验证记录](docs/VERIFICATION.md) |
| 当前 DSH 模型实时识别 + 结构化抽取 + 分群不同文案 | **真实模型与真实 QQ 链路均已验证**：`deepseek-account/deepseek-flash` 经 `ctx.llm.stream` 生成真实 QQ 待确认任务，导员私聊回复 6 位数字码后真实发送成功 | 同上 |
| 本地可编辑路由 + 每群不同文案 + 确定性来源行 | 已实现；20 条模拟路由样例精确集合 **20/20**（只评确定性路由，不是实时模型准确率） | `node scripts/eval-routing.mjs` |
| 导员本地确认卡片：查看原文/抽取/依据/文案/不确定项；改目标群或文案后重新确认；取消 | 已实现并用本机 Chrome 实际渲染检查；两张截图在本目录 | [待确认](docs/screenshots/review-pending.png)、[已发送](docs/screenshots/review-sent.png) |
| 确认后才发送、记录 `msg_id`/时间/操作人/群、防重复、部分失败只重试失败项 | 同一状态机同时支持 `mock`、`qq`、混合路由；真实 QQ 文本发送成功至少 3 次。自动测试覆盖并发双击、部分失败、全未知、进程中断恢复 | 42 项自动化测试通过（本机有 `routes.local.json` 时 1 项本机路由测试执行） |
| 最小 SQLite 任务台账，供后续周报复用 | 已实现：`tasks`、`revisions`、`approvals`、`send_log`、`events`；`listLedger()` 只读接口 | [实现说明](docs/IMPLEMENTATION.md) |
| 真实 QQ 官方机器人收发 | **已接入并完成临时群真实验证**：群非 @ 接收、实时模型、私聊确认、真实目标群发送、真实 `msg_id`、数据库审计 | 真实发送记录 3 条均为 `sent` |
| 手机确认 | **已实现**：真实 QQ 任务自动私聊授权导员，回复 `确认发送 六位数字码` 或 `取消发送 六位数字码`；不依赖 `127.0.0.1` 本地页面 | 见第 8 节 |
| 完整台账/周报页面、周报生成、催办、附件/图片/语音识别 | 不在本轮范围 | 只留最小台账底座 |

复现一条完整模拟流程：`node scripts/demo.mjs`，它会实际走“闲聊忽略 → 通知抽取回放 → 路由 → 分群文案 → 导员改文案 → 重新确认 → 模拟发送 → SQLite 留痕”，末尾打印所有断言与计数。

## 2. 它是怎么工作的

```text
上级群 / 手动转发入口（本轮为显式工具触发，不是全量自动监听）
        │  原文 + 来源群/消息标识（可选）
        ▼
DSH 当前会话模型 / notify_prepare
        │  ctx.llm.stream（当前账号模型，不保存 API Key）
        ├─① 是否通知？不是 → 安静忽略，不落 tasks、不写正文日志
        └─② 抽取标题/发文单位/发布时间/截止/对象/动作/建议/不确定项
                        │
        本地 routes.json（可编辑、确定性、可解释）
        规则 → 候选目标群；模型建议只展示，不当作发送地址
                        │
        ctx.llm.stream 为每个目标群分别生成完整文案
        代码统一追加“来源：单位《原通知标题》”，校验长度、去重
                        │
        SQLite：tasks + revisions(v1，快照+哈希) + events
        返回本机 http://127.0.0.1:43110/r/<高熵令牌>
                        │
        ★ 导员本人打开本地确认卡片（唯一人工批准面）
          ├─ 改目标群/文案 → 保存为新修订 v2，旧链接与旧版本失效，仍未发送
          ├─ 取消 → cancelled，不发送
          └─ 确认当前已保存版本 → 认定批准修订与内容哈希
                        │
        Dispatcher：逐目标先持久化 sending，再调用 adapter.send
          ├─ 成功 → sent + msg_id + sent_at + operator
          ├─ 明确失败 → failed（有些可只重试失败项）
          └─ 网络/超时/中断 → unknown，先人工核实，绝不自动重发
                        │
        send_log / tasks 最终状态 / approvals 审计
                        │
        后续周报复用 listLedger() / tasks（本轮不实现周报）
```

**关键安全设计**：共有八个工具。网页确认/重试仍只由确认台 HTTP POST 触发；新增的 `notify_private_confirm` / `notify_private_cancel` 仅在 DSH 校验当前 Agent 来自官方插件映射的**授权导员 c2c 私聊 OpenID** 时生效，在群聊、桌面或子代理调用会被拒绝。真实 QQ 任务的拟发送文案不再发到来源群，只私聊导员核对。详见 [实现说明](docs/IMPLEMENTATION.md) 与第 8 节。

## 3. 运行说明

### 3.1 环境与安装状态

- Windows，本机运行；已验证 DSH `0.3.0-rc.4`（Desktop profile `desktop`），Node `v26.8.2`。
- 代码要求 Node `>=24`（使用内置 `node:sqlite`）；无需 `npm install`，没有第三方 npm 依赖、没有安装脚本。
- **当前已完成安装**：插件 `@counselor/notification-workflow` 以本地链接方式加入 `desktop` profile，宿主返回 `application: applied`。插件默认数据目录 `D:\dsh\counselor-workflow\data`，内嵌确认台默认 `http://127.0.0.1:43110`。
- 如果以后换 profile 或移除后重装：通过 DSH 的插件管理添加本地目录 `D:\dsh\counselor-workflow`，或在已有 `plugin_manager` 工具的环境执行 `install_bundle(target="D:\\dsh\\counselor-workflow")`。不要在 ASAR/安装目录里改文件。

### 3.2 在 DSH 对话里实际使用

插件已激活时，可以直接对智能体说：

```text
请把下面这条上级群通知交给通知分发工作流，先给我确认卡片，不要发送。
（在这里粘贴模拟通知原文；本轮只用虚构数据）
```

智能体会调用 `notify_prepare`，返回待确认任务和 `http://127.0.0.1:43110/r/...` 链接。你在浏览器打开链接，核对后由你本人点击确认。典型多轮对话：

- “这个通知的截止时间是什么？另外 12 月 24 日是什么时间节点？” → `notify_status(task_id)` 返回抽取字段与不确定信息。
- “为什么也发给班长群？” → `notify_status(task_id)` 返回每个群命中的规则 id、匹配词、解释。
- “研究生群太长了，压到 200 字以内；2024 级群不要发。” → 智能体调用 `notify_revise`，返回新的修订链接；旧卡片失效，必须重新确认。
- “先取消这个分发。” → `notify_cancel`；不会发送。
- “原始确认链接丢了。” → `notify_review_link` 轮换令牌生成新链接。
- “把目标群从 2025 级本科生群改为 2025 级研究生群，并给本科生群写一段更短的文案。” → `notify_revise` 可传新的完整 `target_group_ids` / `copies`；新增群没有文案时用模型补。

**入口边界**：本轮是显式工具触发；QQ 群消息自动监听/全量事件没有接入。手动转发给智能体时若上下文带有真实 `group_openid` 与 `msg_id`，可传给 `notify_prepare` 的 `source_group_id` / `source_msg_id` 用于防重；不知道就不要猜，工具会为手动入口生成独立消息 id。同一来源群 + 同一源消息 id 重复触发返回原任务，不重复抽取。

`data/` 下的 SQLite、日志、模拟发件箱及真实测试产生的群 OpenID/msg_id 只保留在本机并被 `.gitignore` 排除，不提交到公开仓库。离线演示使用明确的回放模型与 mock 适配器。

### 3.3 离线、可重复演示（推荐验收先跑这一条）

在 PowerShell：

```powershell
Set-Location D:\dsh\counselor-workflow
node scripts/demo.mjs
```

输出会说明每一步、每个群字数、命中的规则、修改前后版本、三个模拟 `msg_id`、SQLite 计数（tasks=1、revisions=2、approvals=2、send_log=3、sent=3）以及干扰群未收到。演示只写 `data/demo/`，每次运行重置该目录；**模型是明确标注的离线 fixture 回放，发送是 mock，不是实时模型，也不连接 QQ**。其余失败路径由自动化测试重复验证。

### 3.4 单独启动本地确认服务（可选）

通常不需要：插件激活时会自己启动同一个服务（如端口 43110 被占用，只记录日志警告，工具有时仍可配合该地址上已有的兼容服务使用）。

```powershell
Set-Location D:\dsh\counselor-workflow
# 仅在插件的内嵌确认台未运行时，或用独立数据目录演示时：
node scripts/review-server.mjs --port 43110 --data-dir data/demo
```

该独立进程使用 `MockAdapter` 读取同一格式的 SQLite 文件，适合演示/排障；它没有注入故障的能力（自动化测试自己传入带 `behaviors` 的适配器）。确认服务只允许回环地址，`/` 首页不列任务，必须持有智能体给出的链接。

### 3.5 测试与路由评测

```powershell
Set-Location D:\dsh\counselor-workflow
node --test --test-isolation=none --test-reporter=spec tests/*.test.mjs
node scripts/eval-routing.mjs
```

本机 PowerShell 执行策略可能阻止 `npm.ps1`，因此上面直接用 `node`；`package.json` 仍提供等价的 `test`、`demo`、`eval:routing`、`review` 脚本。`--test-isolation=none` 让 Node 测试在单进程内跑，兼容当前受限环境。测试临时目录位于 `data/` 下，成功用例结束会清理。

## 4. 配置模板

### 4.1 群与路由：`config/routes.json`

这是唯一需要日常编辑的路由文件；每次 `notify_prepare`/`notify_routes` 重新读取，改完下一次生效，无需重装。已生成卡片使用当时快照，不被后续改配置影响。

```json
{
  "version": 1,
  "operatorDefault": "导员",
  "groups": [
    {
      "id": "g-2025-grad",
      "name": "2025级研究生群（模拟）",
      "kind": "target",
      "channelId": "mock:group:2025-grad",
      "adapter": "mock",
      "proactiveAllowed": true,
      "maxChars": 380,
      "style": "面向2025级研究生。称呼用“各位研究生同学”，简洁、条目化，突出关键截止时间与提交方式。"
    }
  ],
  "rules": [
    {
      "id": "r-2025-grad",
      "name": "2025级研究生受众",
      "enabled": true,
      "matchAny": ["2025级研究生", "2025级全日制研究生", "2025级硕士", "2025级博士"],
      "targets": ["g-2025-grad"],
      "reason": "通知的涉及对象或正文命中“2025级研究生”，应发给2025级研究生群。"
    }
  ]
}
```

这份片段是示意；可运行模板是已含 4 个模拟目标群 + 1 个模拟源群、5 条规则、1 个干扰群的 [routes.json](config/routes.json)。字段：

- `groups[]`：`id` 本地稳定标识；`name` 显示名；`kind` `source`/`target`；`channelId` 发送渠道地址；`adapter` 适配器种类（`mock` 或官方 QQ `qq`）；`proactiveAllowed` 本地权限闸门；`maxChars` 含来源行的本地长度上限；`style` 给模型的群语气/称呼/重点要求。
- `rules[]`：`id`、`name`、`enabled`、`matchAny`（任一中文/英文子串命中即可，大小写与空白已归一化）、`targets`（必须是已有目标群 id）、`reason`（卡片和回答“为什么”时的人类可读依据）。匹配语料 = 原文 + 模型抽取的 `audiences` + `actions`；**不含**模型目标群建议。多条规则命中取目标群并集并保留各自依据。
- 没有规则命中：允许生成“无自动路由候选”的卡片，需导员勾选目标群并亲自填写新增群文案；显式指定与规则建议不一致时卡片会给出漏发/误发提醒。
- 若要接真实群，`channelId` 将来应填平台实际 `group_openid`（不是 QQ 群号）；当前没有真适配器，只填 `adapter: "qq"` 不能工作。

### 4.2 插件配置：`config/plugin.example.json`

[plugin.example.json](config/plugin.example.json) 是字段模板，不会自动加载。安装后的 `cordis.patch.yml` 配置为 `{}`，使用以下默认值；如需改端口/数据目录/模型，可在 DSH 插件配置中覆盖对应字段。**不要把 AppSecret、API Key 或确认链接令牌写入配置/代码/仓库。**

| 配置键（可选） | 默认 | 说明 |
|---|---|---|
| `dataDir` | `<项目>/data` | SQLite、JSONL 日志、模拟发件箱目录；也可用 `COUNSELOR_DATA_DIR` |
| `routesFile` | `<项目>/config/routes.json` | 可编辑路由文件；也可用 `COUNSELOR_ROUTES_FILE` |
| `operator` | 路由的 `operatorDefault`（导员） | 台账/确认记录中的操作人显示名；也可用 `COUNSELOR_OPERATOR` |
| `adapter` | `mock` | 只有 `mock` 被允许；其他值激活时拒绝，避免误以为在发真实 QQ |
| `reviewPort` | `43110` | 插件内嵌确认台回环端口；也可用 `COUNSELOR_REVIEW_PORT` |
| `startReviewServer` | `true` | false 时不自启确认台，需另行启动同端口服务 |
| `model.provider` / `model.model` | 当前 DSH `agentDefaultModel`（实测 `deepseek-account` / `deepseek-flash`） | 抽取与分群文案使用；不直接读模型密钥 |
| `model.timeoutMs` / `model.maxAttempts` / `model.maxTokens` | `180000` / `2` / `6000` | 单次调用超时、坏 JSON/不合规输出重试次数、输出 token 上限 |
| `debug` | `false` | 为 true 时把脱敏事件同时打印到控制台 |

无需配置、也没有读取 `QQBOT_APPID` / `QQBOT_SECRET` 等 QQ 凭据；真实接入前这些凭据由官方插件/部署环境管理，不进本项目。

## 5. 初版六个人工/查询工具与状态含义（私聊工具见第 8 节）

| 工具 | 作用 | 是否改变任务 |
|---|---|---|
| `notify_prepare` | 通知识别/抽取 → 路由 → 分群文案 → 待确认任务 + 卡片链接 | 新建待确认任务；**不发送** |
| `notify_status` | 按 `task_id` 查抽取、依据、文案、逐群回执；不传则列最近任务 | 只读 |
| `notify_revise` | 修改待确认任务目标群/文案或为新增群生成文案；轮换链接 | 生成新修订并作废旧确认；**不发送** |
| `notify_cancel` | 取消待确认任务 | pending → cancelled；幂等 |
| `notify_review_link` | 轮换令牌找回/重开确认卡片 | 旧链接失效；不发送 |
| `notify_routes` | 查看群、规则、可编辑文件位置 | 只读 |

`tasks.status`：`pending_confirmation`（待导员确认）→ `cancelled` 或 `sending`；发送完成后为 `sent`（全部成功）、`partially_sent`（有成功也有失败/未知）、`send_failed`（本轮零成功）、`delivery_unknown`（零成功且存在结果未知）。

**失败与提示**（卡片逐群显示错误码、中文原因、处理建议；`send_log` 与事件日志记录）：

| 错误码 | 含义 | 可否重试 |
|---|---|---|
| `RATE_LIMITED` | 主动消息频控（模拟 429） | 冷却后仅重试该失败群 |
| `PERMISSION_DENIED` / `PROACTIVE_NOT_ALLOWED` | 平台权限不足 / 本地配置未允许主动发言 | 否；先取得群主授权或修配置，再新建任务 |
| `MESSAGE_TOO_LONG` / `COPY_TOO_LONG` | 平台拒绝过长 / 本地确认前拦截 | 否直接重试；缩短文案并重新保存/确认 |
| `QQ_API_ERROR` | 平台明确拒绝的可重试接口错误（模拟 500） | 可仅重试失败项 |
| `NETWORK_UNCERTAIN` / `TIMEOUT_UNCERTAIN` / `PROCESS_INTERRUPTED` | 送达未知 | **绝不自动或手动重发该群**；先到目标群人工核实 |
| `ADAPTER_UNAVAILABLE` 等 | 配置/适配器不可用 | 修部署后新建/按状态处理 |

## 6. 已知限制与下一步

1. **真实 QQ 已接入但生产加固未完成**：当前只在两个用户授权的临时群做了真实验证，其他群/真实学生群尚未测试；官方插件组聊范围仍应改为仅这两个群的严格白名单，非通知静默过滤仍应下沉到确定性的接入层。真实频控/过长/断网等平台行为尚无完整实测。
2. **入口目前是显式工具调用**，不是后台监听所有群。后续可在官方插件处理 `GROUP_MESSAGE_CREATE` 时把原文与来源标识交给 `notify_prepare`，或先以显式 `/分发` 触发；非通知静默由模型判断，不能把“自动识别全量通知”当作已实测。
3. **模型评测有限**：仅一次真实模型冒烟（成功产出可读的三群不同文案）；未做 20 条实时模型抽取准确率/幻觉率评估。20/20 只是确定性路由在预给定抽取上的结果。真实文案中模型仍可能添加“以学院通知为准”等保守措辞，正式使用需导员核对。
4. **限制为纯文本通知**：图片、附件、语音、合并转发、超长文本、多截止时间的自动拆分、回执/催办都没有进入第一版。多时间节点写入不确定项，`deadline_at` 只记主要截止；未解析出时间则保持 `null`。
5. **长度上限是本地可配置保守值**，不是对 QQ 当前平台限额的实测结论；来源行统一追加，确认前超长保存会被拒绝并保留用户正在编辑的文本。
6. **单机单操作人**：确认卡片用每任务高熵 bearer 令牌，仅回环 HTTP；没有多导员登录、角色/审批会签或公网部署。链接不要转发；令牌存哈希。当前 DSH 模型由当前账号提供，换模型可用插件配置。
7. **不实现完整周报**：只提供已确认任务的只读台账接口与数据表，周报查询/生成/页面是下一步另一个工作流。
8. **同一数据目录同一时间只运行一个确认服务**：通常由插件内嵌启动即可；不要在插件仍占用该数据目录时再用独立进程指向同一端口/目录。启动恢复会把该库中遗留的 `sending` 视为结果未知，正在发送时不应并发启动第二个服务。插件管理列表中的标题/图标原位渲染本轮未通过界面截图核对（安装返回 applied，locale/icon 资源已提供）；已实际渲染核对的是通知确认卡片。

## 7. 文件导航

- [实现说明](docs/IMPLEMENTATION.md)：模块边界、状态机/幂等/异常恢复、数据字典、安全模型。
- [验证记录](docs/VERIFICATION.md)：测试命令与结果、真实模型冒烟证据、路由评测口径、尚未验证清单。
- [第三方依赖与许可](THIRD_PARTY_NOTICES.md)。
- [原设计草稿及回填](../designs/counselor-workflow-agent-2026-12-16.md)。
- `src/`：`workflow.mjs` 状态机、`routes.mjs`/`routing-eval.mjs`、`schema.mjs`、`prompts.mjs`、`model-dsh.mjs`、`model-replay.mjs`、`db.mjs`、`adapter-mock.mjs`、`review-server.mjs`/`review-ui.mjs`、`dsh-tools.mjs`。
- `config/`、`samples/`：可编辑路由、模拟通知与明确标注的离线回放 fixture、20 条路由样例、配置示例。
- `tests/` 与 `scripts/`：自动化验证、演示、路由评测、独立确认服务。

## 8. 真实 QQ 与私聊确认（v0.1.0 实现更新）

- **接入**：本机安装并绑定官方 `@tencent-connect/dsh-qqbot@0.5.6`。真实 QQ 适配器 `src/adapter-qq.mjs` 使用官方 `@tencent-connect/qqbot-nodejs@1.1.0` 的 `QQBot` REST 发送，不另开 WebSocket，不复制或改写 QQ 协议。凭据只在运行时只读来自环境变量（`QQBOT_APPID`/`QQBOT_SECRET`）或官方插件已经写入 profile 的 `im-qqbot` 配置，不写入本项目/日志/模型输出。
- **真实来源映射**：官方插件把 `qqbot:<appid>:group:<group_openid>` 映射到 DSH 会话 id（`~/.dsh-qqbot/model-prefs.json`）。`notify_prepare` 在 QQ 群 Agent 中执行时只读反查当前 `exec.agent.id`，自动记录真实来源 `group_openid` 与路由中的可读群名，不靠模型猜来源。
- **私聊确认**：真实 QQ 任务准备后调用 `QqBotAdapter.sendPrivateText` 向官方插件白名单里的导员 c2c OpenID 发送确认卡：标题、主要截止时间、对象、原通知片段、目标群、路由依据、完整拟发送文案、不确定项、6 位数字确认码与回复口令。拟发送文案不再贴回来源群；卡片不包含仅电脑可用的 `127.0.0.1` 链接。
- **数字确认码**：`approvalCodeForTask(taskId)` 对任务 id 做 SHA-256 后映射到首位非零的 6 位十进制数，同一任务稳定。它不是密码/授权令牌，只是人类易读的任务选择与防误触确认码；**授权边界是已授权的导员 QQ 私聊会话 OpenID**。
- **工具**：共八个 `notify_prepare`、`notify_status`、`notify_revise`、`notify_cancel`、`notify_review_link`、`notify_routes`、`notify_private_confirm`、`notify_private_cancel`。最后两个仅在 `resolveQqSessionOrigin(exec.agent.id)` 是 `c2c` 且等于官方插件 c2c 白名单中导员 OpenID 时可用；桌面/群聊/未知会话调用被拒绝。
- **确认与安全发送**：导员在私聊回复 `确认发送 709443` 时，私聊 Agent 调用 `notify_private_confirm`；工作流校验来源、确认码、pending 状态，写入 `approvals(source='qq-private-chat')`，复用原有逐目标 `sending → sent` 状态机调用真实 QQ 适配器。重复确认/已取消/已完成不会重复发送。`取消发送 六位数字码` 只取消不发送。只有一条待确认真实任务时支持省略确认码的自然语言确认；多条时必须带码。
- **本地覆盖配置**：公开仓库的 `config/routes.json` 与 `routes.mock.json` 仅含虚构 `mock:` 渠道；本机真实群 OpenID 放在被忽略的 `config/routes.local.json`，`index.js` 检测到该本地文件时优先使用它。不要把本地文件、`data/` 日志、SQLite 或确认消息真实 `msg_id` 提交到公开仓库。
- **真实连通性证据（本机，2026-12-20）**：官方插件会话映射观测到两个真实 QQ 群；任务 `task_ea22ff777e2845ac`、`task_e2e1624f5fde4020`、`task_bf7213cb448b4886` 均 `sent`，第三条为 6 位数字码私聊确认，`send_log`/`approvals`/`events` 与真实 QQ msg_id 留存在本机 SQLite，未写入本仓库。

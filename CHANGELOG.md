# Changelog

本项目从 `v0.1.0` 开始按 [VERSIONING.md](VERSIONING.md) 的 `vx.x.x` 规则记录。

## v0.1.0 — 2026-12-20

首个入库的可回滚基线：辅导员工作流智能体第一版“通知与群消息分发”。

### 新增

- DSH Host 插件与本地回环确认卡片：模型判定/抽取、可编辑本地路由、每群不同文案、来源行、长度校验、修订/取消、确认后发送。
- SQLite WAL 台账 `tasks` / `revisions` / `approvals` / `send_log` / `events`，含幂等确认、逐目标回执、部分失败只重试失败项、unknown 不重发、进程中断恢复、只读 `listLedger()`。
- `MockAdapter` 模拟发送与离线 fixture/回放模型，一键 `node scripts/demo.mjs` 演示；20 条确定性路由评测样例。
- 真实 QQ 适配器 `QqBotAdapter`：复用官方 `@tencent-connect/dsh-qqbot@0.5.6` 及其 `@tencent-connect/qqbot-nodejs@1.1.0` SDK，只读使用官方插件已绑定凭据，支持主动群文本与授权导员私聊确认卡。
- `notify_private_confirm` / `notify_private_cancel`：仅授权导员 c2c 会话可触发；确认码改为首位非零的 6 位纯数字；真实发送前自动私聊确认卡，不再把确认链接/文案发回来源群。
- 真实临时群验证：上级群1 非 @ 通知 → DSH 实时模型 → 下级群1（各班班长群）；3 次真实发送 `sent`，包括网页确认与两轮 QQ 私聊确认。

### 验证

- `node --test --test-isolation=none --test-reporter=spec tests/*.test.mjs`：42 项通过（本机有 `routes.local.json` 时包含一项本机真实路由映射检查）。
- `node scripts/eval-routing.mjs`：20/20 精确集合，限定为预给定抽取上的确定性路由，不是实时模型准确率。
- 真实 QQ 验证仅限用户授权的两个临时群、虚构通知；不代表真实学生群/生产频控已验收。

### 已知边界

- 非通知静默过滤仍需从模型行为下沉到确定性接入层；官方 QQ 插件群聊范围改为严格临时群白名单、更多真实目标群与真实失败分支仍待加固验证。
- 真实群 OpenID、导员 OpenID、机器人凭据、运行数据库、日志与真实 msg_id 仅在本机，不随仓库分发。

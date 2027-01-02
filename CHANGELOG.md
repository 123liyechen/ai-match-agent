# Changelog

本项目从 `v0.1.0` 开始按 [VERSIONING.md](VERSIONING.md) 的 `vx.x.x` 规则记录。

## 未发布修复 — 旧/损坏 `counselor` profile 导致重新部署失败（2027-01-02）

- 问题与复现：在本机隔离 `DSH_HOME` 创建真实 DSH `0.3.0-rc.4` profile 后，把两条 `@counselor/*` 依赖改回旧仓库路径并移除/指向失效目录，原版 `setup.ps1` 只按 `package.json` 是否存在判定“已存在，跳过重建”，随后在 4/5 失败；这与此前另一台 Windows 测试机报告一致。根因是旧 profile 的本地 `link:` 仍指向旧仓库，而部署脚本复用前未校验。
- 新增 `scripts/profile.ps1`：`setup.ps1` 在复用已有 profile 前检查 manifest 结构、两个本地依赖声明、`node_modules\@counselor\*` junction/symlink 的真实目标及 bundle 登记，区分完好复用、仅本地链接/登记需要修复、上次安装未完成、无法安全判断四类；仓库路径支持空格与中文，link 目标必须等于当前运行仓库。
- 安全自动修复：仅对本项目拥有且可确定的本地链接/manifest/bundles 做修复。先备份 profile 的普通配置/状态（含 `cordis.patch.yml` 与其他根目录绑定文件，不含 `node_modules`、`.plugin-manager` 日志）到 `%DSH_HOME%\backups\ai-match-agent\<profile>-<时间>`；随后更新当前仓库的 `link:`、按原相对顺序补齐缺失 bundle、替换失效/悬空/错误的目录链接。不重建 profile、不修改 `cordis.patch.yml`、不删除旧仓库、不读取或复制 `desktop` 凭据。截断 JSON、结构异常或占位普通目录会先备份再停止并给出 README 指引，不覆盖原文件。
- 续装与自检：模板/上次中断的 profile 识别为未安装完成并继续补齐；4 个安装步骤结束后再运行只读自检，两个本地 bundle 均可从当前仓库解析才算部署通过。
- README 第 3.0 节新增第 5 小节「重新部署失败（旧/损坏 profile）怎么办」：给出真实 `cannot resolve profile bundle` 报错的含义、只读确认命令、是否有真实绑定的判断、自动修复后的预期输出、损坏时保留绑定与纯测试改名重装的决策路径，并提示备份可能含本机敏感配置。节 3.5 同步测试命令。
- 新增 `tests/profile.ps1`（`npm run test:profile`）与确定性离线假 DSH CLI `tests/fake-dsh-cli.cjs`：116 条断言覆盖完好幂等、旧路径/错误/悬空/缺失 junction、仅 manifest 过期、缺 bundle、安装一半、截断/结构损坏/普通目录拒绝覆盖、含空格中文的仓库路径、备份不含 node_modules、绑定/配置原样保留、真实 `setup.ps1` 修复后继续安装与后置自检。另有真实 DSH 隔离实跑记录见 [验证记录第 18 节](docs/VERIFICATION.md)，不涉及真实 QQ 绑定验收。

## 未发布功能 — 群聊绑定码自动配置路由（2026-12-30，尚未打 tag）

- 新模块 `src/route-binding.mjs`：电脑端生成 10 分钟有效的高熵绑定码，只存内存；同一个码可连续绑定多个群。授权导员在对应 QQ 群 @新机器人 发送 `绑定路由 <码> 来源 <名称>` 或 `绑定路由 <码> 目标 本科生|研究生|班长 <名称>`，由确定性解析/校验写入 `config/routes.local.json`；不调用模型。
- 安全边界：发送者必须是本 profile 官方 QQ 配置里授权的导员；群身份来自官方信封反查的 `group_openid`；支持多个 `source`、每种受众可多个目标，但一个群只能一个角色、不能重名；错码/冒名/过期/超限尝试静默忽略且不改文件。原子写入并回读校验，成功后热切换当前 `WorkflowService.routesFile`，无需重启。
- 入口守卫在普通来源白名单检查之前处理绑定语法；绑定口令无论成功失败都不进入模型或通知抽取，也不在来源群回复。绑定后该群第一次作为合法来源时，后续普通通知即进入原工作流。
- 品牌首页新增「绑定群聊」入口与自家向导 `/bind`：显示绑定码、四类指令示例、倒计时、实时已绑定群与路由是否生效、最近成功/失败原因；支持重新生成/结束本次绑定。只在绑定向导页启用随机 nonce 的自家脚本与 SameSite=Strict/HttpOnly 本机会话 + CSRF token；主页与确认卡片仍无脚本。多来源群可分别在各自群绑定。
- 测试新增 `tests/route-binding.test.mjs` 6 项（解析、主流程/多来源/多目标、安全拒绝、损坏文件不覆盖、守卫集成、网页会话/CSRF/CSP）；全量见 [验证记录第 17 节](docs/VERIFICATION.md)。README 第 3.0 节新增「绑定群聊」详细操作。

## 未发布功能 — 可选自动安装便携 Node/pnpm（2026-12-30，尚未打 tag）

- `setup.ps1 -AutoInstall`：当系统缺少 Node/npx、或 Node 不满足 DSH engines、或缺少 pnpm 时，自动补齐用户级运行时。默认下载官方 **Node 24.24.0** 便携包（按架构选择 win-x64/arm64，使用官方 `SHASUMS256.txt` 做 SHA-256 校验），解压验证后安装 pnpm **12.4.2**；只修改当前进程 PATH，不改系统全局 Node、不需要管理员权限。已有兼容系统运行时直接复用；重复运行/已安装的托管运行时复用不重下载。
- 新增 `-RuntimeDir`（配合 `setup.ps1 -AutoInstall`）：可指定任意当前用户可写的本地安装根目录，支持空格/中文/环境变量，省略时默认 `%LOCALAPPDATA%\ai-match-agent\runtime`。脚本只管理其中的 `node/`、`pnpm/`、`.npm-cache/`、`runtime.json`；拒绝磁盘根目录，遇到非本脚本管理的同名目录会报错且不覆盖用户文件。`-DryRun` 只显示安装计划，不下载、不写文件。
- 登记与后续启动：成功后写 `%LOCALAPPDATA%\ai-match-agent\runtime-location.json`（可被自定义 `LOCALAPPDATA` 隔离）；`start.ps1` 自动读取便携 Node/pnpm 并仅为本次进程加入 PATH，也可 `start.ps1 -RuntimeDir` 显式指定。启动脚本自身不会自动安装，仍需先用过 `setup.ps1 -AutoInstall`。QQ 凭据/profile/真实路由/SQLite 与运行时目录分离。
- 新增 `scripts/runtime.ps1` 与 `tests/runtime.ps1`（离线回归，`npm run test:runtime`）；Windows PowerShell 5.1 的 npm stderr notice 不被误判为安装失败。实际下载/校验/安装与最小 PATH 重启验证见 [验证记录第 16 节](docs/VERIFICATION.md)。

## 未发布修复 — onboarding 验收缺陷（2026-12-27，尚未打 tag）

- `setup.ps1`：按 `^24.22.3 || >=26.13.1` 正确判定 Node engines；Node `v26.8.2` 等 26.0–26.13.0 不再误报“满足”。`-DryRun` 创建 profile 分支不再打印已创建。
- 品牌首页/`/health`：模式与 `simulated` 依据当前真正可用的适配器判断。仅安装官方 QQ SDK、尚未绑定凭据的 `qq` 适配器不再被算作真实能力；干净未绑定首页为「演示模式」，绑定凭据写入后同进程下一次查询即可显示混合模式，无需重启。`/health` 可选回传启动器传入的随机 `instanceId`。
- `start.ps1`：显式向子进程传递 `DSH_PROFILE`/`DSH_PROFILE_DIR`，避免插件继承外部桌面环境或退回 `desktop` 读取 QQ 适配器；`-ReviewPort` 通过 `COUNSELOR_REVIEW_PORT` 真正传入插件，`-Port` 同步更新首页的 `COUNSELOR_DSH_URL`。启动前检查 Web UI/确认台端口占用或同端口；watcher 只打开 `/health` 同时匹配服务和本次随机实例标识的确认台。`npx` 失败时返回非零退出码且不打开首页。
- 自动化测试：新增「已安装 SDK 未绑定仍为演示模式、绑定后动态变为混合」与 QQ 适配器可用性单测；全量 **63 项（62 通过 + 1 跳过本机真实路由项）、0 失败**。修复的隔离实跑证据见 [验证记录第 15 节](docs/VERIFICATION.md)。

## v0.5.0 — 2026-12-27（本地完成，未 push / 未打 tag，待确认）

向后兼容新增：**品牌化 Agent 首页/入口**。一键启动后先看到「AI Match Agent · 辅导员工作流智能体」本地首页，而不是直接落在 DSH 通用界面。运行时工作流（`src/workflow.mjs` 的状态机、守卫与发送逻辑）无变化。

### 新增

- 本地确认台（回环 HTTP）的 `/` 路由改为品牌首页：品牌名「AI Match Agent」、副标题「辅导员工作流智能体」、一句话价值；按已注册适配器真实标注当前模式（演示/真实 QQ/混合）；显示待确认数量、最近任务只读摘要与空状态；入口含「进入 Agent 对话」（指向 DSH Web UI）、提交上级通知、查看待确认、查看最近任务、离线演示说明。
- `src/workflow.mjs` 新增只读 `homeStats()`：待确认数量 + 最近任务（脱敏，不含群/消息标识），不改状态机/发送逻辑。
- `scripts/start.ps1`：DSH 以 `--no-open` 启动（不再自动打开 DSH 通用界面），新增后台观察器等确认台就绪后自动打开品牌首页；首页/确认台/DSH 地址打印不变。
- 配置新增 `dshUrl`（或环境变量 `COUNSELOR_DSH_URL`），默认 `http://127.0.0.1:3080`，用于首页「进入 Agent 对话」链接。

### 验证口径

- 新增 1 项首页自动测试（模式标注、待确认/最近任务只读、空状态、不泄露源群 id/消息 id/task id）；全量 **61 项测试通过**（60 通过 + 1 跳过本机真实路由项）。
- `node scripts/demo.mjs` 离线演示在本机重跑通过。
- 本机已实测 DSH `0.3.0-rc.4` 安装与 `--profile counselor --no-open` 启动（Node 26.15.1 + pnpm 12.31.0）；新首页在 DSH 插件路径下真实渲染通过（模式=演示、待确认=0、空状态正确）。
- 实测 DSH Web UI 裸地址 `http://127.0.0.1:3080/` 无 token 时返回 401（浏览器信任墙），故首页「进入 Agent 对话」链接到裸地址并如实注明 token 从终端获取。
- `start.ps1` 首页自动打开逻辑已通过 PowerShell 语法解析；未在真实 DSH 启动流程中端到端验证「自动打开浏览器」这一动作（DSH 为长驻服务，本机内存受限未长期运行）。

## v0.4.0 — 2026-12-21（本地完成，未 push / 未打 tag，待确认）

向后兼容新增：**一键部署与启动脚本**、**专属 Agent profile/preset**。运行时工作流（`src/`、`index.js`）无变化。

### 新增

- `scripts/setup.ps1`：在干净 Windows 上一键完成依赖检查（Node/pnpm/DSH CLI/网络）、从官方 web 模板初始化专属 profile（默认 `counselor`，只初始化不启动）、安装官方 QQ 通道与 SDK、以本地目录方式安装本项目插件与专属 preset。幂等、路径可移植（基于 `$PSScriptRoot`）、带 `-DryRun` 预览；不扫码、不填凭据、不发送消息，结尾打印仍须用户本人完成的步骤。
- `scripts/start.ps1`：启动专属 profile 并打印 Web UI（127.0.0.1:3080）与本机确认台（127.0.0.1:43110）地址。
- `deploy/counselor-preset/`：专属 Agent preset bundle（`@counselor/agent-preset`），声明 `@deepseek-ai/dsh-agent-preset` 预设 `id=counselor`（名称「辅导员工作流智能体」，persona 明确角色/工作流入口/最小工具范围，不开放 shell/文件/网页工具），并把 `counselor` 设为该 profile 的默认 Agent 预设。
- 文档：README 新增第 3.0 节、SUBMISSION 第 3/8/11 节同步入口与复现口径；`config/plugin.example.json` 的绝对路径示例改为相对路径。

### 验证口径

- 本机只做**静态验证**：两个 PowerShell 脚本通过 Windows PowerShell 5.1 语法解析，`setup.ps1 -DryRun` 控制流正确（正确识别 Node v24.16.0 不满足 DSH engines 并提示、正确报告缺少 pnpm）；`cordis.patch.yml` 通过 js-yaml 解析。DSH profile/preset 的 patch 格式依据官方 DSH `0.3.0-rc.4` 已发布包内的 `presets/*.patch.yml`、`cordis.patch.yml` 与 loader 文档逐一核对，未自行发明配置项。
- **未在真实 DSH / QQ 环境验证**：本机未安装 pnpm / DSH / QQ，未执行 `dsh plugin`、`dsh --profile counselor` 启动、未扫码绑定。脚本与 preset 的实际安装/启动效果待评委机器实测，不要宣称已通过安装/启动验证。
- 现有 60 项测试与 `node scripts/demo.mjs` 未在本机重跑（本会话权限策略拦截了对克隆外部仓库代码的运行，且本机 Node 为 v24.16.0）；本轮未改动 `src/`、`index.js` 或测试，应不影响其行为，但仍请按 [VERIFICATION.md](docs/VERIFICATION.md) 第 1 节自行确认。

## v0.3.3 — 2026-12-20

### 修复：即使其他插件也用 prepend，QQ 群入口守卫仍须在每次回合前位于最外层

- 真实复测发现：白名单配置触发的 HMR/插件重载后，DSH 其他内建 `agent/pre-step` 监听器（time-context、tool-todo、action-cards 等，也使用 `prepend:true`）可能排在本项目守卫外层。来源群新通知被工作流正常处理时，内建监听器把空 decision 追加成时间/运行时上下文提醒，群 Agent 仍运行模型并调用 `notify_status` 查询旧任务，在上级群泄漏了旧任务发送状态总结。新任务本身没有错发。
- `index.js` 不再只注册一次守卫：保留同一个 `agent/pre-step` handler，在每次 `agent/inbox/inserted`（新输入落 inbox）和 `agent/status: running`（回合将开始）时释放在先的守卫注册，再以 `{global:true,prepend:true}` 重新置顶。这样无论其他 prepend 插件何时重载，真实 pre-step 分发时本项目守卫都在最外层；不修改其他插件。
- `tests/plugin.test.mjs` 增加重排断言：输入插入后旧注册失效、仅保留一个有效守卫且仍为 prepend；idle 不重排；running 再次替换置顶。全量 60 项通过。修复已重载，随后由用户真实复测通过（见下）。
- **建议的第二道防线**：来源群应实行“只读/最小发言权限”。QQ 官方群权限是否提供仅禁发但仍能接收全部消息的开关取决于平台；若关闭的只是“主动发言”，可能拦不住对群消息的被动回复，因此不能替代应用层修复，只应作为纵深防御并通过真实测试确认。

### 同步记录（本次真实验收）

- 用户按建议发送新虚构“期末诚信教育主题班会”通知；该真实任务状态为 `sent`，3 个目标（下级群1、下级群2、下级群3）各生成/发送不同文案，`send_log` 新增3条 sent。**当时快照**：真实台账 qq sent=6（其中含3条多目标投递）、qq cancelled=1、mock pending=2；真实 send_log=8 条 sent。规则/多目标路径运行正常。
- 本次泄漏发生在同一来源群回合的旧会话自由文本；修复已部署，当时尚待真实复测。
- **后续真实复测通过（2026-12-20 14:26–14:27 UTC；2026-12-21 文档回填）**：重载后来源群闲聊被 `qq_group_ignored too_short` 静默忽略；新虚构正式通知生成待确认任务，导员本人私聊确认后三个目标各 `send_succeeded`，`dispatch_finished status=sent`；来源群会话无 `step/start` 或 `assistant/message`。只读 SQLite 快照：QQ `sent` 任务 7、`cancelled` 1、mock pending 2；真实 `send_log sent` 11。详见 [VERIFICATION.md 第 12 节](docs/VERIFICATION.md)。

## v0.3.2 — 2026-12-20

仅测试兼容性与本机多目标配置，无运行时逻辑变化。

- 本机经用户授权，通过官方 QQ 机器人设置页的群聊白名单配对码，把新建的“下级群2”“下级群3”各自加入官方群白名单；设置页保存并显示群白名单 4 项（原上级群1、下级群1 + 两个新群），配对完成后临时码失效。
- 本机被忽略的 `config/routes.local.json` 新增两个 QQ 目标群（`qq-target-lower-2`/`qq-target-lower-3`，`proactiveAllowed:true`，`maxChars:600`），并将临时规则 `r-qq-temp-notice` 的 targets 扩展为三个临时目标。真实 OpenID 只在本机配置，不提交。
- 调整仅在本地 `routes.local.json` 存在时运行的真实路由测试：现在允许一个通知命中一个或多个真实目标，逐个验证其 `adapter=qq/kind=target/proactiveAllowed=true` 且不是来源群；公开仓库仍只含 mock 模板。全量 60 项通过。

## v0.3.1 — 2026-12-20

仅记录真实验收结果与同步文档，无运行时代码变化。

### 已真实验收

- v0.3.0 导员本人私聊定向群发正常路径经用户在授权导员 QQ 私聊实测通过：c2c Agent 先调 `notify_routes`，再以 `notify_prepare_direct({message_text,target_groups:["下级群1"]})` 制作任务；`message_text` 只含导员原文，不含指令前缀。
- 真实日志：`prepared_direct`（`model:"counselor-direct"`, `simulated:false`, targets=1）→ `approval_prompt_sent` → 用户本人私聊明确回复“确认发送 六位码” → `confirmed`（actor 导员，source qq-private-chat）→ `send_attempt_started` → `send_succeeded` → `dispatch_finished`。
- 只读核对新任务：`taskKind=counselor-direct`、`model.kind=counselor-direct`、目标为配置的唯一真实目标群、`copyOrigin=counselor-original`、原文逐字等于导员私聊指令中的正文且无“来源：”行、43/600字；`send_log` 有真实 msg_id、`status=sent`、operator=导员。当前真实台账 qq sent=**5**（4 上级通知 + 1 导员定向）、qq cancelled=1、mock pending=2；`send_log` 5 条 sent。
- 说明：只验证了导员定向正常路径；定向取消/修订/多目标/超长拒绝等仍只由自动测试覆盖，真实入站 QQ 原始 msg_id 幂等、大规模实时模型评测与真实失败分支仍未验收。

## v0.3.0 — 2026-12-20

向后兼容新增：**导员本人私聊定向群发**。导员在授权 QQ 私聊给出要发的原文并明确目标群，由工作流创建原文锁定、经导员本人确认后发送的定向任务。

### 新增

- 第九个工具 `notify_prepare_direct({ message_text, target_groups })`：只允许官方会话映射为授权导员的 c2c 调用；消息在工作流层不经通知抽取/改写、不追加来源行，不是上级通知规则路由。
- `WorkflowService.prepareCounselorDirect`：`taskKind='counselor-direct'`、`model.kind='counselor-direct'`、`copyOrigin='counselor-original'`，保留逐目标快照、确认码、私聊确认/取消、重试/unknown 不重发等同一状态机。目标群仅接受当前路由 `kind=target`、已启用主动发言且有适配器的群；超长直接拒绝，不自动压缩。
- `resolveTargetGroupRefs`：按完整名称/常用简称/括号别名/id 解析明确指定的群；未知、歧义、来源群冒充目标群、未授权主动发言均 fail-closed。
- 定向专用私聊确认卡：展示目标群、真实/模拟、字数与完整原文；确认前零发送，确认后才把锁定原文逐字发到指定群。
- 定向 pending 可通过既有 `notify_revise` 修改：正文精确修订/新增目标群沿用导员原文，不调用模型、不追加来源行；修订使旧版本/批准失效，需要重新确认。取消后零发送。
- `tests/direct.test.mjs` 8 项新增测试；全量 **60 项通过**。README/IMPLEMENTATION/VERIFICATION 已同步本功能与真实待测边界。

### 已同步确认真实复测

- v0.2.1 最外层守卫经用户在授权临时群复测通过：重载后目标群闲聊、来源群新通知均无群回复；来源群新通知只私聊确认，用户本人确认后真实发送成功，台账现在 qq sent=4、qq cancelled=1、mock pending=2，真实 `send_log` 4 条 sent。

### 尚未实测

- v0.3.0 导员定向的真实私聊指令→c2c Agent 调新工具→确认卡→本人确认→真实目标群发送尚未现场验收；当前证据为自动测试和插件重载。真实模型是否正确放入 `message_text/target_groups`、确认卡是否逐字一致须由用户实测；不要以单测替代。真实多目标、失败分支、真实入站 msg_id 幂等与实时模型质量评测仍在后续清单。

## v0.2.1 — 2026-12-20

### 修复

- **真实群验收发现并修复冷恢复首回合泄漏**：v0.2.0 的全局 `agent/pre-step` 守卫用普通 `ctx.on` 注册，位于部分 DSH 内建监听器内层；会话恢复后首个群回合，内建监听器把 PTC/时间/运行时上下文等提醒追加到守卫返回的空消息，DSH 因而启动一个没有原始群消息的步骤，群 Agent 基于旧历史生成自由文本并发送到群。工作流本身的通知处理、私聊确认卡与用户私聊取消均正常；新任务未审批、未发送。
- `index.js` 改为 `ctx.on('agent/pre-step', ingress.handle, { global: true, prepend: true })`，让守卫成为 waterfall 最外层；返回 `{kind:'enter',messages:[]}` 后整条链终止，内层上下文/技能注入不再能把空 decision 改成非空步骤。
- `tests/plugin.test.mjs` 增加守卫必须 `prepend:true` 的回归断言，保留 `global:true` 断言。
- README / IMPLEMENTATION / VERIFICATION 增加真实事故证据、根因与 v0.2.1 复测清单。本机项目插件已重载为 v0.2.1；仍待用户在授权临时群复测重载后的首条群消息是否严格静默。

### 验证

- `node --test --test-isolation=none --test-reporter=spec tests/*.test.mjs`：52 项通过，0 失败。
- 重载日志 `plugin_ready` 带 `qqGroupIngress:"deterministic-empty-turn"`；health `ok:true, simulated:false, mode:"mock+qq"`。
- 真实台账：qq sent=3（历史）、qq cancelled=1（用户取消本次新任务）、mock pending=2；`send_log` 仍为 3 条 sent。本轮无新增真实发送。

## v0.2.0 — 2026-12-20（群入口静默存在冷恢复首回合泄漏，已由 v0.2.1 修复）

向后兼容新增：把真实 QQ 群的自动入口从“群 Agent 自由决定是否调工具/回复”改为确定性入口守卫，并完成本机官方 QQ 插件群访问白名单加固。

### 新增

- `src/notice-gate.mjs`：只读解析官方 dsh-qqbot 群消息信封，只允许当前路由中 `kind=source` 且 `adapter=qq` 的精确来源；确定性通知候选规则（正式标题/抬头、行动、时间、落款/受众信号）与显式 `#通知` / `#通知分发` 触发；不记录正文。
- `index.js` 注册全局 DSH `agent/pre-step`：所有 QQ 群回合先由守卫处理并返回空 `enter`，不进入群模型且不产生可发回群的 assistant 文本；通过闸门的正式通知候选直接调用同一 `WorkflowService.prepare`，新真实 pending 才私聊导员；c2c 导员确认/取消会话原样放行。模型/私聊失败只记分类日志，不回退成群回复。
- 自动入口以官方群会话映射和路由自动归属来源；以 `dsh-msg:<DSH UserMessage.id>` 作同 DSH 消息重放的幂等键。
- `tests/ingress.test.mjs` 10 项：信封解析、规则正负例、显式触发、来源隔离、空回合无 next、无模型/无任务/无通知、异常隔离、fail-closed、私聊放行、WorkflowService 集成与重复 DSH 消息不重抽。
- 本机官方插件配置（不入库）：群访问改为两个授权临时群的 `groupAllow` 白名单，`commandMode=disabled`，保留导员 c2c 白名单与 `requireMention=false`。

### 修改

- 插件 `plugin_ready` 日志增加 `qqGroupIngress:"deterministic-empty-turn"`，便于确认重载后的运行版本。
- README、docs/IMPLEMENTATION、docs/VERIFICATION、THIRD_PARTY_NOTICES 同步当前真实 QQ 状态；清除“仅 mock/未接真实 QQ”等过期表述。
- 版本从 `0.1.0` 升至 `0.2.0`；Git 发布标签保持 `v0.2.0`。

### 验证

- `node --test --test-isolation=none --test-reporter=spec tests/*.test.mjs`：**52 项通过，0 失败**（本机有 ignored `routes.local.json` 时包含真实路由映射检查；公开 clone 自动跳过）。
- `node scripts/eval-routing.mjs`：20/20，仍只评预给定抽取字段上的确定性路由，不是实时模型准确率。
- 本机重载后 health `ok:true, simulated:false, mode:"mock+qq"`；历史真实台账未改动，本轮无新真实 QQ 发送。

### 已知边界 / 尚未实测

- 新入口未用新的真实 QQ 群消息现场验证；需用户在授权临时群配合实测闲聊静默与新通知私聊确认。
- `dsh-msg:*` 不是 QQ 平台原始入站 msg_id，真实入站幂等仍待官方入口层暴露原消息 id。
- 规则闸门是保守启发式，可能漏掉非规范正式通知（可显式 `#通知`），边界广告可能交模型复核；尚无 20–30 条实时模型质量/安全评测。
- 真实多目标、真实失败恢复、私聊取消/修订重确认仍未实测；周报/催办等仍不在本轮范围。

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

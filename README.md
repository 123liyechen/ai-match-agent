# 辅导员工作流 · 通知与群消息分发（v0.5.0）

> **作品说明 / 原创贡献 / 评审导航：[docs/SUBMISSION.md](docs/SUBMISSION.md)**

这是“辅导员工作流智能体”的第一个可插拔工作流：把上级群通知变成**经导员确认、发到正确目标群、并有据可查的任务**。它不是独立群发脚本——工作流作为 DSH Host 插件运行，复用当前 DSH 模型与 SQLite 台账，支持 QQ 私聊确认和本机网页确认。QQ 机器人只是入口/渠道；本轮只实现“通知与群消息分发”，没有实现完整周报、催办或其他工作流。

> **当前状态（2026-12-27 文档更新，v0.5.0）**：真实 QQ 链路已在用户授权的临时群验证。上级群非 @ 通知 → 官方 `@tencent-connect/dsh-qqbot@0.5.6` → 实时候选抽取/路由/分群文案 → 官方 `@tencent-connect/qqbot-nodejs@1.1.0` 私聊导员确认卡 → 导员本人回复 6 位数字码 → 真实目标群发送并留回执。v0.2.0 新增确定性 QQ 群入口守卫；v0.2.1 改为 prepend 最外层；v0.3.0 新增**导员本人私聊定向群发**并已真实通过；v0.3.2 下级群2/下级群3 加入官方白名单，三个目标的多目标通知发送成功（3条不同文案回执）。v0.3.3 发现其他 prepend 内建监听器在 HMR 后可能越过守卫，改为每次新输入进入 inbox 和 Agent 转 running 时动态把同一守卫重新置顶；该修复已由用户于 2026-12-20 真实复测通过（见[验证记录第 12 节](docs/VERIFICATION.md)）：来源群闲聊被静默忽略，新通知只生成私聊确认卡并由导员本人确认后发到三个目标，来源群会话没有模型步骤或 assistant 回复。真实发送始终必须由导员本人确认，没有无人确认自动群发。截至 2026-12-21 只读快照：真实 QQ `sent` 任务 7、`cancelled` 1、旧 mock `pending` 2；真实 `send_log sent` 11 条（均为授权临时群和虚构通知）。v0.4.0 新增一键部署/启动脚本与专属 profile/preset；v0.5.0 新增品牌化首页/入口（见第 3.0 节），运行时工作流无变化。

![导员待确认卡片（早期模拟演示截图，不是真实 QQ 截图）](docs/screenshots/review-pending.png)

## 1. 现在交付了什么

| 能力 | 状态 | 证据 |
|---|---|---|
| DSH Host 插件 `@counselor/notification-workflow`，**九个** `notify_*` 工具 | 已安装到当前 `desktop` profile；新增最外层全局 `agent/pre-step` 守卫（v0.2.1）与仅授权导员 c2c 可用的 `notify_prepare_direct`（v0.3.0） | [验证记录](docs/VERIFICATION.md) 第 7–12 节 |
| **P0 群访问白名单** | 本机官方 `im-qqbot` 配置已持久化：`access.groupMode=allowlist`，`groupAllow` 只含授权的四个临时群（上级群1 + 下级群1/2/3）；`commandMode=disabled`；导员 c2c 白名单保留 | 官方插件自身 `updateProfileConfig` 写入并 HMR 重载，插件 fiber `active` |
| **P0 确定性入口守卫** | 守卫以 `prepend` 成为最外层；v0.3.3 起在每次新输入进入 inbox 与 Agent 转为 running 时动态重新置顶，避免其他 prepend 监听器在 HMR 后越过；QQ 群回合不再进入群 Agent 模型；只对白名单源群、官方信封可解析、确定性判定为正式通知候选（或显式 `#通知`）的文本调用工作流 | 10 项入口测试（含 WorkflowService 集成）+ 插件注册/动态重排断言；v0.3.3 修复后已由用户于 2026-12-20 真实复测通过（见第12节） |
| 当前 DSH 模型实时识别 + 结构化抽取 + 分群不同文案 | 真实模型与真实 QQ 基线链路已验证；20/20 仅是确定性路由评测，不是实时模型准确率 | 第 8 节 |
| 本地可编辑路由 + 每群不同文案 + 确定性来源行 | 已实现；20 条预给定抽取的模拟路由样例精确集合 20/20 | `node scripts/eval-routing.mjs` |
| 人工确认（QQ 私聊六位码 / 本机网页备用） | 已实现并真实验证；真实任务不把文案或确认码贴回群 | [验证记录](docs/VERIFICATION.md) 第 6 节 |
| **导员本人私聊定向群发（v0.3.0，v0.3.1 真实验收记录）** | 导员私聊给出正文+明确群名/简称；代码只接受当前路由 target 且 `proactiveAllowed:true` 的群；**原文逐字锁定**，不抽取、不改写、不追加来源行、不按通知规则路由；只创建 pending 并私聊确认卡；确认后才发 | 真实 c2c→`notify_prepare_direct`→确认卡→本人确认→sent 通过；8 项定向自动测试（单元/工具授权/确认/修订） |
| 确认后才发送、记录 `msg_id`/时间/操作人/群、防重复、部分失败仅重试失败项 | 同一状态机支持 `mock`、`qq`、混合路由；真实 QQ `sent` 任务 **7** 个、真实 `send_log sent` **11** 条（含 1 个导员定向原文任务、2 个三目标任务） | 自动化测试 **60 项通过** |
| 最小 SQLite 台账（供后续周报复用） | `tasks`、`revisions`、`approvals`、`send_log`、`events`；只读 `listLedger()` | [实现说明](docs/IMPLEMENTATION.md) |
| 完整台账/周报页面、催办、图片/附件/语音自动识别 | 不在本轮范围 | 只留最小台账底座 |

早期网页截图是 **replay 模拟演示** 的界面；真实 QQ 确认卡是机器人私聊纯文本，没有用模拟截图冒充实测截图。

## 2. 它是怎么工作的

```text
QQ 群（官方 dsh-qqbot 已放行）
  → 官方插件按群建独立 DSH Agent 会话，把群消息放入该 Agent 的 inbox
  → 工作流插件以 {global:true,prepend:true} 注册在最外层的 agent/pre-step（在模型调用之前）
      ├─ c2c（授权导员私聊）：原样 next；确认/取消 Agent 照常工作
      │    └─ 导员本人定向群发：导员私聊正文+目标群 → c2c Agent 调 notify_prepare_direct
      │         → prepareCounselorDirect（不调用工作流模型、不改写原文，只允许已配置目标群）
      │         → pending_confirmation + 私聊确认卡（目标群/完整原文/六位码）
      │         → 导员本人回复“确认发送 六位码” → 同一状态机发送原文并记回执
      └─ 任意 QQ 群：先由确定性入口接管，并固定返回 {kind:'enter', messages:[]}
            ├─ 不在 routes.groups 的 QQ source 白名单 → 静默丢弃
            ├─ 官方信封无法解析 / 模型尚未处理的 DSH 消息 id 缺失 → fail-closed
            ├─ 确定性闸门判定为非通知 → 不调用任何模型、不落任务、不回复群
            └─ 判定为正式通知候选（或显式 #通知）→ 直接 service.prepare
                  实时模型判断/抽取 → 本地规则 → 分群文案 → pending_confirmation
                  → 官方 SDK REST 私聊导员确认卡（不向来源群回复）
                  → 导员本人回复“确认发送 六位数字码”
                  → 授权私聊 Agent 调 notify_private_confirm
                  → 同一状态机逐目标发送真实 QQ 群，记录 msg_id/时间/操作人
```

**为什么群 Agent 不会被模型“随口回复”**：DSH 的 `agent/pre-step` 允许在进入模型前改写待处理消息；**只有守卫位于 waterfall 最外层时**，返回 `{kind:'enter', messages:[]}` 才会原样成为最终 decision，使该回合以 `completed` 关闭且没有 `step/start`、模型调用或 assistant 文本。若在内层，像 PTC/时间/运行时上下文这类外层监听器可把空消息追加成非空步骤（v0.2.0 的真实事故），v0.2.1 因此使用 `prepend:true`。官方 QQ 插件只把 assistant 文本发回群。模型仍被用于**已放行通知候选**的语义判断/抽取/文案，不再用于决定普通群消息要不要聊天。

**确定性闸门（conservative）**：非显式触发时要求有正式标题/通知抬头与明确行动，并同时具备时间线索或发文落款等结构信号；纯闲聊、普通口令、广告、提示注入不会通过。它可能漏掉写得不像通知的消息，也可能放过“长得很像通知”的边界广告到模型做语义复核；后者若被模型判为非通知，仍不会建任务、不会回复群。需要处理非规范写法的真实通知时，在正文开头加 `#通知` 或 `#通知分发`（例如 `#通知 明天下午三点开会，请各班班长参加。`）即可显式放行，前缀会在送模型前剥离。**这是规则闸门，不是经统计校准的语义分类器。**

**幂等**：真实 QQ 自动入口以 DSH 传给 `pre-step` 的稳定消息 id 生成 `source_msg_id=dsh-msg:<id>`，同一 DSH 消息重放不会重复抽取/发确认卡。它**不是** QQ 平台原始入站 `msg_id`；真实入站 QQ msg_id 的接入与跨重启防重仍是待办。手动 `notify_prepare` 未给 `source_msg_id` 时仍生成独立 `manual-*` id。

## 3. 运行与安装

### 3.0 一键部署与启动（推荐）

适用于 Windows 10/11 的 PowerShell。脚本只负责部署和启动，**不会自动扫码绑定 QQ、填 AppSecret、同意群权限或发送消息**。以下命令都要在**仓库根目录**运行。

#### 1. 打开仓库根目录（`cd` 到哪一层）

`cd` 后面填的是**项目根目录**，也就是打开后能同时看到 `README.md`、`package.json` 和 `scripts` 文件夹的那一层；不是 `scripts` 子目录，也不是某个文件或压缩包。把下面示例路径换成你实际解压或 clone 的位置：

```powershell
cd 'D:\ai-match-agent'                 # 示例路径；有空格时保留单引号
Get-ChildItem                          # 应看到 README.md、package.json、scripts
Get-ChildItem .\scripts                # 应看到 setup.ps1、start.ps1、runtime.ps1
```

也可以用 `Test-Path 'D:\ai-match-agent\scripts\setup.ps1'` 检查，返回 `True` 就说明路径选对了。新打开一个 PowerShell 窗口时，当前目录通常是 `C:\Users\<用户名>`，所以每次新窗口都要先 `cd`；停掉旧实例后在**同一个窗口**重启，则不用重复 `cd`。不在仓库目录时也可直接写脚本绝对路径，例如 `-File 'D:\ai-match-agent\scripts\start.ps1'`。GitHub 下载的 ZIP 要先解压，不要对 ZIP 里的预览路径运行。

#### 2. 首次部署（只做一次）

**不知道电脑有没有 Node/pnpm，或者不确定版本是否合适，直接用带 `-AutoInstall` 的命令：**

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -AutoInstall
```

它会先检测：已有兼容 Node/pnpm 就复用；缺少或 Node 版本不兼容才自动下载官方便携 Node **24.24.0**（校验官方 SHA-256），并用其 npm 安装 pnpm **12.4.2**。默认放到 `%LOCALAPPDATA%\ai-match-agent\runtime`，只影响本次脚本进程的 PATH，**不改系统全局 Node、不需要管理员权限，但需要联网**。本项目/DSH 对 Node 的要求是 `^24.22.3 || >=26.13.1`；已有合适运行时不要重复安装。

想自己指定安装文件夹，可加 `-RuntimeDir`（建议本地固定磁盘、当前用户可写，支持空格和中文）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -AutoInstall -RuntimeDir 'D:\ai-match-agent-runtime'
```

只想先看将执行什么，加 `-DryRun`：不联网、不下载、不写文件。成功自动安装后会登记到 `%LOCALAPPDATA%\ai-match-agent\runtime-location.json`，之后的 `start.ps1` **会自动找到这个目录**，不需要手设环境变量；也可用 `start.ps1 -RuntimeDir 'D:\ai-match-agent-runtime'` 显式指定。`-RuntimeDir` 是本次 `setup.ps1 -AutoInstall` 的安装根目录，脚本只管理其中的 `node\`、`pnpm\`、`.npm-cache\`、`runtime.json`；不能是磁盘根目录，若同名目标不是本脚本管理的会拒绝覆盖。删除/移动该目录后无法启动时，重新运行 `setup.ps1 -AutoInstall` 或指定新目录即可；QQ 凭据、`counselor` profile、路由、台账在其它位置，不会随之删除。

如果已确认已有兼容 Node 和 pnpm，也可以不加 `-AutoInstall`，只运行 `scripts\setup.ps1`。脚本会先预检，再通过官方 `npx @deepseek-ai/dsh@0.3.0-rc.4` 创建专属 `counselor` profile，安装官方 QQ 通道 `@tencent-connect/dsh-qqbot@0.5.6`、`@tencent-connect/qqbot-nodejs@1.1.0`、本项目插件与 `deploy/counselor-preset`。重复运行幂等，不重建已有 profile、不重复下载；安装失败或缺少条件会明确报错并停止，不会假装成功。**如果是在以前部署过的电脑上换目录后重新部署，或看到 `cannot resolve profile bundle` 报错，先看本节第 5 小节「重新部署失败（旧/损坏 profile）怎么办」**：新版脚本会先备份，再自动修复过期的本地目录链接并保留 QQ 绑定。

#### 3. 启动（以后每次都用）

```powershell
powershell -ExecutionPolicy Bypass -File scripts\start.ps1
```

正常启动会拉起专属 profile，在 `http://127.0.0.1:3080` 启动 DSH 对话页、在 `http://127.0.0.1:43110` 启动确认台，等**本次实例**就绪后自动用默认浏览器打开品牌首页。终端会打印带 token 的 DSH 地址，首次进对话页需要用它；窗口保持打开，按 `Ctrl+C` 才停止。上面的 `-AutoInstall` 只用于首次部署；`start.ps1` 会自动复用已登记的运行时，不会自己重新下载，也无需再运行 `setup.ps1`。

**端口冲突怎么办：** `3080` 或 `43110` 被别的程序占用时，脚本会在启动子进程前明确报错退出，**不会 kill 已有程序，也不会错误打开旧实例的页面**。保留已有 DSH，给本次启动换空闲端口即可，不需要手动设环境变量：

```powershell
# 仅确认台 43110 被占用：换确认台端口（例如已有旧版 DSH 开着时）
powershell -ExecutionPolicy Bypass -File scripts\start.ps1 -ReviewPort 43111

# 3080 也被占用：对话页和确认台都换不同的空闲端口
powershell -ExecutionPolicy Bypass -File scripts\start.ps1 -Port 3081 -ReviewPort 43111
```

`-ReviewPort` 同时决定新实例真正绑定的确认台端口和自动打开的品牌首页；`-Port` 同时决定 DSH Web UI 端口和首页上「进入 Agent 对话」的链接。若提示新选择的端口也被占用，再换一个 `1–65535` 内未被使用的端口，两者不能相同。

成功启动后，窗口会显示品牌首页地址（默认 `http://127.0.0.1:43110/`，上面示例为 `43111`）和带 token 的 DSH Web UI 地址。仅安装 SDK、尚未绑定 QQ 时首页显示「演示模式」；绑定凭据可用后显示「混合模式」。任务列表与最近任务保持只读；真正提交上级通知在 DSH 对话页完成，发送前仍由导员本人确认。首次扫码绑定、把机器人拉进授权临时群必须由你本人完成，脚本不代做；真实群路由可在首页点击「绑定群聊」自动生成，见下一节。专属 preset「辅导员工作流智能体」是默认 Agent 预设，说明见 [deploy/counselor-preset/README.md](deploy/counselor-preset/README.md)。

#### 4. 绑定真实 QQ 群（首次或新增群时）

新机器人在电脑上扫码绑定、并拉进授权的 QQ 测试群后，先在 DSH Web UI 的 QQ 机器人设置中让新机器人能收到群消息（测试阶段可关闭 `requireMention`；至少 `@新机器人` 的消息必须能收到）。然后打开**本项目的品牌首页**（默认 `http://127.0.0.1:43110/`；若用了 `-ReviewPort 43111` 则是 `http://127.0.0.1:43111/`），点击 **「绑定群聊」**：

1. 点「生成绑定码」。页面显示一个 **10 分钟有效**的随机码（如 `K7M4Q9X2`），可反复用于本次配置的多个群；重新生成、点结束或过期后失效。它只保存在本机内存，不写入网页源码或日志。
2. 由**扫描绑定的授权导员本人 QQ**，在对应群真实 `@新机器人` 并发送下表指令。每条只发在它要绑定的那个群；群身份取官方消息里的真实 `group_openid`，不是文字里的群名。

| 要绑定的群 | 在该群里 @新机器人 发送 |
|---|---|
| 上级来源群（可以有多个） | `绑定路由 你的绑定码 来源 上级群1` |
| 本科生目标群 | `绑定路由 你的绑定码 目标 本科生 2025级本科生群` |
| 研究生目标群 | `绑定路由 你的绑定码 目标 研究生 2025级研究生群` |
| 班长目标群 | `绑定路由 你的绑定码 目标 班长 本科生班长群` |

例如绑定码为 `K7M4Q9X2`，就在「上级群1」里发 `@新机器人 绑定路由 K7M4Q9X2 来源 上级群1`。要增加第二个上级来源群，在「上级群2」里发 `@新机器人 绑定路由 K7M4Q9X2 来源 上级群2`；同一个受众也可绑定多个不同群。末尾的群名称只是本机显示用的自定义名称（1–40 字，不能和已绑定群重名），可改成你实际群里叫的名字。

3. 回到首页的绑定页面看进度：每成功一条，页面会出现「上级来源群 / 目标 · 本科生…」状态。程序立即校验并原子写入本机被 `.gitignore` 忽略的 `config/routes.local.json`，当前运行实例热切换到新文件，**不需要重启**；至少绑定一个来源群和一个目标群后显示路由已生效。来源群保持静默是设计预期，不要在来源群等机器人回复，绑定结果只在电脑页面显示。

后台不调用模型解析或授权：绑定码必须正确且未过期，发送者必须是该 profile 的授权导员，群角色只能取上述固定类型，一群只能占一个角色；未授权、错码、过期或格式不对都被静默忽略，也不会进入模型。模型没有改路由的工具。已有合法路由文件中不相关的配置会保留，损坏的路由文件不会被覆盖。若不用向导，也可按下文手工配置 `routes.local.json`；两者使用同一文件，但不要同时编辑。

#### 5. 重新部署失败（旧/损坏 profile）怎么办

**先对照现象。** 在以前部署过 `counselor` 的电脑上移动、重命名、重新下载了仓库，再运行 `setup.ps1`，如果在「4/5 安装依赖」看到类似下面的报错（用户名、盘符和路径会不同）：

```text
Error: dsh: cannot resolve profile bundle "@counselor/notification-workflow" from the dsh installation or C:\Users\<用户名>\.dsh\profiles\counselor; run 'dsh plugin --profile counselor install' if its dependency is not installed
```

另一条本地 bundle `@counselor/agent-preset` 也可能报同类错误。这通常**不是 Node、pnpm、npm 镜像或网络问题，也不是 QQ 发送失败**。常见原因是：旧 `counselor` profile 的 `package.json` 中，本项目两个本地依赖的 `link:` 仍指向之前的仓库目录；当前源码换到了新位置，旧目录已不存在或不再是本项目。DSH 在安装其它包前会先校验已登记的 bundle，于是提前退出。这时还没有发生 QQ 发送，**不要因此删除 profile、清空 `data` 或重装 Node**。

**第一步：直接重新运行新版部署脚本，不用手工删 profile。**

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -AutoInstall
```

- 如果只是本项目本地链接指向旧仓库、链接缺失/悬空、指向了别处，或 `dsh.profile.bundles` 漏登记了本项目组件，脚本会提示「检测到已有 profile 的本项目本地链接/登记需要修复」。它会**先备份**到 `%USERPROFILE%\.dsh\backups\ai-match-agent\counselor-<时间>`（若设置了 `DSH_HOME`，在该目录下），再把两个本地依赖重新指向**当前运行的这份仓库**，然后继续安装并打印「部署后自检通过」。
- 如果只是上次安装到一半（例如刚初始化或只装了 QQ 通道），脚本会提示「上次安装未完成」并补齐缺少组件，不会重建 profile。
- 如果 profile 完好，仍会提示「本地组件完好，复用」，不写新备份，直接幂等通过。
- 自动修复只改 `package.json` 中本项目的两个本地 `link:`、缺失的 bundle 登记和 `node_modules\@counselor` 下的目录链接；**不改 `cordis.patch.yml`，不重建 profile，不复制 `desktop` 的凭据，也不会删除旧仓库目录**。原有 QQ 绑定配置和其他依赖/配置会保留；修复成功后照常运行 `start.ps1`。如果 QQ 官方侧仍要求重新授权，以 QQ 机器人设置页提示为准。

**想自己确认是不是这个原因（只读，不会改文件）。** 在 PowerShell 中运行下面三行；它只显示依赖清单和链接，不会显示 QQ 密钥：

```powershell
$profileDir = Join-Path $env:USERPROFILE '.dsh\profiles\counselor'
Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $profileDir 'package.json')
Get-ChildItem -Force -LiteralPath (Join-Path $profileDir 'node_modules\@counselor') | Select-Object Name, LinkType, Target
```

若曾设置 `DSH_HOME`，把第一行换成该目录下的 `profiles\counselor`。正常情况下，`package.json` 中 `@counselor/notification-workflow` 和 `@counselor/agent-preset` 的 `link:` 都应指向你当前这份仓库（清单里用正斜杠 `/`）；第二条命令应显示两个 `Junction`，目标也都在当前仓库及其 `deploy\counselor-preset`。如果 `link:` 里是旧盘符/旧文件夹、目标列仍显示 `Global\...旧路径`，或第二条命令提示找不到目录/只列出一项/显示的是普通目录，就属于这里讨论的旧 profile 问题。**不要为“验证”去打印或上传 `cordis.patch.yml`、备份目录或 AppSecret。**

**先判断这个 profile 有没有要保留的真实 QQ 绑定。** 只要曾在这个 `counselor` profile 里用手机 QQ 扫码绑定机器人、或收到过由它发出的导员确认卡/群发回执，就按「有真实绑定」处理；如果只是新电脑上首次部署、从未扫码且装到一半报错，才属于可以重新扫码的纯测试 profile。不确定时按「有真实绑定」处理，不要猜。只想看配置里有没有疑似绑定字段而不显示内容，可运行：

```powershell
$patch = Join-Path $profileDir 'cordis.patch.yml'
if (Test-Path -LiteralPath $patch) {
  '疑似已有 QQ 配置（只显示真假）：' + [bool](Select-String -LiteralPath $patch -Pattern 'appId|appSecret|c2cAllow' -Quiet)
}
```

上一条只用于判断，结果不是唯一依据；曾实际扫码/收到确认消息才是更可靠的依据。

**如果脚本明确提示「无法安全自动修复」并停止。** 这不再是单纯换目录：例如 `package.json` 已截断、不是合法 JSON、`dsh.profile.bundles` 结构不对，或者 `node_modules\@counselor` 下本项目包位置被普通文件夹/文件占据而不是可安全替换的目录链接。脚本会在能备份时把现场备份到上面的 `backups\ai-match-agent` 目录，**保留原 profile 不动**后报错退出；若连备份也失败，它会在修改前停止。请按下面分支处理，不要直接运行会跟随链接的递归删除命令。

- **有真实 QQ 绑定，先保留原 profile 和备份。** 不要删除、改名后重建，也不要重新扫码覆盖；先关掉正在使用该 profile 的 DSH/终端，确认当前用户对 profile 目录有读写权限，再重跑同一条 `setup.ps1`。若仍被判定为损坏，保留终端完整报错和备份目录，交给维护者按报错修复 `package.json`/目录权限即可，`cordis.patch.yml` 与绑定无需重配。确实无法修复且允许重新扫码时，才按下面「纯测试/可重新扫码」的改名方式处理；旧目录仍原样保留。
- **纯测试 profile，或确认可以重新扫码。** 关闭正在使用 `counselor` 的 DSH/终端，把旧 profile **改名保留**（不要删除，也不要沿用 `desktop`），然后重新部署：

  ```powershell
  $bareProfiles = Join-Path $env:USERPROFILE '.dsh\profiles'
  $oldProfile = Join-Path $bareProfiles 'counselor'
  $keepName = 'counselor.broken-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
  if (Test-Path -LiteralPath $oldProfile) {
    if (Test-Path -LiteralPath (Join-Path $bareProfiles $keepName)) { throw '保留名已存在，请换一个目录名后重试。' }
    Rename-Item -LiteralPath $oldProfile -NewName $keepName
    Write-Host "旧 profile 已原样保留为 $keepName"
  }
  ```

  若设置过 `DSH_HOME`，上面第一行应改为该目录下的 `profiles`。再运行 `powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -AutoInstall`。新生成的 `counselor` 是全新 profile，**必须按第 3 步重新扫码绑定**；旧配置仍在改名目录及自动备份里，不是已经恢复绑定。若新路径仍无法部署，可把**完整仓库**解压或 clone 到简单的本地路径（例如 `C:\ai-match-agent`）后重试，不要只搬 `scripts` 文件夹。

备份目录与旧 profile 都可能含 QQ AppSecret、OpenID 等本机敏感信息：只留在本机、不要提交 Git、发群或交给他人；确认部署正常后可按自己的隐私要求保留或删除备份。自动备份用于留证和回退，不是可直接启动的新 profile。

### 3.1 环境

- Windows，本机运行；已验证 DSH `0.3.0-rc.4`（Desktop profile `desktop`），Node 命令环境 `v26.8.2`（DSH 内嵌 Node 也可运行）。
- 代码要求 Node `>=24`（使用内置 `node:sqlite`）；**没有第三方 npm 运行时依赖**，无需 `npm install`。
- 推荐用 `scripts\setup.ps1`（见 3.0）以本地目录方式把仓库插件与专属 preset 装进专属 profile（默认 `counselor`），不硬编码任何盘符或用户名。手动安装等价于 `npx @deepseek-ai/dsh@0.3.0-rc.4 plugin --profile counselor add <仓库绝对路径>`。不要修改 DSH 安装目录或 app.asar。
- 真实 QQ 路径只使用官方 `@tencent-connect/dsh-qqbot` 和官方 `@tencent-connect/qqbot-nodejs`；不启动第二个 WebSocket，不实现/使用第三方个人 QQ 协议。

### 3.2 本地路由与真实配置边界

- 公开模板 `config/routes.json`、`config/routes.mock.json` 仅含虚构 `mock:` 渠道。本机真实路由、真实群 OpenID 只在被 `.gitignore` 排除的 `config/routes.local.json`；存在时 `index.js` 默认优先读它。**不要把真实路由写入公开文件。**
- 自动入口只认当前路由中 `kind:"source"`、`adapter:"qq"` 且 `channelId` 等于官方会话反查到的 `group_openid` 的群。目标群、陌生群、非 QQ 来源都不会进入工作流；mock 路由只用于离线演示/测试。
- 真实 QQ 凭据只存在 DSH 本机 profile 的官方 `im-qqbot` 配置中；本项目 `src/qq-credentials.mjs` 运行时只读，不落盘、不打印。AppSecret、真实 OpenID、真实 msg_id、SQLite/日志均不提交。

### 3.3 官方 QQ 插件访问加固（本机操作）

本机已通过官方插件自身的 `lib/setup/persist.js` 写入器更新 profile，而不是手工改其源码/安装包：

- `access.c2cMode: allowlist`，仅保留官方绑定写入的导员 c2c OpenID；
- `access.groupMode: allowlist`，`access.groupAllow` 精确等于 `routes.local.json` 中授权的四个临时群 `group_openid`（上级群1为来源，下级群1/2/3为输出目标）；
- `access.commandMode: disabled`，群/私聊斜杠命令关闭；`requireMention: false` 保留以接收源群非 @ 通知，但在群内由本项目入口守卫接管。

这些真实名单是**本机 profile 状态**，不在仓库模板中。换机/重装时应在官方 QQ 机器人设置页或使用其配置接口重新设置，不要复制别人的 OpenID。该加固只把接入范围限制在临时群；正式比赛部署时仍不应让机器人进入真实学生群。

### 3.4 对话与手动入口

QQ 来源群直接发送符合格式的通知文本（或 `#通知 ...`）即可走自动入口。桌面端仍可手动验证工作流工具，例如：

```text
请把下面这条上级群通知交给通知分发工作流，先给我确认卡片，不要发送。
（粘贴虚构模拟通知原文；本轮只用虚构数据）
```

桌面手动 `notify_prepare` 返回本机 `http://127.0.0.1:43110/r/...` 卡片（模拟任务可打开）；真实 QQ 任务则返回确认状态并由机器人私聊导员发送纯文本确认卡。后续可让智能体调用 `notify_status`、`notify_revise`、`notify_cancel`、`notify_review_link`、`notify_routes`；这些工具自身不直接发送群消息。

**导员定向群发（v0.3.0）**：仅授权导员的 QQ c2c 会话可用。可直接私聊机器人，例如：

```text
请把下面这条消息发到各班班长群：
各位班长：今晚7:30在辅导员办公室开短会，请准时参加，并带上班级记录本。—— 导员
```

c2c Agent 会把要发的原文放入 `message_text`、把导员明确说出的目标群放入 `target_groups`，调用 `notify_prepare_direct`。目标群只能按当前路由的实际 target 配置解析（全名、常用简称、括号别名或 id；未知/歧义/来源群/未授权主动发言全部拒绝），不靠模型猜 channelId。正文由工作流逐字锁定发送，不经抽取/文案模型改写、不追加来源行；需在私聊确认卡核对目标群与正文后回复“确认发送 六位码”才发。没有确认前不发送。真实多群/正文超长等本轮只做自动测试，尚未做新的真实发送验收；真实只验证了上一条上级通知路径（4 次成功）。

### 3.5 离线演示与测试

```powershell
Set-Location <本仓库目录>    # 例如 C:\path\to\ai-match-agent，或先 cd 到仓库根目录
node scripts/demo.mjs
node scripts/eval-routing.mjs
node --test --test-isolation=none --test-reporter=spec tests/*.test.mjs
```

- `demo.mjs` 只写 `data/demo/`，模型是明确标注的 replay 回放，发送是 mock；不连接 QQ、不调用真实模型。
- `eval-routing`：20/20 是预给定抽取字段上的确定性路由结果，不含模型识别准确率。
- JavaScript 自动测试当前 **69 项：68 通过 + 1 个需本机 routes.local 的真实路由项跳过**；含绑定指令/多来源/安全拒绝/守卫集成/绑定网页 6 项新回归。`plugin.test.mjs` 同时断言守卫注册带 `global:true` 与 `prepend:true`。PowerShell 可能拦截 `npm.ps1/.ps1`，脚本调用请用 `.cmd` 或 Bypass；`package.json` 提供等价脚本 `test`、`test:runtime`、`test:profile`、`demo`、`eval:routing`、`review`。`npm run test:runtime`（或直接 `powershell -ExecutionPolicy Bypass -File tests/runtime.ps1`）运行便携运行时离线回归（版本/路径/描述文件/拒绝覆盖），不联网下载。
- `npm run test:profile`（或 `powershell -ExecutionPolicy Bypass -File tests/profile.ps1`）运行**旧/损坏 counselor profile 的部署修复离线回归**（116 条断言）：首次无 profile；完好重跑幂等且无备份；旧仓库 path/悬空/错误/缺失 junction；仅 manifest 过期；漏登记 bundle；安装到一半续装；截断 JSON、错误结构、普通目录拒绝覆盖；仓库路径含空格和中文；自动备份含旧配置且保留 `cordis.patch.yml` 与其它绑定状态；修复后本地组件可解析、`setup.ps1` 后置自检通过。只用系统临时目录和确定性假 DSH CLI，不联网、不调用真实 QQ、不读取或修改本机真实 `counselor`/`desktop` profile。真实 DSH `0.3.0-rc.4` 的隔离实跑证据见[验证记录第 18 节](docs/VERIFICATION.md)。
- 修改已安装插件文件后，用本机 DSH 的插件管理 `set_plugin(target="include:counselor-notification-workflow", enabled=true)` 重新组装/重载；不要修改 app.asar。

## 4. 配置模板

### 4.1 路由：`config/routes.json` / 本机 `routes.local.json`

字段：`groups[]` 的 `id`、`name`、`kind`（`source`/`target`）、`channelId`（真实群用 `group_openid`，不是 QQ 群号）、`adapter`（`mock`/`qq`）、`proactiveAllowed`、`target.maxChars`、`style`；`rules[]` 的 `id`、`name`、`enabled`、`matchAny`、`targets`、`reason`。

匹配语料 = 原文 + 模型抽取的 `audiences` + `actions`，不含模型目标群建议。多条规则取并集并保留依据；无命中仍可生成无自动候选的卡片让导员人工选目标。已生成的卡片使用当时快照，之后改路由不影响旧修订。真实发送前还要求目标 `proactiveAllowed:true`，当前临时目标群已由用户授权。

### 4.2 插件配置

`cordis.patch.yml` 当前为 `{}`，使用默认值；[config/plugin.example.json](config/plugin.example.json) 是字段示例，不自动加载。

| 键（可选） | 默认 | 说明 |
|---|---|---|
| `dataDir` | `<项目>/data` | SQLite、JSONL 日志、模拟发件箱；也可 `COUNSELOR_DATA_DIR` |
| `routesFile` | 本机 `config/routes.local.json` 存在则优先，否则 `config/routes.json` | 也可 `COUNSELOR_ROUTES_FILE` |
| `operator` | 路由 `operatorDefault`（导员） | 台账操作人显示名；也可 `COUNSELOR_OPERATOR` |
| `adapter` | `auto` | `auto`/`both` 有官方 SDK 时加载 mock+qq；`mock` 仅模拟；`qq` 强制真实；非法值拒绝激活 |
| `reviewPort` | `43110` | 仅回环的确认台端口；也可 `COUNSELOR_REVIEW_PORT`；同一 data 只运行一个确认服务 |
| `dshUrl` | `http://127.0.0.1:3080` | 品牌首页「进入 Agent 对话」指向的 DSH Web UI 地址；也可 `COUNSELOR_DSH_URL` |
| `startReviewServer` | `true` | false 不内嵌确认台（真实任务正常路径仍走 QQ 私聊） |
| `model.provider` / `model.model` | 当前 DSH `agentDefaultModel`（实测 `deepseek-account` / `deepseek-flash`） | 抽取与分群文案；不直接管理模型 API Key |
| `model.timeoutMs` / `model.maxAttempts` / `model.maxTokens` | `180000` / `2` / `6000` | 超时、校验失败重试、输出上限 |
| `debug` | `false` | 脱敏事件同时打印控制台 |
| `counselorOpenId` | 不配置；只读官方 c2c 白名单第一位 | 真实私聊确认目标的运行时解析；不要把真实值写入仓库 |

本项目不保存 AppSecret 或模型密钥；真实发送由官方 SDK 完成，凭据来源与掩码状态只写本机日志元数据。

## 5. 九个工具与状态含义

| 工具 | 作用 | 是否改变任务/发送 |
|---|---|---|
| `notify_prepare` | 手动/显式入口：判定/抽取 → 路由 → 分群文案 → 待确认 | 新建 pending；**从不直接发送** |
| `notify_prepare_direct` | **仅授权导员 c2c**：导员原文 + 明确目标群 → 定向发送待确认任务并私聊发确认卡 | 新建 pending；原文锁定不改写；**从不直接发送** |
| `notify_status` | 按 `task_id` 查抽取、依据、文案、逐群回执；不传列最近任务 | 只读 |
| `notify_revise` | 修改 pending 目标群/文案或为新增群生成；轮换令牌 | 新修订、旧版本失效；不发送 |
| `notify_cancel` | 取消 pending | pending → cancelled；幂等 |
| `notify_review_link` | 为已有任务生成新本地卡片链接 | 旧链接失效；不发送 |
| `notify_routes` | 查看群、规则、可编辑文件 | 只读 |
| `notify_private_confirm` | 仅在授权导员 c2c 中，按码确认 pending 真实任务 | 同一状态机发送；桌面/群聊调用拒绝 |
| `notify_private_cancel` | 仅在授权导员 c2c 中，按码取消 pending 真实任务 | 仅取消，不发送 |

没有模型可调用的 `notify_confirm`、`notify_send`、`notify_retry`。网页确认/重试只由回环 HTTP POST 触发；真实 QQ 私聊确认需平台来源身份与白名单双重校验。`notify_prepare_direct` 在桌面/群聊/其他 c2c 调用一律拒绝；只保留确认工具做真实发送。九工具是桌面/私聊/手动入口能力；**普通群消息的正常路径由 `agent/pre-step` 守卫直接调用工作流，不会让群模型调用这些工具**。

`tasks.status`：`pending_confirmation`（待确认）→ `cancelled` 或 `sending` → `sent`（全部成功）/`partially_sent`（部分失败或未知）/`send_failed`（零成功且无未知）/`delivery_unknown`（零成功且有未知）。超时/网络/SDK 非结构化异常/进程中断保守记 `unknown`，永不自动重发；只有明确可重试失败项可手工重试。错误码：`RATE_LIMITED`、`PERMISSION_DENIED`、`PROACTIVE_NOT_ALLOWED`、`MESSAGE_TOO_LONG`、`COPY_TOO_LONG`、`QQ_API_ERROR`、`NETWORK_UNCERTAIN`、`TIMEOUT_UNCERTAIN`、`PROCESS_INTERRUPTED` 等，详见[实现说明](docs/IMPLEMENTATION.md)。

## 6. 已知限制与下一步

1. **群入口静默需要动态置顶（v0.3.3）**：DSH 多个内建 pre-step 监听器（time-context、tool-todo、action-cards 等）也使用 prepend，单纯在插件加载时注册一次在最外层，HMR/重载后仍可能被排在它们内层；外层曾把空 decision 追加成系统提醒，使群 Agent 运行并基于旧历史向来源群回复。v0.3.3 每次收到 `agent/inbox/inserted` 与 `agent/status:running` 都把同一守卫重新 prepend 到队首（不修改其他插件）。该修复经自动测试、重载，并于 2026-12-20 由用户真实复测通过（见第 12 节）；建议来源群同时采取平台侧的只读/少发言权限作纵深防御，但若平台只限制“主动发言”则未必拦得住被动回复，不能替代应用层守卫。
2. **真实入站 QQ msg_id 仍未接入**：当前幂等键是 DSH 消息 id（`dsh-msg:*`），只能防同一 DSH 消息重放；QQ 重投/重启后的真实平台防重等待官方入口层提供原始入站 id。
3. **确定性闸门是保守规则**：未覆盖的正式写法可能被静默漏掉（用 `#通知` 显式触发）；像通知的边界文本仍交模型复核。需建立 20–30 条虚构/脱敏通知与干扰样本做真实 `deepseek-flash` 质量/安全评测并调阈值；目前只有基线冒烟与规则评测。
4. **真实多目标已实测；真实失败分支未实测**：v0.3.2 及 v0.3.3 两次三目标任务均真实验收成功（每个目标不同文案、各有真实 `sent` 回执，共 6 条目标回执）。真实 QQ 的频控、权限不足、过长、网络失败等异常目前仍只有基于官方错误形态的模拟单测；没有真实失败分支验收。
5. **导员定向群发的正常路径已真实验收；定向异常分支仍待补测**：v0.3.1 核对真实私聊指令由 c2c Agent 调用 `notify_routes`→`notify_prepare_direct`，锁定原文逐字一致、无来源行，经确认卡与本人确认后真实发送成功（当时第 5 个真实 `sent` 任务）。仍需真实验证：定向任务取消零发送、修订重发新卡旧版本失效、同一原文发送到多个目标群与隔离、超长原文拒绝；不可把正常路径通过扩大成所有异常分支均已实测。真实入站 QQ msg_id 幂等、20–30 条实时模型评测仍未做。
6. **纯文本通知**：图片、附件、语音、合并转发等不自动识别；官方信封解析失败会 fail-closed。多截止时间只抽主要一个其余写不确定项；过短/过长不走模型。
7. **模型与合规**：只有少量虚构通知冒烟；模型可能保守添加“以原通知为准”等措辞，必须先经导员核对。不要输入真实学生敏感信息；比赛提交前脱敏并清理本机 DB/日志/路由。
8. **范围**：单机单导员确认、无多角色会签/公网部署；不做完整周报/催办/其他工作流。网页确认台仅回环备用，手机确认依赖 QQ 私聊。`docs/screenshots/` 是早期 replay 网页截图，不是 QQ 私聊证据。

## 7. 文件导航

- [作品说明](docs/SUBMISSION.md)：定位、原创贡献、已验证范围和评审导航。
- [实现说明](docs/IMPLEMENTATION.md)：模块边界、确定性入口、状态机/幂等/异常恢复、数据字典、安全模型。
- [验证记录](docs/VERIFICATION.md)：测试口径与结果、真实 QQ 基线、v0.2.0 更新、v0.2.1 真实事故与复测通过、v0.3.0 定向发送自动测试与 v0.3.1 真实验收、v0.3.2 三目标实发、v0.3.3 修复与真实复测（最新看第 12 节）。
- [第三方依赖与许可](THIRD_PARTY_NOTICES.md)、[版本规则](VERSIONING.md)、[变更记录](CHANGELOG.md)。
- 核心：`index.js`、`src/notice-gate.mjs`（新入口守卫）、`src/workflow.mjs`（状态机）、`src/dsh-tools.mjs`、`src/adapter-qq.mjs`、`src/adapter-mock.mjs`、`src/model-dsh.mjs`、`src/model-replay.mjs`、`src/routes.mjs`、`src/routing-eval.mjs`、`src/schema.mjs`、`src/prompts.mjs`、`src/qq-origin.mjs`、`src/qq-credentials.mjs`、`src/qq-approval.mjs`、`src/db.mjs`、`src/review-server.mjs`、`src/review-ui.mjs`。
- 部署：`scripts/setup.ps1`（主流程）、`scripts/profile.ps1`（已有 profile 的只读检查、备份与本地链接修复）、`scripts/runtime.ps1`（便携运行时）、`scripts/start.ps1`；对应的离线回归为 `tests/runtime.ps1`、`tests/profile.ps1`、`tests/fake-dsh-cli.cjs`。
- `config/`、`samples/`：可编辑路由模板、虚构通知样例、回放 fixture、20 条路由评测样例、配置示例。
- `tests/`、`scripts/`：自动化测试、离线演示、路由评测、独立确认服务。
- `D:\dsh\HANDOFF.md`（仓库外本机交接）与 `D:\dsh\designs\counselor-workflow-agent-2026-12-16.md`（设计回填）不进公开仓库。

## 8. 真实 QQ 基线（v0.1.0 验证，v0.2.x 保留）

- 官方 `dsh-qqbot@0.5.6` 扫码绑定、群配置“获取群内全部消息/主动发言”后，上级群非 @ 虚构通知进入 DSH 群会话；真实模型抽取/路由/生成临时目标群文案；来源群由 `model-prefs.json` 反查，不靠模型猜。
- 真实发送 3 次均 `sent`：一次本机网页确认、一次旧版私聊码、一次 6 位纯数字码。每次有真实 QQ `msg_id`、时间、操作人、审批与发送记录，只存在本机 SQLite；旧 mock pending 不涉及真实发送。
- `QqBotAdapter` 动态加载官方 REST 客户端，不调用 `start()`、不另开 WebSocket；私聊确认卡只发授权导员，不发群；来源群不再出现文案/确认码。
- 上述真实证据产生于 v0.1.0 的 Agent 调工具路径。v0.2.x 改为确定性 `pre-step` 直接入口后，v0.2.1 修复经用户真实群复测通过，新增第 4 次真实成功回执；v0.3.0 导员定向原文路径经真实私聊指令、确认卡、本人确认后发送成功，成为第 5 次真实成功回执；v0.3.2 三目标不同文案发送和 v0.3.3 真实复测见 [验证记录](docs/VERIFICATION.md) 第 11–12 节。截至 2026-12-21 的只读快照：真实 QQ `sent` 任务 7、`send_log sent` 11。

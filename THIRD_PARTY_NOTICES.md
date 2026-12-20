# 第三方依赖、参考与许可说明

更新日期：2026-12-20（v0.3.2）

## 1. 本项目自己实现的部分

`@counselor/notification-workflow` 的工作流服务、模型提示词与 JSON 校验、确定性路由、SQLite 状态机、幂等发送/重试/中断恢复、模拟适配器、本地确认卡片、DSH Host 插件、测试和全部中文文档均为本次原创实现，采用 MIT License（见 [LICENSE](LICENSE)）。

本项目**没有复制、打包或修改** `@tencent-connect/dsh-qqbot`、`zaofan-make/dsh-qqbot`、AstrBot、NoneBot、NapCat、Lagrange、OneBot 或任何 QQ 协议实现的源代码。`zaofan-make/dsh-qqbot` 的克隆未完成，最终交付不包含其代码。第 3 节保留了初版只读调研的历史；真实依赖关系以第 6、7 节为准。v0.2.0 的入口守卫只监听 DSH 公开的 `agent/pre-step` 事件并调用本项目自身服务，没有修改官方插件/SDK 文件。

## 2. 运行时依赖

| 组件 | 用途 | 来源/许可 | 是否随交付分发 |
|---|---|---|---|
| Node.js 内置模块（`node:sqlite`、`node:http`、`node:crypto` 等） | SQLite、回环 HTTP、随机令牌、哈希、文件操作 | Node.js，MIT；使用本机 Node 运行时 | 否 |
| DSH `0.3.0-rc.4` Host 服务（`ctx.tools.register`、`ctx.llm.stream`、`ctx.effect`） | 让工作流以本机 DSH 插件方式运行，并复用当前账号模型 | DeepSeek Harness，MIT；本机已安装 | 否 |
| `@counselor/notification-workflow` | 本项目 | 原创，MIT | 是 |

本项目 `package.json` **没有第三方 npm 运行时依赖**，没有安装步骤，也没有 `postinstall` 等安装脚本。模型来自用户现有 DSH 配置的 `deepseek-account/deepseek-flash`；本项目不保存模型凭据，也不另行调用外部模型服务。

## 3. 只作资料参考的上游项目

### 腾讯官方 `@tencent-connect/dsh-qqbot`

- 仓库：<https://github.com/tencent-connect/dsh-qqbot>
- 许可：MIT
- 本轮读取了 main 分支说明与源码（浅克隆时 HEAD 为 `0f84f1f5610cfae8a24ea3c9ac2a280ac8e762a7`，包版本 `0.5.6`），用于确认官方插件声明的群聊/主动推送/审批能力、工具注册写法和 `ctx.llm.stream` 的公开调用方式。
- 结论：当时 profile 未安装该插件，本机也没有 QQ 凭据。它没有被作为依赖打包，也没有被声称已完成真实验证。后续真实接入时应保留其 MIT 版权与许可声明。

### 参考 fork `zaofan-make/dsh-qqbot`

- 仓库：<https://github.com/zaofan-make/dsh-qqbot>
- 提示中的许可为 AFL-3.0。仅尝试过只读克隆，未取得可用源码、未复制任何内容，也未整包或局部引入。本项目不使用其代码。

## 4. 数据、图标和截图

- `samples/`、`config/demo.fixture.json`、`config/routing-cases.json` 中的通知、群、人物和电话均为虚构模拟数据；没有使用真实学生资料。
- `icon.svg` 与 `docs/screenshots/` 界面截图是本次原创制作的界面素材，不含第三方图标库或外部字体文件。页面字体使用系统字体回退。
- 截图由本机 headless Chrome 渲染本地确认台生成，展示的是带“模拟发送”标识的演示任务。

## 5. 竞赛通知与设计资料

本次没有重新加载完整比赛通知 PDF；工作依据是用户提供的任务提示和既有设计草稿，未从外部素材复制内容。

## 6. v0.1.0 真实 QQ 接入后的依赖说明（2026-12-20）

- 官方 `@tencent-connect/dsh-qqbot@0.5.6` 已由用户安装并绑定到本机 DSH profile（MIT）。本项目不打包其代码，只通过 DSH 工具/会话及官方插件已保存的配置协作。
- 真实 `QqBotAdapter` 在运行时从当前 profile 动态加载官方 `@tencent-connect/qqbot-nodejs@1.1.0`（MIT）的 `QQBot` 做官方 REST 发送；不修改、不复制 SDK，不启用第二 WebSocket。第三方包及凭据不随仓库提交，后续分发安装时按其 LICENSE 保留声明。
- 本项目仍未使用 `zaofan-make/dsh-qqbot`、AstrBot、NoneBot、NapCat、Lagrange、OneBot 等代码或协议。真实群 OpenID、导员 OpenID、AppID/AppSecret、运行日志和消息回执均不属于仓库内容。

## 7. v0.2.0 确定性入口与访问白名单（2026-12-20）

- 使用安装版 DSH `0.3.0-rc.4` 的 Host 事件契约 `agent/pre-step` 在模型前接管 QQ 群回合；这是对公开插件扩展点的使用，没有复制/打包 DSH 源码。
- 官方 `@tencent-connect/dsh-qqbot@0.5.6` 的访问控制由该插件自身实现；本项目只在本机通过其官方持久化模块保存群/私聊白名单与命令关闭配置，未打补丁、未复制其源码。其 `model-prefs.json` 与 profile 配置仅在本机运行时只读。
- 官方 `@tencent-connect/qqbot-nodejs@1.1.0` 仍仅用于官方 REST 发送（群文本/导员私聊确认卡），不另起第二 WebSocket。官方插件/SDK 的许可和版权归其作者；它们未随本项目仓库分发，部署时按各自包内 LICENSE 保留。
- v0.2.1 仅调整本项目自身对 DSH `agent/pre-step` 的注册选项（`prepend:true`，使用 Cordis 公开事件选项），不修改 DSH/官方插件依赖代码。
- v0.3.0 导员定向群发仅扩展本项目自身工具/工作流/路由解析与确认卡；仍复用既有官方 SDK REST 发送，无新增第三方依赖或协议实现。

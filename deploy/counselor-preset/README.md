# 辅导员工作流智能体 · 专属 Agent preset

这是一个 DSH **bundle**（`@counselor/agent-preset`），只包含一个 `cordis.patch.yml` 补丁层，向 DSH 注册：

1. 一个 `@deepseek-ai/dsh-agent-preset` 预设，`id=counselor`、名称「辅导员工作流智能体」，persona 说明其角色、工作流入口与最小工具范围（不开放 shell/文件/网页工具）；
2. 一条 `agent-preset-registry` 覆盖，把 `counselor` 设为所在 profile 的默认 Agent 预设。

它不包含任何运行时代码、密钥或账号。引用的 `agent-preset`、`persona`、`compaction-*` 插件都来自 DSH 安装本身，因此本 bundle 没有第三方依赖。

## 安装

由仓库根目录的 `scripts/setup.ps1` 自动以本地目录方式安装到专属 profile（默认 `counselor`）。手动安装等价于：

```powershell
npx --yes @deepseek-ai/dsh@0.3.0-rc.4 plugin --profile counselor add <本目录的绝对路径>
```

安装后启动该 profile，Web UI 的新会话默认即为「辅导员工作流智能体」；也可在「设置 → Agent 预设」里手动切换。官方 QQ 机器人若要固定使用该 preset，可在其配置里把 `preset` 设为 `counselor`（由 QQ 机器人自身的设置页或配置接口完成，本 bundle 不代写凭据）。

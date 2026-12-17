<div align="center">

# dsh-mcp-workbench

**由插件自有配置管理 MCP 服务器，并通过 DSH 官方 MCP client 连接、同步工具和真正删除连接。**

*插件持有服务器清单；官方 client 仍负责传输、重连与工具注册。配置存于 `$DSH_HOME/mcp-workbench/servers.json`，密钥存 DSH credentials。*

> **这是个人 fork。** 基于 [PerryLink/dsh-mcp-panel](https://github.com/PerryLink/dsh-mcp-panel) 修改，仅供本人使用；上游的作者与维护归 PerryLink，本仓库与其无隶属关系，也不提供官方支持。

[![DSH Market](https://raw.githubusercontent.com/2BingLing/dsh-market/master/assets/readme/badge-listed-zh.svg)](https://dsh.market/)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![DSH plugin](https://img.shields.io/badge/dsh--plugin-✅-green)](https://github.com/topics/dsh-plugin)
[![Node](https://img.shields.io/badge/node-%5E22.19%20%7C%7C%20%3E%3D24-brightgreen.svg)](#)


```sh
dsh plugin --profile <name> add github:2239058652/dsh-mcp-workbench
```


</div>

---

**📖 生态实测知识库**（实测数据，不是营销）：[插件开发指南 · 选型实测数据 · 维护取舍判据](https://perrylink.github.io/dsh-plugin-guide/)。

<!-- star-cta -->
## Install & uninstall

- **git 通道**（最新 `main`）：`dsh plugin --profile web add github:2239058652/dsh-mcp-workbench` —— `prepare` 脚本只用生产依赖构建。
- **npm 通道**：本 fork 没有发布到 npm（`dsh-mcp-workbench` 在 npm 上不属于这个仓库），请用上面的 git 通道。
- **tarball 通道**：在本仓库 `pnpm pack`，再 `dsh plugin --profile web add ./dsh-mcp-workbench-<version>.tgz`。
- **卸载**：从 `cordis.patch.yml` 移除 `mcp-workbench` 行（web 面板热重载），从 profile 的 `node_modules` 删除本包，并用 `dsh web --dump-config` 确认没有残留的 `mcp-workbench` 行。

## What is dsh-mcp-workbench?

由插件自有配置管理 MCP 服务器，并通过 DSH 官方 MCP client 连接、同步工具和真正删除连接。

插件存储并管理 MCP 配置；`McpClientHost` 负责实际连接和工具生命周期。当前 profile 的旧 `dsh-mcp-client` 行已迁入 workbench；后续旧 profile 行需要先由用户通过 profile 配置方式移除，再在 workbench 中添加，面板不再提供迁移操作。

![dsh-mcp-workbench 工作流图：安装 → 打开面板 → 操作。](docs/assets/dsh-mcp-workbench-flow.svg)

*工作流概览：安装 → 打开面板 → 操作。下面的示例使用实际命令面。*


*同一次运行，动图版。*

## Compatibility

| 维度 | 状态 |
|---|---|
| 宿主 | DSH `0.3.0-rc.1` 至 `0.3.x`；需要启用官方 `@deepseek-ai/dsh-mcp-manager`，由其提供唯一 `mcpClientHost`。 |
| Node | `^22.19.0 \|\| >=24.0.0` |
| 平台 | Web GUI（双面：Host + 浏览器） |
| 模型 | 任意（面板只读；仅 `/mcp` 输出对模型可见） |

## What you get

`dsh-mcp-workbench` 是 MCP 管理器：服务器配置属于插件自己的 JSON 数据，连接与工具注册委托给 DSH 官方 MCP Host。

- **`/mcp` 命令** —— 每 server 一行：transport、目标、工具数、连接状态（来自上游 seam；未观测时如实显示 `unknown`）、最近错误、重连计数——模型可读、会话日志可重建、五种输出语言。
- **`/mcp <server> tools`** —— 模型可见的 `mcp__*` 工具名与描述。
- **`/mcp <server> health`** —— 派生自愈建议（ENOENT → 依赖缺失、ECONNREFUSED、超时、401/403/404、DNS、限流、重连耗尽…）；退出码 / stderr 尾部如实标注*待官方支持*。
- **`/mcp <server> call <tool> [json]`** —— 经**官方工具管线**（`ctx.tools.execute()`）试用调用；pre-execute 权限策略、审批、guard、post-execute 全部生效。
- **左侧栏 → MCP 页** —— 服务器列表与弹窗（详情、工具试用、资源浏览、诊断）、server CRUD、刷新与重连、探测。
- **Server CRUD** —— 新增/编辑保存到 `$DSH_HOME/mcp-workbench/servers.json` 并通过官方 `McpClientHost` 挂载；删除会关闭连接、注销工具并从文件移除。
- **服务器管理** —— 列表上直接编辑、启用/停用和删除。删除会断开连接并从插件存储移除；停用会持久保存状态并注销连接工具。
- **Resources 浏览** —— 经官方 `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource` 工具只读列出资源、模板与 URI 读取（由上游 `@deepseek-ai/dsh-mcp-resources` 服务桥接）；结果只显示在本页、绝不进入模型上下文。
- **工具试用** —— 在服务器弹窗里对任意 `mcp__*` 工具就地填参、调用、看结果；按 `trialMaxResultChars` 截断；仅面板可见、永不进入模型上下文。

## Architecture: plugin owns config, DSH owns connections

[`@deepseek-ai/dsh-mcp-client`](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/mcp/mcp-client) 仍是唯一传输实现。workbench 依赖官方 `@deepseek-ai/dsh-mcp-manager` 并复用它创建的唯一 `McpClientHost`，挂载自有持久化配置；Host 连接服务器、同步工具并注册 `mcp__<server>__<tool>`。密钥放在 DSH credentials，配置文件仅保存 credential 引用。未启用官方 manager 的 profile 中，本插件不会激活。

```text
                    ┌────────────────────────────────────────────┐
 profile            │  cordis.yml / cordis.patch.yml             │
 组合（每个         │   - id: mcp-github                          │
  server 一行，     │     name: '@deepseek-ai/dsh-mcp-client'     │
  手写）            │     config: { serverName, transport, … }    │
                    │   - id: mcp-panel                           │
                    │     name: dsh-mcp-workbench   ◄── 本插件        │
                    └───────────────┬────────────────────────────┘
                                    │
        ┌───────────────────────────┴───────────────────────────┐
        │                                                        │
   ┌────▼──────────────┐        ┌───────────────────────────┐    │
   │ @deepseek-ai/dsh- │        │ dsh-mcp-workbench（控制台）    │    │
   │ mcp-client        │        │                           │    │
   │ • 传输连接        │        │ • /mcp 命令               │    │
   │ • 工具同步        │        │ • 左侧栏 → MCP 页：       │    │
   │ • mcp__* 工具     │◄──────►│   CRUD、工具试用          │    │
   │ • mcp/status seam │ 状态   │ • 健康诊断                │    │
   └───────────────────┘        │ • 探测、能力一览          │    │
                                └───────────────────────────┘    │
```

workbench 通过官方 Host 管理连接和读取状态。服务器 CRUD 与启停都由插件自有存储负责；插件不会写入或删除 profile 配置文件。

## Console vs. hand-written cordis.yml

| | 手写 cordis.yml | dsh-mcp-workbench 控制台 |
|---|---|---|
| 添加服务器 | 改 YAML，注意缩进与引号 | 表单写入插件 JSON store，再由官方 Host 挂载 |
| 修改服务器 | 改 YAML，重启/热重载 | 先关闭旧实例，再替换记录并挂载新配置 |
| 删除服务器 | 删掉该行 | 删除插件记录并关闭连接、注销工具 |
| 查看状态 | 翻日志 | 徽章 + 重连次数 + 最近错误，来自 `mcp/status` seam 实时数据 |
| 试用工具 | 让模型调用 | 弹窗内试用 → 官方 `ctx.tools.execute()` 管线（权限与审批全程生效） |
| 排查故障 | grep 日志 | `/mcp <server> health` 派生自愈建议 |
| 启停服务器 | 修改配置并重启 | 列表直接启用/停用，状态保存在插件数据文件 |

托管服务器配置位于 `$DSH_HOME/mcp-workbench/servers.json`；密钥由 DSH credentials 管理，官方 Host 负责连接行为。

## Quick start

```sh
dsh plugin --profile web add github:2239058652/dsh-mcp-workbench
```

```sh
# 1. 把 bundle 安装进 profile
dsh plugin --profile web add github:2239058652/dsh-mcp-workbench


# 2. 重启并校验该行
dsh --profile web --dump-config | grep -A3 'id: mcp-panel'
```

随后打开**左侧栏 → MCP**，或运行：

```text
/mcp
/mcp everything tools
/mcp everything health
/mcp everything call echo '{"message": "hi"}'
```

### 示例

以下为插件真实入口；安装后调用一个即可。

#### 详细示例

**命令**

~~~sh
/mcp github tools
~~~

**输出**

~~~text
Tools of "github" (1, model-visible public names):
- mcp__github__create_issue — Create a new issue in a GitHub repository
~~~

*来源 `plugins/dsh-mcp-workbench/tests/command.spec.ts:99-110; renderer at src/command.ts:352-360`*

#### 失败分支

**输入**

~~~text
/mcp nope tools
~~~

**输出**

~~~text
Unknown MCP server "nope" (configured: github)
~~~

*来源 `plugins/dsh-mcp-workbench/src/command.ts:104-105; plugins/dsh-mcp-workbench/tests/command.spec.ts:152-157`*

#### 简短示例

- `/mcp <server> tools`
- `/mcp <server> health`

## Configuration

所有可调项都是 Schemastery `Config` 字段（可从 cordis.yml 覆盖）。`cordis.patch.yml` 逐键内联注释。

| 键 | 默认值 | 含义 |
|---|---|---|
| `probeEnabled` | `true` | 注册 `mcp_probe` 后台任务工具（结果仅面板可见） |
| `probeTimeoutMs` | `10000` | 单次探测超时（ms） |
| `maxProbes` | `10` | 面板展示的探测记录数 |
| `refreshIntervalMs` | `0` | 建议的面板刷新间隔（ms）；`0` = 按需 |
| `outputLanguage` | `en` | `/mcp` 输出语言：`en \| zh \| es \| pt \| hi` |
| `passiveProbeEnabled` | `false` | 周期性探测 streamable-http 服务器 |
| `passiveProbeIntervalMs` | `60000` | 被动探测间隔（ms） |
| `trialEnabled` | `true` | 工具试用（MCP 页面 + `/mcp call`） |
| `trialTimeoutMs` | `120000` | 每次试用调用的面板侧截止时间（ms） |
| `trialMaxResultChars` | `60000` | 试用结果载荷上限（字符） |
| `writeEnabled` | `true` | 总开关：`false` 拒绝一切 profile 写入（仍可复制片段） |
| `writeVerifyEnabled` | `true` | 每次写入在报成功前对照 loader 重放后的状态复验 |
| `writeVerifyTimeoutMs` | `3000` | 写入复验的轮询预算（毫秒） |
| `backupCount` | `5` | 每次写入保留的 `cordis.patch.yml` 备份数 |
| `catalogEntries` | `[]` | 推荐服务器目录的用户覆盖：追加条目，同 `id` 的条目替换内置条目 |

## Tools & surfaces

| 表面 | 类型 | 说明 |
|---|---|---|
| `/mcp` | command | 每 server 状态行；模型可读、日志可重建 |
| `/mcp <server> tools` | command | 模型可见的 `mcp__*` 工具名与描述 |
| `/mcp <server> health` | command | 由脱敏错误文本派生的自愈建议 |
| `/mcp <server> call <tool> [json]` | command | 经官方工具管线试用调用 |
| `mcp_probe` | tool | 可选 Streamable HTTP 连通性探测（后台任务） |
| 左侧栏 → MCP 页 | UI 槽位（`main` 面板 + 侧栏条目） | 服务器列表与弹窗：CRUD、工具试用、资源浏览、探测、重连 |
| `mcpWorkbench` Typert Remote | service | 只读快照通道（Host → client） |

## Resources & Prompts

Resources 已由上游桥接：base bundle 默认挂载 `@deepseek-ai/dsh-mcp-resources`，官方 client 把每个连接的资源 provider 注册进 `ctx.mcpResources`，该包拥有三个共享工具（`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`）。控制台特征探测该服务与已注册工具，并在每个 server 卡上提供只读 Resources 浏览（列表 / 模板 / URI 读取）——每次调用都走**官方工具管线**，结果只显示在本页、绝不进入模型上下文。

MCP **prompt 模板**与**资源订阅**仍待上游；能力一览中 Prompts 标注**待官方支持**。

## Permissions & data

- **权限**：`dshWorkshop` manifest 声明 `network:outbound` 与 `native-code:none`。
- **数据**：托管服务器配置写入插件自己的 `$DSH_HOME/mcp-workbench/servers.json`；header/env 明文值写入 DSH credentials，配置文件只留引用。URL 中的 userinfo 或敏感 query 凭据会被拒绝，需改用请求头。面板只展示 header/env 的键，不显示值。

## Security boundaries

- **桥接层仍是桥接层。** 不改传输、OAuth、协议；每个 server 一行 mcp-client，与你手写完全一致。
- **不伪造状态。** 无上游观测时连接字段显示 `unknown` / `—` 并标注 `statusSource: 'derived'`；退出码与 stderr 尾部绝不臆造。
- **列表操作**：服务器列表提供编辑、启用/停用、删除；详情弹窗只控制工具是否对模型可见。面板不会修改 profile 配置文件。
- **零提示词注入。** 本插件不注册任何提示词段落；对模型可见的文本只有两个工具/命令描述。

## Known limitations

- **prompt 模板与资源订阅** 待官方支持——官方 client 桥接工具与资源，但未桥接 prompts 与订阅。
- **退出码 / stderr 尾部** 在 client 暴露前如实标注*待官方支持*。
- **只读面板** —— 控制台从不伪造连接状态；不可观测字段显示 `unknown` / `-1` / `—`。
- **写入复验而非保证** —— 控制台对照 loader 重放后的状态复验每次写入；loader 未应用时（例如该行由 `$DSH_HOME/cordis.patch.yml` 插入、profile 层补丁够不着）如实报失败。

## Development

```sh
pnpm run typecheck && pnpm run typecheck:ci && pnpm test && pnpm run build && pnpm run verify:self-contained && pnpm run verify:artifacts && pnpm pack
```

`scripts/verify-headless.mjs` 启动真实 web profile 并打印 `/mcp` 实际输出。发布：`node scripts/release.mjs <x.y.z>` 跑全量门禁、提交并本地打 `v<x.y.z>` 标签（绝不推送）。

## Topics

`dsh`, `dsh-plugin`, `deepseek-harness`, `deepseek`, `cordis`, `mcp`, `mcp-client`, `observability`, `panel`

## Contributors

- [@PerryLink](https://github.com/PerryLink) —— 创建者与维护者。
- [@xiaoyuyu6420](https://github.com/xiaoyuyu6420) —— 诊断出干净 checkout 构建失败背后缺失的 client devDependencies（PR #5）。
- [@feiler0](https://github.com/feiler0) —— 贡献了 stdio MCP 服务器探测（通过 stdin/stdout 完成一次 MCP initialize 握手）（PR #7，以 PR #15 合并）。

## License

[Apache License 2.0](LICENSE) © 2026 dsh-mcp-workbench contributors

### 从 DSH Desktop 市场安装

所有 PerryLink 插件均可在 DSH Desktop 内置市场中浏览：**市场 → 来源 → 添加来源 → 粘贴** `https://perrylink-dsh-catalog.perrylink.workers.dev/catalog-source.json` **→ 选中**。安装仍需通过市场的 npm 身份校验与你的确认。

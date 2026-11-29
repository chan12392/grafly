<p align="center">
  <img src="docs/assets/readme/hero.svg" alt="Grafly — 面向终端智能体的本地代码上下文图" width="100%">
</p>

<p align="center">
  <a href="https://github.com/chan12392/grafly/actions/workflows/ci.yml"><img src="https://github.com/chan12392/grafly/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white" alt="Node.js >= 22.12">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux-lightgrey" alt="Windows | Linux">
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.ko.md">한국어</a> · <b>简体中文</b>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> •
  <a href="#为什么选择-grafly">为什么选择 Grafly</a> •
  <a href="#基准测试">基准测试</a> •
  <a href="#命令">命令</a> •
  <a href="#智能体集成">智能体集成</a> •
  <a href="docs/REFERENCE.md">完整参考（英文）</a>
</p>

---

**Grafly** 将代码仓库索引为由符号、调用关系、文档和 PDF 组成的本地图，
并用排序后的 `file:line` 位置（而不是整个文件）回答编程智能体反复提出的问题——
*这在哪里处理？*、*谁调用了它？*、*这次改动会影响什么？*

- **默认本地运行。** 索引和检索不需要服务器、账号或 API 密钥。
- **更少的 token。** 智能体读取排序后的摘录，而不是 grep 命中的每个文件。
- **精确的结构。** `callers`、`blast` 和 `map` 来自调用图，而不是模型推测。
- **为智能体准备。** 可选接入 Claude Code、Codex、Cursor、Copilot、Windsurf、Kiro、Antigravity、Hermes 等。

## 快速开始

需要 Node.js >= 22.12 和 Git。CI 在 Windows 和 Linux（Node 22/24）上测试。

```sh
git clone https://github.com/chan12392/grafly.git
cd grafly
npm ci
npm link

cd /path/to/your/repository
grafly build                                   # 将代码、文档和 PDF 索引到 .grafly/
grafly ask "where is configuration loaded" --source
grafly callers loadConfig --depth all
```

目前尚未发布到 npm 仓库，需要从源码安装。
如果没有合适的预编译解析器，安装原生语法可能需要 Python 和 C/C++ 构建工具。

## 为什么选择 Grafly

<p align="center">
  <img src="docs/assets/readme/how-it-works.svg" alt="Grafly 的工作方式：构建本地图，并为终端智能体回答 ask、grep 和 callers 查询" width="100%">
</p>

| 你想要… | 没有 Grafly | 使用 Grafly |
| --- | --- | --- |
| 找到某个逻辑在哪里处理 | grep 后逐个打开文件 | `grafly ask "…" --source` 返回带 `file:line` 和摘录的符号排序 |
| 知道谁调用了某个函数 | 文本搜索会漏掉别名导入 | `grafly callers fn --depth all` 沿已解析的调用图遍历 |
| 评估改动的影响 | 阅读 diff 并猜测 | `grafly blast --format markdown` 列出依赖被修改行的代码 |
| 熟悉新仓库 | 浏览目录树 | `grafly map` 在 token 预算内给出聚类、枢纽和热点 |

同名符号按查询、路径和工作目录排序；无法区分时会如实报告为歧义，而不是猜测。

## 基准测试

<p align="center">
  <img src="docs/assets/readme/callers-benchmark.svg" alt="别名导入合成仓库上的 callers 基准测试" width="100%">
</p>

<p align="center">
  <img src="docs/assets/readme/token-savings.svg" alt="智能体读取的 token：原始文件与 grafly ask 对比" width="100%">
</p>

以上数据均来自有记录的测量；方法、环境和日期见 [docs/assets/readme/measurements.md](docs/assets/readme/measurements.md)。

## 命令

| 命令 | 作用 |
| --- | --- |
| `grafly build` | 从代码、Markdown/文本和 PDF 文本构建 `.grafly/`。`--deep` 添加 LLM 概念图，`--vision` 读取图片。 |
| `grafly ask <query>` | 带精确 `file:line` 的节点排序；`--source` 附带摘录。 |
| `grafly grep <pattern>` | 搜索已索引的源码，按图连通度排序。 |
| `grafly callers <symbol>` | 查询调用者，`--direction out` 查询被调用者；`--depth all` 查看完整影响范围。 |
| `grafly blast` | diff 的影响范围；`--format markdown` 生成带 Mermaid 图的 PR 评论。 |
| `grafly map` | 在 token 预算内概览仓库：聚类、枢纽和热点。 |
| `grafly skeleton <file>` | 仅显示文件的签名。 |
| `grafly check` | `.grafly/` 过期时以非零状态退出（用于 CI）。 |
| `grafly serve` / `daemon` | 让 CLI 和内置 XERJ 搜索常驻。 |
| `grafly brain` | 在本地记录和挖掘仓库规则。 |
| `grafly run` / `output` | 运行一次命令，之后检索经过验证的原始输出。 |

运行 `grafly --help` 查看全部命令和选项。

## 语言支持

Tree-sitter 语法：TypeScript/JavaScript、Python、Go、Java、Kotlin、PHP、R 和 Swift。
PowerShell 由通用提取器支持。原生语法无法加载时，Grafly 会报告并回退到 WASM 提取。

## 智能体集成

安装 Grafly 不会修改任何智能体设置。需要时显式启用：

```sh
grafly init --dry-run    # 预览
grafly init              # 连接检测到的智能体
grafly hooks             # 将钩子与安装的默认值对齐
grafly uninstall         # 移除集成
```

其他工具已有的钩子会被保留。Hermes 自动检索见 [docs/HERMES_HOOK.md](docs/HERMES_HOOK.md)。

## 隐私

- build、ask、grep 和 callers 在你的机器上运行。
- `--deep`、`--vision` 和 Brain 规则挖掘使用**你**配置的模型，可能会把仓库内容发送给该模型。
- 除非显式设置 `GRAFLY_POSTHOG_KEY`，否则遥测处于关闭状态。见 [TELEMETRY.md](TELEMETRY.md)。

## 文档

- [完整参考](docs/REFERENCE.md) — 所有命令、XERJ 后端、Brain、钩子（英文）
- [文档索引](docs/README.md) — 指南与历史评估（英文）
- [安全](SECURITY.md) · [贡献](CONTRIBUTING.md) · [历史](docs/HISTORY.md)

## 致谢

Grafly 是基于 [Graft](https://github.com/trailhq/Trail-Code) 0.18.0 图与查询引擎的独立项目，
并内置 [XERJ](https://github.com/xerj-org/xerj) 的 `xerj-fts` 库。第三方声明见
[THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES/)。

## 许可证

[MIT](LICENSE)

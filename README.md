<div align="center">

<img src="icon.svg" width="96" height="96" alt="GPT context guard gauge icon">

# dsh-gpt-context-guard

**DeepSeek Harness（DSH）的 GPT 会话提前压缩守卫。**

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-0.3.0--rc.3%2B-blue.svg)](#兼容性)

</div>

> 当会话路由到会因长上下文触发阶梯计费的 GPT 模型时，提前把 DSH 的自动压缩门槛降到 **26% / 272k 以内**，在溢出到双倍价格档之前完成摘要换入；其他模型完全保留 DSH 原生压缩策略。
>
> *English: A DeepSeek Harness host plugin that compacts GPT-family sessions earlier (26% of the context window, capped at 272k tokens) before long-context surcharge tiers apply, while leaving other models and non-surcharge official OpenAI models on DSH's native thresholds.*

---

## 目录

- [解决什么问题](#解决什么问题)
- [特性](#特性)
- [触发范围](#触发范围)
- [阈值公式](#阈值公式)
- [工作原理](#工作原理)
- [安装](#安装)
- [卸载与回滚](#卸载与回滚)
- [兼容性](#兼容性)
- [验证](#验证)
- [项目结构](#项目结构)
- [设计取舍与限制](#设计取舍与限制)
- [许可证与声明](#许可证与声明)

## 解决什么问题

部分 OpenAI 系 API（含第三方 OpenAI 兼容中转与 OpenAI 官方 API 的特定模型）对**单次请求输入超过约 272,000 tokens** 的请求启用长上下文价格：不仅超出部分变贵，而是整单的输入、缓存命中、缓存写入、输出单价一起翻倍（不同平台规则略有差异）。

DeepSeek Harness 自带的 `@deepseek-ai/dsh-compaction-basic` 默认在 `thresholdRatio = 0.8` 附近才自动摘要。对于一个上下文窗口 `1,100,000` tokens、最大输出 `128,000` tokens 的 GPT 模型，默认要到约 880,000 tokens 才压缩——此前的大量请求已经在双倍档里计费。

本插件不改压缩算法，只在**每次请求计价/发步前**按当前路由模型动态切换压缩策略：GPT 路由用更早的阈值，非 GPT 路由继续用 DSH 自己的阈值。

## 特性

- **两种作用域，精确分流**：中转/其他 provider 的 GPT 系模型全部提前压缩；官方 OpenAI API 仅对确实存在长上下文倍率的模型提前压缩。
- **双保险阈值**：有效比例为 `min(0.26, 272000 / W)`，既不超过窗口的 26%，也绝不让比例计算落到 272,000 tokens 之后。
- **零侵入官方引擎**：不替换 `ctx.compaction` 服务、不关闭 `compaction-basic`、不修改系统提示词、工具 schema 或会话日志格式。
- **并发安全**：不改真实实例的 `config`；每次 GPT 计价通过 `Proxy` 获得冻结的隔离策略视图，同一引擎上的 GPT 与非 GPT 会话并发也不会串阈值。
- **即插即用**：无配置文件、无额外依赖、无遥测、无网络请求；卸载后原方法自动恢复。
- **可审计**：核心策略是纯函数（`lib/policy.js`），不导入 DSH 即可运行单元测试。

## 触发范围

每次请求按实际路由到的 `provider` + `model` 判定。

| Provider | 模型 | 是否启用守卫 |
|---|---|---|
| 非 `openai`（如中转 `my-relay`、openrouter 等） | 匹配 `/gpt(?![a-z])/i`：`gpt-5.4`、`GPT-5.4`、`openai/gpt-5.4`、`chatgpt-4o-latest`、`gpt_oss`、`gpt-6.2-sol` 等 | ✅ 启用 |
| `openai`（官方直连） | 官方价目表存在长上下文倍率的 GPT 模型（见下方白名单），含 `gpt-6.2-sol`、`gpt-6.2-astra`、`gpt-6.3-astra` | ✅ 启用 |
| `openai`（官方直连） | 没有长上下文倍率的模型：`gpt-4.1`、`gpt-4o`、`gpt-5`、`gpt-5.2`、`gpt-5.3-codex`、`gpt-5.4-mini/nano`、`gpt-5.6-cyber`、`gpt-daybreak-red-latest`、`o1/o3/o4` 等 | ❌ 保持原生阈值 |
| 任意 | `deepseek-*`、`glm-*`、`claude-*`、`gemini-*`、`kimi-*`、`qwen*` 等非 GPT 模型 | ❌ 保持原生阈值 |

说明：

- 非官方 provider 名字里带 `openai` 不会被误判为官方（如 `openai-relay`、`openai-codex` 仍走通用 GPT 规则）；官方仅匹配 provider 精确等于 `openai`（忽略大小写与首尾空白）。
- `gptq-*`、`mygptmodel`、`gpts` 等形似名字不会被误伤。
- 官方模型名做小写归一化，容忍 `openai/` 前缀和尾部 `YYYY-MM-DD` 快照日期。

### 官方 OpenAI API 长上下文档位白名单（v0.2.0）

`gpt-5.4`、`gpt-5.4-pro`、`gpt-5.5`、`gpt-5.5-pro`、`gpt-5.6-luna`、`gpt-5.6-sol`、`gpt-5.6-terra`、`gpt-6-astra`、`gpt-6-astra-healthcare`、`gpt-6-cyber`、`gpt-6-luna`、`gpt-6-sol`、`gpt-6.1-sol`、`gpt-6.1-sol-healthcare`、`gpt-6.2-astra`、`gpt-6.2-astra-healthcare`、`gpt-6.2-astra-law`、`gpt-6.2-sol`、`gpt-6.2-sol-healthcare`、`gpt-6.3-astra`、`gpt-daybreak-blue-latest`。

> 白名单按 2026-12-25 可查的 DSH `cost-meter` 官方价格表与显式模型配置整理。OpenAI 上线新的长上下文计价型号时，将其加入 `lib/policy.js` 的 `OFFICIAL_OPENAI_LONG_CONTEXT_MODELS` 并补充单测即可。

## 阈值公式

```text
effectiveRatio = min(0.26, 272000 / contextWindow)
thresholdTokens = floor(min(contextWindow × effectiveRatio, contextWindow − outputReservation − headroomTokens))
```

- `contextWindow`：路由适配器 `llm.resolveModelInfo()` 声明的上下文窗口。
- `outputReservation`：本次请求预留的输出 tokens（原生逻辑）。
- `headroomTokens`：DSH 原生预留余量，默认 `65,536`。

举例：

| 路由 | 窗口 `W` | 输出预留 | 原生阈值（0.8） | 守卫后阈值 |
|---|---:|---:|---:|---:|
| 中转 GPT（1.1M 窗口） | 1,100,000 | 128,000 | 约 880,000 | **272,000**（有效比例约 0.24727） |
| 官方 `gpt-6.3-astra`（同样显式配置） | 1,100,000 | 128,000 | 约 880,000 | **272,000** |
| 官方 `gpt-5.4-pro` | 1,050,000 | 128,000 | 约 840,000 | **272,000** |
| 官方 `gpt-5.4` | 272,000 | 128,000 | 78,464 | **70,720**（原生压力上限内取 26%） |
| 官方 `gpt-5.4-mini`（无长档） | 400,000 | 128,000 | 206,464 | 206,464（不变） |

为什么不是单纯 `thresholdRatio: 0.26`：对 1,100,000 窗口，`0.26 × W = 286,000`，已经越过 272k 双倍档。因此必须再叠加绝对上限 272,000。

### 保留尾部同步缩放

DSH 原生默认保留最近 `16%` 的逐字对话尾部。门槛提前到 26% 左右后，若仍保留完整窗口 16% 的原文（约 155k），会挤占提前腾出的预算导致找不到足够大的可压区间。本插件在隔离策略里把 `retainRatio` 限制为 `min(原值, effectiveRatio × 0.16)`，例如 0.24727 → 约 0.03956，确保摘要器有空间把上下文压回门槛以下。

## 工作原理

```text
agent/pre-step（以及切换模型预检查）
        │
        ▼
gpt-context-guard 包装的 compactPressure(agent, header, signal, …)
        │
        ├─ 目标不命中守卫 ──► original.call(engine, …)  // 原生逻辑，完全不变
        │
        └─ 目标命中 ──► resolveModelInfo → effectiveRatio
                        → buildGptPolicyConfig(engine.config, ratio)（冻结隔离视图）
                        → Proxy 交给原 compactPressure：它只在此次调用链读到新 config
                        → tokenMeter.measure ≥ thresholdTokens 时：
                             · 可选工具输出裁剪
                             · 选出旧消息区段（保留尾部、工具调用成对）
                             · LLM 生成结构化交接摘要（额外一次摘要请求）
                             · 用一条检查点摘要消息替换旧区段，原日志 shadow 保留
                        → 非 GPT 目标/其他方法始终使用原 config
```

- 这是一个 **Cordis 函数插件**：`inject = ['compaction', 'llm', 'tokenMeter', 'sessions', 'sessionProjections']`，`apply(ctx)` 通过 `ctx.effect` 在活跃压缩服务实例上安装/卸载实例级 `compactPressure` 包装。
- 只包装 `compactPressure`，DSH 原生 `compactIfNeeded`、自动溢出恢复、手动 `/compact`、摘要、重试都保持原样。
- 首次遇到某个 GPT 路由时写一条 info 日志：`gpt-context-guard: <provider>/<model> is GPT-family; contextWindow=…; thresholdRatio=…`。

## 安装

要求：DeepSeek Harness `0.3.0-rc.3` 系列（见[兼容性](#兼容性)），Node.js 20+。

### 方式 A：从本地目录安装（推荐，当前为 Host-only bundle）

将仓库克隆/下载到本机任意目录，然后在 DSH 中：

1. `plugin_manager` → `install_bundle`，`target` 传本目录绝对路径；或
2. 打开 **插件（Plugins）→ 添加插件**，选择本目录。

安装后 `plugin_manager list_plugins` 应能看到 `gpt-context-guard`，`enabled: true` 且 `fiberPhase: active`。原生 `compaction-basic` 也应保持 active，二者不冲突。

### 方式 B：直接加入 DSH profile（手动）

把本目录链接/放入 profile 的 `node_modules`，并在 profile 的 `package.json` 依赖与 `dsh.profile.bundles` 中加入 `dsh-gpt-context-guard`。推荐优先用方式 A，由插件管理器维护链接与锁文件。

无需任何 `config`，也无需设置环境变量。

## 卸载与回滚

- 在插件管理器中停用或移除 `dsh-gpt-context-guard`。`ctx.effect` 清理函数会删除实例上的包装，原型上的官方 `compactPressure` 立即恢复。
- 也可以在 profile 的 `cordis.patch.yml` 中覆盖 `gpt-context-guard` 行 `disabled: true`。
- 插件不修改任何持久数据或官方压缩实现，回滚不需要数据迁移。

## 兼容性

- 目标运行时：`@deepseek-ai/dsh-compaction-basic` `0.3.0-rc.3`（`engines.dsh: ^0.3.0-rc.3`）。
- 依赖官方 `BasicCompactionEngine` 的内部方法 `compactPressure` 与已解析的 `config` 字段；这是非公开稳定 API。若未来 DSH 改名或将其私有化，插件激活时会显式抛错，不会静默失效；移除插件即可恢复。
- 仅 Host 侧生效，不包含 Web UI 扩展。

## 验证

```bash
# 纯策略单元测试，无外部依赖
node --test test/policy.test.mjs
# 或
npm test
```

当前 18 项单测覆盖：模型识别、26% 数值、272k 绝对上限、保留比例缩放、冻结配置不可变、官方 provider 精确识别、长档/非长档官方模型分流、大小写/前缀/日期归一化、中转兜底规则。

开发时还用真实 `@deepseek-ai/dsh-compaction-basic` 引擎做了额外集成冒烟（未随包分发）：中转 1.1M 窗口在 `271,999` 不压、`272,000` 压；官方 `gpt-6.3-astra` 同样在 272,000；官方 `gpt-5.4-pro` 在 272k；`gpt-5.4` 在 70,720；`gpt-5.4-mini`/`gpt-4.1`/`o3` 保持原生阈值；并发 GPT/非 GPT 调用隔离；卸载后原型方法恢复。

## 项目结构

```text
dsh-gpt-context-guard/
├─ lib/
│  ├─ index.js          # Cordis 函数插件，包装 compactPressure
│  └─ policy.js         # 纯策略：模型匹配、官方白名单、阈值、冻结策略视图
├─ locale/{en,zh}.json  # 插件管理器显示标题与描述
├─ test/policy.test.mjs # 18 项无依赖单测
├─ cordis.patch.yml     # 插入 gpt-context-guard 行
├─ icon.svg             # 原创图标（MIT）
├─ CHANGELOG.md
└─ LICENSE
```

## 设计取舍与限制

- **不是真 token 压缩**：底层是 LLM 语义摘要，会有信息损失并额外消耗一次摘要调用；它把「更贵的整单双倍计费」换成「一次较便宜/可接受的摘要成本 + 摘要后更小上下文」。
- **只保证触发时机，不承诺金额比例**：实际节省取决于你的模型价格、缓存命中、摘要模型单价、工具结果大小与会话增长方式。
- **估算口径**：阈值比较的是 DSH `tokenMeter` 的上下文估算，不是服务商账单；若中转/服务商另有隐藏系统 token 或估算偏差，可把 `lib/policy.js` 中 `GPT_SURCHARGE_GUARD_TOKENS` 适当下调留安全余量。
- **官方小窗口模型保持原生**：例如官方 `gpt-5.4-mini`、`gpt-5.4-nano`、`gpt-4.1` 无长上下文倍率，本插件故意不压缩，避免付费摘要和缓存失效反而更贵。
- **适配器需声明 `contextWindow`**：缺失时沿用原生 `TargetPressureConfigError`，插件不猜测窗口。
- **针对 DSH 内部 API**：见[兼容性](#兼容性)。

## 许可证与声明

- 本项目以 [MIT License](LICENSE) 开源，可自由使用、修改、分发与商用，请保留版权与许可声明。
- 本项目是独立的社区插件，**与 DeepSeek、OpenAI 均无关联、未获其背书**；product names/trademarks 归各自所有者。
- 插件不收集遥测、不访问网络、不读取/保存任何 API Key；所有判断逻辑完全在本地运行。
- 默认参数（26%、272,000 tokens、官方白名单）来自公开价格信息与工程经验，不构成计费保证；请以你的服务商最新价目与账单为准。
- 摘要由 DSH 原生机制发送给你所选会话模型/摘要模型，会被服务商按各自条款处理；本插件不改变数据流向。

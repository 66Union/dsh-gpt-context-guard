<div align="center">

<img src="icon.svg" width="96" height="96" alt="GPT context guard gauge icon">

# dsh-gpt-context-guard

**DeepSeek Harness（DSH）的 GPT 会话提前压缩守卫。**

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-0.3.0--rc.3%2B-blue.svg)](#兼容性)

</div>

> 当会话路由到会因长上下文触发阶梯计费的 GPT 模型时，提前把 DSH 的自动压缩门槛降到 **26% / 272k 以内**，并用每次请求的真实 provider usage 动态校准本地估算，在溢出到双倍价格档之前完成摘要换入；其他模型完全保留 DSH 原生压缩策略。
>
> *English: A DeepSeek Harness host plugin that compacts GPT-family sessions earlier (26% of the context window, capped at 272k tokens, tightened by actual provider usage) before long-context surcharge tiers apply, while leaving other models and non-surcharge official OpenAI models on DSH's native thresholds.*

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
- [参考的开源实现](#参考的开源实现)
- [许可证与声明](#许可证与声明)

## 解决什么问题

部分 OpenAI 系 API（含第三方 OpenAI 兼容中转与 OpenAI 官方 API 的特定模型）对**单次请求输入超过约 272,000 tokens** 的请求启用长上下文价格：不仅超出部分变贵，而是整单的输入、缓存命中、缓存写入、输出单价一起翻倍（不同平台规则略有差异）。

DeepSeek Harness 自带的 `@deepseek-ai/dsh-compaction-basic` 默认在 `thresholdRatio = 0.8` 附近才自动摘要。对于一个上下文窗口 `1,100,000` tokens、最大输出 `128,000` tokens 的 GPT 模型，默认要到约 880,000 tokens 才压缩——此前的大量请求已经在双倍档里计费。

本插件不改压缩算法，只在**每次请求计价/发步前**按当前路由模型动态切换压缩策略：GPT 路由用更早的阈值，非 GPT 路由继续用 DSH 自己的阈值。

## 特性

- **两种作用域，精确分流**：中转/其他 provider 的 GPT 系模型全部提前压缩；官方 OpenAI API 仅对确实存在长上下文倍率的模型提前压缩。
- **双保险阈值**：基础比例为 `min(0.26, 272000 / W)`，既不超过窗口的 26%，也绝不让比例计算落到 272,000 tokens 之后。
- **实际 usage 校准（v0.3.0）**：读取 DSH `tokenMeter.contextPressure()` 中已归一化的实际 provider prompt tokens（`inputTokens + cacheReadTokens + cacheWriteTokens`），与上一轮请求前的本地预测比较，按 `[1, 4]` 限制的倍率收紧下一次阈值。中转 GPT 未观测到样本前有 `1.25×` 保守先验；观测到向下修正（如压缩后）会恢复到先验，避免连续压缩。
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
baseRatio       = min(0.26, 272000 / contextWindow)
sampleRatio     = observedActualPrompt / localPredictionBeforeRequest
usageFactor     = sampleRatio < 1 ? prior : max(previousUsageFactor, prior, min(4, sampleRatio))
                  // prior = 1.0 for official OpenAI, 1.25 for non-official GPT relays; rounded to 4 decimals
effectiveRatio  = baseRatio / usageFactor
thresholdTokens = floor(min(contextWindow × effectiveRatio, contextWindow − outputReservation − headroomTokens))
```

- `contextWindow`：路由适配器 `llm.resolveModelInfo()` 声明的上下文窗口。
- `outputReservation`：本次请求预留的输出 tokens（原生逻辑）。
- `headroomTokens`：DSH 原生预留余量，默认 `65,536`。

举例：

| 路由 | 窗口 `W` | 输出预留 | 原生阈值（0.8） | 守卫后阈值 |
|---|---:|---:|---:|---:|
| 中转 GPT（1.1M 窗口，尚无实测样本） | 1,100,000 | 128,000 | 约 880,000 | **217,600**（先验 1.25×，有效比例约 0.19782） |
| 中转 GPT（同窗口，实测欠估倍率约 1.7247×） | 1,100,000 | 128,000 | 约 880,000 | 约 **157,708**（有效比例约 0.14337） |
| 官方 `gpt-6.3-astra`（同样显式配置，尚无超估样本） | 1,100,000 | 128,000 | 约 880,000 | **272,000**（先验 1.0×） |
| 官方 `gpt-5.4-pro` | 1,050,000 | 128,000 | 约 840,000 | **272,000** |
| 官方 `gpt-5.4` | 272,000 | 128,000 | 78,464 | **70,720**（原生压力上限内取 26%） |
| 官方 `gpt-5.4-mini`（无长档） | 400,000 | 128,000 | 206,464 | 206,464（不变） |

为什么不是单纯 `thresholdRatio: 0.26`：对 1,100,000 窗口，`0.26 × W = 286,000`，已经越过 272k 双倍档。因此必须再叠加绝对上限 272,000。

### 保留尾部同步缩放

DSH 原生默认保留最近 `16%` 的逐字对话尾部。门槛提前到 26% 左右后，若仍保留完整窗口 16% 的原文（约 155k），会挤占提前腾出的预算导致找不到足够大的可压区间。本插件在隔离策略里把 `retainRatio` 限制为 `min(原值, effectiveRatio × 0.16)`。例如基础比例 0.24727 → 约 0.03956；中转先验 1.25× 后有效比例约 0.19782 → 约 0.03165，确保摘要器有空间把上下文压回门槛以下。

### 实际 usage 动态校准（v0.3.0）

DSH 原生 `tokenMeter.measure()` 已尽量把上一次服务端 usage 当作锚点，但它的 `baseline.tokens` 仍可能落后于真实下一次请求：例如某次会话中的记录是 `inputTokens=35,226, cacheReadTokens=199,552`（prompt 合计 234,778），约 50 秒后同一路由变成 `inputTokens=407,033, cacheReadTokens=0`，单步多出约 172k。仅靠字符估算无法提前看到这种中转侧口径跳变。

v0.3.0 在每个 GPT pre-step 做以下校准：

1. **读取真实 prompt 口径**：优先调用 `ctx.tokenMeter.contextPressure(agent.session)`；其 `pressureTokens` 是最近一次 `assistant/message` 的实际 prompt（`inputTokens + cacheReadTokens + cacheWriteTokens`，不含输出）。旧版 DSH 若没有该接口，则退回到 `measure().baseline.usage`。
2. **同路由、同一会话比较**：以会话对象为 `WeakMap` 键，并按 `provider + model + reasoningEffort` 隔离状态；切换路由立即重置。`measure().logRevision` 变化才把新 usage 作为新样本，不会同一修订重复放大。
3. **学习欠估倍率**：把实际 prompt 除以上次请求前 `measure().totalTokens` 的预测。若比值 `≥1`，令 `usageFactor = max(旧 factor, 路由先验, min(4, 比值))` 并四舍五入到 4 位小数；若比值 `<1`（例如压缩后上下文真的变小），恢复到路由先验。只收紧不放宽（除压缩后的向下重置），`4×` 上限防止极小预测压垮预算；极小/非有限/缺失样本忽略。
4. **将倍率作用于下一次阈值**：`effectiveRatio = baseRatio / usageFactor`，经现有冻结 `Proxy` 交回原引擎；原引擎仍用自己的 `measure()` 比较，所以我们只是把「预计实际 prompt ≥272k」折算成更低的本地门槛。`retainRatio` 同步按新的 `effectiveRatio × 0.16` 缩放。

先验值：官方直连 `openai` 为 `1.0×`（信任 DSH 自身的 usage 锚点）；非官方中转 GPT 为 `1.25×`，因为这类路由的 usage/缓存口径不在本机控制内。1.1M 窗口中转在首次看到 usage 前即按约 **217,600** 本地 tokens 触发，恰好覆盖 236k 读数那次事故；若随后实测到 407,033/236,000≈1.7247× 欠估，下一次触发收紧到约 **157,708**。

> 边界：实际 usage 只有响应返回后才存在，所以它本质是「下一次请求」的后验校准；第一次突发无法被历史样本预知，只能靠中转先验/安全余量降低概率。若你使用高频变化的中转路由、图片输入或超长工具输出，仍可能单步跨过阈值；这不是计费保证。

## 工作原理

```text
agent/pre-step（以及切换模型预检查）
        │
        ▼
gpt-context-guard 包装的 compactPressure(agent, header, signal, …)
        │
        ├─ 目标不命中守卫 ──► original.call(engine, …)  // 原生逻辑，完全不变
        │
        └─ 目标命中 ──► resolveModelInfo → baseRatio
                        → tokenMeter.contextPressure / measure 读取实际 usage
                        → 按会话+路由学习 usageFactor（[1, 4]）→ effectiveRatio = baseRatio / usageFactor
                        → buildGptPolicyConfig(engine.config, effectiveRatio)（冻结隔离视图）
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
- 首次遇到某个 GPT 路由时写一条 info 日志：`gpt-context-guard: <provider>/<model> is GPT-family; contextWindow=…; thresholdRatio=…; usageCalibration=… prior=…`。
- 当新样本使 factor 上升（`sampleRatio > 1.05`）时写一条 `gpt-context-guard: actual usage calibrated … actual=… predicted=… ratio=… factor=…`；校准过程若抛错只 warn 并退回 `factor=1` 的基础守卫，不会阻断 DSH 原生容量报错。

## 安装

要求：DeepSeek Harness `>=0.3.0-rc.3 <0.5.0`（已在 `0.4.0-rc.2` 上实测，见[兼容性](#兼容性)），Node.js 20+。

### 方式 A：以 `link:` 依赖手动加入 profile（推荐）

1. 把仓库克隆/下载到本机任意目录，例如 `D:/plugins/dsh-gpt-context-guard`（换成你的实际位置；Windows 路径在 JSON 中统一用正斜杠 `/`）。
2. 编辑当前 DSH profile 的 `package.json`（位于 DSH 数据目录的 `profiles/<profile>/package.json`，桌面版默认是 `profiles/desktop/package.json`）：在 `dependencies` 中加入 link 依赖，并在 `dsh.profile.bundles` 数组中加入 `dsh-gpt-context-guard`（bundle 名与包名一致）。只列相关字段的示例如下，请保留 profile 原有的其他依赖与 bundles 条目，不要整段覆盖：

```json
{
  "dependencies": {
    "dsh-gpt-context-guard": "link:D:/plugins/dsh-gpt-context-guard"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "dsh-gpt-context-guard"
      ]
    }
  }
}
```

3. 在 profile 目录安装依赖，生成 `node_modules/dsh-gpt-context-guard` 链接（DSH 0.3.x / 0.4.x 的 profile 使用 pnpm）：

```powershell
pnpm install --dir "$HOME/.dsh/profiles/desktop"
```

   Linux/macOS 把路径换成对应的 DSH 数据目录（通常是 `~/.dsh/profiles/desktop`）。
4. 重新加载或重启 DSH 后检查：`plugin_manager list_plugins` 中应出现 `gpt-context-guard`，`enabled: true` 且 `fiberPhase: active`。原生 `compaction-basic` 也应保持 active，二者不冲突。

### 方式 B：通过插件管理器安装

在 DSH 中打开 **插件（Plugins）→ 添加插件** 选择本目录，或调用 `plugin_manager` 的 `install_bundle`，`target` 传本目录的绝对路径；由插件管理器维护链接与锁文件。安装后的检查同上。

无需任何 `config`，也无需设置环境变量。

## 卸载与回滚

- 在插件管理器中停用或移除 `dsh-gpt-context-guard`。`ctx.effect` 清理函数会删除实例上的包装，原型上的官方 `compactPressure` 立即恢复。
- 也可以在 profile 的 `cordis.patch.yml` 中覆盖 `gpt-context-guard` 行 `disabled: true`。
- 插件不修改任何持久数据或官方压缩实现，回滚不需要数据迁移。

## 兼容性

- 支持范围：`engines.dsh: >=0.3.0-rc.3 <0.5.0`；已在 DSH `0.4.0-rc.2` 的 `@deepseek-ai/dsh-compaction-basic` 上实测通过并处于 active 状态（`0.3.0-rc.3` 为最初开发基线）。
- 依赖官方 `BasicCompactionEngine` 的内部方法 `compactPressure` 与已解析的 `config` 字段；这是非公开稳定 API。若未来 DSH 改名或将其私有化，插件激活时会显式抛错，不会静默失效；移除插件即可恢复。
- 仅 Host 侧生效，不包含 Web UI 扩展。

## 验证

```bash
# 无外部依赖；运行 policy / usage-calibrator / guard 三套测试
npm test
# 等价于
node --test test/*.test.mjs
```

当前 35 项单测覆盖：模型识别、26% 数值、272k 绝对上限、保留比例缩放、冻结配置不可变、官方 provider 精确识别、长档/非长档官方模型分流、大小写/前缀/日期归一化、中转兜底规则；v0.3.0 新增 usage 桶求和（uncached input + cache read + cache write、排除 output）、中转 1.25× 先验、同会话/同路由状态隔离、同一 logRevision 不重复学习、欠估倍率学习与 4× 上限、压缩后向下样本重置、`236k→407k` 事故序列的 pre-step 集成断言、非 GPT 直通和卸载还原。

开发时还用真实 `@deepseek-ai/dsh-compaction-basic` 引擎做过额外集成冒烟（未随包分发）：中转 1.1M 窗口在旧版 272,000 边界行为；官方 `gpt-6.3-astra` 同样在 272,000；官方 `gpt-5.4-pro` 在 272k；`gpt-5.4` 在 70,720；`gpt-5.4-mini`/`gpt-4.1`/`o3` 保持原生阈值；并发 GPT/非 GPT 调用隔离；卸载后原型方法恢复。v0.3.0 的校准集成测试使用可控 fixture 模拟 `contextPressure().pressureTokens`、`measure().logRevision` 和 usage 突增；另外对真实 `BasicCompactionEngine` 原型做了未随包分发的冒烟，验证中转先验边界 `217,599` 不压 / `217,600` 压、官方边界 `271,999` / `272,000`、事故序列 `236k actual=234,778` 会在 pre-step 触发压缩、观测到 `407,033` 后即使 meter 仍报 240k 也会收紧下一次，以及非 GPT 模型原样放行。真实 provider 的 usage 数值仍以线上日志复核为准。

## 项目结构

```text
dsh-gpt-context-guard/
├─ lib/
│  ├─ index.js              # Cordis 函数插件，包装 compactPressure + 接入 usage 校准
│  ├─ policy.js             # 纯策略：模型匹配、官方白名单、阈值、冻结策略视图
│  └─ usage-calibrator.js   # 纯函数：实际 usage 桶归一化、同路由倍率学习、先验/上限/重置
├─ locale/{en,zh}.json      # 插件管理器显示标题与描述
├─ test/
│  ├─ policy.test.mjs       # 18 项策略单测
│  ├─ usage-calibrator.test.mjs # 9 项校准单测
│  └─ guard.test.mjs        # 8 项包装器/Proxy/回退集成单测
├─ cordis.patch.yml     # 插入 gpt-context-guard 行
├─ icon.svg             # 原创图标（MIT）
├─ CHANGELOG.md
└─ LICENSE
```

## 设计取舍与限制

- **不是真 token 压缩**：底层是 LLM 语义摘要，会有信息损失并额外消耗一次摘要调用；它把「更贵的整单双倍计费」换成「一次较便宜/可接受的摘要成本 + 摘要后更小上下文」。
- **只保证触发时机，不承诺金额比例**：实际节省取决于你的模型价格、缓存命中、摘要模型单价、工具结果大小与会话增长方式。
- **估算口径与校准边界**：阈值比较的是 DSH `tokenMeter` 的上下文估算，再用同一会话、同一路由的真实 provider usage 对「上一次预测」做后验校准；它不是 tokenizer，也不是服务商账单。首次突发不可预知（中转先验 1.25× 是经验安全垫），响应未返回/报错/usage 缺失的样本不会学习；如果路由隐藏系统 tokens、图片定价或使用不兼容的 usage 口径，仍可能低估，可把 `lib/policy.js` 中 `GPT_SURCHARGE_GUARD_TOKENS` 或 `lib/usage-calibrator.js` 的 `RELAY_USAGE_PRIOR_FACTOR` 再下调以换取安全。
- **校准只在 pre-step 生效**：DSH 的自动压缩是 pre-step 钩子，本插件不阻断请求也不改官方压缩失败路径；真实 usage 返回后，下一次 pre-step 才会学习并作用于后续请求。
- **官方小窗口模型保持原生**：例如官方 `gpt-5.4-mini`、`gpt-5.4-nano`、`gpt-4.1` 无长上下文倍率，本插件故意不压缩，避免付费摘要和缓存失效反而更贵。
- **适配器需声明 `contextWindow`**：缺失时沿用原生 `TargetPressureConfigError`，插件不猜测窗口。
- **针对 DSH 内部 API**：见[兼容性](#兼容性)。

## 参考的开源实现

本插件只借鉴设计思路，没有复制第三方代码；以下项目许可证来自各自仓库 `LICENSE`。

- **[Cline](https://github.com/cline/cline)（Apache-2.0）** — `sdk/packages/core/src/extensions/context/compaction.ts` / `compaction-shared.ts`：用上次 provider 实际 input tokens 与本地请求估算的比值反向校准输入预算，`clamp(1, 4)`，只在证据表明本地低估时收紧。本插件直接采用其 `[1, 4]` 上限、只收紧与同步缩放压缩预算的思想。
- **[OpenCode](https://github.com/anomalyco/opencode)（MIT）** — `packages/core/src/session/compaction.ts` / `context-usage.ts`：可信 anchor 要求同一 provider/model/variant/agent，按 `measured + estimated` 组合 prompt，并对增量归因比例做 `0.3~3.0` 合理性校验。本插件借用「同路由才信 usage、以实测锚点加后续估算」的原则，状态与实现为本项目独立编写。
- **[OpenAI Codex CLI](https://github.com/openai/codex)（Apache-2.0）** — `codex-rs/core/src/context_manager/history.rs` / `state/auto_compact_window.rs`：上次服务端 usage + 未上报条目估算，真实 server-observed prefill 在下一次窗口替换估算基线。DSH 原生 `tokenMeter.measure()` 已实现同类锚点，本插件在其上增加跨调用校准。
- **[OpenHands software-agent-sdk](https://github.com/OpenHands/software-agent-sdk)（MIT）** — `openhands-sdk/openhands/sdk/llm/utils/provider_usage.py`：把 Chat/Responses 的 input/prompt、cache read/write 字段归一化。DSH `TokenUsage` 已声明 `inputTokens` 与缓存桶互不重叠，本插件按此约定求和，不在 provider 适配层重复实现归一化。
- **[Roo Code](https://github.com/RooCodeInc/Roo-Code)（Apache-2.0）** — `src/core/context-management/index.ts`：比例阈值 + 预留输出/缓冲的硬预算；作为双阈值与安全余量的对照参考，本版本未引入额外预测器。

## 许可证与声明

- 本项目以 [MIT License](LICENSE) 开源，可自由使用、修改、分发与商用，请保留版权与许可声明。
- 本项目是独立的社区插件，**与 DeepSeek、OpenAI 均无关联、未获其背书**；product names/trademarks 归各自所有者。
- 插件不收集遥测、不访问网络、不读取/保存任何 API Key；所有判断逻辑完全在本地运行。
- 默认参数（26%、272,000 tokens、官方白名单）来自公开价格信息与工程经验，不构成计费保证；请以你的服务商最新价目与账单为准。
- 摘要由 DSH 原生机制发送给你所选会话模型/摘要模型，会被服务商按各自条款处理；本插件不改变数据流向。
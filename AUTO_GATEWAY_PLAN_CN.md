# Auto Gateway 方案：多平台免费模型聚合路由

> 本文档是设计方案，不改动任何现有代码。所有结论先给理由再给方案。
> 引用现有代码处标注 `文件名:函数名/行号`。

---

## 一、总体架构结论

**在现有 `index.js` 框架上做最小侵入式扩展**，不重写。核心改动集中在三处：

1. 把 `MODEL_ROTATION` 和 `UPSTREAMS` 从硬编码常量升级为**数据驱动的路由表**，从 `auto-chains.json` 文件加载。
2. 新增 `auto` / `auto-vision` 虚拟模型名，客户端只请求这两个名字，网关内部走候选链。
3. 新增**平台适配器层**（`providers/` 目录），每个平台一个适配器模块，抹平 URL、认证、模型名差异。

现有的 Mika 轮换（`MODEL_ROTATION['deepseek-v4.1-flash-1017']`）、工具箱（`tools.js`）、远程中继（`relay.js`）、`/stats`、`/health` 全部保留不动。

---

## 二、虚拟模型路由表设计

### 2.1 虚拟模型清单

- `auto`：主力文本生成。候选链特征：纯文本 + 工具调用，快模型优先。
- `auto-vision`：看图理解。候选链特征：支持图片输入的模型。

**不新增 `auto-code`**。理由：
- 免费模型中代码特化的（如 `qwen3-coder-flash`）已经在 `auto` 链前排，效果一样。
- 多一个虚拟名增加维护成本，客户端选择逻辑也更复杂。
- 如果以后确实需要，路由表是数据驱动的，加一个条目即可。

### 2.2 候选链结构

每条链是一个有序数组，每个元素包含：

```json
{
  "provider": "qianwen-relay",
  "model": "qwen3-coder-flash-2025-07-28",
  "priority": 10,
  "supportsTools": true,
  "supportsVision": false,
  "contextWindow": 131072,
  "quotaType": "onetime",
  "expiresAt": "2027-01-07",
  "estimatedTokens": 1000000
}
```

字段说明：
- `provider`：平台适配器名，对应 `providers/` 下的模块。
- `model`：发给上游的真实模型名。
- `priority`：静态优先级，数字越小越优先（快模型 1-10，慢旗舰 50+）。
- `supportsTools`：是否支持 `tools` 参数。百川为 `false`。
- `supportsVision`：是否支持图片。只有 vision 模型为 `true`。
- `contextWindow`：上下文窗口大小。请求超限时跳过该候选。
- `quotaType`：`"onetime"`（一次性额度）或 `"daily"`（每日重置）。
- `expiresAt`：到期日。一次性额度用来到期日排序。
- `estimatedTokens`：预估剩余额度（静态初始值，运行时由熔断机制动态标记）。

### 2.3 链的配置位置

**结论：用 `auto-chains.json` 文件，不用 .env，不用代码内常量。**

理由：
- `.env` 只适合放 Key，JSON 数组塞进环境变量太脆弱（引号、转义、长度限制）。
- 代码内常量每次改链要改代码逻辑、重新部署，不符合"改链不用改代码"的需求。
- JSON 文件结构清晰，可以在 Altare 控制台编辑，也可以本地编辑后 `scp` 上去。

**热更新机制**：网关启动时加载 `auto-chains.json`，之后每次收到 `auto`/`auto-vision` 请求时检查文件 mtime，如果变了就重新加载。不需要重启进程，不需要 HTTP reload 接口（避免引入新的攻击面）。实现方式：`fs.statSync` 取 mtime，缓存 `(mtime, data)` 对，开销可忽略。

### 2.4 链的排序逻辑

排序在每次请求时动态计算，而非静态写死：

```
排序权重 = priority × 1000
         + (quotaType === "onetime" ? daysUntilExpiry(现在) : 0)
         + (熔断中 ? 99999 : 0)
         + (额度耗尽标记 ? 999999 : 0)
```

效果：
- 同优先级下，快到期的一次性额度排前面（烧快到期的）。
- 每日重置型（Groq 1000次/天、Gemini 1500次/天等）`priority` 设低（优先），因为额度每天回来。
- 被熔断或额度耗尽的直接排到末尾。

---

## 三、平台优先级与额度感知排序

### 3.1 静态优先级建议（`priority` 值）

- **1** — 千问(CF中继) `qwen3-coder-flash-2025-07-28`：已通，快，1M 额度
- **2** — 千问(CF中继) `qwen3-vl-flash`：已通，快
- **3** — 腾讯 TokenHub `minimax-m3.1-flash`：已通，快
- **4** — 腾讯 TokenHub `mimo-v2.6-flash`：已通，快
- **5** — Groq `llama-3.3-70b-versatile`：每天1000次，极快
- **6** — Google Gemini `gemini-2.0-flash`：每天1500次，快
- **7** — Cloudflare Workers AI `@cf/meta/llama-3.3-70b-instruct-fp8-fast`：每天10000 Neurons
- **8** — OpenRouter 免费模型：每天50次
- **9** — 七牛云 Conatus（待确认模型名）：1亿token/天但 Key 401 未核实
- **10** — HowToFix 免费池模型：每日共享池，01:00重置
- **11** — 阿里云百炼(CF中继) qwen系列：需验证是否被拦
- **12** — 天翼 TeleAI（待确认）：1M上下文，967M token
- **13** — Malibu 免费模型：池常满员429
- **14** — GrexLabs `:free` 模型：免Key，稳定性未知
- **15** — Kilo Gateway 免费模型：免Key，200次/小时/IP
- **50** — 千问(CF中继) `glm-5.4` / `deepseek-v4-pro`：慢旗舰，做兜底
- **99** — 百川 纯文本模型：工具调用JSON经常坏，只能纯文本

### 3.2 额度数据同步问题

**结论：第一期不做实时额度同步，用静态台账 + 运行时熔断。**

理由：
- 精确额度台账在用户 VM 的 `data.json` 和白嫖空间里，网关跑在 Altare 新加坡，跨网络拉数据增加复杂度。
- 免费模型额度足够大（单个 1M token），网关只需知道"还有没有"，不需要知道"还剩多少"。
- 运行时熔断机制（见第四节）能自动发现额度耗尽并标记，效果等价。
- 每日重置型平台（Groq/Gemini 等）在 UTC 00:00-01:00 自动清除熔断标记。

**后续可选升级**：如果用户在 VM 上搭一个简单的 HTTP 接口暴露 `data.json` 摘要，网关可以定期拉取更新 `estimatedTokens`。但这不是第一期的事。

### 3.3 每日重置型 vs 一次性额度型的排序

- **每日重置型**（Groq 1000次、Gemini 1500次、Cloudflare 10000 Neurons、OpenRouter 50次、HowToFix 共享池、Malibu 100万、Kilo 200次/小时）：`priority` 设低（优先用），因为额度每天回来，不用心疼。
- **一次性额度型**（千问 1M/模型、百炼 100万/模型、TokenHub 100万/模型、天翼 967M token）：`priority` 稍高，留到每日型烧完再用。
- **余额型**（HowToFix Standard、百川赠金 ¥77）：单独标记 `quotaType: "balance"`，设 `maxSpendPerDay` 上限，防止链顺序错误时误烧付费余额。

---

## 四、失败判定与熔断

### 4.1 失败分类与冷却策略

现有 `FAILOVER_STATUSES = new Set([401, 402, 403, 404, 429])`（`index.js:100`）已经覆盖了基本的失败状态码。扩展为分类熔断：

- **额度耗尽**（401/402/403 + 响应体含 "quota"/"balance"/"insufficient"）：冷却到 UTC 00:00（每日型）或永久直到手动重置（一次性型）。继续请求只浪费时间和上游日志。
- **限流**（429）：读 `Retry-After` header，无则 60 秒。限流是临时的，短冷却即可。
- **池满员**（429 + 响应体含 "capacity"/"pool full"/"overloaded"）：300 秒。Malibu 等免费池经常满员，需要较长冷却。
- **模型不存在**（404）：永久（该候选从链中跳过）。模型名错误或已下线。
- **服务端错误**（5xx）：30 秒。可能是临时故障。
- **网络超时**（ETIMEDOUT / ECONNRESET / fetch abort）：60 秒。阿里拦截新加坡 IP 时表现为 ETIMEDOUT。
- **空回复**（200 但 body 为空或 SSE 无 data）：30 秒。上游异常但返回了200。
- **工具调用 JSON 坏**（200 但 tool_calls 的 arguments 不是合法 JSON）：该请求直接 failover（不熔断，因为可能是偶发的）。百川特有问题。

### 4.2 熔断状态存储

**结论：内存 + 定期快照到 `circuit-state.json`。**

```javascript
// 内存结构
const circuitBreaker = new Map();
// key: "provider:model"
// value: { state: "open"|"half-open"|"closed",
//          openedAt: timestamp,
//          cooldownUntil: timestamp,
//          failCount: number,
//          lastError: string }
```

- 进程正常运行时，熔断状态只在内存里，读写零开销。
- 每 30 秒快照一次到 `circuit-state.json`（类似现有 `stats.json` 的写模式，见 `index.js:80-85`）。
- 重启时从 `circuit-state.json` 恢复，避免重启瞬间所有请求打到已知故障的平台。
- `circuit-state.json` 加入 `.gitignore`。

### 4.3 全部候选失败时的响应

返回 502，body 包含诊断信息：

```json
{
  "error": {
    "message": "all auto candidates exhausted",
    "tried": [
      {"provider": "groq", "model": "llama-3.3-70b", "status": 429, "reason": "rate limited"},
      {"provider": "qianwen-relay", "model": "qwen3-coder-flash", "status": 401, "reason": "quota exhausted"}
    ]
  }
}
```

客户端（nx2androidX / Codex / Mika）看到这个错误就知道所有免费额度都烧完了。

---

## 五、流式与工具调用兼容

### 5.1 核心规则不变

现有代码的铁律保持不变（`index.js:155-170`）：
- **流式响应 headers 发出后绝不重试**。mid-stream error 直接 `res.end()`。
- **JSON 响应全缓冲后再发 headers**。body 读取失败还能 failover。
- 空闲超时 300 秒（`UPSTREAM_IDLE_TIMEOUT_MS`）保留，每个 chunk 重置。

### 5.2 候选过滤（请求发出前）

在遍历候选链时，根据请求特征**提前过滤**不兼容的候选：

- `tools` 参数非空 → 跳过 `supportsTools: false` 的候选（百川）
- `messages` 含图片（`image_url`）→ 跳过 `supportsVision: false` 的候选；如果用 `auto` 请求但含图片，自动走 `auto-vision` 链
- 请求 token 数估算 > `contextWindow` → 跳过该候选，选上下文更大的模型
- `max_tokens` 超过模型已知上限 → 截断到模型上限并在日志中记录

**auto 自动转 vision 的逻辑**：解析请求 body 的 `messages`，如果发现任何 `content` 数组里含 `type: "image_url"`，就把虚拟模型名从 `auto` 切到 `auto-vision` 链。不报错，静默升级。

### 5.3 工具调用透传

各平台的 `tools` / `function_calling` 格式基本遵循 OpenAI 标准，但有几个注意点：

- **百川**：工具调用的 `arguments` 字段经常返回非法 JSON → 标记 `supportsTools: false`，不进带工具的链。
- **Gemini OpenAI 兼容端点**：tools 格式兼容，但 `tool_choice` 参数可能不支持所有值 → 适配器层做参数清洗。
- **Cloudflare Workers AI**：部分模型不支持 tools → 适配器标记具体哪些模型支持。

工具调用的响应透传不需要特殊处理，因为现有代码已经是原样透传上游 body（`index.js:148-153` JSON 分支，`index.js:155-167` 流式分支）。

---

## 六、各平台接口差异适配

### 6.1 适配器架构

新增 `providers/` 目录，每个平台一个文件，导出统一接口：

```
providers/
  index.js          # 适配器注册表
  openai-compat.js  # 通用 OpenAI 兼容适配器（多数平台直接用）
  qianwen-relay.js  # 千问经 CF Worker 中继
  baichuan.js       # 百川（纯文本降级，工具调用过滤）
  gemini.js         # Google Gemini OpenAI 兼容端点
  cloudflare.js     # Cloudflare Workers AI（account id 路径拼接）
  grexlabs.js       # GrexLabs 免 Key
  kilo.js           # Kilo Gateway 免 Key
```

统一接口：

```javascript
// 每个适配器导出
{
  name: "provider-name",
  buildUrl(config, model, pathname),     // 构造完整上游 URL
  buildHeaders(config, model),            // 构造认证 headers
  transformRequest(body, model),          // 可选：请求体转换
  transformResponse(body, model),         // 可选：响应体转换
  parseError(status, body),              // 解析错误类型（额度耗尽/限流/池满员）
}
```

### 6.2 各平台差异明细

- **千问(CF中继)**：`https://<worker>.workers.dev/v1`，`Bearer <key>`，已有，保持不变
- **阿里云百炼**：`https://dashscope.aliyuncs.com/compatible-mode/v1`，`Bearer <key>`，需测试是否被拦新加坡 IP；如果被拦需要第二个 CF Worker 中继或放弃
- **腾讯 TokenHub**：`https://api.tokenhub.ai/v1`，`Bearer <key>`，已有，保持不变
- **Groq**：`https://api.groq.com/openai/v1`，`Bearer <key>`，标准 OpenAI 兼容
- **OpenRouter**：`https://openrouter.ai/api/v1`，`Bearer <key>`，标准 OpenAI 兼容，免费模型名需加 `:free` 后缀
- **Cloudflare**：`https://api.cloudflare.com/client/v4/accounts/<id>/ai/v1`，`Bearer <api-token>`，URL 含 account id，需单独配置 `CF_ACCOUNT_ID`
- **Google Gemini**：`https://generativelanguage.googleapis.com/v1beta/openai`，`Bearer <api-key>`，OpenAI 兼容端点
- **七牛云 Conatus**：待确认，`Bearer <key>`，Key 曾报 401，接入时先做探活验证
- **天翼 TeleAI**：待确认，待确认，纯文本 1M 上下文，不支持图片
- **HowToFix**：待确认 URL，`Bearer <key>`，免费池模型名单需要确认并写死白名单
- **Malibu**：待确认，`Bearer <key>`，429 池满员频繁，熔断冷却 300 秒
- **GrexLabs**：待确认，无 Key，免 Key 平台，可能被限 IP，需加 IP 级别限流感知
- **Kilo Gateway**：待确认，无 Key，200 次/小时/IP，网关 IP 固定，容易触限
- **百川**：`https://api.baichuan-ai.com/v1`，`Bearer <key>`，工具调用 JSON 经常坏，强制 `supportsTools: false`

### 6.3 免 Key 平台的风险

GrexLabs 和 Kilo 免 Key，意味着：
- 所有用户共享同一个 IP 限额（Altare 出口 IP）。
- 没有 Key 做身份区分，平台可能对 IP 做更严格的限流。
- **策略**：放在链的末尾做兜底，`priority` 设高（50+）。如果频繁 429 就自动熔断，不影响前面的有 Key 平台。

---

## 七、Key 管理与 .env 结构

### 7.1 .env 变量命名方案

```bash
# === 网关主密码 ===
GATEWAY_KEY=<现有密码>

# === 现有上游（保持不变） ===
UPSTREAM_BASE=https://<cf-worker>.workers.dev/v1
UPSTREAM_KEY=<千问CF中继key>
UPSTREAM_MODEL_MAP=<现有映射>
UPSTREAM2_BASE=https://api.tokenhub.ai/v1
UPSTREAM2_KEY=<TokenHub key>
UPSTREAM2_MODEL_MAP=<现有映射>

# === 新平台 Key（逐个填入） ===
# Groq
PROVIDER_GROQ_KEY=

# OpenRouter
PROVIDER_OPENROUTER_KEY=

# Cloudflare Workers AI
PROVIDER_CF_ACCOUNT_ID=
PROVIDER_CF_API_TOKEN=

# Google Gemini
PROVIDER_GEMINI_KEY=

# 阿里云百炼
PROVIDER_BAILIAN_KEY=

# 七牛云 Conatus
PROVIDER_QINIU_KEY=

# 天翼 TeleAI
PROVIDER_TELEAI_KEY=

# HowToFix
PROVIDER_HOWTOFIX_KEY=

# Malibu
PROVIDER_MALIBU_KEY=

# 百川
PROVIDER_BAICHUAN_KEY=

# GrexLabs（免 Key，留空即可）
PROVIDER_GREXLABS_KEY=

# Kilo Gateway（免 Key，留空即可）
PROVIDER_KILO_KEY=
```

### 7.2 命名规则

- 统一前缀 `PROVIDER_`，后跟平台大写名，后缀 `_KEY`。
- 特殊配置用 `_<FIELD>` 后缀，如 `PROVIDER_CF_ACCOUNT_ID`。
- 免 Key 平台变量留空或不填，适配器检查空值就走无认证模式。
- 现有的 `UPSTREAM_BASE` / `UPSTREAM2_BASE` 保持不变，不迁移（避免破坏已部署环境）。

### 7.3 用户接入流程

1. 用户在 Altare 控制台打开 `.env` 编辑界面。
2. 按上面模板把拿到的 Key 填到对应行。
3. 不需要填的平台留空，网关启动时自动跳过没配 Key 的平台（日志提示 `provider X skipped: no key`）。
4. 保存后重启网关（`git pull && node index.js` 或 Altare 的重启按钮）。

### 7.4 安全约束

- `.env` 已在 `.gitignore` 中（`envload.js` 读取，`index.js:6`）。
- 所有日志输出禁止打印 Key 值：适配器 `buildHeaders` 返回的 headers 在日志中脱敏（只打印 `Bearer ***`）。
- Key 不进入 `stats.json`、`circuit-state.json`、`auto-chains.json`。

---

## 八、与现有功能的共存

### 8.1 Mika 旧模型名

**`deepseek-v4.1-flash-1017` 的行为完全不变。**

现有 `MODEL_ROTATION['deepseek-v4.1-flash-1017']`（`index.js:48-51`）保留，Mika 继续请求这个名字，网关继续走现有的 primary/fallback 链。`auto` / `auto-vision` 是新增的虚拟模型名，不影响旧链。

实现方式：在 `handleProxy`（`index.js:104`）入口处判断请求的 `model` 字段：
- 如果是 `auto` 或 `auto-vision` → 走新的 `auto-chains.json` 路由。
- 如果是 `deepseek-v4.1-flash-1017` 或其他已有模型 → 走现有的 `MODEL_ROTATION` + `UPSTREAMS` 逻辑。
- 如果是其他模型名 → 走现有的 `UPSTREAM_MODEL_MAP` 逻辑。

### 8.2 工具箱（`tools.js`）

完全不受影响。`/tools/*` 路由在 `handleRequest`（`index.js:210`）中独立处理，不经过 `handleProxy`。

### 8.3 远程中继（`relay.js`）

完全不受影响。`/pair`、`/mcp`、`/device`、`/relay-admin` 路由在 `handleRequest`（`index.js:205`）中独立处理。

### 8.4 /stats 扩展

现有 `recordStat`（`index.js:72`）按 `upstreamName:model` 统计。扩展为按 `provider:model` 统计，同时记录失败原因：

```json
{
  "2026-12-11": {
    "groq:llama-3.3-70b": {
      "requests": 150,
      "success": 120,
      "failed": 30,
      "failReasons": {"429": 25, "timeout": 5},
      "promptTokens": 500000,
      "completionTokens": 200000
    }
  }
}
```

向后兼容：旧的 `requests` / `promptTokens` / `completionTokens` 字段保留，新增 `success` / `failed` / `failReasons`。

### 8.5 /health 扩展

现有 `/health`（`index.js:195-200`）只返回 `upstreams: ["primary", "fallback"]`。扩展为增加 `autoProviders` 字段，展示各平台熔断状态。

`/health` 仍然不需要认证（现有行为），因为只是 liveness 检查。但详细的熔断状态只在认证后的 `/health?detail=1` 或新增的 `/health/providers` 端点返回，避免泄露平台信息给匿名访问者。

---

## 九、统计与健康检查

### 9.1 统计维度

按 `(day, provider, model)` 三元组统计：
- `requests`：总请求数
- `success`：成功数
- `failed`：失败数
- `failReasons`：按原因分类计数（`quota_exhausted` / `rate_limited` / `pool_full` / `server_error` / `timeout` / `empty_response` / `bad_tool_json`）
- `promptTokens` / `completionTokens`：token 消耗（仅 JSON 响应能拿到 usage，流式响应用估算）
- `latencyMs`：平均延迟（可选，第一期不做）

流式响应的 token 估算：从 SSE `data` 行中累加 `choices[].delta.content` 的长度，粗略估算 completion tokens。不如 JSON 响应的 `usage` 字段精确，但足够做趋势分析。

### 9.2 主动探活

**结论：不做主动探活。**

理由：
- 每次探活请求烧真实额度（即使是免费额度也不必要地消耗）。
- 被动发现（第一个真实请求失败时触发熔断）足够快，用户感知是"第一个请求稍慢"。
- 每日重置型平台在 UTC 00:00-01:00 自动清除熔断标记，不需要探活来恢复。

### 9.3 让用户知道哪个平台额度用完

三个渠道：
1. **`/stats` 端点**：用户查看统计 JSON，看到哪个 provider 的 `failed` 数突增。
2. **`/health/providers` 端点**：返回各平台熔断状态，一目了然。
3. **502 错误响应**：所有候选失败时返回 `tried` 数组（见第四节），客户端可以直接展示。

---

## 十、降级与容灾

### 10.1 网关挂了的降级方案

**硬约束 #5 要求网关不能成为单点故障。** 降级方案：

客户端（nx2androidX / Codex / Mika）的配置文件里保留**直连后备**：

```
首选: https://mika.go.altare.global/v1  (网关)
后备1: https://<千问CF中继>.workers.dev/v1  (直连千问中继)
后备2: https://api.tokenhub.ai/v1  (直连TokenHub)
```

客户端逻辑：请求网关超时或 502/503 时，自动切到后备1，再失败切后备2。这是客户端侧的改动，不在本网关代码范围内，但方案要告知客户端需要实现这个逻辑。

### 10.2 Altare 不可用

Altare 是免费服务，可能随时消失。此时：
- 网关整台不可用 → 客户端降级到直连后备（上述方案）。
- 用户需要在其他平台（自己的 VM、其他免费 PaaS）重新部署网关 → `auto-chains.json` + `.env` 直接复制过去即可。

---

## 十一、实施分期

### 第一期：验证核心路由（预计 2-3 天）

**接入平台**：千问(CF中继) + 腾讯 TokenHub + Groq

理由：
- 千问和 TokenHub 已通，零风险。
- Groq 标准 OpenAI 兼容，接入最简单，每天 1000 次免费额度可观。
- 三家足够验证"多平台自动切换"的核心逻辑。

**工作内容**：
1. 创建 `auto-chains.json`，包含三家平台的候选链。
2. 创建 `providers/` 目录，实现 `openai-compat.js`（通用适配器）和 `qianwen-relay.js`。
3. 改造 `handleProxy`，新增 `auto` / `auto-vision` 虚拟模型的分支。
4. 实现熔断模块 `circuit.js`（内存 Map + JSON 快照）。
5. 扩展 `stats.json` 格式。
6. 扩展 `/health` 端点。

**验收标准**：
- `curl -d '{"model":"auto","messages":[{"role":"user","content":"hi"}]}'` 返回正常响应。
- 手动让某个平台返回 429（或模拟），网关自动切到下一个。
- 所有候选失败时返回 502 + 诊断信息。
- 现有 `deepseek-v4.1-flash-1017` 请求行为不变。
- 工具箱、远程中继、`/stats` 正常工作。

### 第二期：扩展平台（预计 2-3 天）

**新增平台**：Gemini + Cloudflare Workers AI + OpenRouter + HowToFix

工作内容：
1. 实现 `gemini.js`、`cloudflare.js` 适配器。
2. 接入 OpenRouter（通用 OpenAI 兼容，只需配 Key 和模型名）。
3. 接入 HowToFix（需确认免费池模型名单）。
4. 实现每日重置型熔断自动恢复逻辑（UTC 00:00-01:00 清除标记）。
5. 验证 `auto-vision` 链（含图片请求）。

**验收标准**：
- 所有新平台至少一次成功请求。
- 每日重置型平台在 UTC 00:00 后自动恢复。
- 图片请求自动走 `auto-vision` 链。

### 第三期：长尾平台与打磨（预计 2-3 天）

**新增平台**：百炼 + 七牛 + 天翼 + 百川 + Malibu + GrexLabs + Kilo

工作内容：
1. 验证百炼是否被拦新加坡 IP（如果被拦需要 CF 中继或放弃）。
2. 核实七牛 Key 401 问题。
3. 实现 `baichuan.js` 适配器（纯文本降级）。
4. 接入免 Key 平台（GrexLabs、Kilo）。
5. 处理 Malibu 池满员问题。
6. 实现请求上下文长度检测 + 自动选大上下文模型。
7. 打磨错误信息和日志。

**验收标准**：
- 所有可通平台纳入 `auto` 链。
- 百川不进带工具调用的链。
- 免 Key 平台 429 时自动熔断不卡住请求。

### 总工作量估算

- **新增文件**：`auto-chains.json`、`circuit.js`、`providers/` 目录（约 8 个文件）、测试脚本
- **修改文件**：`index.js`（约 50 行改动）、`README.md`（文档更新）、`.gitignore`（加 `circuit-state.json`）
- **总工时**：6-9 天（含测试和调优）

---

## 十二、风险与回滚

### 12.1 回滚策略

- **Git 策略**：每次实施前打 tag `pre-auto-v1`、`pre-auto-v2`、`pre-auto-v3`。出问题 `git checkout pre-auto-vX && node index.js` 回滚。
- **Altare 部署**：`git pull && node index.js`（或 Altare 重启按钮）。回滚就是 `git checkout <tag> && 重启`。
- **新旧并存**：第一期可以让新旧逻辑并存。`auto` 走新链，旧模型名走旧链。确认新链稳定后再考虑是否清理旧代码。

### 12.2 .env 改错的恢复

- `.env` 不在 git 里，所以 `git checkout` 不能恢复。
- **方案**：在仓库里放一个 `.env.example` 模板（不含真实 Key），用户改错时可以参照模板重新填。
- Altare 控制台如果有 `.env` 编辑历史功能则更好，但不依赖它。

### 12.3 额度误烧防护

- **白名单机制**：`auto-chains.json` 里只列出已确认的免费模型名。即使 Key 有权限访问付费模型，网关也不会请求白名单之外的模型。
- **余额型平台设上限**：HowToFix Standard 余额和百川赠金（`quotaType: "balance"`）设 `maxSpendPerDay` 字段（单位 token），网关在 `stats.json` 里跟踪当日消耗，超上限就熔断该平台到次日。
- **日志审计**：每次成功请求记录 `provider:model:estimatedTokens`，`/stats` 可以回溯是否有异常消耗。
- **链顺序校验**：启动时检查 `auto-chains.json` 中是否有已知的付费模型名（维护一个短黑名单），如果有就拒绝启动并报错。

### 12.4 已知风险清单

- **Altare 免费档关停**（中概率）：网关全灭 → 客户端直连后备（第十节）
- **千问/百炼拦截更多 IP**（中概率）：千问/百炼不可用 → CF 中继已覆盖千问；百炼待验证
- **免 Key 平台改规则**（中概率）：GrexLabs/Kilo 不可用 → 放在链末尾，熔断自动跳过
- **七牛 Key 彻底失效**（高概率）：七牛不可用 → 接入时先验证，不行就跳过
- **某平台 API 格式变更**（低概率）：该平台不可用 → 适配器层隔离，只改一个文件
- **链配置错误导致烧付费额度**（低概率）：金钱损失 → 白名单 + 余额上限 + 启动校验

---

## 附录 A：`auto-chains.json` 示例结构

```json
{
  "auto": [
    {
      "provider": "qianwen-relay",
      "model": "qwen3-coder-flash-2025-07-28",
      "priority": 1,
      "supportsTools": true,
      "supportsVision": false,
      "contextWindow": 131072,
      "quotaType": "onetime",
      "expiresAt": "2027-01-07",
      "estimatedTokens": 1000000
    },
    {
      "provider": "groq",
      "model": "llama-3.3-70b-versatile",
      "priority": 5,
      "supportsTools": true,
      "supportsVision": false,
      "contextWindow": 131072,
      "quotaType": "daily",
      "expiresAt": null,
      "estimatedTokens": null
    },
    {
      "provider": "gemini",
      "model": "gemini-2.0-flash",
      "priority": 6,
      "supportsTools": true,
      "supportsVision": false,
      "contextWindow": 1048576,
      "quotaType": "daily",
      "expiresAt": null,
      "estimatedTokens": null
    },
    {
      "provider": "tokenhub",
      "model": "minimax-m3.1-flash",
      "priority": 3,
      "supportsTools": true,
      "supportsVision": false,
      "contextWindow": 131072,
      "quotaType": "onetime",
      "expiresAt": "2027-06-01",
      "estimatedTokens": 1000000
    },
    {
      "provider": "baichuan",
      "model": "Baichuan4-Air",
      "priority": 99,
      "supportsTools": false,
      "supportsVision": false,
      "contextWindow": 131072,
      "quotaType": "balance",
      "expiresAt": null,
      "estimatedTokens": null,
      "maxSpendPerDay": 50000
    }
  ],
  "auto-vision": [
    {
      "provider": "qianwen-relay",
      "model": "qwen3-vl-flash",
      "priority": 1,
      "supportsTools": false,
      "supportsVision": true,
      "contextWindow": 131072,
      "quotaType": "onetime",
      "expiresAt": "2027-01-07",
      "estimatedTokens": 1000000
    },
    {
      "provider": "gemini",
      "model": "gemini-2.0-flash",
      "priority": 2,
      "supportsTools": false,
      "supportsVision": true,
      "contextWindow": 1048576,
      "quotaType": "daily",
      "expiresAt": null,
      "estimatedTokens": null
    }
  ]
}
```

## 附录 B：新增文件清单

- `auto-chains.json` — 虚拟模型候选链配置（入 git，不含 Key）
- `circuit.js` — 熔断器模块（入 git）
- `circuit-state.json` — 熔断状态快照（不入 git，.gitignore）
- `providers/index.js` — 适配器注册表（入 git）
- `providers/openai-compat.js` — 通用 OpenAI 兼容适配器（入 git）
- `providers/qianwen-relay.js` — 千问 CF 中继适配器（入 git）
- `providers/gemini.js` — Gemini 适配器（入 git）
- `providers/cloudflare.js` — Cloudflare Workers AI 适配器（入 git）
- `providers/baichuan.js` — 百川适配器，纯文本降级（入 git）
- `providers/grexlabs.js` — GrexLabs 免 Key 适配器（入 git）
- `providers/kilo.js` — Kilo Gateway 免 Key 适配器（入 git）
- `.env.example` — .env 模板，不含真实 Key（入 git）

---

## Link 审核（2026-12-12）

结论：**方向对、骨架可用，但不能原样实施**。以下问题实施前必须修正，其中前 4 条是硬伤。

### 硬伤（必须改）

1. **几个平台地址/模型名写错或留空**：TokenHub 真实地址是 `https://tokenhub.tencentmaas.com/v1`，不是方案里的 `api.tokenhub.ai`；千问中继的 `UPSTREAM_BASE` 不带 `/v1`（网关 `index.js` 里 `url.pathname.slice(3)` 已剥掉 `/v1`，Worker 再拼到千问 `/compatible-mode/v1`），方案写成 `workers.dev/v1` 会拼错路径。Groq 在用模型是 `openai/gpt-oss-120b` 不是 llama-3.3；Gemini 是 `gemini-3.5-flash` 不是 2.0。七牛（`https://api.qnaigc.com/v1`，模型 `qiniu/conatus-free`）、天翼（`https://api-maas.teleai.com.cn/v1`，模型 `Xing4.1-Preview`）、HowToFix（`https://api.howtofix.id/v1`）、Malibu（`https://api.malibu.tech/v1`，模型 `glm-5.3-flash-uncensored`）、GrexLabs（`https://www.grexlabs.in/api/v1`）、Kilo（`https://api.kilo.ai/api/gateway`）这些都有实测记录，方案不该留「待确认」，实施时按台账填。
2. **排序公式自相矛盾**：`priority×1000 + 到期天数` 里到期天数最多几百，永远压不过 priority 的千位差，而方案给每个候选的 priority 又都不相同——结果「先烧快到期的」永远不生效。且 3.1 列表把一次性额度的千问排 1、2 名，与 3.3「每日重置型优先」互相打架。改法：分桶排序——先每日重置型（不用白不用），再一次性型按到期日升序，余额型和免 Key 型垫底；桶内快模型优先。priority 只做桶内微调。
3. **漏了 `/v1/models` 和客户端适配**：App 靠拉模型列表选模型，网关必须在 `/v1/models` 里把 `auto`、`auto-vision` 列出来；且 nx2androidX 有看图白名单（`KNOWN_VISION_MODELS`），`auto-vision` 不进白名单截图会被 pi 引擎剥掉——要么给 App 打一行白名单补丁，要么靠 1×1 探针，方案没提。Codex 走的是 Responses API（`/v1/responses`）经 Magpie，不是直连网关 chat 接口，方案里「Codex 只选 auto」要经 Magpie 加一个 provider 转发，不能假设直连。
4. **熔断恢复时间一刀切 UTC 00:00 是错的**：HowToFix 池子北京时间 01:00 重置，Groq/OpenRouter/Cloudflare 各有自己的重置时刻。每个平台要在配置里写自己的重置时区/时刻，熔断冷却到该平台下一次重置，而不是统一 UTC 零点。401 也不能一律当额度耗尽：Key 失效（如七牛 401）应永久熔断并告警，额度耗尽才等重置，两者靠响应体区分，区分不了时按 Key 失效处理并在 /health 里标红。

### 重要修正

5. **「空回复/工具 JSON 坏直接 failover」只对非流式成立**：JSON 全缓冲时可以验完再决定换不换；流式 headers 已发出，验出来也换不了，只能结束响应。方案 4.1 没区分，实施时按流式/非流式分开写。百川的防护靠事前过滤（supportsTools:false），不能靠事后验 JSON。
6. **适配器层过度设计**：14 个平台里 12 个是标准 OpenAI 兼容，差异只是 base URL、Key、模型名——一张配置表（provider 名→base/keyEnv/特殊 headers）就够，不需要每平台一个模块文件。只有 Cloudflare（account id 拼路径）和 Gemini（参数清洗）值得单独处理。砍掉 `providers/` 目录，工期能省一半。
7. **`auto-chains.json` 热更新与部署方式冲突**：Altare 启动是 git pull，控制台里手改的文件下次重启会被仓库版本覆盖或冲突。链配置就放 git 仓库里，改链=改文件推 GitHub 重启，1 分钟的事；mtime 热更新可以保留但只作本地调试。另注意仓库是公开的，链配置会公开平台/模型/到期日（不含 Key），可接受但要让用户知道。
8. **客户端自动降级不现实**：App/Codex/Mika 都不支持「首选+后备地址列表」自动切换，方案第十节的客户端逻辑没人实现。实际降级就是保留现有直连配置不删，网关挂了手动切回去；Mika 的旧链本身就在网关上，网关全灭时 Mika 先瘫——所以第一期上线前先给 Mika 留一条直连千问的备用配置说明。
9. **余额型上限用 token 数不可靠**：HowToFix 同一个 Key 先扣免费池再扣 Standard 余额，网关分不清这笔扣的哪边，`maxSpendPerDay` 按 token 估算会误判。更稳的做法：HowToFix 只白名单免费池模型，Standard 余额默认不进 auto 链，用户明确同意才加；百川赠金同理垫底且默认关。
10. **缺网关自身限流**：auto 把十几个平台的额度汇到一个密码上，密码泄露=全部额度被烧。至少加每分钟请求上限和单请求 max_tokens 上限，/stats 异常消耗能看出来。流式 token 估算（解析 SSE 累加）费 CPU 且不准，砍掉，流式只记请求数。
11. **auto-vision 候选太单薄**：漏了 HowToFix `glm-5.3-flash`（已验证看图）、百炼 qwen-vl 系列、TokenHub 视觉模型、OpenRouter 免费 Nemotron VL。看图链至少排 4-5 个候选再上线。
12. **工期高估**：6-9 天是按全职开发估的；按现有网关代码量（index.js 267 行）和已通的两家，第一期核心（配置表+熔断+auto 分支+models 列表）实际是几小时的活。分期顺序保留，时间按「第一期当天、第二三期各半天」理解即可。

### 认同的部分

只做 auto/auto-vision 不加 auto-code；第一期不做实时额度同步、靠熔断被动发现；不主动探活烧额度；旧 Mika 链不动、新旧并存；白名单只放免费模型；/health 详情要认证；git tag 回滚。这些都对，照做。

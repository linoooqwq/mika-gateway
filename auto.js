// Auto gateway: virtual models `auto` / `auto-vision` over free-quota
// providers. Chain config lives in code (git-versioned, deployed by pull):
// a chains file edited in the Altare console would be overwritten by the
// next git pull, and keys never live here anyway (env only). The repo is
// public, so this file exposes provider/model/expiry names, never secrets.
// Optional override: AUTO_CHAINS_JSON env var with the same shape as CHAINS.
//
// Sorting is bucketed (Link audit fix): daily-reset quota first (use it or
// lose it), then one-time quota by earliest expiry, balance/no-key last.
// priority only breaks ties inside a bucket.
const fs = require('fs');
const path = require('path');

// Provider table: name -> base URL, env var holding the key, quota reset.
// baseEnv lets tests (and future relays) point a provider elsewhere.
// `keyEnv: null` + `noKey: true` means the provider needs no key.
// `optional: true` providers are skipped silently when their key is unset.
const PROVIDERS = {
  qianwen: {
    // Existing Mika primary: Cloudflare Worker relay, base has NO /v1 suffix
    // (gateway strips /v1 from the path, worker appends /compatible-mode/v1).
    base: process.env.UPSTREAM_BASE || '',
    key: process.env.UPSTREAM_KEY || '',
    reset: null, // one-time quota, no daily reset
  },
  tokenhub: {
    base: process.env.UPSTREAM2_BASE || 'https://tokenhub.tencentmaas.com/v1',
    key: process.env.UPSTREAM2_KEY || '',
    reset: null,
  },
  groq: {
    base: process.env.PROVIDER_GROQ_BASE || 'https://api.groq.com/openai/v1',
    key: process.env.PROVIDER_GROQ_KEY || '',
    optional: true,
    reset: { utcHour: 0 }, // Groq daily limits reset at UTC midnight
  },
  gemini: {
    base: process.env.PROVIDER_GEMINI_BASE || 'https://generativelanguage.googleapis.com/v1beta/openai',
    key: process.env.PROVIDER_GEMINI_KEY || '',
    optional: true,
    // Free-tier daily quota resets at Pacific midnight ~= Beijing 16:00.
    reset: { tzOffsetMinutes: -480, hour: 0 },
  },
  cloudflare: {
    base: process.env.PROVIDER_CLOUDFLARE_BASE ||
      (process.env.PROVIDER_CLOUDFLARE_ACCOUNT_ID
        ? `https://api.cloudflare.com/client/v4/accounts/${process.env.PROVIDER_CLOUDFLARE_ACCOUNT_ID}/ai/v1` : ''),
    key: process.env.PROVIDER_CLOUDFLARE_KEY || '',
    optional: true,
    reset: { utcHour: 0 },
  },
  openrouter: {
    base: process.env.PROVIDER_OPENROUTER_BASE || 'https://openrouter.ai/api/v1',
    key: process.env.PROVIDER_OPENROUTER_KEY || '',
    optional: true,
    reset: { utcHour: 0 },
  },
  howtofix: {
    base: process.env.PROVIDER_HOWTOFIX_BASE || 'https://api.howtofix.id/v1',
    key: process.env.PROVIDER_HOWTOFIX_KEY || '',
    optional: true,
    // Free shared pool resets 01:00 Beijing. Whitelist below contains ONLY
    // free-list models: the same key also holds paid Standard balance.
    reset: { tzOffsetMinutes: 480, hour: 1 },
  },
  tokenfuture: {
    // Gift balance only: the key must stay on the 公益 (gift) group, which
    // deducts gift balance only. Daily check-in gift expires at Beijing midnight,
    // so this is the most perishable quota on the chain and burns first.
    // Verified 2026-12-12: GPT gift group, gpt-6.1-terra / gpt-6-luna reply.
    base: process.env.PROVIDER_TOKENFUTURE_BASE || 'https://tokenfuture.si/v1',
    key: process.env.PROVIDER_TOKENFUTURE_KEY || '',
    optional: true,
    reset: { tzOffsetMinutes: 480, hour: 0 },
  },
  runcomputer: {
    // Two $0 models only (deepseek-v4.1-flash-1017, subq-savant-1.4-free);
    // every other model on the key is paid, balance $0. Verified 2026-12-12.
    // Free pool can be slow, so chain-tail only.
    base: process.env.PROVIDER_RUNCOMPUTER_BASE || 'https://api.runcomputer.id/v1',
    key: process.env.PROVIDER_RUNCOMPUTER_KEY || '',
    optional: true,
    reset: { tzOffsetMinutes: 480, hour: 0 },
  },
  teleai: {
    // Tianyi TeleAI Xing4.1-Preview: purchased package 967.5/1000M tokens
    // remaining (2026-12-12 console check), expiring 2027-01-05. Pure text
    // verified in nx2androidX; tool calling untested, so supportsTools is
    // false until a tool call is verified against it.
    base: process.env.PROVIDER_TELEAI_BASE || 'https://api-maas.teleai.com.cn/v1',
    key: process.env.PROVIDER_TELEAI_KEY || '',
    optional: true,
    reset: null, // one-time package, no daily reset
  },
  bailian: {
    // Alibaba Bailian (DashScope compatible mode): same model families as
    // Qianwen but a separate quota pool. 2026-12-12 console check: 234
    // models with quota, 10 key models 995.96万/1000万, mostly expiring
    // 2027-01-07. Added 2026-12-12; key via PROVIDER_BAILIAN_KEY in .env.
    base: process.env.PROVIDER_BAILIAN_BASE || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    key: process.env.PROVIDER_BAILIAN_KEY || '',
    optional: true,
    reset: null, // one-time quota, no daily reset
  },
  grexlabs: {
    // GrexLabs: no key / no registration, :free models reply with a
    // placeholder key. Verified 2026-12-12: /v1/models lists 21 free
    // models, deepseek-v4:free chat 200. Limits unpublished, so it sits
    // in the nokey bucket (last) as a backstop. Tool support untested,
    // so supportsTools is false until verified.
    base: process.env.PROVIDER_GREXLABS_BASE || 'https://www.grexlabs.in/api/v1',
    key: '',
    noKey: true,
    optional: true,
    reset: null,
  },
  malibu: {
    // Malibu: 1M free tokens/day on the Apple Silicon pool. Key via
    // PROVIDER_MALIBU_KEY. Console check 2026-12-13 00:04: quota
    // 999,827/1M left, 4 active keys, account fine; live free models
    // were llama-3.2-3b-instruct and glm-5.3-flash-uncensored (8/15
    // free slots, pool fluctuates minute to minute). The model id is
    // llama-3.2-3b-instruct, NOT llama-3.2-3b (that id 404s). API calls
    // from the VM timed out repeatedly that night; chain failover +
    // circuit breaker skip it while unreachable.
    base: process.env.PROVIDER_MALIBU_BASE || 'https://api.malibu.tech/v1',
    key: process.env.PROVIDER_MALIBU_KEY || '',
    optional: true,
    reset: { utcHour: 0 },
  },
  tokenharbor: {
    // Token Harbor: $0 plan, no card, :free ids on a value-based
    // allowance per rolling 7-day period (60 req/min, 1800/hr).
    // Key via PROVIDER_TOKENHARBOR_KEY. Free ids rotate; the two
    // verified in Dec 2026 are deepseek-v4.1-flash:free and
    // mimo-v2.6-flash:free. NOTE 2026-12-13 00:40: key is valid (429s,
    // not 401/403) but no live 200 was observed from the VM that
    // night — two 429 rate limits, then a read timeout. Kept as a
    // low-priority backstop (balance bucket, after Runcomputer);
    // failover + circuit breaker skip it while it misbehaves, and
    // supportsTools stays false until a live 200 with tools is seen.
    base: process.env.PROVIDER_TOKENHARBOR_BASE || 'https://tokenharbor.ai/v1',
    key: process.env.PROVIDER_TOKENHARBOR_KEY || '',
    optional: true,
    reset: null, // rolling 7-day allowance, no fixed reset
  },
  deepseek: {
    // Official DeepSeek API: pay per token, no free tier; top-up
    // balance never expires. Key via PROVIDER_DEEPSEEK_KEY. Only
    // deepseek-flash is wired (cheap, ~$0.15-0.30/M input);
    // deepseek-v4-pro is deliberately NOT in the chain — user said
    // 2026-12-13 01:10 it is too expensive. Live-tested 2026-12-13
    // 01:09: deepseek-flash 200 (one transient read timeout on the
    // first try, then 200 in ~15s), deepseek-v4-pro 200. Balance
    // bucket, LAST (priority 100): paid, so it is only touched when
    // every free candidate fails (user rule 2026-12-13 01:22).
    // Off-peak only (user rule 2026-12-13 01:20): peak Mon-Fri
    // 01:00-04:00 and 06:00-10:00 UTC is double price; off-peak
    // $0.15 in / $0.60 out per 1M tokens. Context 1M (official docs).
    base: process.env.PROVIDER_DEEPSEEK_BASE || 'https://api.deepseek.com/v1',
    key: process.env.PROVIDER_DEEPSEEK_KEY || '',
    optional: true,
    reset: null, // topped-up balance does not expire
  },
  freepi: {
    // Freepi: free AI coding assistant, ad-supported, no card. One API
    // key per account, personal use. Key via PROVIDER_FREEPI_KEY.
    // OpenAI base https://inference.freepi.ai/v1 (Anthropic form is
    // https://inference.freepi.ai). Live-tested 2026-12-13 11:33:
    // deepseek-v4.1-flash chat 200 in ~10s, no ads_required 403.
    // Daily free allowance refills daily (amount + reset hour
    // unpublished). Only the verified model is wired; other Freepi
    // models (GLM 5.3 Flash, Kimi K3.1 Pro, Qwen 3.7 Flash, Hy4
    // Flash, MiMo V2.6 Flash) stay out until each is verified live.
    // Tool/vision support unverified, so both stay false. Context
    // 128K is assumed (flash class), unverified.
    base: process.env.PROVIDER_FREEPI_BASE || 'https://inference.freepi.ai/v1',
    key: process.env.PROVIDER_FREEPI_KEY || '',
    optional: true,
    reset: null, // daily refill, reset hour unpublished
  },
  kado: {
    // Kado: permanent $0, no card, no paid tier. Ad-supported;
    // commercial queries may show partner offers. Key via
    // PROVIDER_KADO_KEY. OpenAI base https://api.kado.so/v1,
    // model `kado` = DeepSeek-V4.1-Flash-1017 (128K, Azure-hosted).
    // Live-tested 2026-12-13 15:52: chat 200 in ~10.6s. Quota:
    // 1,000 req/day or 2M effective tokens/day (per
    // safety_identifier), 60 RPM. Requires a stable, non-PII
    // safety_identifier on every request (400 without it) — injected
    // by prepareBody() below. Dashboard app is "Sandbox" tier showing
    // 2,000 free requests; daily refresh behaviour unverified —
    // failover covers a 429.
    base: process.env.PROVIDER_KADO_BASE || 'https://api.kado.so/v1',
    key: process.env.PROVIDER_KADO_KEY || '',
    optional: true,
    reset: null, // daily refill
  },
  telnyx: {
    // Telnyx Pretrial: $25 AI credits, 30 days (registered 2026-12-13,
    // expires ~2027-01-12). No card/payment/real-name. OpenAI base
    // https://api.telnyx.com/v2/ai/openai (Playground also offers a
    // Responses API at /responses). Playground models include
    // deepseek-ai/DeepSeek-V4.1-Flash-1017 (default),
    // zai-org/GLM-5.3-Flash, moonshotai/Kimi-K3. Key via
    // PROVIDER_TELNYX_KEY. NOTE: the Portal API Keys list shows only a
    // Key Identifier — the real secret is shown once in the creation
    // dialog. The first key's secret was lost (direct curl with the
    // identifier 401s "malformed" on every endpoint incl. plain
    // /v2/api_keys); the replacement key (2026-12-13 16:29, old one
    // deleted — Pretrial allows only 1 key) had its true secret pasted
    // from the browser clipboard straight into .env, never read back.
    // Live 200 via the gateway still pending verification. Only the
    // Playground-default model is wired; GLM/Kimi stay out until each
    // is verified live. Tools/vision unverified, so both false.
    base: process.env.PROVIDER_TELNYX_BASE || 'https://api.telnyx.com/v2/ai/openai',
    key: process.env.PROVIDER_TELNYX_KEY || '',
    optional: true,
    reset: null, // one-time $25 credit, 30-day expiry, no refill
  },
  xfyun: {
    // iFlytek Spark X2.6 via 讯飞星辰 MaaS (maas.xfyun.cn): 10亿 Token
    // free gift claimed 2026-12-14, 31 days valid (expires ~2027-01-14).
    // Phone + personal real-name, no card. OpenAI base
    // https://maas-api.cn-huabei-1.xf-yun.com/v2 (chat completions at
    // /v2/chat/completions; Anthropic form at /anthropic). Key `ak-…`
    // via PROVIDER_XFYUN_KEY (console → API 调用 / APIKEY 管理).
    // The 10亿 gift applies ONLY to model `spark-x2.6` — the same key
    // on any other model bills cash, so only spark-x2.6 is wired.
    // Live-tested 2026-12-14: HTTP 200, first call 34s (cold start),
    // tool-call probe 12s returned a proper tool_call; the model emits
    // reasoning_content (gateway strips it from assistant messages)
    // and with a tiny max_tokens the reasoning eats the budget, so
    // keep max_tokens generous. 1M context. 429s reported under
    // concurrency — stagger parallel requests.
    base: process.env.PROVIDER_XFYUN_BASE || 'https://maas-api.cn-huabei-1.xf-yun.com/v2',
    key: process.env.PROVIDER_XFYUN_KEY || '',
    optional: true,
    reset: null, // one-time 10亿 Token gift, 31-day expiry, no refill
  },
  tokenrouter: {
    // TokenRouter (tokenrouter.com, PaleBlueDot AI): unified gateway,
    // OpenAI base https://api.tokenrouter.com/v1. Free plan needs no
    // card: 1,000 gateway requests/month, 2 providers. Key via
    // PROVIDER_TOKENROUTER_KEY (Console -> API Keys).
    // Live-tested 2026-12-15 from the VM: deepseek-v4.1-flash-1017-free
    // chat 200 in ~8.9s, tool-call probe 200 in ~7.2s with a proper
    // tool_call; the model emits reasoning_content (gateway strips it
    // from assistant messages), so keep max_tokens generous. Only the
    // deepseek free model is wired; z-ai/glm-5.3-flash-free is $0 on
    // the model page but answers 403 insufficient_user_quota at $0
    // balance (needs a top-up first) — NOT wired, user rule: no
    // payment without explicit approval.
    base: process.env.PROVIDER_TOKENROUTER_BASE || 'https://api.tokenrouter.com/v1',
    key: process.env.PROVIDER_TOKENROUTER_KEY || '',
    optional: true,
    reset: null, // free plan: 1,000 requests/month, no daily refill; quota exhaustion parks 30 days
  },
  minekuai: {
    // Minekuai (麦块云, minekuai.cn): Chinese AI API platform,
    // DeepSeek + GLM locally deployed. OpenAI base
    // https://ai-api.minekuai.cn/v1 (the old https://minekuai.cn/v1
    // is retired, 410). Key via PROVIDER_MINEKUAI_KEY (console ->
    // API 密钥, key named "工具", group follows Lite tier).
    // Free: registration = Lite tier; the only free model is
    // deepseek-v4.1-flash-1017 (quantized, temporary deployment,
    // may be adjusted; 256K context on Lite). Free quota ~78.49M
    // tokens/day, resets 24:00. Other models (1214, 1214-fast,
    // kimi-k3.1-pro) are paid pay-as-you-go (¥1/100M) — NOT wired.
    // No GLM models online at all. Tools/vision unverified, both
    // false. Live-test pending.
    base: process.env.PROVIDER_MINEKUAI_BASE || 'https://ai-api.minekuai.cn/v1',
    key: process.env.PROVIDER_MINEKUAI_KEY || '',
    optional: true,
    reset: null, // daily free quota resets 24:00
  },
  tokenav: {
    // TokenAV (tokenav.ai, "77AI"): OpenAI-compatible relay gateway.
    // OpenAI base https://www.tokenav.ai/v1. Key via
    // PROVIDER_TOKENAV_KEY (console -> API keys, `sk-...`).
    // This key's group serves only DeepSeek models; /v1/models
    // lists 7, all DeepSeek V4 family. Only
    // deepseek-v4.1-flash-1214 is wired (verified live 2026-12-19:
    // chat 200, clean prompt_tokens 37 — unlike the base
    // deepseek-v4.1-flash, which adds ~6,920 hidden prompt
    // tokens per call). The 1214 model emits reasoning_content
    // (gateway strips it from assistant messages), so keep
    // max_tokens generous. Free signup credit, no card; user
    // 2026-12-19: quota is 200M tokens, 7-day validity (expires
    // 2026-12-26) — onetime bucket, earliest expiry, so the
    // chain burns it first.
    // Tools/vision unverified, both false. Context 128K is
    // assumed (flash class), unverified.
    base: process.env.PROVIDER_TOKENAV_BASE || 'https://www.tokenav.ai/v1',
    key: process.env.PROVIDER_TOKENAV_KEY || '',
    optional: true,
    reset: null, // one-time 200M credit, 7-day expiry (2026-12-26), no refill
  },
  ant: {
    // 蚂蚁数科 DTMaaS (maas.antdigital.com): Chinese AI API platform,
    // 141-model aggregate (Qwen, DeepSeek, GLM, Kimi, Ling). OpenAI base
    // https://maas-api.antdigital.com/v1. Key via PROVIDER_ANT_KEY
    // (console -> apiKey page, `sk-...`). User has 2 accounts, BOTH with
    // 7000 Credit, 1-month validity → expires 2027-01-23 (both wired:
    // ant = account 1, ant2 = account 2). /v1/models lists 20 models
    // (verified live 2026-12-23: models 200); only
    // deepseek-v4.1-flash-1214 is wired (1M input / 384K output per the
    // listing). Tools/vision unverified, both false. Singapore cannot
    // reach Ant direct (Cloudflare 502) — goes via the HK relay box
    // Caddy reverse proxy (PROVIDER_ANT_BASE).
    base: process.env.PROVIDER_ANT_BASE || 'https://maas-api.antdigital.com/v1',
    key: process.env.PROVIDER_ANT_KEY || '',
    optional: true,
    reset: null, // one-time 7000 Credit pool, expires 2027-01-23, no refill
  },
  ant2: {
    // Second Ant DTMaaS account, same platform/model/quota as ant:
    // 7000 Credit, expires 2027-01-23. Key via PROVIDER_ANT2_KEY,
    // base via PROVIDER_ANT2_BASE (same HK relay box Caddy proxy).
    base: process.env.PROVIDER_ANT2_BASE || 'https://maas-api.antdigital.com/v1',
    key: process.env.PROVIDER_ANT2_KEY || '',
    optional: true,
    reset: null, // one-time 7000 Credit pool, expires 2027-01-23, no refill
  },
  raccoon: {
    // 商汤小浣熊 (office-raccoon) via the xhx2api gateway running on
    // the HK relay box; public base https://103-146-230-25.sslip.io/xhx/v1
    // (Caddy strips /xhx, /admin is NOT exposed). Key via
    // PROVIDER_RACCOON_KEY (gateway /v1 api_key). Account linooo,
    // 9298 points (9000 signup reward); ~0.5 points/1k tokens at x1;
    // daily check-in +300 auto-claimed at 00:01; no known expiry.
    // Live-tested 2026-12-20 via Magpie: sn-deepseek-v4-1-flash-1214
    // chat 200, clean prompt tokens (11). Tools/vision unverified,
    // both false except kimi-k3-1-pro (vision tag in catalog).
    base: process.env.PROVIDER_RACCOON_BASE || 'https://103-146-230-25.sslip.io/xhx/v1',
    key: process.env.PROVIDER_RACCOON_KEY || '',
    optional: true,
    reset: null, // points pool, daily check-in refills +300; no fixed reset
  },
};

// Candidate fields: provider, model (whitelist: free models only),
// bucket: daily|onetime|balance|nokey, priority (in-bucket tiebreak,
// fast models first), supportsTools, supportsVision, contextWindow,
// expiresAt (one-time quota expiry, for burn-earliest-first),
// offPeakOnly (only offered outside the provider's peak-price hours).
const DEFAULT_CHAINS = {
  auto: [
    // TokenFuture gift balance expires at Beijing midnight (check-in
    // $1->$7/day): burn it before every other daily pool. Vision untested,
    // so text chain only; tool-param rejection fails over without tripping.
    { provider: 'tokenfuture', model: 'gpt-6.1-terra', bucket: 'daily', priority: 1, supportsTools: true, supportsVision: false, contextWindow: 262144 },
    { provider: 'tokenfuture', model: 'gpt-6-luna', bucket: 'daily', priority: 2, supportsTools: true, supportsVision: false, contextWindow: 262144 },
    { provider: 'groq', model: 'openai/gpt-oss-120b', bucket: 'daily', priority: 10, supportsTools: true, supportsVision: false, contextWindow: 131072 },
    { provider: 'gemini', model: 'gemini-3.5-flash-lite', bucket: 'daily', priority: 5, supportsTools: true, supportsVision: true, contextWindow: 1048576 },
    { provider: 'gemini', model: 'gemini-3.5-flash', bucket: 'daily', priority: 15, supportsTools: true, supportsVision: true, contextWindow: 1048576 },
    { provider: 'howtofix', model: 'deepseek-v4.1-flash-1017', bucket: 'daily', priority: 20, supportsTools: true, supportsVision: false, contextWindow: 1048576 },
    { provider: 'cloudflare', model: '@cf/qwen/qwen2.5-coder-32b-instruct', bucket: 'daily', priority: 30, supportsTools: false, supportsVision: false, contextWindow: 32768 },
    { provider: 'openrouter', model: 'openrouter/free', bucket: 'daily', priority: 40, supportsTools: false, supportsVision: false, contextWindow: 262144 },
    { provider: 'howtofix', model: 'qwen3.7-max', bucket: 'daily', priority: 45, supportsTools: true, supportsVision: false, contextWindow: 262144 },
    { provider: 'openrouter', model: 'meta/muse-ember-1.1:free', bucket: 'daily', priority: 50, supportsTools: false, supportsVision: true, contextWindow: 1048576 },
    // Freepi deepseek-v4.1-flash: free daily allowance, live 200
    // 2026-12-13 11:33 (~10s). Sits after the proven daily pool,
    // before flaky Malibu; tools/vision unverified so both false.
    { provider: 'freepi', model: 'deepseek-v4.1-flash', bucket: 'daily', priority: 55, supportsTools: false, supportsVision: false, contextWindow: 131072 },
    // TokenRouter deepseek-v4.1-flash-1017-free: $0 in/out, free plan
    // (no card, 1,000 gateway requests/month). Live-tested 2026-12-15:
    // chat 200 in ~8.9s, tool-call probe 200 in ~7.2s (proper
    // tool_call). Sits after Freepi/Kado (both no-tools) so the
    // 1,000/month cap is spent only as a fallback; tools verified, so
    // tool requests reach it right after HowToFix. GLM free route
    // (z-ai/glm-5.3-flash-free) is $0 on the model page but 403
    // insufficient_user_quota at $0 balance — needs a top-up, NOT wired.
    // Context 128K is conservative/unverified.
    { provider: 'tokenrouter', model: 'deepseek/deepseek-v4.1-flash-1017-free', bucket: 'daily', priority: 57, supportsTools: true, supportsVision: false, contextWindow: 131072 },
    // Minekuai deepseek-v4.1-flash-1017: free daily quota (~78.49M,
    // resets 24:00), Lite tier, 256K context. Quantized, temporary
    // deployment — sits after TokenRouter as another DeepSeek
    // fallback. Tools/vision unverified so both false.
    { provider: 'minekuai', model: 'deepseek-v4.1-flash-1017', bucket: 'daily', priority: 58, supportsTools: false, supportsVision: false, contextWindow: 262144 },
    // Kado `kado` (DeepSeek V4.1 Flash): permanent free, live 200
    // 2026-12-13 15:52 (~10.6s). 1,000 req/day or 2M tokens/day —
    // bigger daily pool than Freepi, so it sits just before it.
    // Tools/vision unverified so both false.
    { provider: 'kado', model: 'kado', bucket: 'daily', priority: 53, supportsTools: false, supportsVision: false, contextWindow: 131072 },
    { provider: 'malibu', model: 'llama-3.2-3b-instruct', bucket: 'daily', priority: 60, supportsTools: true, supportsVision: false, contextWindow: 131072 },
    { provider: 'malibu', model: 'glm-5.3-flash-uncensored', bucket: 'daily', priority: 62, supportsTools: true, supportsVision: false, contextWindow: 131072 },
    // Raccoon (商汤小浣熊 via xhx2api gateway on the HK relay box):
    // 9298 points (9000 signup reward), ~0.5 points/1k tokens at x1,
    // daily check-in +300 auto-claimed at 00:01, no known expiry.
    // Live-tested 2026-12-20 via Magpie: sn-deepseek-v4-1-flash-1214
    // chat 200, clean prompt tokens. Sits after the main daily pool
    // (p65-69). Tools/vision unverified except kimi-k3-1-pro (vision).
    { provider: 'raccoon', model: 'sn-deepseek-v4-1-flash-1214', bucket: 'daily', priority: 65, supportsTools: false, supportsVision: false, contextWindow: 131072 },
    { provider: 'raccoon', model: 'sn-glm-5-3-flash', bucket: 'daily', priority: 66, supportsTools: false, supportsVision: false, contextWindow: 131072 },
    { provider: 'raccoon', model: 'sn-kimi-k3-1-pro', bucket: 'daily', priority: 67, supportsTools: false, supportsVision: true, contextWindow: 131072 },
    { provider: 'raccoon', model: 'sn-glm-5-4', bucket: 'daily', priority: 68, supportsTools: false, supportsVision: false, contextWindow: 131072 },
    { provider: 'raccoon', model: 'sn-minimax-m4', bucket: 'daily', priority: 69, supportsTools: false, supportsVision: false, contextWindow: 131072 },
    // TokenAV one-time credit, 200M tokens, expires 2026-12-26 —
    // earliest onetime expiry, so the bucket sort burns it before
    // TeleAI (2027-01-05). User: "先用这个".
    { provider: 'tokenav', model: 'deepseek-v4.1-flash-1214', bucket: 'onetime', priority: 5, supportsTools: false, supportsVision: false, contextWindow: 131072, expiresAt: '2026-12-26' },
    // TeleAI one-time package expiring 2027-01-05 — second-earliest
    // onetime expiry, so the bucket sort burns it after TokenAV
    // (2026-12-26) and before Qianwen (2027-01-07).
    // 1M context, ~967M tokens left. Pure text only, no tools yet.
    { provider: 'teleai', model: 'Xing4.1-Preview', bucket: 'onetime', priority: 5, supportsTools: false, supportsVision: false, contextWindow: 1048576, expiresAt: '2027-01-05' },
    // Qianwen one-time quota, mostly expiring 2027-01-07; fast first,
    // slow flagships as backstops (same lesson as the Mika chain).
    { provider: 'qianwen', model: 'qwen3-coder-flash-2025-07-28', bucket: 'onetime', priority: 10, supportsTools: true, supportsVision: false, contextWindow: 262144, expiresAt: '2027-01-07' },
    { provider: 'qianwen', model: 'qwen3-vl-flash', bucket: 'onetime', priority: 20, supportsTools: true, supportsVision: true, contextWindow: 262144, expiresAt: '2027-01-07' },
    // 2026-12-12 cleanup: kimi-k3.1-pro, qwen3.7-max-2026-06-08 and glm-5.4
    // all hit 0 on Qianwen (console 22:41); replaced with verified-full
    // kimi-k2.7-code, qwen3.7-plus, glm-5.3. deepseek-v4-pro-0813 kept
    // (95.96万 left).
    { provider: 'qianwen', model: 'kimi-k2.7-code', bucket: 'onetime', priority: 30, supportsTools: true, supportsVision: false, contextWindow: 262144, expiresAt: '2027-01-07' },
    { provider: 'qianwen', model: 'deepseek-v4-pro-0813', bucket: 'onetime', priority: 40, supportsTools: true, supportsVision: false, contextWindow: 131072, expiresAt: '2027-01-07' },
    { provider: 'qianwen', model: 'qwen3.7-plus', bucket: 'onetime', priority: 50, supportsTools: true, supportsVision: false, contextWindow: 262144, expiresAt: '2027-01-07' },
    { provider: 'qianwen', model: 'glm-5.3', bucket: 'onetime', priority: 60, supportsTools: true, supportsVision: false, contextWindow: 202752, expiresAt: '2027-01-07' },
    // Bailian one-time quota, same 2027-01-07 expiry as Qianwen; priorities
    // sit after Qianwen so existing failover order is unchanged.
    { provider: 'bailian', model: 'qwen3.7-plus', bucket: 'onetime', priority: 70, supportsTools: true, supportsVision: false, contextWindow: 262144, expiresAt: '2027-01-07' },
    { provider: 'bailian', model: 'kimi-k2.7-code', bucket: 'onetime', priority: 72, supportsTools: true, supportsVision: false, contextWindow: 262144, expiresAt: '2027-01-07' },
    { provider: 'bailian', model: 'glm-5.3', bucket: 'onetime', priority: 74, supportsTools: true, supportsVision: false, contextWindow: 202752, expiresAt: '2027-01-07' },
    { provider: 'bailian', model: 'qwen-max', bucket: 'onetime', priority: 76, supportsTools: true, supportsVision: false, contextWindow: 262144, expiresAt: '2027-01-07' },
    { provider: 'bailian', model: 'deepseek-v4-pro-0813', bucket: 'onetime', priority: 78, supportsTools: true, supportsVision: false, contextWindow: 131072, expiresAt: '2027-01-07' },
    // Telnyx Pretrial $25 AI credits, 30 days (registered 2026-12-13,
    // expires ~2027-01-12): onetime expiry sits after Qianwen/Bailian
    // (2027-01-07) and before TokenHub (2027-12-07), so the bucket
    // sort burns it third. Only the Playground-default model wired.
    { provider: 'telnyx', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', bucket: 'onetime', priority: 80, supportsTools: false, supportsVision: false, contextWindow: 131072, expiresAt: '2027-01-12' },
    // iFlytek Spark X2.6: 10亿 Token gift claimed 2026-12-14, expires
    // ~2027-01-14 — expiry sits after Telnyx (2027-01-12) and before
    // TokenHub (2027-12-07), so the bucket sort burns it fourth.
    // Tool calls verified live on the OpenAI endpoint (2026-12-14).
    { provider: 'xfyun', model: 'spark-x2.6', bucket: 'onetime', priority: 85, supportsTools: true, supportsVision: false, contextWindow: 1048576, expiresAt: '2027-01-14' },
    // TokenHub one-time quota expiring 2027-12-07: later expiry, so the
    // bucket sort naturally burns Qianwen first.
    { provider: 'tokenhub', model: 'minimax-m3.1-flash', bucket: 'onetime', priority: 10, supportsTools: true, supportsVision: false, contextWindow: 262144, expiresAt: '2027-12-07' },
    { provider: 'tokenhub', model: 'mimo-v2.6-flash', bucket: 'onetime', priority: 20, supportsTools: true, supportsVision: false, contextWindow: 262144, expiresAt: '2027-12-07' },
    { provider: 'tokenhub', model: 'hy4', bucket: 'onetime', priority: 30, supportsTools: true, supportsVision: false, contextWindow: 262144, expiresAt: '2027-12-07' },
    { provider: 'tokenhub', model: 'step-5', bucket: 'onetime', priority: 40, supportsTools: true, supportsVision: false, contextWindow: 262144, expiresAt: '2027-12-07' },
    { provider: 'tokenhub', model: 'minimax-m4', bucket: 'onetime', priority: 50, supportsTools: true, supportsVision: false, contextWindow: 262144, expiresAt: '2027-12-07' },
    { provider: 'tokenhub', model: 'glm-5.3', bucket: 'onetime', priority: 60, supportsTools: true, supportsVision: false, contextWindow: 202752, expiresAt: '2027-12-07' },
    // Ant (蚂蚁数科 DTMaaS) one-time 7000 Credit, 1-month validity from
    // registration 2026-12-23 → expires 2027-01-23, so the bucket sort
    // burns it after Xunfei (2027-01-14) and before TokenHub (2027-12-07).
    { provider: 'ant', model: 'deepseek-v4.1-flash-1214', bucket: 'onetime', priority: 5, supportsTools: false, supportsVision: false, contextWindow: 1048576, expiresAt: '2027-01-23' },
    // Second Ant account (ant2): same 7000 Credit, same expiry 2027-01-23.
    { provider: 'ant2', model: 'deepseek-v4.1-flash-1214', bucket: 'onetime', priority: 5, supportsTools: false, supportsVision: false, contextWindow: 1048576, expiresAt: '2027-01-23' },
    // Runcomputer $0 models, chain tail: free pool may be slow/congested.
    { provider: 'runcomputer', model: 'deepseek-v4.1-flash-1017', bucket: 'balance', priority: 90, supportsTools: true, supportsVision: false, contextWindow: 1048576 },
    // deepseek-v4.1-flash-1214-free (back 2026-12-23): official price
    // $0.0027/1M in+out, but measured $0 with zero balance, no deposit
    // (KOHAKU 2026-12-16); no published limit/expiry, may be switched
    // off under load. supportsTools false until a live tool call is seen.
    { provider: 'runcomputer', model: 'deepseek-v4.1-flash-1214-free', bucket: 'balance', priority: 92, supportsTools: false, supportsVision: false, contextWindow: 1048576 },
    { provider: 'runcomputer', model: 'subq-savant-1.4-free', bucket: 'balance', priority: 95, supportsTools: false, supportsVision: false, contextWindow: 1048576 },
    // Off-peak only (see isDeepSeekOffPeak): peak is 2x the price.
    // Paid, so last in the balance bucket: every free candidate
    // (Runcomputer, Token Harbor) is tried first
    // (user rule 2026-12-13 01:22). Baichuan was removed from the
    // chain 2026-12-13 (user: bad model, no tool calls, chat only).
    { provider: 'deepseek', model: 'deepseek-flash', bucket: 'balance', priority: 100, supportsTools: true, supportsVision: false, contextWindow: 1048576, offPeakOnly: true },
    // Token Harbor :free backstop (see provider note: live 200 not yet observed).
    { provider: 'tokenharbor', model: 'deepseek-v4.1-flash:free', bucket: 'balance', priority: 97, supportsTools: false, supportsVision: false, contextWindow: 131072 },
    { provider: 'tokenharbor', model: 'mimo-v2.6-flash:free', bucket: 'balance', priority: 98, supportsTools: false, supportsVision: false, contextWindow: 131072 },
    // GrexLabs no-key backstop (nokey bucket, last): verified 200 live.
    { provider: 'grexlabs', model: 'deepseek/deepseek-v4:free', bucket: 'nokey', priority: 10, supportsTools: false, supportsVision: false, contextWindow: 131072 },
    { provider: 'grexlabs', model: 'moonshotai/kimi-k4:free', bucket: 'nokey', priority: 20, supportsTools: false, supportsVision: true, contextWindow: 131072 },
    { provider: 'grexlabs', model: 'zhipu/glm-5.3:free', bucket: 'nokey', priority: 30, supportsTools: false, supportsVision: false, contextWindow: 131072 },
  ],
  'auto-vision': [
    { provider: 'gemini', model: 'gemini-3.5-flash', bucket: 'daily', priority: 5, supportsTools: true, supportsVision: true, contextWindow: 1048576 },
    { provider: 'gemini', model: 'gemini-3.5-flash-lite', bucket: 'daily', priority: 8, supportsTools: true, supportsVision: true, contextWindow: 1048576 },
    { provider: 'howtofix', model: 'glm-5.3-flash', bucket: 'daily', priority: 10, supportsTools: true, supportsVision: true, contextWindow: 202752 },
    { provider: 'openrouter', model: 'nvidia/nemotron-3.5-super-vl:free', bucket: 'daily', priority: 20, supportsTools: false, supportsVision: true, contextWindow: 131072 },
    // Unverified in-app; daily bucket but last among daily as backstop.
    { provider: 'cloudflare', model: '@cf/meta/llama-3.2-11b-vision-instruct', bucket: 'daily', priority: 30, supportsTools: false, supportsVision: true, contextWindow: 131072 },
    // Raccoon kimi-k3-1-pro (vision tag in gateway catalog, same daily
    // points pool as the auto entries above).
    { provider: 'raccoon', model: 'sn-kimi-k3-1-pro', bucket: 'daily', priority: 35, supportsTools: false, supportsVision: true, contextWindow: 131072 },
    { provider: 'qianwen', model: 'qwen3-vl-plus-2025-12-19', bucket: 'onetime', priority: 10, supportsTools: true, supportsVision: true, contextWindow: 262144, expiresAt: '2027-01-07' },
    { provider: 'qianwen', model: 'qwen3-vl-flash', bucket: 'onetime', priority: 20, supportsTools: true, supportsVision: true, contextWindow: 262144, expiresAt: '2027-01-07' },
    { provider: 'bailian', model: 'qwen-vl-ocr-2025-11-20', bucket: 'onetime', priority: 30, supportsTools: true, supportsVision: true, contextWindow: 262144, expiresAt: '2027-01-07' },
    { provider: 'bailian', model: 'qwen-vl-ocr', bucket: 'onetime', priority: 40, supportsTools: true, supportsVision: true, contextWindow: 262144, expiresAt: '2027-01-07' },
    { provider: 'tokenhub', model: 'hunyuan-turbos-vision-video-20250728', bucket: 'onetime', priority: 10, supportsTools: true, supportsVision: true, contextWindow: 262144, expiresAt: '2027-12-08' },
    // GrexLabs no-key vision backstop (vision untested live; failover covers).
    { provider: 'grexlabs', model: 'meta/llama-4-maverick:free', bucket: 'nokey', priority: 10, supportsTools: false, supportsVision: true, contextWindow: 131072 },
    { provider: 'grexlabs', model: 'nvidia/nemotron-3.5-super-vl:free', bucket: 'nokey', priority: 20, supportsTools: false, supportsVision: true, contextWindow: 131072 },
  ],
};

let CHAINS = DEFAULT_CHAINS;
if (process.env.AUTO_CHAINS_JSON) {
  try { CHAINS = JSON.parse(process.env.AUTO_CHAINS_JSON); }
  catch (e) { console.log('AUTO_CHAINS_JSON parse failed, using built-in chains:', e.message); }
}

const BUCKET_ORDER = { daily: 0, onetime: 1, balance: 2, nokey: 3 };

function sortCandidates(list) {
  return [...list].sort((a, b) => {
    const bucket = (BUCKET_ORDER[a.bucket] ?? 9) - (BUCKET_ORDER[b.bucket] ?? 9);
    if (bucket) return bucket;
    if (a.bucket === 'onetime') {
      const ea = a.expiresAt || '9999-12-31';
      const eb = b.expiresAt || '9999-12-31';
      if (ea !== eb) return ea < eb ? -1 : 1;
    }
    return (a.priority || 50) - (b.priority || 50);
  });
}

function providerConfigured(p) {
  if (!p || !p.base) return false;
  if (p.noKey) return true;
  return Boolean(p.key);
}

// ---- circuit breaker: memory + circuit-state.json snapshot ----
const CIRCUIT_FILE = path.join(__dirname, 'circuit-state.json');
const circuits = new Map(); // "provider:model" -> {until, permanent, reason, failCount, lastError, alert}
try {
  const saved = JSON.parse(fs.readFileSync(CIRCUIT_FILE, 'utf8'));
  for (const [k, v] of Object.entries(saved)) circuits.set(k, v);
} catch {}
let circuitDirty = false;
setInterval(() => {
  if (!circuitDirty) return;
  circuitDirty = false;
  fs.writeFile(CIRCUIT_FILE, JSON.stringify(Object.fromEntries(circuits), null, 2), () => {});
}, 10000).unref();

function circuitOpen(provider, model, now = Date.now()) {
  const c = circuits.get(`${provider}:${model}`);
  if (!c) return false;
  if (c.permanent) return true;
  return c.until > now;
}

function tripCircuit(provider, model, cooldownMs, reason, opts = {}) {
  const k = `${provider}:${model}`;
  const prev = circuits.get(k) || { failCount: 0 };
  circuits.set(k, {
    until: opts.permanent ? null : Date.now() + cooldownMs,
    permanent: Boolean(opts.permanent),
    reason,
    alert: Boolean(opts.alert),
    failCount: prev.failCount + 1,
    lastError: opts.lastError || reason,
    openedAt: new Date().toISOString(),
  });
  circuitDirty = true;
}

function clearCircuit(provider, model) {
  if (circuits.delete(`${provider}:${model}`)) circuitDirty = true;
}

// Next quota reset for a provider, as epoch ms. reset: {utcHour} or
// {tzOffsetMinutes, hour} (e.g. HowToFix: Beijing 01:00 -> offset 480, hour 1).
function nextResetMs(provider, now = Date.now()) {
  const p = PROVIDERS[provider];
  if (!p || !p.reset) return null;
  const r = p.reset;
  if (r.utcHour !== undefined) {
    const d = new Date(now);
    let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), r.utcHour);
    if (t <= now) t += 86400000;
    return t;
  }
  const offset = (r.tzOffsetMinutes || 0) * 60000;
  const local = new Date(now + offset);
  let t = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), r.hour || 0) - offset;
  if (t <= now) t += 86400000;
  return t;
}

const QUOTA_RE = /quota|insufficient|balance|exhaust|credit|额度|余额/i;
const POOL_RE = /capacity|pool|overloaded|no_provider|at capacity/i;
// Region/geo blocks are a property of where the gateway runs, not of the
// request: e.g. Gemini from the Altare Singapore node answers 400
// FAILED_PRECONDITION "User location is not supported for the API use."
// Retrying the same provider is pointless, but the next candidate (other
// provider, other region) may work fine, so fail over and park the model.
const REGION_RE = /FAILED_PRECONDITION|user location is not supported|location is not supported|not supported in your (country|region)|unsupported (country|region|location)|(country|region|location)[^.]{0,40}not supported|not available in your (country|region)|geo.?restrict/i;
// Candidate-specific 400s: this model/provider rejects a feature the
// request uses (tools, image input, response_format, ...). Another
// candidate may accept it, so fail over — but do NOT trip the circuit:
// the same model may serve a plainer request fine (noTrip).
// reasoning_content/reasoning included: a strict upstream rejects the
// thinking-trace field a reasoning model attached to assistant messages
// ("property 'reasoning_content' is unsupported"); the gateway strips it
// before forwarding, but a 400 that still mentions it must fail over
// instead of being passed straight back to the client.
const PARAM_UNSUPPORTED_RE = /(does not support|do not support|not supported|unsupported|not allowed|not permitted)[^.]{0,80}(tool|function|image|vision|audio|response_format|parameter|param|max_tokens|temperature|stream|seed|logprobs|reasoning_content|reasoning)|(tool|function calling|image|vision|response_format|reasoning_content|reasoning)[^.]{0,40}(does not support|not supported|unsupported)/i;
const CONTEXT_RE = /context[_ ]length|maximum context|too many tokens|input is too long|prompt is too long/i;
const PERMISSION_RE = /permission|forbidden|access denied|not authorized|unauthorized for|无权限|没有权限/i;

// Classify an upstream failure ->
// {reason, cooldownMs, permanent, alert, failover, noTrip}.
// failover=false means: return the upstream error to the client as-is
// (true client/parameter errors — retrying other candidates would only
// mask the bug). Everything provider-side fails over to the next candidate.
// 401 is split: quota-flavoured body = wait for reset; anything else is a
// dead key = permanent + alert (audit fix; e.g. Qiniu's 401).
function classifyFailure(provider, status, bodyText, headers) {
  const body = bodyText || '';
  if (status === 404) return { reason: 'model_not_found', permanent: true, failover: true };
  if (status === 400 || status === 422) {
    if (REGION_RE.test(body)) return { reason: 'region_unsupported', cooldownMs: 24 * 3600000, failover: true };
    if (CONTEXT_RE.test(body)) return { reason: 'context_too_long', failover: true, noTrip: true };
    if (PARAM_UNSUPPORTED_RE.test(body)) return { reason: 'param_unsupported', failover: true, noTrip: true };
    return { reason: 'bad_request', failover: false };
  }
  if (status === 429) {
    if (POOL_RE.test(body)) return { reason: 'pool_full', cooldownMs: 300000, failover: true };
    const retryAfter = headers && Number(headers.get && headers.get('retry-after'));
    if (retryAfter > 0) return { reason: 'rate_limited', cooldownMs: retryAfter * 1000, failover: true };
    if (QUOTA_RE.test(body)) return { ...quotaCooldown(provider), failover: true };
    return { reason: 'rate_limited', cooldownMs: 60000, failover: true };
  }
  if (status === 401) {
    if (QUOTA_RE.test(body)) return { ...quotaCooldown(provider), failover: true };
    return { reason: 'key_invalid', permanent: true, alert: true, failover: true };
  }
  if (status === 402) return { ...quotaCooldown(provider), failover: true };
  if (status === 403) {
    // Quota first (Qianwen reports exhausted free quota as 403), then
    // region blocks, then key/model permission: a permission 403 will not
    // heal by waiting for a quota reset, so park it permanently + alert
    // instead of mislabelling it quota_exhausted.
    if (QUOTA_RE.test(body)) return { ...quotaCooldown(provider), failover: true };
    if (REGION_RE.test(body)) return { reason: 'region_unsupported', cooldownMs: 24 * 3600000, failover: true };
    if (PERMISSION_RE.test(body)) return { reason: 'permission_denied', permanent: true, alert: true, failover: true };
    return { ...quotaCooldown(provider), failover: true };
  }
  if (status === 408) return { reason: 'timeout', cooldownMs: 60000, failover: true };
  if (status >= 500) return { reason: 'server_error', cooldownMs: 30000, failover: true };
  return { reason: `http_${status}`, cooldownMs: 30000, failover: true };
}

function quotaCooldown(provider) {
  const reset = nextResetMs(provider);
  // Daily providers: cool down until their own reset. One-time quota has no
  // reset; park it for 30 days (restart or state-file edit revives it).
  return { reason: 'quota_exhausted', cooldownMs: reset ? reset - Date.now() : 30 * 86400000 };
}

function classifyNetworkError() {
  return { reason: 'timeout', cooldownMs: 60000, failover: true };
}

function hasImage(parsed) {
  const msgs = (parsed && parsed.messages) || [];
  return msgs.some(m => Array.isArray(m.content) &&
    m.content.some(part => part && (part.type === 'image_url' || part.type === 'input_image')));
}

function estimateTokens(parsed) {
  try { return Math.ceil(JSON.stringify(parsed.messages || []).length / 3); }
  catch { return 0; }
}

// DeepSeek official pricing (Models & Pricing page, verified 2026-12-13):
// peak = Mon-Fri 01:00-04:00 UTC and 06:00-10:00 UTC (Beijing 09:00-12:00
// and 14:00-18:00); off-peak is exactly half price, including all weekends.
// Chinese public holidays are off-peak all day too, but the gateway has no
// holiday calendar, so holidays are treated as normal weekdays (safe side:
// we may skip a cheap window, never pay a peak rate).
// deepseek-flash: $0.15 in / $0.60 out per 1M tokens off-peak, double at peak.
function isDeepSeekOffPeak(now = Date.now()) {
  const d = new Date(now);
  const day = d.getUTCDay(); // 0 Sun .. 6 Sat
  if (day === 0 || day === 6) return true;
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (mins >= 60 && mins < 240) return false;  // 01:00-04:00 UTC
  if (mins >= 360 && mins < 600) return false; // 06:00-10:00 UTC
  return true;
}

// Build the ordered attempt list for auto / auto-vision. Image-bearing auto
// requests silently upgrade to the vision chain. Tool requests filter out
// supportsTools:false candidates before anything is sent (streaming cannot
// be un-sent, so compatibility is decided up front).
function autoAttempts(virtualModel, parsed) {
  let chainName = virtualModel;
  if (virtualModel === 'auto' && hasImage(parsed)) chainName = 'auto-vision';
  const wantTools = Boolean(parsed && Array.isArray(parsed.tools) && parsed.tools.length);
  const est = estimateTokens(parsed);
  const list = (CHAINS[chainName] || []).filter(c => {
    const p = PROVIDERS[c.provider];
    if (!providerConfigured(p)) return false;
    if (wantTools && !c.supportsTools) return false;
    if (c.offPeakOnly && !isDeepSeekOffPeak()) return false;
    if (chainName === 'auto-vision' && !c.supportsVision) return false;
    if (c.contextWindow && est > c.contextWindow) return false;
    if (circuitOpen(c.provider, c.model)) return false;
    return true;
  });
  return sortCandidates(list).map(c => ({
    provider: c.provider,
    label: c.provider,
    base: PROVIDERS[c.provider].base.replace(/\/$/, ''),
    key: PROVIDERS[c.provider].key || '',
    actualModel: c.model,
    candidate: c,
    chainName,
  }));
}

function circuitSnapshot() {
  const now = Date.now();
  const out = {};
  for (const [k, v] of circuits) {
    out[k] = {
      open: v.permanent || v.until > now,
      permanent: v.permanent,
      reason: v.reason,
      alert: v.alert,
      failCount: v.failCount,
      until: v.until ? new Date(v.until).toISOString() : null,
    };
  }
  return out;
}


// ---- gateway self rate limit (audit leftover) ----
// Token bucket over /v1 requests so a leaked gateway password cannot burn
// every free quota at line rate. GATEWAY_RATE_LIMIT_PER_MIN overrides
// (default 60, 0 disables). /health is exempt (handled in index.js).
const RATE_LIMIT_PER_MIN = process.env.GATEWAY_RATE_LIMIT_PER_MIN === undefined
  ? 60 : Number(process.env.GATEWAY_RATE_LIMIT_PER_MIN);
let rateTokens = RATE_LIMIT_PER_MIN;
let rateLastRefill = Date.now();
function checkRateLimit(now = Date.now()) {
  if (!RATE_LIMIT_PER_MIN || RATE_LIMIT_PER_MIN <= 0) return { ok: true };
  rateTokens = Math.min(RATE_LIMIT_PER_MIN,
    rateTokens + (now - rateLastRefill) * RATE_LIMIT_PER_MIN / 60000);
  rateLastRefill = now;
  if (rateTokens >= 1) { rateTokens -= 1; return { ok: true }; }
  return { ok: false, retryAfterSec: Math.ceil((1 - rateTokens) * 60000 / RATE_LIMIT_PER_MIN / 1000) };
}

// Kado requires a stable, non-PII `safety_identifier` on every request
// (400 without it). The gateway is single-tenant, so one stable id for
// the whole gateway: SHA-256 of a fixed string, 64 hex chars (<=128).
// It is not a secret and not derived from any user data.
const KADO_SAFETY_IDENTIFIER = require('crypto').createHash('sha256').update('mika-gateway').digest('hex');

// Provider-specific request-body tweaks, applied in index.js before
// forwarding. Returns a new object when something changed, else the
// input object unchanged (so callers can tell by identity).
function prepareBody(provider, parsed) {
  if (provider === 'kado' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return { ...parsed, safety_identifier: KADO_SAFETY_IDENTIFIER };
  }
  return parsed;
}

module.exports = {
  PROVIDERS, CHAINS, sortCandidates, providerConfigured,
  circuitOpen, tripCircuit, clearCircuit, circuitSnapshot,
  classifyFailure, classifyNetworkError, nextResetMs,
  hasImage, autoAttempts, checkRateLimit, RATE_LIMIT_PER_MIN,
  isDeepSeekOffPeak, prepareBody,
};

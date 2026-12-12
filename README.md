# mika-gateway

Private gateway + tool computer for Mika, hosted on Altare (Singapore).
Base URL: https://mika.go.altare.global
All endpoints require header: Authorization: Bearer <gateway password>

## Model gateway (OpenAI-compatible)
- POST /v1/chat/completions, GET /v1/models — forwarded to upstream providers
  with automatic failover (primary Qianwen via Cloudflare relay, fallback TokenHub).
- GET /stats — usage counts per day/model/upstream (actual model served).
- GET /health — no auth, liveness + configured upstreams.

### Main-model rotation
Mika is configured with main/lightweight model `deepseek-v4.1-flash-1017`,
but one big Mika task can burn a model's whole ~1M-token free quota
(that model and fallback `hy4-flash` both ran dry on 2026-12-11), so for
that requested model the gateway walks a chain per upstream and moves to
the next candidate on 401/402/403/404/429/5xx:

- primary (Qianwen): qwen3-coder-flash-2025-07-28 → qwen3-vl-flash →
  kimi-k3.1-pro → glm-5.4 → deepseek-v4-pro-0813 → qwen3.7-max-2026-06-08
- fallback (TokenHub): minimax-m3.1-flash → mimo-v2.6-flash → hy4 →
  step-5 → minimax-m4 → glm-5.3

### Auto gateway (virtual models)
Request model `auto` (text/tools) or `auto-vision` (images; image-bearing
`auto` requests upgrade automatically) and the gateway walks a free-quota
candidate chain across providers, switching on quota/rate-limit/not-found/
server errors with per-candidate circuit breaking. Bucket order: daily-reset
quota first, then one-time quota by earliest expiry, balance-type last.
Phase 1 providers: Groq (`PROVIDER_GROQ_KEY`, skipped when unset), Qianwen
(existing `UPSTREAM_*`), TokenHub (existing `UPSTREAM2_*`); Baichuan is
wired as pure-text last resort (`PROVIDER_BAICHUAN_KEY`, filtered out of
tool requests).
Phase 2 adds daily-reset providers (all optional, skipped when unset):
Gemini (`PROVIDER_GEMINI_KEY`, flash/flash-lite, vision lead, resets
Beijing 16:00), HowToFix (`PROVIDER_HOWTOFIX_KEY`, free-list models only —
deepseek-v4.1-flash-1017 / glm-5.3-flash vision / qwen3.7-max, pool resets
Beijing 01:00; paid Standard balance never enters the chain), Cloudflare
Workers AI (`PROVIDER_CLOUDFLARE_KEY` + `PROVIDER_CLOUDFLARE_ACCOUNT_ID`),
OpenRouter (`PROVIDER_OPENROUTER_KEY`, free models incl. Nemotron VL).
Vision chain: Gemini -> HowToFix glm-5.3-flash -> OpenRouter Nemotron VL ->
Cloudflare llama-vision (unverified backstop) -> Qianwen snapshots ->
TokenHub hunyuan. Gateway self rate limit: token bucket on /v1,
`GATEWAY_RATE_LIMIT_PER_MIN` (default 60, 0 disables), /health exempt. Chain config is built into `auto.js` (git-versioned; console
edits would be overwritten by git pull), overridable via `AUTO_CHAINS_JSON`.
All-candidates-failed returns 502 with a `tried[]` diagnosis. Circuit state
persists to `circuit-state.json` (untracked). `GET /health?detail=1`
(auth) shows provider/circuit state. Design: `AUTO_GATEWAY_PLAN_CN.md`.
Mock acceptance tests: `node test-auto.js`.

Chains are ordered fast-first. glm-5.4 led the primary chain briefly on
2026-12-11, but its deep-thinking generations took 2+ minutes, Mika's
client disconnected waiting, and task steps stayed at 0 — so fast flash
models lead and slow flagships sit at the back as quota backstops only.

Mika's settings never change; the log line shows the actual model, e.g.
`POST /v1/chat/completions -> primary qwen3-coder-flash-2025-07-28 200`. The built-in chain
takes precedence over the env model maps for `deepseek-v4.1-flash-1017`
(the deployed `UPSTREAM2_MODEL_MAP` still maps it to the exhausted
`hy4-flash`); env maps still apply to all other models, e.g. the vision
model `qwen3-vl-plus-2025-12-19` is forwarded as-is on primary and renamed
by `UPSTREAM2_MODEL_MAP` on fallback. When a chain model runs dry it is
skipped automatically; edit the chain in index.js when adding fresh quota.

Failover only happens before response headers are sent to Mika. Once a
streaming response has started, a mid-stream upstream error/timeout just
ends that response — the gateway never retries another model on a
half-sent stream (doing so crashed the process with
ERR_HTTP_HEADERS_SENT on 2026-12-11). JSON responses are fully buffered
before headers go out, so a body-read failure can still fail over.
Upstream timeout is an idle (no-data) timeout, default 300s, reset on
headers and every chunk (`UPSTREAM_IDLE_TIMEOUT_MS` overrides), so long
streaming generations are not cut off by a total-duration cap.

## Tool computer
Workspace on the server is ./workspace; commands run there.
- POST /tools/run — JSON {"command":"...", "timeoutMs":60000}
  Returns {"exitCode":0,"stdout":"...","stderr":"...","timedOut":false}.
- GET /tools/files?path=subdir — list files.
- GET /tools/file?path=file.txt — read a text file.
- POST /tools/file — JSON {"path":"file.txt","content":"..."} — write a text file.
- POST /tools/fetch — JSON {"url":"https://..."} — fetch a web page as plain text.

Example:
curl -s -X POST https://mika.go.altare.global/tools/run \
  -H "Authorization: Bearer <gateway password>" \
  -H "Content-Type: application/json" \
  -d '{"command":"echo hello"}'

Config lives in .env on the server (never in git):
GATEWAY_KEY, UPSTREAM_BASE, UPSTREAM_KEY, UPSTREAM_MODEL_MAP,
UPSTREAM2_BASE, UPSTREAM2_KEY, UPSTREAM2_MODEL_MAP,
PROVIDER_GROQ_KEY, PROVIDER_GEMINI_KEY, PROVIDER_CLOUDFLARE_KEY,
PROVIDER_CLOUDFLARE_ACCOUNT_ID, PROVIDER_OPENROUTER_KEY,
PROVIDER_HOWTOFIX_KEY, PROVIDER_BAICHUAN_KEY (all optional),
GATEWAY_RATE_LIMIT_PER_MIN (optional).

## Remote relay (Link -> Mika)
Reimplementation of Mika's companions/relay protocol (mika-relay.v2).
- GET /relay-admin — owner page: enter gateway password, create pairing code,
  check status, revoke pairing.
- POST /pair — phone pairs with one-time code, gets deviceToken.
- GET /device — phone holds outbound WebSocket here (Bearer deviceToken).
- POST /mcp, /api/v1/* — tunneled to the phone; phone authenticates callers
  with its own access token. Pairing state in relay-state.json (not in git).

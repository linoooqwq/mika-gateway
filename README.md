# mika-gateway

Private gateway + tool computer for Mika, hosted on Altare (Singapore).
Base URL: https://mika.go.altare.global
All endpoints require header: Authorization: Bearer <gateway password>

## Model gateway (OpenAI-compatible)
- POST /v1/chat/completions, GET /v1/models — forwarded to upstream providers
  with automatic failover (primary Qianwen via Cloudflare relay, fallback TokenHub).
- GET /stats — usage counts per day/model/upstream.
- GET /health — no auth, liveness + configured upstreams.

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
GATEWAY_KEY, UPSTREAM_BASE, UPSTREAM_KEY,
UPSTREAM2_BASE, UPSTREAM2_KEY, UPSTREAM2_MODEL_MAP.

## Remote relay (Link -> Mika)
Reimplementation of Mika's companions/relay protocol (mika-relay.v2).
- GET /relay-admin — owner page: enter gateway password, create pairing code,
  check status, revoke pairing.
- POST /pair — phone pairs with one-time code, gets deviceToken.
- GET /device — phone holds outbound WebSocket here (Bearer deviceToken).
- POST /mcp, /api/v1/* — tunneled to the phone; phone authenticates callers
  with its own access token. Pairing state in relay-state.json (not in git).

// Local mock acceptance tests for the auto gateway (phase 1).
// Spawns mock upstreams + the real gateway, asserts routing/circuit/streaming.
// Run: node test-auto.js   (exit 0 = all pass)
const http = require('http');
const { spawn } = require('child_process');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const hits = { qianwen: [], tokenhub: [], groq: [], baichuan: [], bailian: [], grexlabs: [], malibu: [], tokenharbor: [], deepseek: [], gemini: [], cloudflare: [], openrouter: [], howtofix: [], freepi: [], kado: [], telnyx: [], xfyun: [], tokenrouter: [] };
let behavior = {}; // "provider:model" -> {status, body, stream}
function mock(name) {
  return http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      if (req.url.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ object: 'list', data: [{ id: 'upstream-model-1', object: 'model' }] }));
      }
      hits[name].push({ url: req.url, model: body.model, tools: Boolean(body.tools), safety: body.safety_identifier || null, reasoning: (body.messages || []).some(m => m && m.role === 'assistant' && ('reasoning_content' in m || 'reasoning' in m)) });
      const b = behavior[`${name}:${body.model}`] || behavior[name] || {};
      if (b.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        setTimeout(() => { res.socket.destroy(); }, 50); // mid-stream death
        return;
      }
      const status = b.status || 200;
      res.writeHead(status, { 'Content-Type': 'application/json', ...(b.headers || {}) });
      res.end(JSON.stringify(b.body || {
        id: 'x', choices: [{ message: { role: 'assistant', content: `ok:${name}:${body.model}` } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }));
    });
  });
}
const listen = s => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));

async function main() {
  const ports = {};
  for (const name of Object.keys(hits)) ports[name] = await listen(mock(name));
  try { fs.unlinkSync(path.join(__dirname, 'circuit-state.json')); } catch {}
  try { fs.unlinkSync(path.join(__dirname, 'stats.json')); } catch {}

  const env = {
    ...process.env,
    PORT: '0', GATEWAY_KEY: 'test-gw-key',
    UPSTREAM_BASE: `http://127.0.0.1:${ports.qianwen}`, UPSTREAM_KEY: 'k1',
    UPSTREAM2_BASE: `http://127.0.0.1:${ports.tokenhub}/v1`, UPSTREAM2_KEY: 'k2',
    PROVIDER_GROQ_BASE: `http://127.0.0.1:${ports.groq}/openai/v1`, PROVIDER_GROQ_KEY: 'k3',
    PROVIDER_BAICHUAN_BASE: `http://127.0.0.1:${ports.baichuan}/v1`, PROVIDER_BAICHUAN_KEY: 'k4',
    PROVIDER_BAILIAN_BASE: `http://127.0.0.1:${ports.bailian}/v1`, PROVIDER_BAILIAN_KEY: 'k9',
    PROVIDER_MALIBU_BASE: `http://127.0.0.1:${ports.malibu}/v1`, PROVIDER_MALIBU_KEY: 'k10',
    PROVIDER_TOKENHARBOR_BASE: `http://127.0.0.1:${ports.tokenharbor}/v1`, PROVIDER_TOKENHARBOR_KEY: 'k11',
    PROVIDER_DEEPSEEK_BASE: `http://127.0.0.1:${ports.deepseek}/v1`, PROVIDER_DEEPSEEK_KEY: 'k12',
    PROVIDER_FREEPI_BASE: `http://127.0.0.1:${ports.freepi}/v1`, PROVIDER_FREEPI_KEY: 'k13',
    PROVIDER_KADO_BASE: `http://127.0.0.1:${ports.kado}/v1`, PROVIDER_KADO_KEY: 'k14',
    PROVIDER_TELNYX_BASE: `http://127.0.0.1:${ports.telnyx}/v1`, PROVIDER_TELNYX_KEY: 'k15',
    PROVIDER_XFYUN_BASE: `http://127.0.0.1:${ports.xfyun}/v1`, PROVIDER_XFYUN_KEY: 'k16',
    PROVIDER_TOKENROUTER_BASE: `http://127.0.0.1:${ports.tokenrouter}/v1`, PROVIDER_TOKENROUTER_KEY: 'k17',
    PROVIDER_GEMINI_BASE: `http://127.0.0.1:${ports.gemini}/v1beta/openai`, PROVIDER_GEMINI_KEY: 'k5',
    PROVIDER_CLOUDFLARE_BASE: `http://127.0.0.1:${ports.cloudflare}/ai/v1`, PROVIDER_CLOUDFLARE_KEY: 'k6', PROVIDER_CLOUDFLARE_ACCOUNT_ID: 'acct-test',
    PROVIDER_OPENROUTER_BASE: `http://127.0.0.1:${ports.openrouter}/api/v1`, PROVIDER_OPENROUTER_KEY: 'k7',
    PROVIDER_HOWTOFIX_BASE: `http://127.0.0.1:${ports.howtofix}/v1`, PROVIDER_HOWTOFIX_KEY: 'k8',
    // GrexLabs is noKey, so without this the gateway calls the real API
    // (it actually answered 200 live on 2026-12-13) and tests go flaky.
    PROVIDER_GREXLABS_BASE: `http://127.0.0.1:${ports.grexlabs}/v1`,
    GATEWAY_RATE_LIMIT_PER_MIN: '10000',
  };
  // PORT=0 not parsed for actual port; pick a fixed free-ish port instead
  const gwPort = 18787;
  env.PORT = String(gwPort);
  const gw = spawn('node', ['index.js'], { cwd: __dirname, env });
  let gwLog = '';
  gw.stdout.on('data', d => gwLog += d);
  gw.stderr.on('data', d => gwLog += d);
  const base = `http://127.0.0.1:${gwPort}`;
  const call = async (body, headers = {}) => {
    const r = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-gw-key', ...headers },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  const msg = [{ role: 'user', content: 'hi' }];
  let passed = 0;
  const check = (name, fn) => { fn(); passed++; console.log('PASS', name); };

  // Phase-2 unit checks: per-provider reset clocks + vision chain breadth
  {
    const a = require('./auto');
    check('HowToFix reset = next Beijing 01:00', () => {
      assert.strictEqual(new Date(a.nextResetMs('howtofix', Date.parse('2026-12-12T00:30:00+08:00'))).toISOString(), '2026-12-11T17:00:00.000Z');
      assert.strictEqual(new Date(a.nextResetMs('howtofix', Date.parse('2026-12-12T02:00:00+08:00'))).toISOString(), '2026-12-12T17:00:00.000Z');
    });
    check('Gemini reset = Beijing 16:00 (Pacific midnight)', () => {
      assert.strictEqual(new Date(a.nextResetMs('gemini', Date.parse('2026-12-12T15:00:00+08:00'))).toISOString(), '2026-12-12T08:00:00.000Z');
      assert.strictEqual(new Date(a.nextResetMs('gemini', Date.parse('2026-12-12T17:00:00+08:00'))).toISOString(), '2026-12-13T08:00:00.000Z');
    });
    check('DeepSeek off-peak gate: weekday peak windows excluded', () => {
      const off = a.isDeepSeekOffPeak;
      // 2026-12-14 is a Monday; 12-12 Sat, 12-13 Sun.
      assert.strictEqual(off(Date.parse('2026-12-14T02:00:00Z')), false); // Mon 01-04 UTC peak
      assert.strictEqual(off(Date.parse('2026-12-14T08:00:00Z')), false); // Mon 06-10 UTC peak
      assert.strictEqual(off(Date.parse('2026-12-14T05:00:00Z')), true);  // between windows
      assert.strictEqual(off(Date.parse('2026-12-14T12:00:00Z')), true);  // after windows
      assert.strictEqual(off(Date.parse('2026-12-12T02:00:00Z')), true);  // Saturday
      assert.strictEqual(off(Date.parse('2026-12-13T08:00:00Z')), true);  // Sunday
    });
    check('vision chain has 5+ candidates across daily+onetime', () => {
      const v = a.CHAINS['auto-vision'];
      assert(v.length >= 5);
      for (const p of ['gemini', 'howtofix', 'openrouter', 'qianwen', 'tokenhub'])
        assert(v.some(c => c.provider === p), p);
      assert(v.filter(c => c.bucket === 'daily').length >= 4);
    });
    check('400 region block fails over, true bad request does not', () => {
      const region = a.classifyFailure('gemini', 400,
        '{"error":{"code":400,"message":"User location is not supported for the API use.","status":"FAILED_PRECONDITION"}}');
      assert.strictEqual(region.reason, 'region_unsupported');
      assert.strictEqual(region.failover, true);
      assert(region.cooldownMs >= 3600000);
      const bad = a.classifyFailure('groq', 400, '{"error":{"message":"messages: field required"}}');
      assert.strictEqual(bad.reason, 'bad_request');
      assert.strictEqual(bad.failover, false);
      const param = a.classifyFailure('groq', 400, '{"error":{"message":"tools is not supported by this model"}}');
      assert.strictEqual(param.reason, 'param_unsupported');
      assert.strictEqual(param.failover, true);
      assert.strictEqual(param.noTrip, true);
    });
    check('400 reasoning_content unsupported fails over', () => {
      const rc = a.classifyFailure('groq', 400, '{"error":{"message":"\'messages.7\' : for \'role:assistant\' the following must be satisfied[(\'messages.7\' : property \'reasoning_content\' is unsupported)]"}}');
      assert.strictEqual(rc.reason, 'param_unsupported');
      assert.strictEqual(rc.failover, true);
      assert.strictEqual(rc.noTrip, true);
    });
    check('403 split: quota vs region vs permission', () => {
      assert.strictEqual(a.classifyFailure('qianwen', 403, 'insufficient_quota').reason, 'quota_exhausted');
      assert.strictEqual(a.classifyFailure('gemini', 403, 'User location is not supported').reason, 'region_unsupported');
      const perm = a.classifyFailure('openrouter', 403, 'permission denied for this model');
      assert.strictEqual(perm.reason, 'permission_denied');
      assert.strictEqual(perm.permanent, true);
      assert.strictEqual(perm.failover, true);
    });
    check('HowToFix whitelist is free-list only', () => {
      const models = [...a.CHAINS.auto, ...a.CHAINS['auto-vision']]
        .filter(c => c.provider === 'howtofix').map(c => c.model).sort();
      assert.deepStrictEqual(models, ['deepseek-v4.1-flash-1017', 'glm-5.3-flash', 'qwen3.7-max']);
    });
    check('freepi wired in daily chain (live 200 2026-12-13)', () => {
      const c = a.CHAINS.auto.find(c => c.provider === 'freepi' && c.model === 'deepseek-v4.1-flash');
      assert(c && c.bucket === 'daily' && c.priority === 55 && c.supportsTools === false && c.supportsVision === false);
    });
    check('kado wired in daily chain (live 200 2026-12-13)', () => {
      const c = a.CHAINS.auto.find(c => c.provider === 'kado' && c.model === 'kado');
      assert(c && c.bucket === 'daily' && c.priority === 53 && c.supportsTools === false && c.supportsVision === false);
    });
    check('telnyx wired in onetime chain ($25, expires ~2027-01-12)', () => {
      const c = a.CHAINS.auto.find(c => c.provider === 'telnyx' && c.model === 'deepseek-ai/DeepSeek-V4.1-Flash-1017');
      assert(c && c.bucket === 'onetime' && c.priority === 80 && c.supportsTools === false && c.supportsVision === false && c.expiresAt === '2027-01-12');
    });
    check('xfyun wired in onetime chain (10亿 Token gift, expires ~2027-01-14)', () => {
      const c = a.CHAINS.auto.find(c => c.provider === 'xfyun' && c.model === 'spark-x2.6');
      assert(c && c.bucket === 'onetime' && c.priority === 85 && c.supportsTools === true && c.supportsVision === false && c.contextWindow === 1048576 && c.expiresAt === '2027-01-14');
    });
    check('tokenrouter wired in daily chain (live 200 2026-12-15)', () => {
      const c = a.CHAINS.auto.find(c => c.provider === 'tokenrouter' && c.model === 'deepseek/deepseek-v4.1-flash-1017-free');
      assert(c && c.bucket === 'daily' && c.priority === 57 && c.supportsTools === true && c.supportsVision === false && c.contextWindow === 131072);
    });
    check('prepareBody injects stable safety_identifier for kado only', () => {
      const p1 = a.prepareBody('kado', { model: 'kado', messages: [] });
      assert(/^[0-9a-f]{64}$/.test(p1.safety_identifier));
      assert.strictEqual(p1.safety_identifier, a.prepareBody('kado', { model: 'kado' }).safety_identifier);
      const orig = { model: 'x' };
      assert.strictEqual(a.prepareBody('freepi', orig), orig);
      assert.strictEqual(a.prepareBody('freepi', orig).safety_identifier, undefined);
    });
  }

  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(base + '/health'); if (r.ok) break; } catch {}
      await new Promise(r => setTimeout(r, 100));
    }

    // 6. /v1/models contains auto/auto-vision + upstream models
    {
      const r = await fetch(base + '/v1/models', { headers: { Authorization: 'Bearer test-gw-key' } });
      const d = await r.json();
      const ids = d.data.map(m => m.id);
      check('models lists auto/auto-vision/upstream', () => {
        assert(ids.includes('auto') && ids.includes('auto-vision') && ids.includes('upstream-model-1'));
      });
    }

    // 1a. auto first candidate (gemini lite, daily bucket) succeeds directly
    {
      const r = await call({ model: 'auto', messages: msg });
      check('auto first-choice success (daily bucket first, gemini)', () => {
        assert.strictEqual(r.status, 200);
        assert.match(r.json.choices[0].message.content, /ok:gemini:gemini-3.5-flash-lite/);
      });
    }

    // 1a2. Gemini 400 region block (Altare SG node) -> next candidate,
    // then circuit skips the region-blocked model on the next request
    behavior['gemini:gemini-3.5-flash-lite'] = { status: 400, body: { error: { code: 400, message: 'User location is not supported for the API use.', status: 'FAILED_PRECONDITION' } } };
    {
      const r = await call({ model: 'auto', messages: msg });
      check('400 region block auto-switches to next candidate', () => {
        assert.strictEqual(r.status, 200);
        assert.match(r.json.choices[0].message.content, /ok:groq:/);
      });
      const n = hits.gemini.filter(h => h.model === 'gemini-3.5-flash-lite').length;
      const r2 = await call({ model: 'auto', messages: msg });
      check('region-blocked model skipped during cooldown', () => {
        assert.strictEqual(r2.status, 200);
        assert.strictEqual(hits.gemini.filter(h => h.model === 'gemini-3.5-flash-lite').length, n);
      });
    }

    // 1a3. model rejects a parameter (400 param_unsupported) -> next
    // candidate, no circuit trip; true parameter 400 -> returned as-is
    behavior['groq:openai/gpt-oss-120b'] = { status: 400, body: { error: { message: 'tools is not supported by this model' } } };
    {
      const r = await call({ model: 'auto', messages: msg, tools: [{ type: 'function', function: { name: 'f' } }] });
      check('400 param-unsupported auto-switches', () => {
        assert.strictEqual(r.status, 200);
        assert.match(r.json.choices[0].message.content, /ok:gemini:gemini-3.5-flash/);
      });
      behavior['groq:openai/gpt-oss-120b'] = { status: 400, body: { error: { message: 'messages: field required' } } };
      const flashBefore = hits.gemini.filter(h => h.model === 'gemini-3.5-flash').length;
      const r2 = await call({ model: 'auto', messages: msg });
      check('true parameter 400 returned as-is, no retry', () => {
        assert.strictEqual(r2.status, 400);
        assert.match(r2.text, /field required/);
        assert.strictEqual(hits.gemini.filter(h => h.model === 'gemini-3.5-flash').length, flashBefore);
      });
      delete behavior['groq:openai/gpt-oss-120b'];
    }

    // 1b. groq 429 quota -> auto-switch to qianwen; 2. circuit skips groq next time
    for (const [p, m] of [['gemini','gemini-3.5-flash-lite'],['groq','openai/gpt-oss-120b'],['gemini','gemini-3.5-flash'],['howtofix','deepseek-v4.1-flash-1017'],['cloudflare','@cf/qwen/qwen2.5-coder-32b-instruct'],['openrouter','openrouter/free'],['howtofix','qwen3.7-max'],['openrouter','meta/muse-ember-1.1:free'],['kado','kado'],['freepi','deepseek-v4.1-flash'],['tokenrouter','deepseek/deepseek-v4.1-flash-1017-free'],['telnyx','deepseek-ai/DeepSeek-V4.1-Flash-1017'],['xfyun','spark-x2.6'],['malibu','llama-3.2-3b-instruct'],['malibu','glm-5.3-flash-uncensored']])
      behavior[`${p}:${m}`] = { status: 429, body: { error: { message: 'quota exceeded' } } };
    {
      const before = hits.groq.length;
      const r = await call({ model: 'auto', messages: msg });
      check('429 quota auto-switches to next candidate', () => {
        assert.strictEqual(r.status, 200);
        assert.match(r.json.choices[0].message.content, /ok:qianwen:qwen3-coder-flash/);
      });
      check('kado requests carry safety_identifier', () => {
        assert(hits.kado.length >= 1);
        assert(hits.kado.every(h => /^[0-9a-f]{64}$/.test(h.safety || '')));
      });
      const r2 = await call({ model: 'auto', messages: msg });
      check('circuit-open candidate skipped during cooldown', () => {
        assert.strictEqual(r2.status, 200);
        assert.strictEqual(hits.groq.length, before + 1); // only the failing hit
      });
    }

    // 2b. 404 permanent skip: qianwen coder-flash 404 -> next qianwen model, then never retried
    behavior['qianwen:qwen3-coder-flash-2025-07-28'] = { status: 404, body: { error: { message: 'model not found' } } };
    {
      const r = await call({ model: 'auto', messages: msg });
      check('404 falls through to next candidate', () => {
        assert.strictEqual(r.status, 200);
        assert.match(r.json.choices[0].message.content, /ok:qianwen:qwen3-vl-flash/);
      });
      const n = hits.qianwen.filter(h => h.model === 'qwen3-coder-flash-2025-07-28').length;
      await call({ model: 'auto', messages: msg });
      check('404 candidate permanently skipped', () => {
        assert.strictEqual(hits.qianwen.filter(h => h.model === 'qwen3-coder-flash-2025-07-28').length, n);
      });
    }

    // 3a. image in auto request -> vision chain
    {
      const r = await call({ model: 'auto', messages: [{ role: 'user', content: [
        { type: 'text', text: 'what is this' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ] }] });
      check('image request routes to vision chain', () => {
        assert.strictEqual(r.status, 200);
        assert.match(r.json.choices[0].message.content, /ok:howtofix:glm-5.3-flash/);
      });
    }

    // 3b. tool request filters supportsTools:false (cloudflare/openrouter/
    // tokenharbor/grexlabs never hit with tools; baichuan was removed
    // from the chain 2026-12-13 and must never be hit at all)
    {
      behavior = { ...behavior };
      for (const m of ['qwen3-vl-flash', 'kimi-k2.7-code', 'deepseek-v4-pro-0813', 'qwen3.7-plus', 'glm-5.3'])
        behavior[`qianwen:${m}`] = { status: 403, body: { error: { message: 'insufficient_quota' } } };
      for (const m of ['qwen3.7-plus', 'kimi-k2.7-code', 'glm-5.3', 'qwen-max', 'deepseek-v4-pro-0813'])
        behavior[`bailian:${m}`] = { status: 403, body: { error: { message: 'insufficient_quota' } } };
      for (const m of ['minimax-m3.1-flash', 'mimo-v2.6-flash', 'hy4', 'step-5', 'minimax-m4', 'glm-5.3'])
        behavior[`tokenhub:${m}`] = { status: 402, body: { error: { message: 'insufficient balance' } } };
      for (const m of ['deepseek/deepseek-v4:free', 'moonshotai/kimi-k4:free', 'zhipu/glm-5.3:free'])
        behavior[`grexlabs:${m}`] = { status: 429, body: { error: { message: 'quota exceeded' } } };
      behavior['malibu:llama-3.2-3b-instruct'] = { status: 429, body: { error: { message: 'quota exceeded' } } };
      behavior['malibu:glm-5.3-flash-uncensored'] = { status: 429, body: { error: { message: 'quota exceeded' } } };
      for (const m of ['deepseek-v4.1-flash:free', 'mimo-v2.6-flash:free'])
        behavior[`tokenharbor:${m}`] = { status: 429, body: { error: { message: 'quota exceeded' } } };
      behavior['freepi:deepseek-v4.1-flash'] = { status: 429, body: { error: { message: 'quota exceeded' } } };
      behavior['tokenrouter:deepseek/deepseek-v4.1-flash-1017-free'] = { status: 429, body: { error: { message: 'quota exceeded' } } };
      behavior['kado:kado'] = { status: 429, body: { error: { message: 'quota exceeded' } } };
      behavior['telnyx:deepseek-ai/DeepSeek-V4.1-Flash-1017'] = { status: 429, body: { error: { message: 'quota exceeded' } } };
      behavior['xfyun:spark-x2.6'] = { status: 429, body: { error: { message: 'quota exceeded' } } };
      behavior['deepseek:deepseek-flash'] = { status: 502, body: { error: { message: 'upstream down' } } };
      const r = await call({ model: 'auto', messages: msg, tools: [{ type: 'function', function: { name: 'f' } }] });
      check('all-fail returns 502 with tried[] and no-tools candidates filtered for tools', () => {
        assert.strictEqual(r.status, 502);
        assert(Array.isArray(r.json.error.tried) && r.json.error.tried.length >= 5);
        assert(!r.json.error.tried.some(t => ['cloudflare', 'openrouter', 'tokenharbor', 'grexlabs', 'baichuan'].includes(t.provider)));
        assert.strictEqual(hits.baichuan.length, 0);
        assert(r.json.error.tried.every(t => t.provider && t.model && t.reason));
      });
      // without tools, every configured candidate fails -> 502 (baichuan
      // is gone, so there is no last-resort fallback left)
      const r2 = await call({ model: 'auto', messages: msg });
      check('no-tools all-fail returns 502, baichuan never hit', () => {
        assert.strictEqual(r2.status, 502);
        assert.strictEqual(hits.baichuan.length, 0);
      });
    }

    // 5. legacy Mika chain regression: deepseek-v4.1-flash-1017 rotates on primary
    {
      behavior = {};
      behavior['qianwen:qwen3-coder-flash-2025-07-28'] = { status: 403, body: { error: { message: 'insufficient_quota' } } };
      const r = await call({ model: 'deepseek-v4.1-flash-1017', messages: msg });
      check('legacy Mika rotation still works', () => {
        assert.strictEqual(r.status, 200);
        assert.match(r.json.choices[0].message.content, /ok:qianwen:qwen3-vl-flash/);
      });
      const t = await fetch(base + '/tools/files', { headers: { Authorization: 'Bearer test-gw-key' } });
      check('toolbox route regression', () => assert.strictEqual(t.status, 200));
      const relay = await fetch(base + '/relay-admin');
      check('relay route regression', () => assert(relay.status < 500));
    }

    // 5b. gateway strips reasoning_content from assistant messages before
    // forwarding (Mika 400, 2026-12-13: a strict upstream rejects the
    // thinking-trace field a reasoning model attached to its own messages)
    {
      behavior = {};
      const r = await call({ model: 'deepseek-v4.1-flash-1017', messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'ok', reasoning_content: 'chain of thought', reasoning: 'more thought' },
        { role: 'user', content: 'continue' },
      ] });
      check('assistant reasoning_content stripped before upstream', () => {
        assert.strictEqual(r.status, 200);
        const hit = hits.qianwen[hits.qianwen.length - 1];
        assert(hit, 'upstream not hit');
        assert.strictEqual(hit.reasoning, false);
      });
    }

    // 4. streaming partial then upstream dies: no retry, process survives
    {
      behavior = { 'groq:openai/gpt-oss-120b': { stream: true } };
      // groq circuit may still be open from earlier; use legacy model on qianwen instead
      behavior = { 'qianwen:qwen3-coder-flash-2025-07-28': { stream: true } };
      const before = hits.qianwen.length;
      let text = '';
      try {
        const r = await fetch(base + '/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-gw-key' },
          body: JSON.stringify({ model: 'deepseek-v4.1-flash-1017', messages: msg, stream: true }),
        });
        text = await r.text();
      } catch (e) { text = String(e); }
      const health = await fetch(base + '/health');
      check('streaming partial death: no retry, process alive', () => {
        assert.strictEqual(hits.qianwen.length, before + 1);
        assert.strictEqual(health.status, 200);
      });
    }

    // health detail requires auth; public health hides circuits
    {
      const pub = await (await fetch(base + '/health')).json();
      const denied = await fetch(base + '/health?detail=1');
      const detail = await (await fetch(base + '/health?detail=1', { headers: { Authorization: 'Bearer test-gw-key' } })).json();
      check('health detail auth-gated', () => {
        assert(!('circuits' in pub));
        assert.strictEqual(denied.status, 401);
        assert(detail.circuits && detail.providers.groq.configured === true && detail.providers.gemini.configured === true && detail.providers.cloudflare.configured === true && detail.providers.openrouter.configured === true && detail.providers.howtofix.configured === true);
      });
    }
  } finally {
    gw.kill();
  }

  // 7. no Groq key -> skipped silently, auto still works via qianwen
  {
    try { fs.unlinkSync(path.join(__dirname, 'circuit-state.json')); } catch {}
    const env2 = { ...env, PROVIDER_GROQ_KEY: '', PROVIDER_GEMINI_KEY: '', PROVIDER_CLOUDFLARE_KEY: '', PROVIDER_OPENROUTER_KEY: '', PROVIDER_HOWTOFIX_KEY: '', PROVIDER_BAICHUAN_KEY: '', PROVIDER_BAILIAN_KEY: '', PROVIDER_MALIBU_KEY: '', PROVIDER_TOKENHARBOR_KEY: '', PROVIDER_DEEPSEEK_KEY: '', PROVIDER_FREEPI_KEY: '', PROVIDER_KADO_KEY: '', PROVIDER_TELNYX_KEY: '', PROVIDER_XFYUN_KEY: '', PROVIDER_TOKENROUTER_KEY: '', PORT: String(gwPort + 1) };
    const gw2 = spawn('node', ['index.js'], { cwd: __dirname, env: env2 });
    try {
      const base2 = `http://127.0.0.1:${gwPort + 1}`;
      for (let i = 0; i < 50; i++) {
        try { const r = await fetch(base2 + '/health'); if (r.ok) break; } catch {}
        await new Promise(r => setTimeout(r, 100));
      }
      behavior = {};
      const groqBefore = hits.groq.length;
      const r = await fetch(base2 + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-gw-key' },
        body: JSON.stringify({ model: 'auto', messages: msg }),
      });
      const d = await r.json();
      check('missing phase-2 keys skipped without error', () => {
        assert.strictEqual(r.status, 200);
        assert.match(d.choices[0].message.content, /ok:qianwen:/);
        assert.strictEqual(hits.groq.length, groqBefore);
      });
    } finally { gw2.kill(); }
  }

  // Gateway self rate limit: 3/min, health exempt, 4th /v1 call 429 no upstream
  {
    try { fs.unlinkSync(path.join(__dirname, 'circuit-state.json')); } catch {}
    const env3 = { ...env, GATEWAY_RATE_LIMIT_PER_MIN: '3', PORT: String(gwPort + 2) };
    const gw3 = spawn('node', ['index.js'], { cwd: __dirname, env: env3 });
    try {
      const base3 = `http://127.0.0.1:${gwPort + 2}`;
      for (let i = 0; i < 50; i++) {
        try { const r = await fetch(base3 + '/health'); if (r.ok) break; } catch {}
        await new Promise(r => setTimeout(r, 100));
      }
      behavior = {};
      const statuses = [];
      for (let i = 0; i < 4; i++) {
        const r = await fetch(base3 + '/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-gw-key' },
          body: JSON.stringify({ model: 'auto', messages: msg }),
        });
        statuses.push(r.status); await r.text();
      }
      const health = await fetch(base3 + '/health');
      check('rate limit 429 after budget, health exempt', () => {
        assert.deepStrictEqual(statuses, [200, 200, 200, 429]);
        assert.strictEqual(health.status, 200);
      });
    } finally { gw3.kill(); }
  }

  console.log(`\nALL ${passed} CHECKS PASSED`);
  process.exit(0);
}
main().catch(e => { console.error('TEST FAILED:', e); process.exit(1); });

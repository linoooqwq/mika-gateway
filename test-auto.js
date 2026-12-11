// Local mock acceptance tests for the auto gateway (phase 1).
// Spawns mock upstreams + the real gateway, asserts routing/circuit/streaming.
// Run: node test-auto.js   (exit 0 = all pass)
const http = require('http');
const { spawn } = require('child_process');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const hits = { qianwen: [], tokenhub: [], groq: [], baichuan: [] };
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
      hits[name].push({ url: req.url, model: body.model, tools: Boolean(body.tools) });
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

    // 1a. auto first candidate (groq, daily bucket) succeeds directly
    {
      const r = await call({ model: 'auto', messages: msg });
      check('auto first-choice success (daily bucket first)', () => {
        assert.strictEqual(r.status, 200);
        assert.match(r.json.choices[0].message.content, /ok:groq:openai\/gpt-oss-120b/);
      });
    }

    // 1b. groq 429 quota -> auto-switch to qianwen; 2. circuit skips groq next time
    behavior['groq:openai/gpt-oss-120b'] = { status: 429, body: { error: { message: 'quota exceeded' } } };
    {
      const before = hits.groq.length;
      const r = await call({ model: 'auto', messages: msg });
      check('429 quota auto-switches to next candidate', () => {
        assert.strictEqual(r.status, 200);
        assert.match(r.json.choices[0].message.content, /ok:qianwen:qwen3-coder-flash/);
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
        assert.match(r.json.choices[0].message.content, /qwen3-vl-plus-2025-12-19/);
      });
    }

    // 3b. tool request filters supportsTools:false (baichuan never hit with tools,
    // even when everything before it fails)
    {
      behavior = { ...behavior };
      for (const m of ['qwen3-vl-flash', 'kimi-k3.1-pro', 'deepseek-v4-pro-0813', 'qwen3.7-max-2026-06-08', 'glm-5.4'])
        behavior[`qianwen:${m}`] = { status: 403, body: { error: { message: 'insufficient_quota' } } };
      for (const m of ['minimax-m3.1-flash', 'mimo-v2.6-flash', 'hy4', 'step-5', 'minimax-m4', 'glm-5.3'])
        behavior[`tokenhub:${m}`] = { status: 402, body: { error: { message: 'insufficient balance' } } };
      const r = await call({ model: 'auto', messages: msg, tools: [{ type: 'function', function: { name: 'f' } }] });
      check('all-fail returns 502 with tried[] and baichuan filtered for tools', () => {
        assert.strictEqual(r.status, 502);
        assert(Array.isArray(r.json.error.tried) && r.json.error.tried.length >= 5);
        assert(!r.json.error.tried.some(t => t.provider === 'baichuan'));
        assert.strictEqual(hits.baichuan.length, 0);
        assert(r.json.error.tried.every(t => t.provider && t.model && t.reason));
      });
      // without tools, baichuan (balance bucket, last) is reached and succeeds
      const r2 = await call({ model: 'auto', messages: msg });
      check('no-tools request reaches baichuan last resort', () => {
        assert.strictEqual(r2.status, 200);
        assert.match(r2.json.choices[0].message.content, /ok:baichuan:/);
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
        assert(detail.circuits && detail.providers.groq.configured === true);
      });
    }
  } finally {
    gw.kill();
  }

  // 7. no Groq key -> skipped silently, auto still works via qianwen
  {
    try { fs.unlinkSync(path.join(__dirname, 'circuit-state.json')); } catch {}
    const env2 = { ...env, PROVIDER_GROQ_KEY: '', PORT: String(gwPort + 1) };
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
      check('missing Groq key skipped without error', () => {
        assert.strictEqual(r.status, 200);
        assert.match(d.choices[0].message.content, /ok:qianwen:/);
        assert.strictEqual(hits.groq.length, groqBefore);
      });
    } finally { gw2.kill(); }
  }

  console.log(`\nALL ${passed} CHECKS PASSED`);
  process.exit(0);
}
main().catch(e => { console.error('TEST FAILED:', e); process.exit(1); });

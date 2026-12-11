// Tool API for Mika: run commands, file access, web fetch.
// All endpoints require the same Bearer GATEWAY_KEY. Workspace is ./workspace.
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const WORKSPACE = path.join(__dirname, 'workspace');
fs.mkdirSync(WORKSPACE, { recursive: true });

function safePath(p) {
  const resolved = path.resolve(WORKSPACE, '.' + path.sep + (p || ''));
  if (resolved !== WORKSPACE && !resolved.startsWith(WORKSPACE + path.sep)) return null;
  return resolved;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => { size += c.length; if (size > 5 * 1024 * 1024) reject(new Error('body too large')); else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleTools(req, res, url, sendJson) {
  let body = {};
  if (req.method === 'POST') {
    try { body = JSON.parse(await readBody(req) || '{}'); }
    catch { return sendJson(res, 400, { error: { message: 'invalid JSON body' } }); }
  }

  if (url.pathname === '/tools/run' && req.method === 'POST') {
    const command = String(body.command || '');
    if (!command) return sendJson(res, 400, { error: { message: 'command required' } });
    const timeout = Math.min(Math.max(Number(body.timeoutMs) || 60000, 1000), 300000);
    console.log(`tools/run: ${command.slice(0, 120)}`);
    exec(command, { cwd: WORKSPACE, timeout, maxBuffer: 1024 * 1024, shell: '/bin/bash' }, (err, stdout, stderr) => {
      sendJson(res, 200, {
        exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout).slice(-100000),
        stderr: String(stderr).slice(-20000),
        timedOut: Boolean(err && err.killed),
      });
    });
    return;
  }

  if (url.pathname === '/tools/files' && req.method === 'GET') {
    const dir = safePath(url.searchParams.get('path') || '');
    if (!dir) return sendJson(res, 400, { error: { message: 'bad path' } });
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true }).map(e => ({
        name: e.name, type: e.isDirectory() ? 'dir' : 'file',
        size: e.isFile() ? fs.statSync(path.join(dir, e.name)).size : null,
      }));
      return sendJson(res, 200, { path: path.relative(WORKSPACE, dir) || '.', entries });
    } catch (e) { return sendJson(res, 404, { error: { message: e.message } }); }
  }

  if (url.pathname === '/tools/file' && req.method === 'GET') {
    const file = safePath(url.searchParams.get('path') || '');
    if (!file) return sendJson(res, 400, { error: { message: 'bad path' } });
    try {
      const content = fs.readFileSync(file, 'utf8');
      return sendJson(res, 200, { path: path.relative(WORKSPACE, file), content: content.slice(0, 200000), truncated: content.length > 200000 });
    } catch (e) { return sendJson(res, 404, { error: { message: e.message } }); }
  }

  if (url.pathname === '/tools/file' && req.method === 'POST') {
    const file = safePath(body.path || '');
    if (!file || file === WORKSPACE) return sendJson(res, 400, { error: { message: 'bad path' } });
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, String(body.content ?? ''));
      return sendJson(res, 200, { ok: true, path: path.relative(WORKSPACE, file), bytes: Buffer.byteLength(String(body.content ?? '')) });
    } catch (e) { return sendJson(res, 500, { error: { message: e.message } }); }
  }

  if (url.pathname === '/tools/fetch' && req.method === 'POST') {
    const target = String(body.url || '');
    if (!/^https?:\/\//.test(target)) return sendJson(res, 400, { error: { message: 'url required' } });
    try {
      const r = await fetch(target, { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'Mozilla/5.0 (compatible; mika-tools/1.0)' } });
      let text = await r.text();
      if ((r.headers.get('content-type') || '').includes('text/html')) {
        text = text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
      }
      return sendJson(res, 200, { status: r.status, text: text.slice(0, 100000), truncated: text.length > 100000 });
    } catch (e) {
      return sendJson(res, 502, { error: { message: 'fetch failed: ' + e.message } });
    }
  }

  return sendJson(res, 404, { error: { message: 'unknown tool endpoint' } });
}

module.exports = { handleTools };

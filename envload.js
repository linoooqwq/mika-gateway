// Minimal .env loader (no dependencies). Real env vars take precedence.
const fs = require('fs');
const path = require('path');
try {
  const text = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}

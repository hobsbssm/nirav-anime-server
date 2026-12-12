'use strict';
/* AI tool-call regression (live incident 2026-12-12): greeting worked,
 * «إيش الحلقات الناقصة؟» failed generic. Gemini 3 requires raw model
 * parts (thoughtSignature) echoed verbatim + functionResponse Struct.
 * Mocks Gemini: (1) thought-signature round-trip on EMPTY catalog,
 * (2) provider 400 AFTER tool ran -> deterministic local answer,
 * (3) provider 400 on tools -> retry without tools answers. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let passed = 0, failed = 0;
const check = (n, c, x) => { c ? (passed++, console.log('PASS', n)) : (failed++, console.log('FAIL', n, x || '')); };

const realFetch = global.fetch;
let mode = 'thought'; // thought | fail-after-tool | tools-400
const seen = [];
global.fetch = async (url, opts) => {
  const u = String(url);
  if (!u.includes('generativelanguage.googleapis.com')) return realFetch(url, opts);
  const body = JSON.parse(opts.body || '{}');
  seen.push(body);
  const hasFnResponse = JSON.stringify(body.contents || []).includes('functionResponse');
  const err400 = (msg) => ({ ok: false, status: 400,
    json: async () => ({ error: { code: 400, message: msg } }) });
  if (mode === 'tools-400' && body.tools) return err400('tools schema rejected');
  if (!hasFnResponse) {
    const text = JSON.stringify(body.contents || []);
    if (/ناقصة/.test(text)) {
      return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [
        { functionCall: { name: 'missing_episodes', args: {} }, thoughtSignature: 'SIG-TEST-123' },
      ] } }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [
      { text: body.tools ? 'أهلًا يا صاحب المنصة' : 'رد بدون أدوات: أقدر أساعدك في إدارة المنصة' },
    ] } }] }) };
  }
  // follow-up turn carrying functionResponse
  if (mode === 'fail-after-tool') return err400('simulated provider rejection after tool');
  const flat = JSON.stringify(body.contents);
  if (!flat.includes('SIG-TEST-123')) return err400('Function call is missing a thought_signature');
  return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [
    { text: 'راجعت: الكتالوج فارغ حاليًا فلا حلقات ناقصة.' },
  ] } }] }) };
};

(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-ai-tools-'));
  process.env.PORT = '0';
  process.env.GEMINI_API_KEY = 'test-key';
  delete process.env.AI_BASE_URL; delete process.env.AI_API_KEY; delete process.env.AI_MODEL;
  const { server } = require('../src/server');
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, token) => {
    const r = await realFetch(base + p, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  await call('POST', '/api/admin/setup', { username: 'owner', email: 'o@example.com', password: 'test-password-123' });
  const token = (await call('POST', '/api/admin/login', { username: 'owner', password: 'test-password-123' })).json.token;
  const chat = (content) => call('POST', '/api/admin/ai/chat', { messages: [{ role: 'user', content }] }, token);

  // empty catalog: no anime seeded at all
  let r = await chat('إيش الحلقات الناقصة؟');
  check('missing-episodes on empty catalog answers (thoughtSignature round-trip)',
    r.status === 200 && /الكتالوج فارغ/.test(r.json.reply || ''), r.text);
  const followUp = seen[seen.length - 1];
  const flat = JSON.stringify(followUp.contents);
  check('raw model parts echoed verbatim incl. thoughtSignature', flat.includes('SIG-TEST-123'));
  const fnContent = (followUp.contents || []).find((c) => JSON.stringify(c).includes('functionResponse'));
  const resp = fnContent && fnContent.parts[0].functionResponse.response;
  check('functionResponse is Struct object with catalog.empty',
    !!resp && typeof resp === 'object' && !Array.isArray(resp) && resp.catalog && resp.catalog.empty === true,
    JSON.stringify(resp));

  mode = 'fail-after-tool';
  r = await chat('مراجعه الحلقات الناقصة');
  check('provider 400 after tool -> deterministic local empty-catalog answer',
    r.status === 200 && /الكتالوج فارغ/.test(r.json.reply || '') && /أضف أول أنمي/.test(r.json.reply || ''), r.text);

  mode = 'tools-400';
  r = await chat('مرحبا');
  check('provider 400 on tools -> retry without tools answers',
    r.status === 200 && /بدون أدوات/.test(r.json.reply || ''), r.text);
  check('retry payload had no tools', !seen[seen.length - 1].tools);

  server.close();
  console.log(`ai-tools tests: ${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

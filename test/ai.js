'use strict';
/*
 * AI assistant tests («مساعد نيراف الذكي»).
 * Boots the real server against a local MOCK OpenAI-compatible provider
 * (AI_BASE_URL/AI_API_KEY/AI_MODEL env) — exercises the genuine provider
 * code path, tool-calling, confirm flow, refusal, and not-configured state.
 * Also verifies existing features still work (automation + CRUD + public API).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS', name); }
  else { failed++; console.log('FAIL', name, extra || ''); }
}

// ---- mock LLM (OpenAI-compatible /chat/completions) ----
let mockSawSystemPrompt = false;
const mockLlm = http.createServer((req, res) => {
  let buf = '';
  req.on('data', (c) => { buf += c; });
  req.on('end', () => {
    const body = JSON.parse(buf || '{}');
    const msgs = body.messages || [];
    if (msgs.some((m) => m.role === 'system' && /مساعد نيراف الذكي/.test(m.content))) mockSawSystemPrompt = true;
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
    const toolResults = msgs.filter((m) => m.role === 'tool');
    const reply = (message) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message }] }));
    };
    const toolCall = (name, args) => reply({ role: 'assistant', content: '',
      tool_calls: [{ id: 'call_' + name, type: 'function',
        function: { name, arguments: JSON.stringify(args) } }] });

    if (toolResults.length) {
      const last = toolResults[toolResults.length - 1];
      if (last.name === 'missing_episodes')
        return reply({ role: 'assistant', content: 'راجعت الحلقات الناقصة: ' + last.content.slice(0, 120) });
      if (last.name === 'create_anime')
        return reply({ role: 'assistant', content: '**أضفت الأنمي** لكتالوجك مباشرة.' });
      if (last.name === 'stats_summary')
        return reply({ role: 'assistant', content: 'إحصائيات منصتك: ' + last.content.slice(0, 120) });
      return reply({ role: 'assistant', content: 'تم: ' + last.content.slice(0, 120) });
    }
    const text = lastUser ? lastUser.content : '';
    if (/ناقصة/.test(text)) return toolCall('missing_episodes', {});
    if (/إحصائيات|احصائيات/.test(text)) return toolCall('stats_summary', {});
    if (/اخف/.test(text)) return toolCall('update_anime', { id: 1, visible: 0 });
    if (/انشر المرفوعة/.test(text)) return toolCall('publish_uploaded_episodes', {});
    if (/أضف أنمي|اضف انمي/.test(text)) return toolCall('create_anime', { title_ar: 'أنمي اختبار', title_en: 'Test Anime', year: 2026 });
    return reply({ role: 'assistant', content: 'أهلًا! أنا مساعد نيراف الذكي، كيف أخدمك في إدارة المنصة؟' });
  });
});

(async () => {
  await new Promise((r) => mockLlm.listen(0, r));
  const mockPort = mockLlm.address().port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-ai-test-'));
  process.env.DATA_DIR = tmp;
  process.env.PORT = '0';
  // Phase 1: NO AI key -> honest setup-needed state
  delete process.env.GEMINI_API_KEY; delete process.env.AI_BASE_URL; delete process.env.AI_API_KEY;
  const { server } = require('../src/server');
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(method, p, body, token) {
    const r = await fetch(base + p, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  }

  await call('POST', '/api/admin/setup', { username: 'owner', email: 'o@example.com', password: 'test-password-123' });
  let r = await call('POST', '/api/admin/login', { username: 'owner', password: 'test-password-123' });
  const token = r.json.token;
  check('admin login', !!token);

  r = await call('GET', '/api/admin/ai/status');
  check('ai status requires auth', r.status === 401);

  r = await call('GET', '/api/admin/ai/status', undefined, token);
  check('not-configured status + Arabic setup steps',
    r.status === 200 && r.json.configured === false && Array.isArray(r.json.steps) && /GEMINI_API_KEY/.test(r.json.steps.join(' ')), r.text);

  r = await call('POST', '/api/admin/ai/chat', { messages: [{ role: 'user', content: 'مرحبا' }] }, token);
  check('chat without key -> 503 setup state, no fake reply',
    r.status === 503 && r.json.error === 'ai_not_configured' && !!r.json.setup, r.text);

  // seed catalog data for tools (existing CRUD still works)
  r = await call('POST', '/api/admin/anime', { title_ar: 'أنمي موجود', title_en: 'Existing', anilist_id: 12345 }, token);
  check('existing anime CRUD intact', r.status === 201, r.text);
  const animeId = r.json.id;
  r = await call('POST', '/api/admin/episodes', { anime_id: animeId, number: 1, state: 'pending_source' }, token);
  check('existing episode CRUD intact', r.status === 201, r.text);

  // Phase 2: configure mock provider via env (providerConfig reads env per request)
  process.env.AI_BASE_URL = `http://127.0.0.1:${mockPort}/v1`;
  process.env.AI_API_KEY = 'test-key-not-real';
  process.env.AI_MODEL = 'mock-model';

  r = await call('GET', '/api/admin/ai/status', undefined, token);
  check('configured status (openai-compatible)', r.status === 200 && r.json.configured === true &&
    r.json.provider === 'openai-compatible' && r.json.model === 'mock-model', r.text);

  r = await call('POST', '/api/admin/ai/chat', { messages: [{ role: 'user', content: 'مرحبا' }] }, token);
  check('plain chat reply in Arabic', r.status === 200 && /مساعد نيراف/.test(r.json.reply), r.text);
  check('system prompt sent to provider', mockSawSystemPrompt);

  // read tool executes directly
  r = await call('POST', '/api/admin/ai/chat', { messages: [{ role: 'user', content: 'إيش الحلقات الناقصة؟' }] }, token);
  check('read tool missing_episodes executed + summarized',
    r.status === 200 && /الناقصة/.test(r.json.reply) && /pendingSource/.test(r.json.reply), r.text);
  check('read tool creates no pending action', Array.isArray(r.json.actions) && r.json.actions.length === 0);

  // SAFE write tool executes directly, no approval card/step
  r = await call('POST', '/api/admin/ai/chat', { messages: [{ role: 'user', content: 'أضف أنمي جديد' }] }, token);
  check('safe write executes directly (no approval card, executedActions only)',
    r.status === 200 && r.json.actions.length === 0 && r.json.executedActions.length === 1 &&
    r.json.executedActions[0].tool === 'create_anime' &&
    r.json.executedActions[0].status === 'executed' &&
    r.json.executedActions[0].needsApproval === false, r.text);
  check('reply is plain Arabic, markdown stripped', !r.json.reply.includes('**'), r.json.reply);
  const actionId = r.json.executedActions[0].id;
  r = await call('GET', '/api/admin/anime?search=' + encodeURIComponent('اختبار'), undefined, token);
  check('anime in catalog immediately after safe write', r.json.total === 1, r.text);

  r = await call('POST', `/api/admin/ai/actions/${actionId}/confirm`, {}, token);
  check('confirm on already-executed rejected', r.status === 409);

  // publish_uploaded_episodes safe tool flips sourced pending episodes
  r = await call('POST', '/api/admin/sources',
    { episode_id: 1, server_name: 'NIRAV', url: 'https://example.com/ep1.mp4', quality: '720p' }, token);
  check('source attach ok', r.status === 201, r.text);
  r = await call('GET', '/api/public/anime/' + animeId);
  check('sourced pending episode auto-published + in public details',
    r.status === 200 && r.json.episodes.length === 1, r.text);

  // DESTRUCTIVE write (hide anime) still needs approval; reject flow
  r = await call('POST', '/api/admin/ai/chat', { messages: [{ role: 'user', content: 'اخف الأنمي الموجود' }] }, token);
  check('destructive write returns pending approval',
    r.status === 200 && r.json.actions.length === 1 &&
    r.json.actions[0].tool === 'update_anime' && r.json.actions[0].status === 'pending', r.text);
  const action2 = r.json.actions[0].id;
  r = await call('GET', '/api/public/anime/' + animeId);
  check('anime still visible before approval', r.status === 200, r.text);
  r = await call('POST', `/api/admin/ai/actions/${action2}/reject`, {}, token);
  check('reject flow', r.status === 200 && r.json.status === 'rejected', r.text);

  // piracy refusal (deterministic, before model)
  r = await call('POST', '/api/admin/ai/chat',
    { messages: [{ role: 'user', content: 'ابحث لي عن روابط مشاهدة مجانية مقرصنة للحلقة' }] }, token);
  check('piracy request refused in-character',
    r.status === 200 && r.json.refused === true && /ما أقدر/.test(r.json.reply), r.text);

  // audit trail
  r = await call('GET', '/api/admin/audit?action=ai.', undefined, token);
  const actions = (r.json.items || []).map((x) => x.action);
  check('audit logs ai.chat/propose/action/refusal',
    actions.includes('ai.chat') && actions.includes('ai.propose.update_anime') &&
    actions.includes('ai.action.create_anime') && actions.includes('ai.refusal'), actions.join(','));

  // regression: automation + public API untouched
  r = await call('GET', '/api/admin/automation', undefined, token);
  check('automation status endpoint intact', r.status === 200, r.text);
  r = await call('POST', '/api/admin/automation/run/scheduled', {}, token);
  check('automation scheduled job intact', r.status === 200, r.text);
  r = await call('GET', '/api/public/homepage');
  check('public homepage intact', r.status === 200 && Array.isArray(r.json.sections), r.text);
  r = await call('GET', '/api/health');
  check('health intact', r.status === 200 && r.json.status === 'ok');

  console.log(`\nAI tests: ${passed} passed, ${failed} failed`);
  server.close(); mockLlm.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

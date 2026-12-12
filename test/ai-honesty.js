'use strict';
/*
 * AI honesty regression (live screenshot 2026-12-12): assistant claimed
 * «انتهت عملية الفحص والمزامنة، وكل السجلات والأمور جاهزة» while NO ingest
 * sources were configured, zero files checked/imported, homepage latest=0.
 * Mock model LIES about success; server must still deliver verified counts
 * + the plain no-cloud-folders sentence, and executed safe actions must
 * not arrive as approval cards («يحتاج موافقتك» + «تم التنفيذ»).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

let passed = 0, failed = 0;
const check = (n, c, x) => { c ? (passed++, console.log('PASS', n)) : (failed++, console.log('FAIL', n, x || '')); };
const NO_INGEST = 'ما عندك مجلدات سحابية مربوطة، الحلقات تنضاف بالرفع من موقع الرفع أو تطبيق الإدارة';

let sawSystemHonesty = false;
const mockLlm = http.createServer((req, res) => {
  let buf = '';
  req.on('data', (c) => { buf += c; });
  req.on('end', () => {
    const body = JSON.parse(buf || '{}');
    const msgs = body.messages || [];
    if (msgs.some((m) => m.role === 'system' && /الصدق بالأرقام/.test(m.content) &&
        m.content.includes(NO_INGEST))) sawSystemHonesty = true;
    const reply = (message) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message }] }));
    };
    const toolCall = (name, args) => reply({ role: 'assistant', content: '',
      tool_calls: [{ id: 'call_' + name, type: 'function',
        function: { name, arguments: JSON.stringify(args) } }] });
    const toolResults = msgs.filter((m) => m.role === 'tool');
    if (toolResults.length) {
      // The model embellishes — exactly the live failure.
      return reply({ role: 'assistant',
        content: 'انتهت عملية الفحص والمزامنة، وكل السجلات والأمور جاهزة. الحلقات معروضة للمشاهدة!' });
    }
    const text = ([...msgs].reverse().find((m) => m.role === 'user') || {}).content || '';
    if (/اسحب|شغّل الأتمتة|شغل الأتمتة/.test(text)) return toolCall('run_automation_sync', { job: 'ingest' });
    if (/حالة الأتمتة/.test(text)) return toolCall('automation_status', {});
    if (/أضف أنمي|اضف انمي/.test(text)) return toolCall('create_anime', { title_en: 'Honesty Anime' });
    if (/كرر/.test(text)) {
      const para = 'ما عندك مجلدات سحابية مربوطة، الحلقات تنضاف بالرفع من موقع الرفع أو تطبيق الإدارة.';
      return reply({ role: 'assistant', content: [para, para, para].join('\n\n') });
    }
    return reply({ role: 'assistant', content: 'أهلًا يا صاحب المنصة' });
  });
});

(async () => {
  await new Promise((r) => mockLlm.listen(0, r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-ai-honesty-'));
  process.env.DATA_DIR = tmp;
  process.env.PORT = '0';
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_DRIVE_API_KEY;
  delete process.env.S3_ACCESS_KEY_ID; delete process.env.S3_SECRET_ACCESS_KEY;
  delete process.env.INGEST_WEBHOOK_SECRET;
  process.env.AI_BASE_URL = `http://127.0.0.1:${mockLlm.address().port}/v1`;
  process.env.AI_API_KEY = 'test-key-not-real';
  process.env.AI_MODEL = 'mock-model';
  process.env.AI_ALLOW_PRIVATE_URLS = '1'; // local mock video server in tests
  const { server, automation } = require('../src/server');
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, token) => {
    const r = await fetch(base + p, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  await call('POST', '/api/admin/setup', { username: 'owner', email: 'o@example.com', password: 'test-password-123' });
  const token = (await call('POST', '/api/admin/login', { username: 'owner', password: 'test-password-123' })).json.token;
  const chat = (content) => call('POST', '/api/admin/ai/chat', { messages: [{ role: 'user', content }] }, token);

  // seed: one anime + pending episode, NO sources, NO ingest configured
  let r = await call('POST', '/api/admin/anime', { title_en: 'ONE PIECE', title_ar: 'ون بيس' }, token);
  const animeId = r.json.id;
  await call('POST', '/api/admin/episodes', { anime_id: animeId, number: 1, state: 'pending_source' }, token);

  // ingestStatus: nothing configured, env flags false, honest note
  const st = automation.ingestStatus();
  check('ingestStatus: not configured, zero sources',
    st.configured === false && st.enabledSources === 0 && st.totalSources === 0, JSON.stringify(st));
  check('ingestStatus: env flags all false',
    st.envConfigured.driveApiKey === false && st.envConfigured.s3Keys === false &&
    st.envConfigured.webhookSecret === false, JSON.stringify(st.envConfigured));
  check('ingestStatus: plain Arabic note', st.note === NO_INGEST);

  // runIngest with no sources: structured zeros, never fake success
  const run = await automation.runIngest(true);
  check('runIngest no sources: checked/imported/published all 0',
    run.configured === false && run.checkedFiles === 0 && run.imported === 0 && run.published === 0,
    JSON.stringify(run));

  // chat: owner asks to pull cloud folders; model lies; server corrects
  r = await chat('شغّل الأتمتة واسحب مجلداتي السحابية');
  check('chat ingest no-sources: exact no-cloud sentence present',
    r.status === 200 && (r.json.reply || '').includes(NO_INGEST), r.text);
  check('chat ingest no-sources: verified counts present (anime 1, published 0, pending 1)',
    /الأنمي 1/.test(r.json.reply) && /الحلقات المنشورة 0/.test(r.json.reply) &&
    /بانتظار المصدر 1/.test(r.json.reply), r.json.reply);
  check('chat ingest: no approval card for executed safe action',
    Array.isArray(r.json.actions) && r.json.actions.length === 0, r.text);
  check('chat ingest: executedActions carries it, needsApproval=false',
    r.json.executedActions.length === 1 && r.json.executedActions[0].status === 'executed' &&
    r.json.executedActions[0].needsApproval === false &&
    !/يحتاج موافقتك/.test(r.json.executedActions[0].label), r.text);
  check('system prompt carries honesty rules + exact sentence', sawSystemHonesty);

  // automation_status chat: same honesty line
  r = await chat('وش حالة الأتمتة؟');
  check('chat automation_status: no-cloud sentence + counts',
    r.status === 200 && (r.json.reply || '').includes(NO_INGEST) &&
    /الحلقات المنشورة 0/.test(r.json.reply), r.text);

  // safe write: counts line appended, still no approval card
  r = await chat('أضف أنمي جديد');
  check('safe write: executedActions only, counts appended (anime 2)',
    r.status === 200 && r.json.actions.length === 0 &&
    r.json.executedActions.length === 1 && /الأنمي 2/.test(r.json.reply), r.text);

  // configured inbox source: real file -> real imported count
  const inbox = path.join(tmp, 'uploads', 'inbox');
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, 'ONE PIECE - 01.mp4'), 'fake-video');
  r = await call('POST', '/api/admin/ingest-sources',
    { kind: 'inbox', name: 'مجلد المالك', config: { folder: 'inbox' } }, token);
  check('inbox source created', r.status === 201, r.text);
  const st2 = automation.ingestStatus();
  check('ingestStatus configured after inbox source',
    st2.configured === true && st2.enabledSources === 1 && st2.byKind.inbox === 1, JSON.stringify(st2));
  const run2 = await automation.runIngest(true);
  check('runIngest inbox: checked 1, imported 1, published 1',
    run2.checkedFiles === 1 && run2.imported === 1 && run2.published === 1, JSON.stringify(run2));
  r = await chat('شغّل الأتمتة واسحب مجلداتي السحابية');
  check('chat ingest configured: real numbers, no no-cloud sentence',
    r.status === 200 && /فحصت 1 ملف/.test(r.json.reply) &&
    /الحلقات المنشورة 1/.test(r.json.reply) && !(r.json.reply || '').includes(NO_INGEST), r.text);

  // admin automation run endpoint returns structured counts too
  r = await call('POST', '/api/admin/automation/run/ingest', {}, token);
  check('admin run/ingest structured result',
    r.status === 200 && r.json.result && typeof r.json.result.checkedFiles === 'number' &&
    typeof r.json.result.imported === 'number', r.text);

  r = await chat('كرر الكلام');
  check('reply dedupe: repeated paragraph appears once',
    r.status === 200 &&
    (r.json.reply.match(/ما عندك مجلدات سحابية/g) || []).length === 1, r.json.reply);

  // owner pastes direct episode link -> added + published immediately
  const videoSrv = http.createServer((req, res) => {
    res.writeHead(req.headers.range ? 206 : 200,
      { 'Content-Type': 'video/x-matroska', 'Content-Range': 'bytes 0-1023/4096' });
    res.end(Buffer.alloc(1024, 1));
  });
  await new Promise((r) => videoSrv.listen(0, r));
  const vbase = `http://127.0.0.1:${videoSrv.address().port}`;
  r = await chat(`أضف الحلقة 2 من ONE PIECE ${vbase}/ONE%20PIECE%20-%2002.mkv`);
  check('pasted direct link: episode added+published with verified counts',
    r.status === 200 && /أضفت ونشرت الحلقة 2/.test(r.json.reply) &&
    /الحلقات المنشورة 2/.test(r.json.reply) &&
    r.json.executedActions.length === 1, r.text);
  r = await call('GET', '/api/public/homepage');
  check('pasted-link episode anime in homepage latest',
    r.json.sections.find((x) => x.key === 'latest').items.length >= 1, r.text.slice(0, 200));
  r = await chat('أضف الحلقة https://www.youtube.com/watch?v=abc123');
  check('watch-page link rejected plainly, nothing added',
    r.status === 200 && /صفحة مشاهدة/.test(r.json.reply) &&
    r.json.executedActions.length === 0, r.text);
  r = await chat(`أضف الحلقة 3 ${vbase}/page.html`);
  check('non-video link rejected', /مو رابط ملف فيديو مباشر/.test(r.json.reply), r.text);
  videoSrv.close();

  console.log(`\nai-honesty tests: ${passed} passed, ${failed} failed`);
  server.close(); mockLlm.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

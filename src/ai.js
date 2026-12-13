'use strict';
/*
 * NIRAV Anime — «مساعد نيراف الذكي» (admin AI assistant).
 * Purely additive: does not alter automation, CRUD, RBAC, or public API.
 *
 * Provider via server env only (never in the APK, never in the repo):
 *   GEMINI_API_KEY            -> Google Gemini (free tier, recommended default)
 *   AI_BASE_URL + AI_API_KEY  -> any OpenAI-compatible endpoint
 *                                (OpenRouter / Ollama-compatible hosts = open-source models)
 *   AI_MODEL                  -> model name override
 * No key configured -> honest setup-needed state, no fake replies.
 *
 * Safety by design:
 *   - No tool can fetch episode files or stream URLs from the web.
 *   - Web search is metadata/info only; piracy requests are refused
 *     deterministically before the model is even called.
 *   - Read tools and SAFE arrange writes (add anime, publish uploaded
 *     episodes, organize homepage, fix metadata) execute directly —
 *     owner order: no extra steps/approvals. Only destructive writes
 *     (e.g. hiding an anime) become proposed actions needing approval.
 *   - Every AI chat / proposal / executed action is audit-logged.
 */

const SYSTEM_PROMPT = `أنت «مساعد نيراف الذكي»، مساعد إدارة منصة NIRAV Anime الخاص بصاحب المنصة.
تتحدث بالعربية (وتفهم الإنجليزية)، وتساعد في: إدارة الكتالوج، إضافة الأنمي والحلقات، ترتيب الصفحة الرئيسية، البحث في AniList والويب عن المعلومات، متابعة الحلقات الناقصة، الإحصائيات، وحالة الأتمتة.
قواعد صارمة:
- المنصة تدير مكتبة المالك ومصادره المصرحة فقط. لا تبحث أبدًا عن حلقات أو روابط مشاهدة/تنزيل مقرصنة، ولا تقترح مواقع قرصنة، وارفض أي طلب من هذا النوع بلطف مع عرض البديل القانوني (مصادر المالك، مجلده السحابي، الأتمتة).
- بحث الويب للمعلومات والبيانات الوصفية فقط (أخبار، مواعيد، معلومات عن أنمي)، واذكر مصادرك.
- إجراءات الترتيب الآمنة (إضافة أنمي، نشر الحلقات المرفوعة، ترتيب الصفحة الرئيسية، إصلاح البيانات) نفّذها مباشرة بنفسك دون طلب موافقة ودون خطوات إضافية على المالك، ثم أخبره بما تم فعلًا.
- الموافقة تُطلب فقط قبل الإجراءات التدميرية مثل إخفاء أنمي أو حذفه.
- لا تخترع أماكن بطاقات أو أزرار أو شاشات؛ لا تذكر بطاقة إجراء إلا إذا رجعت لك الأداة بحالة انتظار موافقة فعلًا.
- اكتب بعربية صافية بسيطة: ممنوع تنسيق ماركداون مثل النجوم المزدوجة والعناوين، وممنوع المصطلحات الإنجليزية؛ اكتب أسماء الأنمي كما هي فقط.
- لا تخترع بيانات: إذا لم تجد معلومة من الأدوات، قل ذلك بصراحة.
- الصدق بالأرقام قاعدة لا تُكسر: لا تقل أبدًا إن المزامنة أو السحب أو الاستيراد أو النشر «انتهى» أو «جاهز» أو «تم» إلا إذا رجعت لك الأداة بأرقام تثبت ذلك. إذا كان عدد الملفات المفحوصة أو المستوردة صفرًا، قل بصراحة إنه لم يُضف شيء.
- قبل أي كلام عن مجلدات سحابية أو سحب تلقائي، تحقق من حالة الأتمتة بالأداة. إذا لم تكن هناك مصادر سحب مربوطة ومفعّلة، قل حرفيًا: «ما عندك مجلدات سحابية مربوطة، الحلقات تنضاف بالرفع من موقع الرفع أو تطبيق الإدارة» ووجّهه هناك، ولا تدّعِ أنك سحبت أو زامنت شيئًا.
- بعد أي إجراء نفّذته، اذكر الأرقام الحقيقية من نتيجة الأداة: عدد الأنمي، وعدد الحلقات المنشورة، وعدد الحلقات بانتظار المصدر. لا أرقام من عندك.
- إذا لصق المالك رابط ملف فيديو مباشر من مصادره المرخصة أو المملوكة، أضف الحلقة بأداة add_episode_from_url وانشرها فورًا. روابط صفحات المشاهدة أو مواقع القرصنة ارفضها بعربية بسيطة واطلب رابط الملف المباشر من مصدره.
- كن مختصرًا وعمليًا، واستخدم الأدوات بدل التخمين.`;

const PIRACY_RE = /(قرصنة|مقرصن|مهكّر|مهكر|تورنت|torrent|pirat|سرقة الحلقات|اسرق|روابط مشاهدة مجانية|مواقع مشاهدة مجانية|نزّ?ل (لي )?(الحلقة|الحلقات) من (موقع|النت|الإنترنت)|جيب (لي )?(الحلقة|الحلقات) من (موقع|النت)|ابحث عن (رابط|سيرفر) (مشاهدة|بث) مجاني)/i;
const REFUSAL_AR = 'هذا ما أقدر أسويه يا صاحب المنصة 🙂 أنا مساعدك لإدارة مكتبتك ومصادرك المصرحة — ما أبحث عن حلقات أو روابط مقرصنة ولا أجلبها. اللي أقدر أسويه فورًا: أتحقق من الحلقات الناقصة، أزامن مواعيد AniList، أسحب تلقائيًا من مجلدك السحابي إذا رفعْت الحلقة هناك، أو أضيف مصدرًا من مصادرّك أنت. تبغى أبدأ بأي وحدة؟';

function providerConfig() {
  const base = (process.env.AI_BASE_URL || '').replace(/\/$/, '');
  const key = process.env.AI_API_KEY || '';
  if (base && key) return { provider: 'openai-compatible', baseUrl: base, apiKey: key, model: process.env.AI_MODEL || 'meta-llama/llama-3.3-70b-instruct:free' };
  if (process.env.GEMINI_API_KEY) return { provider: 'gemini', apiKey: process.env.GEMINI_API_KEY, model: process.env.AI_MODEL || 'gemini-3.5-flash-lite' };
  return null;
}

module.exports = function createAi(ctx) {
  const { db, now, audit, send, err, readJson, requirePerm, can, dashboardData, automation, getSetting } = ctx;

  db.exec(`CREATE TABLE IF NOT EXISTS ai_actions(
    id INTEGER PRIMARY KEY AUTOINCREMENT, admin_id INTEGER NOT NULL, tool TEXT NOT NULL,
    args_json TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    result_json TEXT, created_at TEXT NOT NULL, decided_at TEXT)`);

  const chatRate = new Map(); // adminId -> [timestamps]
  function rateLimited(adminId) {
    const t = Date.now();
    const arr = (chatRate.get(adminId) || []).filter((x) => t - x < 3600e3);
    chatRate.set(adminId, arr);
    return arr.length >= 60;
  }

  // ---------- AniList (metadata only) ----------
  async function anilist(query, variables) {
    const r = await fetch('https://graphql.anilist.co', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    if (!r.ok) throw new Error(`AniList HTTP ${r.status}`);
    const data = await r.json();
    if (data.errors) throw new Error('AniList: ' + data.errors.map((e) => e.message).join('; '));
    return data.data;
  }
  const MEDIA_FIELDS = `id title{romaji english native} description(asHtml:false) season seasonYear
    format status episodes duration genres averageScore studios(isMain:true){nodes{name}}
    coverImage{extraLarge large} bannerImage nextAiringEpisode{episode airingAt}`;
  async function anilistSearch(q) {
    const data = await anilist(
      `query($s:String){Page(perPage:8){media(search:$s,type:ANIME,sort:SEARCH_MATCH){${MEDIA_FIELDS}}}}`, { s: q });
    return data.Page.media;
  }
  async function anilistById(id) {
    const data = await anilist(`query($id:Int){Media(id:$id,type:ANIME){${MEDIA_FIELDS}}}`, { id });
    return data.Media;
  }
  const stripHtml = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 2000);
  function anilistToAnimeRow(m, titleAr) {
    return {
      title_ar: titleAr || null,
      title_en: m.title.english || m.title.romaji || null,
      title_jp: m.title.native || null,
      title_alt: m.title.romaji || null,
      synopsis: stripHtml(m.description) || null,
      year: m.seasonYear || null,
      season: m.season ? m.season.toLowerCase() : null,
      type: m.format || 'TV',
      genres: JSON.stringify(m.genres || []),
      studio: (m.studios && m.studios.nodes[0] && m.studios.nodes[0].name) || null,
      rating: m.averageScore ? m.averageScore / 10 : null,
      episode_count: m.episodes || null,
      status: m.status === 'RELEASING' ? 'ongoing' : m.status === 'NOT_YET_RELEASED' ? 'upcoming' : 'completed',
      poster_url: (m.coverImage && (m.coverImage.extraLarge || m.coverImage.large)) || null,
      banner_url: m.bannerImage || null,
      anilist_id: m.id,
    };
  }

  // ---------- web search (metadata/info only) ----------
  async function webSearch(q) {
    if (PIRACY_RE.test(q)) return { refused: true, message: REFUSAL_AR };
    const r = await fetch('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q), {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NIRAV-Anime-Admin/1.1)' },
    });
    if (!r.ok) throw new Error(`search HTTP ${r.status}`);
    const html = await r.text();
    const results = [];
    const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
    let m;
    while ((m = re.exec(html)) && results.length < 5) {
      let url = m[1].replace(/&amp;/g, '&');
      const uddg = /[?&]uddg=([^&]+)/.exec(url);
      if (uddg) url = decodeURIComponent(uddg[1]);
      results.push({ title: stripHtml(m[2]), url, snippet: stripHtml(m[3]).slice(0, 300) });
    }
    return { query: q, results, note: 'نتائج بحث معلوماتية — اذكر المصادر للمستخدم' };
  }

  // Real catalog numbers, attached to action results so the assistant
  // (and the deterministic verified line) report counts, not claims.
  function catalogCounts() {
    const c = (sql) => db.prepare(sql).get().c;
    return {
      anime: c('SELECT COUNT(*) c FROM anime WHERE deleted_at IS NULL'),
      episodes: c('SELECT COUNT(*) c FROM episodes'),
      publishedEpisodes: c(`SELECT COUNT(*) c FROM episodes e WHERE e.state='published'
        AND EXISTS (SELECT 1 FROM sources s WHERE s.episode_id=e.id AND s.enabled=1)`),
      pendingSource: c("SELECT COUNT(*) c FROM episodes WHERE state='pending_source'"),
      awaitingReview: c("SELECT COUNT(*) c FROM episodes WHERE state='review'"),
      scheduled: c("SELECT COUNT(*) c FROM episodes WHERE state='scheduled'"),
      sources: c('SELECT COUNT(*) c FROM sources WHERE enabled=1'),
    };
  }
  const countsAr = (k) =>
    `الأرقام المؤكدة: الأنمي ${k.anime}، الحلقات المنشورة ${k.publishedEpisodes}، بانتظار المصدر ${k.pendingSource}` +
    (k.awaitingReview ? `، بانتظار المراجعة ${k.awaitingReview}` : '') + '.';

  // ---------- direct episode URL (owner pastes link in chat) ----------
  const VIDEO_EXT_RE = /\.(mp4|mkv|webm|mov|m4v|m3u8)$/i;
  const WATCH_HOST_RE = /(youtube\.com|youtu\.be|dailymotion|vimeo|crunchyroll|netflix|shahid|spacetoon|gogoanime|animepahe|9anime|hianime|zoro\.|aniwatch|witanime|animelek|okanime)/i;
  function parseEpisodeUrl(rawUrl) {
    let u;
    try { u = new URL(rawUrl); } catch { throw new Error('الرابط غير صالح — الصق رابط ملف فيديو مباشر كامل'); }
    if (!/^https?:$/.test(u.protocol))
      throw new Error('الرابط لازم يبدأ بـ http أو https ويكون ملف فيديو مباشر');
    const host = u.hostname.toLowerCase();
    const privateHost = host === 'localhost' || host === '::1' ||
      /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^169\.254\./.test(host);
    if (privateHost && process.env.AI_ALLOW_PRIVATE_URLS !== '1')
      throw new Error('هذا رابط داخلي ما أقدر أوصل له من السيرفر — ارفع الملف من موقع الرفع أو أعطني رابطًا عامًا من مصدرك');
    if (WATCH_HOST_RE.test(host))
      throw new Error('هذا رابط صفحة مشاهدة، مو ملف فيديو مباشر، وما أضيف حلقات من صفحات أو مواقع مشاهدة. الصق رابط الملف المباشر من مصدرك المرخص أو المملوك (ينتهي بـ mp4 أو mkv أو webm أو m3u8) وأضيفه فورًا');
    const filename = decodeURIComponent(u.pathname.split('/').pop() || '');
    if (!VIDEO_EXT_RE.test(filename))
      throw new Error('هذا مو رابط ملف فيديو مباشر — لازم ينتهي بـ mp4 أو mkv أو webm أو m3u8. روابط صفحات المشاهدة ما تنفع، الصق رابط الملف نفسه من مصدرك المرخص أو المملوك');
    return { url: u.toString(), filename };
  }
  function parseNameEpisode(filename) {
    const base = filename.replace(/\.[a-z0-9]{2,4}$/i, '')
      .replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
    let m = /^(.*?)[ ._-]*s(\d{1,2})e(\d{1,4})\b/i.exec(base);
    if (m) return { title: m[1].replace(/[._]+/g, ' ').trim(), season: +m[2], episode: +m[3] };
    m = /^(.*?)[ ._-]+(?:الحلقة|episode|ep|e)?[ ._-]*(\d{1,4})(?:[ ._-]|$)/i.exec(base + ' ');
    if (m && m[1].trim()) return { title: m[1].replace(/[._]+/g, ' ').trim(), season: 1, episode: +m[2] };
    m = /^(?:الحلقة|episode|ep|e)?[ ._-]*(\d{1,4})$/i.exec(base.trim());
    if (m) return { title: '', season: 1, episode: +m[1] };
    return { title: base.replace(/[._]+/g, ' ').trim(), season: 1, episode: null };
  }
  async function validateVideoUrl(url) {
    let r;
    try {
      r = await fetch(url, { method: 'GET', redirect: 'follow',
        headers: { Range: 'bytes=0-1023' }, signal: AbortSignal.timeout(15000) });
    } catch {
      throw new Error('ما قدرت أوصل للرابط من السيرفر — تأكد إنه شغال وعام، أو ارفع الملف من موقع الرفع');
    }
    const type = (r.headers.get('content-type') || '').toLowerCase();
    const status = r.status;
    if (r.body) { try { await r.body.cancel(); } catch {} }
    if (status < 200 || status >= 400)
      throw new Error(`الرابط رد بخطأ ${status} — تأكد إنه شغال وعام، أو ارفع الملف من موقع الرفع`);
    if (/text\/html/.test(type))
      throw new Error('الرابط يفتح صفحة ويب، مو ملف فيديو — الصق رابط الملف المباشر من مصدرك المرخص أو المملوك');
    const okType = type.startsWith('video/') || type.includes('mpegurl') ||
      type.includes('octet-stream') || type === '';
    if (!okType)
      throw new Error('نوع الملف في الرابط مو فيديو — الصق رابط ملف mp4 أو mkv أو webm أو m3u8 مباشر');
    return { status, contentType: type || null, rangeSupported: status === 206 };
  }

  // ---------- tools ----------
  // perm: RBAC permission required. write: true -> proposed action + owner confirm.
  const TOOLS = {
    search_anilist: { perm: 'anime', write: false,
      desc: 'Search AniList anime metadata by title (Arabic/English/Japanese/romaji). Returns id, titles, year, episodes, rating.',
      params: { query: { type: 'string' } }, required: ['query'],
      run: async (a) => (await anilistSearch(a.query)).map((m) => ({
        anilist_id: m.id, title_en: m.title.english, title_romaji: m.title.romaji, title_jp: m.title.native,
        year: m.seasonYear, season: m.season, format: m.format, status: m.status,
        episodes: m.episodes, rating: m.averageScore ? m.averageScore / 10 : null, genres: m.genres })) },
    list_anime: { perm: 'anime', write: false,
      desc: 'List/search anime already in the owner catalog.',
      params: { search: { type: 'string' }, limit: { type: 'integer' } }, required: [],
      run: async (a) => db.prepare(`SELECT id,title_ar,title_en,year,status,featured,visible,anilist_id,
          (SELECT COUNT(*) FROM episodes e WHERE e.anime_id=anime.id) episode_rows
        FROM anime WHERE deleted_at IS NULL ${a.search ? 'AND (title_ar LIKE ? OR title_en LIKE ? OR title_jp LIKE ?)' : ''}
        ORDER BY rank ASC, id DESC LIMIT ?`)
        .all(...(a.search ? [`%${a.search}%`, `%${a.search}%`, `%${a.search}%`] : []), Math.min(a.limit || 20, 100)) },
    list_episodes: { perm: 'episodes', write: false,
      desc: 'List episodes of a catalog anime with state and source count.',
      params: { anime_id: { type: 'integer' } }, required: ['anime_id'],
      run: async (a) => db.prepare(`SELECT e.id,e.number,e.title,e.state,e.release_date,
          (SELECT COUNT(*) FROM sources s WHERE s.episode_id=e.id AND s.enabled=1) sources
        FROM episodes e WHERE e.anime_id=? ORDER BY e.number LIMIT 200`).all(a.anime_id) },
    missing_episodes: { perm: 'episodes', write: false,
      desc: 'Report episodes awaiting an owner source (pending_source / review / published without sources).',
      params: {}, required: [],
      run: async () => {
        const animeCount = db.prepare('SELECT COUNT(*) c FROM anime WHERE deleted_at IS NULL').get().c;
        const episodeCount = db.prepare('SELECT COUNT(*) c FROM episodes').get().c;
        return {
        catalog: { animeCount, episodeCount, empty: animeCount === 0 },
        note: animeCount === 0
          ? 'الكتالوج فارغ حاليًا: لا يوجد أي أنمي أو حلقات بعد، فلا حلقات ناقصة. اقترح على المالك إضافة أول أنمي (بحث AniList ثم بطاقة إضافة) أو رفع حلقاته لمجلده السحابي.'
          : undefined,
        pendingSource: db.prepare(`SELECT e.id,e.number,a.title_ar,a.title_en FROM episodes e JOIN anime a ON a.id=e.anime_id
          WHERE e.state='pending_source' ORDER BY e.id DESC LIMIT 50`).all(),
        awaitingReview: db.prepare(`SELECT e.id,e.number,a.title_ar,a.title_en FROM episodes e JOIN anime a ON a.id=e.anime_id
          WHERE e.state='review' ORDER BY e.id DESC LIMIT 50`).all(),
        publishedNoSource: db.prepare(`SELECT e.id,e.number,a.title_ar,a.title_en FROM episodes e JOIN anime a ON a.id=e.anime_id
          WHERE e.state='published' AND NOT EXISTS(SELECT 1 FROM sources s WHERE s.episode_id=e.id AND s.enabled=1)
          ORDER BY e.id DESC LIMIT 50`).all(),
        }; } },
    stats_summary: { perm: 'dashboard', write: false,
      desc: 'Real platform statistics summary (users, catalog, streams, downloads, failures).',
      params: {}, required: [],
      run: async () => { const d = dashboardData(); delete d.dailyActive; return d; } },
    schedule_check: { perm: 'episodes', write: false,
      desc: 'Upcoming/scheduled episodes and recent release dates from the catalog.',
      params: {}, required: [],
      run: async () => db.prepare(`SELECT e.number,e.state,e.release_date,e.scheduled_at,a.title_ar,a.title_en
        FROM episodes e JOIN anime a ON a.id=e.anime_id
        WHERE e.state IN ('scheduled','pending_source') OR e.release_date >= date('now','-7 days')
        ORDER BY COALESCE(e.scheduled_at,e.release_date) ASC LIMIT 50`).all() },
    automation_status: { perm: 'dashboard', write: false,
      desc: 'Automation status with VERIFIED counts: configured ingest sources (drive/s3/rss/webhook/inbox) + env keys present, last ingest run, files seen/imported totals, AniList sync, auto-publish, catalog counts, recent logs. Check this before claiming anything about cloud folders or sync.',
      params: {}, required: [],
      run: async () => {
        const ingest = automation.ingestStatus();
        return {
          anilistSyncEnabled: getSetting('anilist_sync_enabled', '1') === '1',
          anilistLastSyncAt: getSetting('anilist_last_sync_at', null),
          autoPublish: getSetting('auto_publish', '1') === '1',
          ingest,
          catalog: catalogCounts(),
          recentLogs: db.prepare('SELECT job,ok,detail,created_at FROM sync_log ORDER BY id DESC LIMIT 10').all(),
          unreadNotifications: db.prepare('SELECT COUNT(*) c FROM admin_notifications WHERE is_read=0').get().c,
          note: ingest.configured
            ? 'اذكر الأرقام كما هي: المصادر المفعّلة، آخر تشغيل، ما استُورد فعلًا.'
            : 'لا مصادر سحب مربوطة. قل حرفيًا: «ما عندك مجلدات سحابية مربوطة، الحلقات تنضاف بالرفع من موقع الرفع أو تطبيق الإدارة» ولا تدّعِ سحبًا أو مزامنة.',
        };
      } },
    web_search: { perm: 'dashboard', write: false,
      desc: 'Search the web for anime INFORMATION only (news, dates, facts). Never for episode files or watch/download links.',
      params: { query: { type: 'string' } }, required: ['query'],
      run: async (a) => webSearch(a.query) },
    test_source: { perm: 'sources', write: false,
      desc: 'Run a real availability test on one of the owner\'s configured sources.',
      params: { source_id: { type: 'integer' } }, required: ['source_id'],
      run: async (a, admin, ip) => {
        const s = db.prepare('SELECT * FROM sources WHERE id=?').get(a.source_id);
        if (!s) throw new Error('source not found');
        const started = Date.now(); let ok = false, status = 0;
        try {
          const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 10000);
          const r = await fetch(s.url, { method: 'GET', headers: { Range: 'bytes=0-1023' }, signal: ctrl.signal, redirect: 'follow' });
          clearTimeout(timer); status = r.status; ok = r.status >= 200 && r.status < 400;
          if (r.body) { try { await r.body.cancel(); } catch {} }
        } catch {}
        const ms = Date.now() - started;
        db.prepare('UPDATE sources SET last_test_at=?, last_test_ok=?, last_test_ms=?, fail_count=fail_count+? WHERE id=?')
          .run(now(), ok ? 1 : 0, ms, ok ? 0 : 1, a.source_id);
        audit(admin, 'ai.tool.test_source', String(a.source_id), ok ? 'ok' : 'failed', ip);
        return { source_id: a.source_id, server_name: s.server_name, ok, status, ms };
      } },

    // ---- write tools: proposed actions, owner confirms ----
    create_anime_from_anilist: { safe: true, perm: 'anime', write: true,
      desc: 'Add an anime to the catalog with metadata auto-filled from AniList (titles, synopsis, genres, poster, episode count).',
      params: { anilist_id: { type: 'integer' }, title_ar: { type: 'string' } }, required: ['anilist_id'],
      prepare: async (a) => {
        const existing = db.prepare('SELECT id,title_en FROM anime WHERE anilist_id=? AND deleted_at IS NULL').get(a.anilist_id);
        if (existing) throw new Error(`هذا الأنمي موجود أصلًا في الكتالوج (رقم ${existing.id}: ${existing.title_en || ''})`);
        const m = await anilistById(a.anilist_id);
        if (!m) throw new Error('لم أجد هذا الرقم في AniList');
        const row = anilistToAnimeRow(m, a.title_ar);
        return { args: { ...a, _row: row },
          summary: `إضافة أنمي «${row.title_en || row.title_alt}» (${row.year || '؟'}، ${row.episode_count || '؟'} حلقة) ببيانات AniList الكاملة` };
      },
      execute: async (a) => {
        const row = a._row; const cols = Object.keys(row);
        const info = db.prepare(`INSERT INTO anime(${cols.join(',')},created_at,updated_at)
          VALUES(${cols.map(() => '?').join(',')},?,?)`).run(...cols.map((c) => row[c]), now(), now());
        return { anime_id: Number(info.lastInsertRowid), title_en: row.title_en };
      } },
    create_anime: { safe: true, perm: 'anime', write: true,
      // Manual rows have no AniList link/poster and their metadata comes
      // from the model, so they start HIDDEN: the owner reviews/links
      // them in the admin before anything posterless or unverified can
      // appear in the viewer. Prefer create_anime_from_anilist.
      desc: 'Create a catalog anime manually from given fields (starts hidden until owner review; prefer create_anime_from_anilist for real metadata/poster).',
      params: { title_ar: { type: 'string' }, title_en: { type: 'string' }, synopsis: { type: 'string' },
        year: { type: 'integer' }, genres: { type: 'array', items: { type: 'string' } },
        episode_count: { type: 'integer' }, status: { type: 'string' } }, required: [],
      prepare: async (a) => {
        if (!a.title_ar && !a.title_en) throw new Error('يلزم عنوان عربي أو إنجليزي على الأقل');
        return { args: a, summary: `إنشاء أنمي «${a.title_ar || a.title_en}» يدويًا (مخفي حتى تراجعه وتربطه بـ AniList)` };
      },
      execute: async (a) => {
        const info = db.prepare(`INSERT INTO anime(title_ar,title_en,synopsis,year,genres,episode_count,status,visible,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?)`).run(a.title_ar || null, a.title_en || null, a.synopsis || null, a.year || null,
          JSON.stringify(a.genres || []), a.episode_count || null, a.status || 'ongoing', 0, now(), now());
        return { anime_id: Number(info.lastInsertRowid), visible: 0 };
      } },
    update_anime: { safe: (a) => a.visible === undefined || a.visible !== 0, perm: 'anime', write: true,
      desc: 'Update catalog anime fields (titles, synopsis, status, featured, visible, rank…).',
      params: { id: { type: 'integer' }, title_ar: { type: 'string' }, title_en: { type: 'string' },
        synopsis: { type: 'string' }, status: { type: 'string' }, featured: { type: 'integer' },
        visible: { type: 'integer' }, rank: { type: 'integer' } }, required: ['id'],
      prepare: async (a) => {
        const row = db.prepare('SELECT title_ar,title_en FROM anime WHERE id=? AND deleted_at IS NULL').get(a.id);
        if (!row) throw new Error('الأنمي غير موجود');
        const fields = Object.keys(a).filter((k) => k !== 'id');
        if (!fields.length) throw new Error('لا حقول للتحديث');
        return { args: a, summary: `تحديث «${row.title_ar || row.title_en}»: ${fields.join('، ')}` };
      },
      execute: async (a) => {
        const allowed = ['title_ar', 'title_en', 'synopsis', 'status', 'featured', 'visible', 'rank'];
        const cols = allowed.filter((f) => a[f] !== undefined);
        db.prepare(`UPDATE anime SET ${cols.map((c) => `${c}=?`).join(',')},updated_at=? WHERE id=?`)
          .run(...cols.map((c) => a[c]), now(), a.id);
        return { anime_id: a.id, updated: cols };
      } },
    create_episodes_bulk: { safe: true, perm: 'episodes', write: true,
      desc: 'Create a range of episode rows for an anime (skips existing numbers).',
      params: { anime_id: { type: 'integer' }, from: { type: 'integer' }, to: { type: 'integer' },
        state: { type: 'string' } }, required: ['anime_id', 'from', 'to'],
      prepare: async (a) => {
        const row = db.prepare('SELECT title_ar,title_en FROM anime WHERE id=? AND deleted_at IS NULL').get(a.anime_id);
        if (!row) throw new Error('الأنمي غير موجود');
        if (a.to < a.from || a.to - a.from > 500) throw new Error('نطاق غير صالح (حد أقصى 500)');
        return { args: a, summary: `إنشاء حلقات ${a.from}–${a.to} لأنمي «${row.title_ar || row.title_en}»` };
      },
      execute: async (a) => {
        let created = 0;
        for (let n = a.from; n <= a.to; n++) {
          if (!db.prepare('SELECT id FROM episodes WHERE anime_id=? AND number=?').get(a.anime_id, n)) {
            db.prepare('INSERT INTO episodes(anime_id,number,state,created_at,updated_at) VALUES(?,?,?,?,?)')
              .run(a.anime_id, n, a.state || 'pending_source', now(), now());
            created++;
          }
        }
        return { created };
      } },
    attach_source: { safe: true, perm: 'sources', write: true,
      desc: 'Attach one of the OWNER\'s authorized sources (his server/storage URL) to an episode.',
      params: { episode_id: { type: 'integer' }, server_name: { type: 'string' }, url: { type: 'string' },
        quality: { type: 'string' }, kind: { type: 'string' } }, required: ['episode_id', 'server_name', 'url'],
      prepare: async (a) => {
        if (!/^https?:\/\//i.test(a.url || '')) throw new Error('الرابط غير صالح');
        const ep = db.prepare(`SELECT e.number,a.title_ar,a.title_en FROM episodes e JOIN anime a ON a.id=e.anime_id WHERE e.id=?`).get(a.episode_id);
        if (!ep) throw new Error('الحلقة غير موجودة');
        return { args: a, summary: `ربط مصدر «${a.server_name}» (${a.quality || '720p'}) بحلقة ${ep.number} من «${ep.title_ar || ep.title_en}»` };
      },
      execute: async (a) => {
        const kind = a.kind || (/\.m3u8(\?|$)/i.test(a.url) ? 'hls' : /\.mpd(\?|$)/i.test(a.url) ? 'dash' : 'direct');
        const info = db.prepare(`INSERT INTO sources(episode_id,server_name,url,kind,quality,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?)`).run(a.episode_id, a.server_name, a.url, kind, a.quality || '720p', now(), now());
        if (ctx.onSourceCreated) try { ctx.onSourceCreated({ episode_id: a.episode_id, url: a.url }); } catch {}
        db.prepare("UPDATE episodes SET state='published',updated_at=? WHERE id=? AND state IN ('pending_source','review')")
          .run(now(), a.episode_id);
        return { source_id: Number(info.lastInsertRowid) };
      } },
    add_episode_from_url: { safe: true, perm: 'sources', write: true,
      desc: 'Add+publish an episode from a DIRECT video file URL the owner pasted (his licensed/owned source; mp4/mkv/webm/m3u8). Validates reachability/content-type, creates/links anime+episode+source, publishes immediately. Never for watch-page or pirate-site links.',
      params: { url: { type: 'string' }, anime_id: { type: 'integer' },
        anime_title: { type: 'string' }, anilist_id: { type: 'integer' },
        episode_number: { type: 'integer' }, season: { type: 'integer' },
        quality: { type: 'string' } }, required: ['url'],
      prepare: async (a) => {
        const { url, filename } = parseEpisodeUrl(a.url);
        const parsed = parseNameEpisode(filename);
        const episode = a.episode_number || parsed.episode;
        if (!episode) throw new Error('ما عرفت رقم الحلقة من اسم الملف — اكتب لي اسم الأنمي ورقم الحلقة مع الرابط');
        const title = a.anime_title || parsed.title;
        if (!a.anime_id && !a.anilist_id && !title)
          throw new Error('ما عرفت الأنمي من اسم الملف — اكتب لي اسم الأنمي ورقم الحلقة مع الرابط');
        const probe = await validateVideoUrl(url);
        return { args: { ...a, url, filename, episode_number: episode,
            season: a.season || parsed.season || 1, anime_title: title || null, _probe: probe },
          summary: `إضافة ونشر الحلقة ${episode}${title ? ` من «${title}»` : ''} من رابط ملف مباشر` };
      },
      execute: async (a) => {
        let anime = null;
        if (a.anime_id)
          anime = db.prepare('SELECT * FROM anime WHERE id=? AND deleted_at IS NULL').get(a.anime_id);
        if (!anime && a.anilist_id)
          anime = db.prepare('SELECT * FROM anime WHERE anilist_id=? AND deleted_at IS NULL').get(a.anilist_id);
        if (!anime && a.anime_title) {
          const like = `%${a.anime_title}%`;
          anime = db.prepare(`SELECT * FROM anime WHERE deleted_at IS NULL AND
            (title_ar LIKE ? OR title_en LIKE ? OR title_alt LIKE ?) ORDER BY id LIMIT 1`)
            .get(like, like, like);
        }
        if (!anime) {
          // Real metadata/poster from AniList when possible (no fake rows).
          let media = null;
          try {
            media = a.anilist_id ? await anilistById(a.anilist_id)
              : (await anilistSearch(a.anime_title))[0] || null;
          } catch {}
          if (media) {
            const row = anilistToAnimeRow(media, null);
            const cols = Object.keys(row);
            const info = db.prepare(`INSERT INTO anime(${cols.join(',')},created_at,updated_at)
              VALUES(${cols.map(() => '?').join(',')},?,?)`)
              .run(...cols.map((c) => row[c]), now(), now());
            anime = db.prepare('SELECT * FROM anime WHERE id=?').get(info.lastInsertRowid);
          } else {
            const isArabic = /[\u0600-\u06FF]/.test(a.anime_title || '');
            const info = db.prepare(`INSERT INTO anime(title_ar,title_en,status,visible,created_at,updated_at)
              VALUES(?,?,?,?,?,?)`).run(isArabic ? a.anime_title : null,
              isArabic ? null : a.anime_title, 'ongoing', 1, now(), now());
            anime = db.prepare('SELECT * FROM anime WHERE id=?').get(info.lastInsertRowid);
          }
        }
        let ep = db.prepare('SELECT * FROM episodes WHERE anime_id=? AND number=?')
          .get(anime.id, a.episode_number);
        if (!ep) {
          const info = db.prepare(`INSERT INTO episodes(anime_id,number,title,state,created_at,updated_at)
            VALUES(?,?,?,?,?,?)`).run(anime.id, a.episode_number,
            a.season > 1 ? `الموسم ${a.season} - الحلقة ${a.episode_number}` : `الحلقة ${a.episode_number}`,
            'published', now(), now());
          ep = db.prepare('SELECT * FROM episodes WHERE id=?').get(info.lastInsertRowid);
        }
        let source = db.prepare('SELECT * FROM sources WHERE episode_id=? AND url=?').get(ep.id, a.url);
        if (!source) {
          const kind = /\.m3u8(\?|$)/i.test(a.url) ? 'hls' : 'direct';
          const info = db.prepare(`INSERT INTO sources(episode_id,server_name,url,kind,quality,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?)`).run(ep.id, 'NIRAV', a.url, kind, a.quality || '720p', now(), now());
          if (ctx.onSourceCreated) try { ctx.onSourceCreated({ episode_id: ep.id, url: a.url }); } catch {}
          source = db.prepare('SELECT * FROM sources WHERE id=?').get(info.lastInsertRowid);
        }
        db.prepare("UPDATE episodes SET state='published',updated_at=? WHERE id=?").run(now(), ep.id);
        return { anime_id: anime.id, anime_title: anime.title_ar || anime.title_en,
          episode_id: ep.id, episode_number: a.episode_number, source_id: source.id,
          published: true, probe: a._probe, catalog: catalogCounts() };
      } },
    set_featured: { safe: true, perm: 'homepage', write: true,
      desc: 'Feature/unfeature an anime on the homepage hero.',
      params: { anime_id: { type: 'integer' }, featured: { type: 'integer' } }, required: ['anime_id', 'featured'],
      prepare: async (a) => {
        const row = db.prepare('SELECT title_ar,title_en FROM anime WHERE id=? AND deleted_at IS NULL').get(a.anime_id);
        if (!row) throw new Error('الأنمي غير موجود');
        return { args: a, summary: `${a.featured ? 'تمييز' : 'إلغاء تمييز'} «${row.title_ar || row.title_en}» في الصفحة الرئيسية` };
      },
      execute: async (a) => {
        db.prepare('UPDATE anime SET featured=?,updated_at=? WHERE id=?').run(a.featured ? 1 : 0, now(), a.anime_id);
        return { anime_id: a.anime_id, featured: a.featured ? 1 : 0 };
      } },
    homepage_section_update: { safe: true, perm: 'homepage', write: true,
      desc: 'Update a homepage section (anime list order, visibility, sort order) by section key.',
      params: { key: { type: 'string' }, anime_ids: { type: 'array', items: { type: 'integer' } },
        visible: { type: 'integer' }, sort_order: { type: 'integer' } }, required: ['key'],
      prepare: async (a) => {
        const s = db.prepare('SELECT title_ar FROM homepage_sections WHERE key=?').get(a.key);
        if (!s) throw new Error('القسم غير موجود');
        return { args: a, summary: `ترتيب قسم «${s.title_ar || a.key}» في الصفحة الرئيسية` };
      },
      execute: async (a) => {
        const sets = []; const vals = [];
        if (a.anime_ids !== undefined) { sets.push('anime_ids=?'); vals.push(JSON.stringify(a.anime_ids)); }
        if (a.visible !== undefined) { sets.push('visible=?'); vals.push(a.visible ? 1 : 0); }
        if (a.sort_order !== undefined) { sets.push('sort_order=?'); vals.push(a.sort_order); }
        if (!sets.length) throw new Error('لا تغييرات');
        db.prepare(`UPDATE homepage_sections SET ${sets.join(',')} WHERE key=?`).run(...vals, a.key);
        return { key: a.key };
      } },
    draft_announcement: { safe: true, perm: 'announcements', write: true,
      desc: 'Draft an announcement (created unpublished; owner publishes from announcements screen).',
      params: { title: { type: 'string' }, body: { type: 'string' }, kind: { type: 'string' } },
      required: ['title'],
      prepare: async (a) => ({ args: a, summary: `مسودة إعلان: «${a.title}»` }),
      execute: async (a) => {
        const info = db.prepare(`INSERT INTO announcements(kind,title,body,published,created_at) VALUES(?,?,?,0,?)`)
          .run(a.kind || 'general', a.title, a.body || null, now());
        return { announcement_id: Number(info.lastInsertRowid), published: 0 };
      } },
    publish_uploaded_episodes: { safe: true, perm: 'episodes', write: true,
      desc: 'Publish every uploaded episode that has a source but is still pending/review, so it shows in the viewer app immediately. Optional anime_id to limit to one anime.',
      params: { anime_id: { type: 'integer' } }, required: [],
      prepare: async (a) => {
        const where = a.anime_id ? 'AND e.anime_id=?' : '';
        const args = a.anime_id ? [a.anime_id] : [];
        const c = db.prepare(`SELECT COUNT(*) c FROM episodes e
          WHERE e.state IN ('pending_source','review')
            AND EXISTS (SELECT 1 FROM sources s WHERE s.episode_id=e.id AND s.enabled=1) ${where}`)
          .get(...args).c;
        return { args: a, summary: c
          ? `نشر ${c} حلقة مرفوعة عالقة عشان تظهر في تطبيق المشاهدة فورًا`
          : 'لا حلقات مرفوعة عالقة — كل المرفوع منشور أصلًا' };
      },
      execute: async (a) => {
        const where = a.anime_id ? 'AND anime_id=?' : '';
        const args = a.anime_id ? [now(), a.anime_id] : [now()];
        const info = db.prepare(`UPDATE episodes SET state='published', updated_at=?
          WHERE state IN ('pending_source','review')
            AND EXISTS (SELECT 1 FROM sources s WHERE s.episode_id=episodes.id AND s.enabled=1) ${where}`)
          .run(...args);
        return { published: info.changes };
      } },
    refresh_anime_metadata: { safe: true, perm: 'anime', write: true,
      desc: 'Fix/refresh a catalog anime metadata (titles, poster, synopsis, genres, year) from AniList using its stored anilist_id.',
      params: { id: { type: 'integer' } }, required: ['id'],
      prepare: async (a) => {
        const row = db.prepare('SELECT title_ar,title_en,anilist_id FROM anime WHERE id=? AND deleted_at IS NULL').get(a.id);
        if (!row) throw new Error('الأنمي غير موجود');
        if (!row.anilist_id) throw new Error('هذا الأنمي ما له رقم AniList محفوظ عشان أجدد بياناته');
        const m = await anilistById(row.anilist_id);
        if (!m) throw new Error('لم أجد هذا الأنمي في AniList');
        return { args: { ...a, _row: anilistToAnimeRow(m, row.title_ar) },
          summary: `تجديد بيانات «${row.title_ar || row.title_en}» من AniList (ملصق ووصف وتصنيفات)` };
      },
      execute: async (a) => {
        const row = { ...a._row }; delete row.anilist_id;
        const cols = Object.keys(row);
        db.prepare(`UPDATE anime SET ${cols.map((c) => `${c}=?`).join(',')},updated_at=? WHERE id=?`)
          .run(...cols.map((c) => row[c]), now(), a.id);
        return { anime_id: a.id, refreshed: cols };
      } },
    run_automation_sync: { safe: true, perm: 'dashboard', write: true,
      desc: 'Run an automation job now: anilist (airing sync), ingest (owner cloud folders), scheduled (publish due).',
      params: { job: { type: 'string' } }, required: ['job'],
      prepare: async (a) => {
        if (!['anilist', 'ingest', 'scheduled'].includes(a.job)) throw new Error('وظيفة غير معروفة');
        if (a.job === 'ingest' && !automation.ingestStatus().configured)
          return { args: a, summary: 'فحص مصادر السحب: لا مجلدات سحابية مربوطة' };
        const names = { anilist: 'مزامنة مواعيد AniList', ingest: 'سحب مجلداتك السحابية', scheduled: 'نشر المجدول' };
        return { args: a, summary: `تشغيل الأتمتة الآن: ${names[a.job]}` };
      },
      execute: async (a) => {
        let result;
        if (a.job === 'anilist') result = await automation.runAniListSync();
        else if (a.job === 'ingest') result = await automation.runIngest(true);
        else result = automation.runScheduledPublish();
        return { job: a.job, ...result, catalog: catalogCounts() };
      } },
  };

  function toolSchemas() {
    return Object.entries(TOOLS).map(([name, t]) => ({
      type: 'function',
      function: { name, description: t.desc,
        parameters: { type: 'object', properties: t.params, required: t.required } },
    }));
  }

  async function executeTool(name, args, admin, ip, out) {
    const tool = TOOLS[name];
    if (!tool) return { error: `unknown tool ${name}` };
    if (!can(admin, tool.perm)) return { error: `صلاحيتك لا تسمح بأداة ${name}` };
    for (const r of tool.required) if (args[r] === undefined || args[r] === '') return { error: `missing ${r}` };
    try {
      if (!tool.write) {
        const result = await tool.run(args, admin, ip);
        audit(admin, `ai.tool.${name}`, null, 'ok', ip);
        return result;
      }
      const prep = await tool.prepare(args);
      const isSafe = typeof tool.safe === 'function' ? tool.safe(args) : tool.safe === true;
      if (isSafe) {
        // Safe arrange action: execute directly, no approval card/step.
        // It is reported under executedActions, NEVER in actions[] —
        // the installed admin app renders actions[] as «يحتاج موافقتك»
        // cards, which contradicted «تم التنفيذ» (live screenshot).
        const result = await tool.execute(prep.args);
        const info = db.prepare(`INSERT INTO ai_actions(admin_id,tool,args_json,summary,status,result_json,created_at,decided_at)
          VALUES(?,?,?,?,'executed',?,?,?)`)
          .run(admin.id, name, JSON.stringify(prep.args), prep.summary,
            JSON.stringify(result || {}), now(), now());
        out.executed.push({ id: Number(info.lastInsertRowid), tool: name,
          summary: prep.summary, status: 'executed', needsApproval: false, label: 'تم التنفيذ' });
        audit(admin, `ai.action.${name}`, String(info.lastInsertRowid), 'ok', ip);
        return { status: 'executed', summary: prep.summary, result,
          catalog: catalogCounts(),
          note: 'تم التنفيذ مباشرة بدون موافقة. أخبر المالك بالأرقام الحقيقية من النتيجة فقط، ولا تقل إن شيئًا جاهز أو منشور إلا إذا أثبتته الأرقام' };
      }
      const info = db.prepare(`INSERT INTO ai_actions(admin_id,tool,args_json,summary,status,created_at)
        VALUES(?,?,?,?,'pending',?)`).run(admin.id, name, JSON.stringify(prep.args), prep.summary, now());
      const action = { id: Number(info.lastInsertRowid), tool: name, summary: prep.summary,
        status: 'pending', needsApproval: true, label: 'إجراء مقترح — يحتاج موافقتك' };
      out.pending.push(action);
      audit(admin, `ai.propose.${name}`, String(action.id), 'ok', ip);
      return { status: 'awaiting_owner_confirmation', action_id: action.id, summary: prep.summary,
        note: 'هذا إجراء تدميري يحتاج موافقة المالك قبل تنفيذه' };
    } catch (e) {
      audit(admin, `ai.tool.${name}`, null, 'failed', ip);
      return { error: String(e.message || e).slice(0, 300) };
    }
  }

  // ---------- LLM providers ----------
  // Server-side diagnostics only (Render logs). Never log keys/prompts.
  function logAiError(where, e) {
    const detail = String((e && e.detail) || (e && e.message) || e || '')
      .replace(/key=[^&\s"']+/gi, 'key=***').slice(0, 400);
    console.error(`[ai] ${where} failed status=${(e && e.status) || '-'} ${detail}`);
  }
  async function callOpenAiCompatible(cfg, messages, opts = {}) {
    const payload = { model: cfg.model, messages: messages.map(({ _geminiParts, ...m }) => m), temperature: 0.4 };
    if (!opts.noTools) { payload.tools = toolSchemas(); payload.tool_choice = 'auto'; }
    let r;
    try {
      r = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(payload),
      });
    } catch (e) { e.network = true; throw e; }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(`AI provider HTTP ${r.status}`);
      e.status = r.status; e.detail = JSON.stringify(data).slice(0, 500);
      throw e;
    }
    const msg = data.choices && data.choices[0] && data.choices[0].message;
    if (!msg) throw new Error('AI provider returned no message');
    return { content: msg.content || '',
      toolCalls: (msg.tool_calls || []).map((tc) => ({ id: tc.id, name: tc.function.name,
        args: (() => { try { return JSON.parse(tc.function.arguments || '{}'); } catch { return {}; } })() })) };
  }

  function geminiSchema(params, required) {
    const props = {};
    for (const [k, v] of Object.entries(params)) {
      props[k] = { type: v.type.toUpperCase() };
      if (v.items) props[k].items = { type: v.items.type.toUpperCase() };
    }
    return { type: 'OBJECT', properties: props, required };
  }
  async function callGemini(cfg, messages, model = cfg.model, opts = {}) {
    const contents = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m.role === 'system') continue;
      if (m.role === 'user') contents.push({ role: 'user', parts: [{ text: m.content }] });
      else if (m.role === 'assistant') {
        // Gemini 3 REQUIRES the model's raw parts back verbatim — incl.
        // thoughtSignature on functionCall parts — or the follow-up
        // request is rejected 400 (live incident 2026-12-12: greeting
        // worked, every tool question failed). Never rebuild these.
        if (Array.isArray(m._geminiParts) && m._geminiParts.length) {
          contents.push({ role: 'model', parts: m._geminiParts });
          continue;
        }
        const parts = [];
        if (m.content) parts.push({ text: m.content });
        for (const tc of (m.tool_calls || [])) parts.push({ functionCall: { name: tc.function.name,
          args: (() => { try { return JSON.parse(tc.function.arguments || '{}'); } catch { return {}; } })() } });
        if (parts.length) contents.push({ role: 'model', parts });
      } else if (m.role === 'tool') {
        // All functionResponses for one model turn go in ONE user content;
        // response must be a Struct (plain object) — wrap arrays/primitives.
        const parts = [];
        while (i < messages.length && messages[i].role === 'tool') {
          const tm = messages[i++];
          let parsed; try { parsed = JSON.parse(tm.content); } catch { parsed = { result: tm.content }; }
          const response = Array.isArray(parsed) ? { items: parsed }
            : (parsed && typeof parsed === 'object') ? parsed : { result: parsed };
          parts.push({ functionResponse: { name: tm.name, response } });
        }
        i--;
        contents.push({ role: 'user', parts });
      }
    }
    const payload = {
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents,
      generationConfig: { temperature: 0.4 },
    };
    if (!opts.noTools) payload.tools = [{ functionDeclarations: Object.entries(TOOLS).map(([name, t]) => ({
      name, description: t.desc, parameters: geminiSchema(t.params, t.required) })) }];
    let r;
    try {
      r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey },
          body: JSON.stringify(payload) });
    } catch (e) { e.network = true; throw e; }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(`Gemini HTTP ${r.status}`);
      e.status = r.status;
      e.detail = JSON.stringify(data).slice(0, 500);
      throw e;
    }
    const parts = (data.candidates && data.candidates[0] && data.candidates[0].content &&
      data.candidates[0].content.parts) || [];
    return {
      content: parts.filter((p) => p.text).map((p) => p.text).join(''),
      rawParts: parts, // echoed verbatim next turn (thoughtSignature!)
      toolCalls: parts.filter((p) => p.functionCall).map((p, i) => ({
        id: `gemini-${Date.now()}-${i}`, name: p.functionCall.name, args: p.functionCall.args || {} })),
    };
  }
  // Gemini retires models for new users without notice (live incident
  // 2026-12-12: gemini-2.5-flash 404). On model-unavailable, retry the
  // model Google suggests in its error, then a static fallback chain.
  const GEMINI_FALLBACKS = ['gemini-3.5-flash-lite', 'gemini-3.5-flash',
    'gemini-2.5-flash-lite', 'gemini-2.0-flash-lite', 'gemini-2.0-flash'];
  async function callGeminiWithFallback(cfg, messages, opts = {}) {
    const tried = new Set();
    let model = cfg.model;
    for (;;) {
      tried.add(model);
      try { return await callGemini(cfg, messages, model, opts); }
      catch (e) {
        const unavailable = e.status === 404 ||
          /no longer available|not found|not supported/i.test(e.detail || '');
        if (!unavailable) throw e;
        logAiError(`gemini model ${model} unavailable, falling back`, e);
        const suggested = /models\/([a-z0-9.\-]+)/i.exec(e.detail || '');
        const next = (suggested && !tried.has(suggested[1]) && suggested[1]) ||
          GEMINI_FALLBACKS.find((m) => !tried.has(m));
        if (!next) throw e;
        model = next;
      }
    }
  }
  const callLlm = (cfg, messages, opts) =>
    cfg.provider === 'gemini' ? callGeminiWithFallback(cfg, messages, opts) : callOpenAiCompatible(cfg, messages, opts);

  // Deterministic Arabic summary from executed read-tool results — used
  // when the provider fails AFTER tools ran, so the owner still gets the
  // real answer instead of a generic error.
  function summarizeToolResults(results) {
    const lines = [];
    for (const { name, result } of results) {
      if (!result || result.error) continue;
      if (name === 'missing_episodes') {
        if (result.catalog && result.catalog.empty) {
          lines.push('راجعت الحلقات الناقصة: الكتالوج فارغ حاليًا — لا يوجد أي أنمي أو حلقات بعد، فلا توجد حلقات ناقصة. أضف أول أنمي من قسم الأنمي (أو اطلب مني البحث في AniList وإضافته)، وارفع حلقاتك لمجلدك السحابي أو اربط مصدرك، وبعدها أتابع الناقص تلقائيًا.');
        } else {
          const p = (result.pendingSource || []).length, rv = (result.awaitingReview || []).length,
            ns = (result.publishedNoSource || []).length;
          const fmt = (arr) => arr.slice(0, 10).map((e) => `• ${e.title_ar || e.title_en || 'أنمي'} — الحلقة ${e.number}`).join('\n');
          lines.push(`راجعت الحلقات الناقصة:\n- بانتظار المصدر: ${p}${p ? '\n' + fmt(result.pendingSource) : ''}\n- بانتظار المراجعة: ${rv}${rv ? '\n' + fmt(result.awaitingReview) : ''}\n- منشورة بدون مصدر: ${ns}${ns ? '\n' + fmt(result.publishedNoSource) : ''}`);
          if (!p && !rv && !ns) lines.push('لا توجد حلقات ناقصة — كل شيء مكتمل ✅');
        }
      } else if (name === 'automation_status' && result.ingest) {
        lines.push(result.ingest.configured
          ? `مصادر السحب المفعّلة: ${result.ingest.enabledSources}، ملفات شوهدت: ${result.ingest.filesSeenTotal}، استُورد منها: ${result.ingest.importedTotal}. ${countsAr(result.catalog)}`
          : `ما عندك مجلدات سحابية مربوطة، الحلقات تنضاف بالرفع من موقع الرفع أو تطبيق الإدارة. ${countsAr(result.catalog)}`);
      } else if (name === 'run_automation_sync' && result.result) {
        const r = result.result;
        if (r.job === 'ingest' && !r.configured)
          lines.push(`ما عندك مجلدات سحابية مربوطة، الحلقات تنضاف بالرفع من موقع الرفع أو تطبيق الإدارة. ما انسحب ولا انضاف شيء. ${countsAr(r.catalog)}`);
        else if (r.job === 'ingest')
          lines.push(`فحصت ${r.checkedFiles} ملف من ${r.enabledSources} مصدر، استُورد ${r.imported} (نُشر ${r.published}). ${countsAr(r.catalog)}`);
        else if (r.job === 'anilist')
          lines.push(r.skipped ? 'مزامنة AniList موقوفة في الإعدادات، ما تغيّر شيء.'
            : `زامنت ${r.checked || 0} أنمي، أُنشئت ${r.created || 0} حلقة بانتظار المصدر. ${countsAr(r.catalog)}`);
        else if (r.job === 'scheduled')
          lines.push(`نُشرت ${r.published || 0} حلقة مجدولة. ${countsAr(r.catalog)}`);
      } else if (name === 'list_anime' && Array.isArray(result)) {
        lines.push(result.length
          ? 'الأنمي في كتالوجك:\n' + result.slice(0, 15).map((x) => `• ${x.title_ar || x.title_en} (${x.episode_rows} حلقة)`).join('\n')
          : 'الكتالوج فارغ حاليًا — لا يوجد أي أنمي بعد.');
      }
    }
    return lines.join('\n\n');
  }

  // Server-generated honesty line appended to the model's reply whenever
  // automation ran or a safe action executed — real numbers reach the
  // owner even if the model embellishes (live incident 2026-12-12:
  // «انتهت المزامنة وكل الأمور جاهزة» with zero sources/files).
  function verifiedLine(results, executed) {
    const parts = [];
    for (const { name, result } of results) {
      if (!result || result.error) continue;
      if (name === 'automation_status' || name === 'run_automation_sync') {
        const s = summarizeToolResults([{ name, result }]);
        if (s) parts.push(s);
      }
    }
    if (executed.length && !parts.length) parts.push(countsAr(catalogCounts()));
    return parts.join('\n');
  }
  // Dedupe repeated paragraphs/sentences (owner screenshot: same
  // paragraph 3x — model text + fallback summary + verified line).
  const normPara = (t) => String(t).replace(/\s+/g, ' ').replace(/[.!؟،:؛]+$/g, '').trim();
  const dedupeReply = (text) => {
    const paras = String(text || '').split(/\n{2,}/).map((x) => x.trim()).filter(Boolean);
    const kept = [];
    for (const para of paras) {
      const n = normPara(para);
      if (!n) continue;
      if (kept.some((k) => { const kn = normPara(k);
        return kn === n || kn.includes(n) || n.includes(kn); })) continue;
      kept.push(para);
    }
    // Also collapse a sentence repeated inside one paragraph.
    return kept.map((para) => {
      const seen = new Set(); const out = [];
      for (const sent of para.split(/(?<=[.!؟])\s+/)) {
        const n = normPara(sent);
        if (n && seen.has(n)) continue;
        seen.add(n); out.push(sent);
      }
      return out.join(' ');
    }).join('\n\n');
  };
  const withVerified = (reply, results, executed) => {
    const v = verifiedLine(results, executed);
    const base = dedupeReply(reply);
    if (!v) return base;
    // Don't re-append what the model already said (counts / no-folders).
    const alreadySaid = base.includes(v) ||
      (v.includes('الأرقام المؤكدة') && base.includes('الأرقام المؤكدة')) ||
      (v.includes('ما عندك مجلدات سحابية') && base.includes('ما عندك مجلدات سحابية'));
    if (alreadySaid) return base;
    return dedupeReply(base ? `${base}\n\n${v}` : v);
  };

  const SETUP = {
    configured: false,
    message: 'مساعد نيراف الذكي يحتاج مفتاح ذكاء اصطناعي مجاني في إعدادات السيرفر ليعمل.',
    steps: [
      'افتح aistudio.google.com/apikey بحسابك في Google وأنشئ مفتاح API مجاني (Gemini).',
      'في Render: خدمة nirav-anime-server ← Environment ← أضف GEMINI_API_KEY والصق المفتاح، ثم احفظ (يعيد النشر تلقائيًا).',
      'ارجع هنا وكلّم المساعد — بيشتغل فورًا. المفتاح يبقى في السيرفر فقط، لا يدخل التطبيق أبدًا.',
      'بديل مفتوح المصدر: AI_BASE_URL + AI_API_KEY + AI_MODEL لأي خدمة متوافقة مع OpenAI (مثل OpenRouter بنماذج مفتوحة مجانية، أو Ollama على جهازك).',
    ],
  };

  // Plain Arabic replies: strip markdown the model may emit anyway.
  const cleanReply = (t) => String(t || '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .trim();
  const cleanAndDedupe = (t) => dedupeReply(cleanReply(t));

  async function handleAdmin(req, res, p, q) {
    if (!p.startsWith('/api/admin/ai/')) return false;
    const ip = req.socket.remoteAddress;

    if (p === '/api/admin/ai/status' && req.method === 'GET') {
      const a = requirePerm(req, res, 'ai'); if (!a) return true;
      const cfg = providerConfig();
      if (!cfg) { send(res, 200, SETUP); return true; }
      send(res, 200, { configured: true, provider: cfg.provider, model: cfg.model,
        message: 'مساعد نيراف الذكي جاهز' });
      return true;
    }

    if (p === '/api/admin/ai/chat' && req.method === 'POST') {
      const a = requirePerm(req, res, 'ai'); if (!a) return true;
      const cfg = providerConfig();
      if (!cfg) { send(res, 503, { error: 'ai_not_configured', setup: SETUP }); return true; }
      if (rateLimited(a.id)) { err(res, 429, 'وصلت لحد الرسائل في الساعة — جرّب بعد قليل'); return true; }
      const body = await readJson(req);
      const history = (Array.isArray(body.messages) ? body.messages : [])
        .filter((m) => ['user', 'assistant'].includes(m.role) && typeof m.content === 'string')
        .slice(-20).map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
      if (!history.length || history[history.length - 1].role !== 'user') {
        err(res, 400, 'messages[] with last user message required'); return true;
      }
      const lastUser = history[history.length - 1].content;
      (chatRate.get(a.id) || chatRate.set(a.id, []).get(a.id)).push(Date.now());

      // deterministic piracy refusal — before any model call
      if (PIRACY_RE.test(lastUser)) {
        audit(a, 'ai.refusal', null, 'refused', ip);
        send(res, 200, { reply: REFUSAL_AR, actions: [], executedActions: [], refused: true });
        return true;
      }

      // Owner pasted a link: handle deterministically, don't rely on the
      // model choosing the tool. Direct file -> add+publish; watch page
      // -> plain Arabic rejection.
      const urlMatch = /https?:\/\/[^\s<>"']+/.exec(lastUser);
      if (urlMatch && /(أضف|اضف|ضيف|حلقة|episode|add|^\s*https?:)/i.test(lastUser)) {
        const act0 = { pending: [], executed: [] };
        const epMatch = /(?:الحلقة|episode|ep)\s*(\d{1,4})/i.exec(lastUser);
        const titleGuess = lastUser.replace(urlMatch[0], ' ')
          .replace(/(أضف|اضف|ضيف|الحلقة|episode|ep)\s*\d*/gi, ' ')
          .replace(/\s+/g, ' ').trim();
        const result = await executeTool('add_episode_from_url', {
          url: urlMatch[0].replace(/[).،]+$/, ''),
          episode_number: epMatch ? Number(epMatch[1]) : undefined,
          anime_title: titleGuess.length >= 2 ? titleGuess : undefined,
        }, a, ip, act0);
        audit(a, 'ai.chat.url_episode', null, result.error ? 'failed' : 'ok', ip);
        if (result.error) {
          send(res, 200, { reply: result.error, actions: [], executedActions: [] });
        } else {
          const r = result.result || {};
          send(res, 200, {
            reply: `تم ✓ أضفت ونشرت الحلقة ${r.episode_number} من «${r.anime_title}» وتظهر في التطبيق الآن.\n\n${countsAr(catalogCounts())}`,
            actions: act0.pending, executedActions: act0.executed });
        }
        return true;
      }

      const messages = [{ role: 'system', content: SYSTEM_PROMPT }, ...history];
      const act = { pending: [], executed: [] };
      const toolResults = [];
      try {
        for (let step = 0; step < 6; step++) {
          const out = await callLlm(cfg, messages);
          if (!out.toolCalls.length) {
            audit(a, 'ai.chat', `${cfg.provider}/${cfg.model}`, 'ok', ip);
            send(res, 200, { reply: withVerified(cleanAndDedupe(out.content) || 'تم.', toolResults, act.executed),
              actions: act.pending, executedActions: act.executed });
            return true;
          }
          messages.push({ role: 'assistant', content: out.content || '',
            _geminiParts: out.rawParts,
            tool_calls: out.toolCalls.map((tc) => ({ id: tc.id, type: 'function',
              function: { name: tc.name, arguments: JSON.stringify(tc.args) } })) });
          for (const tc of out.toolCalls) {
            const result = await executeTool(tc.name, tc.args || {}, a, ip, act);
            toolResults.push({ name: tc.name, result });
            messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.name,
              content: JSON.stringify(result).slice(0, 6000) });
          }
        }
        audit(a, 'ai.chat', `${cfg.provider}/${cfg.model}`, 'step-limit', ip);
        send(res, 200, { reply: summarizeToolResults(toolResults) ||
          'نفّذت عدة خطوات، وكلّمني لو تبغى أكمّل.',
          actions: act.pending, executedActions: act.executed });
      } catch (e) {
        logAiError(`ai.chat ${cfg.provider}/${cfg.model}`, e);
        // Provider failed AFTER read tools ran -> answer from real data.
        const local = summarizeToolResults(toolResults);
        if (local) {
          audit(a, 'ai.chat', `${cfg.provider}/${cfg.model}`, 'fallback-local', ip);
          send(res, 200, { reply: cleanAndDedupe(local), actions: act.pending, executedActions: act.executed });
          return true;
        }
        // Tool-calling request rejected (e.g. schema 400) -> retry once
        // WITHOUT tools so the owner still gets a useful reply.
        if (!toolResults.length && (e.status === 400 || e.status === 422)) {
          try {
            const out = await callLlm(cfg, messages, { noTools: true });
            if (out.content) {
              audit(a, 'ai.chat', `${cfg.provider}/${cfg.model}`, 'fallback-notools', ip);
              send(res, 200, { reply: cleanAndDedupe(out.content), actions: act.pending, executedActions: act.executed });
              return true;
            }
          } catch (e2) { logAiError('ai.chat no-tools retry', e2); }
        }
        audit(a, 'ai.chat', `${cfg.provider}/${cfg.model}`, 'failed', ip);
        const friendly = e.network
          ? 'تعذّر الاتصال بمزوّد الذكاء الاصطناعي (مشكلة شبكة في السيرفر) — حاول من جديد بعد قليل'
          : e.status === 429
            ? 'المساعد وصل لحد الاستخدام المجاني مؤقتًا — انتظر قليلًا وحاول من جديد'
            : e.status === 404
              ? 'نموذج الذكاء الاصطناعي غير متاح حاليًا — جرّبنا البدائل، حاول بعد قليل'
              : e.status === 400 || e.status === 422
                ? 'مزوّد الذكاء الاصطناعي رفض صيغة الطلب — سجّلنا الخطأ في السيرفر، جرّب صياغة أبسط أو حاول بعد قليل'
                : e.status === 401 || e.status === 403
                  ? 'مفتاح الذكاء الاصطناعي في السيرفر غير مقبول — يحتاج تجديد المفتاح في إعدادات السيرفر'
                  : 'تعذّر الوصول لمزوّد الذكاء الاصطناعي حاليًا — حاول من جديد بعد قليل';
        err(res, 502, friendly);
      }
      return true;
    }

    const m = /^\/api\/admin\/ai\/actions\/(\d+)\/(confirm|reject)$/.exec(p);
    if (m && req.method === 'POST') {
      const a = requirePerm(req, res, 'ai'); if (!a) return true;
      const action = db.prepare('SELECT * FROM ai_actions WHERE id=?').get(m[1]);
      if (!action) { err(res, 404, 'not found'); return true; }
      if (action.status !== 'pending') { err(res, 409, 'تم البت في هذا الإجراء من قبل'); return true; }
      if (m[2] === 'reject') {
        db.prepare("UPDATE ai_actions SET status='rejected',decided_at=? WHERE id=?").run(now(), m[1]);
        audit(a, `ai.reject.${action.tool}`, String(m[1]), 'ok', ip);
        send(res, 200, { ok: true, status: 'rejected', summary: action.summary });
        return true;
      }
      const tool = TOOLS[action.tool];
      if (!tool || !tool.write) { err(res, 400, 'unknown action'); return true; }
      if (!can(a, tool.perm)) { err(res, 403, 'صلاحيتك لا تسمح بتنفيذ هذا الإجراء'); return true; }
      try {
        const result = await tool.execute(JSON.parse(action.args_json));
        db.prepare("UPDATE ai_actions SET status='executed',result_json=?,decided_at=? WHERE id=?")
          .run(JSON.stringify(result), now(), m[1]);
        audit(a, `ai.action.${action.tool}`, String(m[1]), 'ok', ip);
        send(res, 200, { ok: true, status: 'executed', summary: action.summary, result });
      } catch (e) {
        db.prepare("UPDATE ai_actions SET status='failed',result_json=?,decided_at=? WHERE id=?")
          .run(JSON.stringify({ error: String(e.message || e) }), now(), m[1]);
        audit(a, `ai.action.${action.tool}`, String(m[1]), 'failed', ip);
        err(res, 500, 'فشل تنفيذ الإجراء: ' + String(e.message || e).slice(0, 200));
      }
      return true;
    }

    if (p === '/api/admin/ai/actions' && req.method === 'GET') {
      const a = requirePerm(req, res, 'ai'); if (!a) return true;
      const rows = db.prepare(`SELECT id,tool,summary,status,created_at,decided_at FROM ai_actions
        WHERE admin_id=? ORDER BY id DESC LIMIT 50`).all(a.id);
      send(res, 200, { items: rows });
      return true;
    }

    return false;
  }

  return { handleAdmin, providerConfig, TOOLS };
};

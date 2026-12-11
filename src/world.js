/**
 * 外援（webai）— 让桌宠在答不上来、或者用户丢了张图它看不懂的时候，
 * 开一个专属 Edge 窗口去问网页端 AI，再把答案拿回来。
 *
 * 契约：cortico.kind = "world"，api 6。写法照 cortico-world-shell / cortico-world-image。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Engine } from './engine.js';
import { SITES, SITE_IDS } from './sites.js';
import * as ds from './deepseek.js';
import { fileURLToPath } from 'node:url';

const ID = 'webai';
const DEFAULTS = {
  enabled: false,
  defaultSite: 'deepseek',
  headless: true,
  browserPort: 9411,
  askTimeoutSec: 150,
  maxHistory: 60,
  idleShutdownSec: 300,
  cacheMinutes: 10,
  autoFallback: true,
  preferForSearch: true,
};

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

const SITE_LIST = SITE_IDS.filter((id) => SITES[id].enabled !== false);

const zh = {
  label: '外援',
  lamp: '浏览器',
  badgeLive: '可用站点',
  badgeDefault: '默认站点',
  panelTitle: '外援',
  panelDesc: '选站点、登录、试问一句。登录状态存在专属 Edge 配置目录里，重启也还在。',
  promptDocTitle: '外援可用性',
  promptDocDesc: '什么时候该问网页端 AI。',
};

const en = {
  label: 'Backup AI',
  lamp: 'Browser',
  badgeLive: 'Signed-in sites',
  badgeDefault: 'Default site',
  panelTitle: 'Backup AI',
  panelDesc: 'Pick a site, sign in, try a question. Sessions live in a dedicated Edge profile.',
  promptDocTitle: 'Backup AI status',
  promptDocDesc: 'When to ask a web AI.',
};

export class WebAiWorld {
  constructor(ctx) {
    this.id = ID;
    this.ctx = ctx;
    this.cfg = ctx?.cfg ?? {};
    this.engine = null;
    this.queue = Promise.resolve();
    this.lastError = null;
    this.historyFile = ctx?.dataDir ? path.join(ctx.dataDir, 'history.json') : null;
    this.probeTimer = null;
    this.probedOnStart = false;
    this.usedOnce = false;
    this.history = this.#loadHistory();
  }

  /* ---------- 配置 ---------- */

  #raw(key) {
    // 运行期 cfg 给的是短键；持久化写的是 worlds.webai.* 全键，两种都认。
    const scoped = `worlds.${ID}.${key}`;
    const own = this.cfg?.[key];
    const v = own !== undefined && own !== null ? own : this.cfg?.[scoped];
    return v === undefined || v === null ? DEFAULTS[key] : v;
  }

  #str(key) {
    const v = this.#raw(key);
    const s = typeof v === 'string' ? v.trim() : '';
    return s || String(DEFAULTS[key] ?? '');
  }

  #bool(key) {
    const v = this.#raw(key);
    return typeof v === 'boolean' ? v : Boolean(DEFAULTS[key]);
  }

  #num(key, min, max) {
    const n = Number(this.#raw(key));
    if (!Number.isFinite(n)) return Number(DEFAULTS[key]) || min;
    return Math.min(Math.max(Math.round(n), min), max);
  }

  get enabled() {
    return this.#bool('enabled');
  }

  siteId(id) {
    const want = String(id || '').trim();
    if (want && SITE_LIST.includes(want)) return want;
    const fallback = this.#str('defaultSite');
    return SITE_LIST.includes(fallback) ? fallback : SITE_LIST[0];
  }

  /* ---------- 生命周期 ---------- */

  async start() {
    // 启动后自动探一次登录状态：否则重启之后面板一直显示「没开浏览器 / 没查过」。
    // 延迟一点，避免和 core 启动抢资源；不阻塞 start()，失败只记日志。
    if (this.enabled) this.#kickProbe('启动');
  }

  /** 延迟探一次站点状态；启动一次、第一次真正用过之后再一次。 */
  #kickProbe(reason, delayMs = 12000) {
    if (!this.enabled) return;
    if (reason === '启动') {
      if (this.probedOnStart) return;
      this.probedOnStart = true;
    }
    if (this.probeTimer) return;
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (!this.enabled) return;
      this.#sitesProbe()
        .then(() => this.#log('已自动刷新站点状态（' + reason + '）'))
        .catch((e) => this.#log('自动刷新失败：' + (e && e.message ? e.message : e)));
    }, delayMs);
    if (typeof this.probeTimer.unref === 'function') this.probeTimer.unref();
  }

  async stop() {
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
    if (this.engine) {
      await this.engine.shutdown().catch(() => {});
      this.engine = null;
    }
  }

  envPromptVars() {
    return {
      'webai.status': this.#statusLine(),
      'webai.sites': SITE_LIST.map((id) => SITES[id].name).join(' / '),
      'webai.searchHint': this.#searchHint(),
    };
  }

  /** 环境提示词开头那一行：能不能用、默认问谁、谁已经登录。 */
  #statusLine() {
    const cached = this.#sitesCached();
    const ready = cached.sites.filter((s) => s.loggedIn === true).map((s) => s.name);
    const at = cached.at ? new Date(cached.at).toLocaleString('zh-CN') : '';
    return [
      `状态：${this.enabled ? '可用' : '未启用'}，默认 ${SITES[this.siteId()].name}`,
      ready.length ? `已登录：${ready.join('、')}` : '已登录：暂无',
      at ? `上次检查 ${at}` : '还没检查过登录状态',
    ].join('；');
  }

  /** 「搜索优先」开关在提示词里的说法。 */
  #searchHint() {
    if (!this.#bool('preferForSearch')) {
      return '「搜索优先」是关着的：需要联网时自己权衡，别默认把每个问题都丢给外援。';
    }
    return '「搜索优先」已开启：凡是需要最新信息、时效性事实、联网检索的问题（今天发生了什么、某个数现在是多少、谁最近发布了什么），先调 webai_ask 并带 search=true，拿到答案再自己组织语言。';
  }

  #engine() {
    if (this.engine) return this.engine;
    const profileDir = path.join(this.ctx?.dataDir || process.cwd(), 'edge-profile');
    fs.mkdirSync(profileDir, { recursive: true });
    this.engine = new Engine({
      profileDir,
      port: this.#num('browserPort', 1024, 65535),
      headless: this.#bool('headless'),
      idleMs: this.#num('idleShutdownSec', 0, 3600) * 1000,
      log: (m) => this.#log(m),
    });
    return this.engine;
  }

  #log(msg) {
    try {
      this.ctx?.log?.info?.(`[webai] ${msg}`);
    } catch {}
    try {
      const file = path.join(this.ctx.dataDir, 'webai.log');
      const st = fs.statSync(file, { throwIfNoEntry: false });
      if (!st || st.size < 512 * 1024) fs.appendFileSync(file, `${new Date().toISOString()} ${msg}\n`);
    } catch {}
  }

  /* ---------- 历史 ---------- */

  #loadHistory() {
    if (!this.historyFile) return [];
    try {
      const raw = fs.readFileSync(this.historyFile, 'utf8');
      const list = JSON.parse(raw);
      return Array.isArray(list) ? list.slice(-200) : [];
    } catch {
      return [];
    }
  }

  #saveHistory() {
    if (!this.historyFile) return;
    try {
      fs.mkdirSync(path.dirname(this.historyFile), { recursive: true });
      const keep = this.#num('maxHistory', 5, 200);
      this.history = this.history.slice(-keep);
      fs.writeFileSync(this.historyFile, JSON.stringify(this.history, null, 2), 'utf8');
    } catch {}
  }

  /* ---------- 提问 ---------- */

  ask(site, question, images, extra) {
    const run = () => this.#askNow(site, question, images, extra);
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  async #askNow(siteId, question, images = [], extra = {}) {
    const id = this.siteId(siteId);
    const q = String(question || "").trim();
    if (!q) throw new Error("问题是空的");
    const started = Date.now();

    const cached = this.#cacheGet(id, q, images);
    if (cached) {
      this.#log(`缓存命中 ${id}：${q.slice(0, 30)}`);
      return { ...cached, cached: true, seconds: 0 };
    }

    const order = this.#askOrder(id);
    let lastErr = null;
    for (let i = 0; i < order.length; i += 1) {
      const attempt = order[i];
      const timeoutMs = i === 0 ? this.#num('askTimeoutSec', 20, 600) * 1000 : 60000;
      try {
        const result = await this.#askOne(attempt, q, images, extra, timeoutMs);
        this.#cachePut(id, q, images, result);
        this.lastError = null;
        this.history.push({
          at: new Date().toISOString(),
          site: attempt,
          siteName: SITES[attempt].name,
          question: q.slice(0, 500),
          answer: result.text.slice(0, 2000),
          seconds: result.seconds,
          reason: extra.reason ? String(extra.reason).slice(0, 300) : '',
          ok: true,
          fellBack: attempt !== id,
        });
        this.#saveHistory();
        if (!this.usedOnce) {
          this.usedOnce = true;
          // 真的用过之后再把登录状态刷新一次，让面板反映「刚才那一下是通的」。
          this.#kickProbe('首次使用', 5000);
        }
        return attempt === id ? result : { ...result, fellBackFrom: id };
      } catch (e) {
        lastErr = e;
        const more = i < order.length - 1;
        this.#log(`问 ${attempt} 失败（${e.message}）${more ? "，换下一个站点" : ""}`);
      }
    }

    const message = lastErr?.message || '没有站点答上来';
    this.lastError = { at: new Date().toISOString(), site: id, message, code: lastErr?.code || '' };
    this.history.push({
      at: new Date().toISOString(),
      site: id,
      siteName: SITES[id].name,
      question: q.slice(0, 500),
      answer: '',
      seconds: Math.round((Date.now() - started) / 100) / 10,
      reason: extra.reason ? String(extra.reason).slice(0, 300) : '',
      ok: false,
      error: message,
    });
    this.#saveHistory();
    throw lastErr instanceof Error ? lastErr : new Error(message);
  }

  /** 先问指定站点；开了自动回退就按 SITE_LIST 顺序把剩下的也排上。 */
  #askOrder(id) {
    if (!this.#bool('autoFallback')) return [id];
    return [id, ...SITE_LIST.filter((s) => s !== id)];
  }

  async #askOne(siteId, question, images, extra, timeoutMs) {
    const site = SITES[siteId];
    if (site.api) return this.#askApi(siteId, question, images, timeoutMs, extra);
    return this.#engine().ask(siteId, {
      question,
      images,
      timeoutMs,
      onEvent: extra.onEvent,
    });
  }

  /* ---------- 答案缓存 ---------- */

  #cacheFile() {
    return path.join(this.ctx?.dataDir || process.cwd(), 'answer-cache.json');
  }

  #cacheKey(siteId, question, images = []) {
    const h = crypto.createHash('sha1').update(String(question)).digest('hex').slice(0, 16);
    return `${siteId}|${images.length}|${h}`;
  }

  #cacheGet(siteId, question, images) {
    const minutes = this.#num('cacheMinutes', 0, 1440);
    if (!minutes) return null;
    try {
      const all = JSON.parse(fs.readFileSync(this.#cacheFile(), 'utf8')) || {};
      const hit = all[this.#cacheKey(siteId, question, images)];
      if (!hit || Date.now() - Number(hit.ts || 0) > minutes * 60000) return null;
      return { site: hit.site, name: hit.name, text: hit.text, think: hit.think || '' };
    } catch {
      return null;
    }
  }

  #cachePut(siteId, question, images, result) {
    const minutes = this.#num('cacheMinutes', 0, 1440);
    if (!minutes) return;
    try {
      const file = this.#cacheFile();
      let all = {};
      try { all = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch {}
      const key = this.#cacheKey(siteId, question, images);
      all[key] = { ts: Date.now(), site: siteId, name: result.name, text: result.text, think: result.think || "" };
      const keys = Object.keys(all);
      if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete all[k];
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(all, null, 2), 'utf8');
    } catch {}
  }

  #cacheClear() {
    try { fs.rmSync(this.#cacheFile(), { force: true }); } catch {}
  }

  /* ---------- DeepSeek 内部接口（比点页面稳） ---------- */  /* ---------- DeepSeek 内部接口（比点页面稳） ---------- */

  #stateFile() {
    return path.join(this.ctx?.dataDir || process.cwd(), 'deepseek-state.json');
  }

  #dsState() {
    try {
      const j = JSON.parse(fs.readFileSync(this.#stateFile(), 'utf8'));
      const chatSessionId = typeof j.chatSessionId === 'string' ? j.chatSessionId : null;
      const messageId = typeof j.messageId === 'number' ? j.messageId : null;
      const at = typeof j.at === 'number' ? j.at : 0;
      // 超过两小时就换新会话，别让上下文越拖越长（也避免旧会话被删后报错）。
      if (!chatSessionId || Date.now() - at > 2 * 3600 * 1000) return { chatSessionId: null, messageId: null };
      return { chatSessionId, messageId };
    } catch {
      return { chatSessionId: null, messageId: null };
    }
  }

  #dsSave(state) {
    try {
      fs.mkdirSync(path.dirname(this.#stateFile()), { recursive: true });
      fs.writeFileSync(this.#stateFile(), JSON.stringify({ ...state, at: Date.now() }, null, 2), 'utf8');
    } catch {}
  }

  #dsForget() {
    try {
      fs.rmSync(this.#stateFile(), { force: true });
    } catch {}
  }

  /* ---------- DeepSeek 凭证：登录一次，之后纯 HTTP ---------- */

  #authFile() {
    return path.join(this.ctx?.dataDir || process.cwd(), 'deepseek-auth.json');
  }

  #loadAuth() {
    try {
      const j = JSON.parse(fs.readFileSync(this.#authFile(), 'utf8'));
      if (!j || !j.token) return null;
      const at = Number(j.at) || 0;
      // 七天没用过就当过期：网页端会轮换 token，留着只会白等一次 401。
      if (!at || Date.now() - at > 7 * 86400000) return null;
      return j;
    } catch {
      return null;
    }
  }

  #saveAuth(auth) {
    try {
      fs.mkdirSync(path.dirname(this.#authFile()), { recursive: true });
      fs.writeFileSync(this.#authFile(), JSON.stringify({ ...auth, at: Date.now() }, null, 2), 'utf8');
    } catch (e) {
      this.#log(`凭证存不下来：${e.message}`);
    }
  }

  #authForget() {
    try { fs.rmSync(this.#authFile(), { force: true }); } catch {}
  }

  /** 起一次浏览器，把登录态从页面里读出来存下（只在没凭证或凭证失效时用）。 */
  async #authViaBrowser(siteId) {
    const engine = this.#engine();
    await engine.ensure({ headless: true });
    const tab = await engine.tabFor(siteId);
    const auth = await ds.readAuth(engine, tab);
    auth.wasmUrl = await ds.fetchWasmUrl(tab).catch(() => ds.DEFAULT_WASM);
    this.#saveAuth(auth);
    this.#log('从浏览器取了 DeepSeek 凭证，之后走 HTTP');
    return auth;
  }

  async #dsAsk(auth, question, images, timeoutMs, extra) {
    const refIds = [];
    for (const p of images.slice(0, 4)) {
      try {
        const buf = fs.readFileSync(p);
        const ext = path.extname(p).toLowerCase();
        const mime = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : "image/png";
        refIds.push(await ds.uploadImage(auth, { buffer: buf, mime, name: path.basename(p) }));
      } catch (e) {
        this.#log(`图片没传上去（${p}）：${e.message}`);
      }
    }
    const state = this.#dsState();
    const t0 = Date.now();
    const r = await ds.ask(auth, {
      prompt: question,
      chatSessionId: state.chatSessionId,
      parentMessageId: state.messageId,
      images: refIds,
      search: extra.search === undefined ? this.#bool('preferForSearch') : Boolean(extra.search),
      timeoutMs,
      onEvent: extra.onEvent,
    });
    this.#dsSave({ chatSessionId: r.chatSessionId, messageId: r.messageId ?? state.messageId ?? null });
    this.#log(`deepseek 直连 ok：${Date.now() - t0}ms，会话 ${r.chatSessionId}，图 ${refIds.length}`);
    return {
      site: "deepseek",
      name: "DeepSeek 网页版",
      text: r.text,
      think: r.think,
      seconds: Math.round((Date.now() - t0) / 100) / 10,
    };
  }

  async #askApi(siteId, question, images, timeoutMs, extra) {
    let auth = this.#loadAuth();
    let refreshed = !auth;
    if (!auth) auth = await this.#authViaBrowser(siteId);
    try {
      return await this.#dsAsk(auth, question, images, timeoutMs, extra);
    } catch (e) {
      const expired = /登录已失效|未登录|401|403/.test(e.message || '');
      if (!refreshed && expired) {
        this.#log('凭证过期，用浏览器重取一次');
        this.#authForget();
        auth = await this.#authViaBrowser(siteId);
        return await this.#dsAsk(auth, question, images, timeoutMs, extra);
      }
      throw e;
    }
  }

  /* ---------- 登录状态：只读缓存，刷新时才真查 ---------- */

  #sitesFile() {
    return path.join(this.ctx?.dataDir || process.cwd(), 'sites-status.json');
  }

  /** 上次检查的结果。没查过就返回一排「还没查」，不启动浏览器。 */
  #sitesCached() {
    try {
      const j = JSON.parse(fs.readFileSync(this.#sitesFile(), 'utf8'));
      if (j && Array.isArray(j.sites) && j.sites.length) return j;
    } catch {}
    return {
      at: null,
      sites: SITE_LIST.map((id) => ({
        id,
        name: SITES[id].name,
        loggedIn: null,
        why: '还没查过，点刷新查一次',
      })),
    };
  }

  /** 真去查一遍（会起浏览器），查完写缓存。只有「刷新」按钮和登录后才会走到这里。 */
  async #sitesProbe() {
    const engine = this.#engine();
    let alive = engine.browser ? await engine.browser.alive() : false;
    if (!alive) {
      await engine.ensure().catch((e) => this.#log(`起浏览器失败：${e.message}`));
      alive = engine.browser ? await engine.browser.alive() : false;
    }
    let rows;
    try {
      rows = await Promise.all(
        SITE_LIST.map(async (id) => {
          const site = SITES[id];
          if (!alive) return { id, name: site.name, loggedIn: null, why: '浏览器没开' };
          try {
            return await engine.status(id);
          } catch (e) {
            return { id, name: site.name, loggedIn: null, why: `查不了：${e && e.message ? e.message : e}` };
          }
        }),
      );
    } finally {
      await engine.closeProbe().catch(() => {});
    }
    const out = { at: new Date().toISOString(), sites: rows };
    try {
      fs.mkdirSync(path.dirname(this.#sitesFile()), { recursive: true });
      fs.writeFileSync(this.#sitesFile(), JSON.stringify(out, null, 2), 'utf8');
    } catch (e) {
      this.#log(`登录状态存不下来：${e.message}`);
    }
    return out;
  }

  async sites() {
    return this.#sitesCached();
  }

  /* ---------- 工具 ---------- */  /* ---------- 工具 ---------- */

  tools() {
    if (!this.enabled) return [];
    return [
      {
        name: 'webai_ask',
        description: [
          '把一个问题转给网页端 AI（DeepSeek / 千问 / 豆包 / Kimi 的网页版），等它回答完再把答案原样拿回来。',
          '只在你自己答不上来、或者用户给的图你读不准的时候用：先在心里过一遍「我真不会吗」，不要拿常识题去骚扰外援。',
          '调用时把 reason 写清楚：为什么问、你卡在哪。图片给本地绝对路径，会替你上传到那个站点的对话框。',
          '它是网页自动化，可能慢（十几秒到两分钟）也会因为没登录而失败；失败了就把「需要登录」照实告诉用户，别编答案。',
        ].join(' '),
        tags: ['read'],
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            question: { type: 'string', description: '要问的话。写完整、带上背景，网页端拿不到你们的聊天上下文。' },
            reason: { type: 'string', description: '为什么需要外援：你卡在哪、用户的图你看不懂什么。' },
            site: { type: 'string', enum: SITE_LIST, description: `用哪个站点，默认 ${this.#str('defaultSite')}。` },
            search: {
              type: 'boolean',
              description: '让站点走联网检索（DeepSeek 支持）。不填就跟「搜索优先用外援」开关一致。',
            },
            images: {
              type: 'array',
              items: { type: 'string' },
              description: '要一起发过去的图片，本地绝对路径，最多 4 张。',
            },
          },
          required: ['question'],
        },
        handler: async (args) => {
          const question = typeof args?.question === 'string' ? args.question.trim() : '';
          if (!question) return { text: '没有给问题。', failed: true };
          if (question.length > 4000) return { text: '问题太长了（超过 4000 字），拆小一点再问。', failed: true };
          const images = (Array.isArray(args?.images) ? args.images : [])
            .filter((p) => typeof p === 'string' && p.trim())
            .slice(0, 4)
            .map((p) => p.trim());
          try {
            const r = await this.ask(args?.site, question, images, {
              reason: args?.reason,
              search: typeof args?.search === 'boolean' ? args.search : undefined,
            });
            return `[外援·${r.name}] ${r.seconds} 秒\n${r.text}`;
          } catch (e) {
            const needLogin = e.code === 'NEEDS_LOGIN';
            const hint = needLogin
              ? `\n\n这个站点还没登录。告诉用户：在 Coopanion「外援」页面点「登录」，扫一下码就行，登录状态会一直留着。`
              : '';
            return { text: `外援没问成：${e.message}${hint}`, failed: true };
          }
        },
      },
      {
        name: 'webai_sites',
        description:
          '看外援现在能用哪些站点、哪些已经登录、默认问哪个。问外援之前或用户问「外援能用吗」时看一眼，别拿没登录的站点去撞。',
        tags: ['read'],
        parameters: { type: 'object', additionalProperties: false, properties: {} },
        handler: async () => {
          const list = await this.sites().catch((e) => [{ id: '-', name: '-', why: e.message }]);
          const lines = list.map((s) => {
            const state = s.loggedIn === true ? '已登录' : s.loggedIn === false ? '没登录' : '说不准';
            return `- ${s.name}（${s.id}）：${state}${s.why ? `，${s.why}` : ''}`;
          });
          return [`默认站点：${this.siteId() === this.#str('defaultSite') ? this.#str('defaultSite') : this.siteId()}`, ...lines].join('\n');
        },
      },
    ];
  }

  /* ---------- 界面 ---------- */

  webUi(language = 'zh') {
    const t = language === 'en' ? en : zh;
    const lastError = this.lastError;
    return {
      label: t.label,
      lamps: [
        {
          label: t.lamp,
          state: this.engine?.browser ? 'online' : 'offline',
          hint: this.engine?.browser ? '专属 Edge 已启动' : '还没启动，第一次用的时候自动开',
        },
      ],
      badges: [
        { label: t.badgeLive, value: String(SITE_LIST.length), tone: 'off' },
        { label: t.badgeDefault, value: SITES[this.siteId()].name, tone: 'on' },
      ],
      panels: [
        { id: 'console', title: t.panelTitle, description: t.panelDesc, getMethods: ['state', 'history'] },
      ],
      promptDocs: [
        {
          key: `worlds.${ID}.envPrompt`,
          title: t.promptDocTitle,
          description: t.promptDocDesc,
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [
            { name: 'webai.status', description: '可用性、默认站点、已登录站点' },
            { name: 'webai.sites', description: '可选站点列表' },
            { name: 'webai.searchHint', description: '「搜索优先」开关带来的行为提示' },
          ],
        },
      ],
      config: [this.#configGroup(language)],
      invoke: (panel, method, args) => this.invoke(panel, method, args),
    };
  }

  #configGroup(language) {
    const isEn = language === 'en';
    return {
      id: `world:${ID}`,
      owner: `world:${ID}`,
      schema: {
        type: 'object',
        title: isEn ? 'Backup AI' : '外援',
        properties: {
          [`worlds.${ID}.enabled`]: {
            type: 'boolean',
            title: isEn ? 'Enable' : '启用',
            description: isEn ? 'Give the pet the webai_ask tool.' : '把 webai_ask 工具交给桌宠。',
            'x-hot': true,
          },
          [`worlds.${ID}.preferForSearch`]: {
            type: 'boolean',
            title: isEn ? 'Prefer me for search' : '搜索优先用外援',
            description: isEn
              ? 'When she needs fresh info from the web, ask this world first (with site search on).'
              : '需要联网查最新信息时，优先问外援（用站点的联网检索），而不是先自己猜。',
            'x-hot': true,
          },
          [`worlds.${ID}.defaultSite`]: {
            type: 'string',
            title: isEn ? 'Default site' : '默认站点',
            description: isEn ? 'Used when the pet does not name one.' : '桌宠没指定站点时问哪个。',
            enum: SITE_LIST,
            'x-hot': true,
          },
          [`worlds.${ID}.headless`]: {
            type: 'boolean',
            title: isEn ? 'Silent window' : '后台窗口',
            description: isEn
              ? 'Ask with an invisible browser. Turning it off lets you watch what it does.'
              : '提问时不开窗口。关掉就能看见它到底在页面上点哪儿。',
            'x-hot': true,
          },
          [`worlds.${ID}.browserPort`]: {
            type: 'integer',
            title: isEn ? 'Debug port' : '调试端口',
            description: isEn ? 'Local CDP port for the dedicated Edge.' : '专属 Edge 的本地调试端口，冲突时换一个。',
            minimum: 1024,
            maximum: 65535,
            'x-hot': true,
          },
          [`worlds.${ID}.askTimeoutSec`]: {
            type: 'integer',
            title: isEn ? 'Timeout' : '等待上限',
            description: isEn ? 'Stop waiting for an answer after this many seconds.' : '等多久还没答完就不再等了。',
            minimum: 20,
            maximum: 600,
            'x-suffix': 's',
            'x-hot': true,
          },
          [`worlds.${ID}.idleShutdownSec`]: {
            type: 'integer',
            title: isEn ? 'Close browser after' : '闲置多久关浏览器',
            description: isEn
              ? 'Shut the dedicated Edge down after this many idle seconds. 0 keeps it running.'
              : '多久没人用就把专属 Edge 关掉，省内存。填 0 表示一直开着。',
            minimum: 0,
            maximum: 3600,
            'x-suffix': 's',
            'x-hot': true,
          },
          [`worlds.${ID}.cacheMinutes`]: {
            type: 'integer',
            title: isEn ? 'Answer cache' : '答案缓存',
            description: isEn
              ? 'Reuse an answer for the same question within this many minutes. 0 disables.'
              : '同一个问题这么多分钟内直接复用上次答案。填 0 表示不缓存。',
            minimum: 0,
            maximum: 1440,
            'x-suffix': 'min',
            'x-hot': true,
          },
          [`worlds.${ID}.autoFallback`]: {
            type: 'boolean',
            title: isEn ? 'Fall back to other sites' : '自动换站点',
            description: isEn
              ? 'If the chosen site fails, try the others before giving up.'
              : '选的站点答不上来（掉登录/超时）就依次问剩下的站点。',
            'x-hot': true,
          },
        },
      },
    };
  }

  async invoke(panel, method, args = []) {
    const list = Array.isArray(args) ? args : [args];
    if (panel !== 'console') throw new Error(`未知面板：${panel}`);
    switch (method) {
      case 'state':
        return this.#state();
      case 'sites': {
        // 打开面板只读上次结果，不探测。
        const cached = this.#sitesCached();
        return { sites: cached.sites, at: cached.at, defaultSite: this.siteId(), enabled: this.enabled };
      }
      case 'refresh': {
        const probed = await this.#sitesProbe();
        return { sites: probed.sites, at: probed.at, defaultSite: this.siteId(), enabled: this.enabled };
      }
      case 'login': {
        const id = this.siteId(list[0]);
        const r = await this.#engine().openLogin(id);
        return { ok: true, ...r, why: '窗口已经打开，登完直接关掉这个页面就行' };
      }
      case 'logout': {
        const id = this.siteId(list[0]);
        const r = await this.#engine().logout(id);
        if (id === 'deepseek') { this.#dsForget(); this.#authForget(); }
        this.#cacheClear();
        return { ok: true, ...r };
      }
      case 'setDefault': {
        const id = this.siteId(list[0]);
        await this.ctx?.persist?.({ [`worlds.${ID}.defaultSite`]: id });
        return { ok: true, defaultSite: id };
      }
      case 'setPrefer': {
        const on = Boolean(list[0]);
        await this.ctx?.persist?.({ [`worlds.${ID}.preferForSearch`]: on });
        return { ok: true, preferForSearch: on };
      }
      case 'ask': {
        const id = this.siteId(list[0]);
        const question = String(list[1] || '').trim();
        if (!question) throw new Error('问题是空的');
        const r = await this.ask(id, question, [], { reason: '面板里手动试问' });
        return r;
      }
      case 'history':
        return { items: this.history.slice(-40).reverse() };
      case 'clearHistory':
        this.history = [];
        this.#saveHistory();
        this.#cacheClear();
        return { ok: true };
      case 'closeBrowser': {
        await this.stop();
        return { ok: true };
      }
      case 'selftest': {
        const sites = await this.sites();
        return { ok: true, sites, lastError: this.lastError };
      }
      default:
        throw new Error(`未知面板方法：console.${method}`);
    }
  }

  #state() {
    return {
      enabled: this.enabled,
      defaultSite: this.siteId(),
      headless: this.#bool('headless'),
      browserOpen: Boolean(this.engine?.browser),
      timeoutSec: this.#num('askTimeoutSec', 20, 600),
      idleSec: this.#num('idleShutdownSec', 0, 3600),
      cacheMinutes: this.#num('cacheMinutes', 0, 1440),
      autoFallback: this.#bool('autoFallback'),
      preferForSearch: this.#bool('preferForSearch'),
      sitesCheckedAt: this.#sitesCached().at,
      sites: SITE_LIST.map((id) => ({ id, name: SITES[id].name })),
      lastError: this.lastError,
      historyCount: this.history.length,
    };
  }
}

export const WEBAI = {
  id: ID,
  label: zh.label,
  defaults: () => ({ ...DEFAULTS }),
  create: (ctx) => new WebAiWorld(ctx),
};

export default WEBAI;

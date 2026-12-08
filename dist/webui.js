/**
 * 外援的控制台面板（浏览器侧 bundle）。
 *
 * 宿主按 `/assets/extensions/<包>/<版本>/dist/webui.js` 取这个文件并 import 它的 default 导出，
 * 所以这里是纯浏览器 ES 模块：不 import 任何东西，只用 ctx.ui 与 ctx.invoke。
 */

const ZH = {
  title: '外援',
  desc: '站点、登录、试问。登录状态存在专属 Edge 配置目录里，重启也还在。',
  loggedIn: '已登录',
  loggedOut: '没登录',
  unknown: '说不准',
  defaultTag: '默认',
  login: '登录',
  logout: '退出',
  setDefault: '设为默认',
  refresh: '刷新',
  probing: '正在逐站看登录状态…',
  closeBrowser: '关掉浏览器',
  tryTitle: '试问一句',
  tryDesc: '用当前选中的站点问一句，看看能不能拿到答案。',
  ask: '提问',
  asking: '等答案…',
  history: '最近问过',
  emptyHistory: '还没问过。',
  needEnabled: '外援现在是关着的：到上面的配置里把「启用」打开，桌宠才会拿到 webai_ask。',
  opened: '窗口已打开，登完直接关掉那个页面就行。',
  loggedOutOk: '已清掉这个站点的登录数据。',
  ok: '好',
  searchOn: '搜索优先：开',
  searchOff: '搜索优先：关',
  searchOnMsg: '已开启：要联网的问题会先问外援。',
  searchOffMsg: '已关闭，不会再优先走外援。',
};

const EN = {
  title: 'Backup AI',
  desc: 'Sites, sign-in, try a question. Sessions live in a dedicated Edge profile.',
  loggedIn: 'signed in',
  loggedOut: 'not signed in',
  unknown: 'unknown',
  defaultTag: 'default',
  login: 'Sign in',
  logout: 'Sign out',
  setDefault: 'Make default',
  refresh: 'Refresh',
  probing: 'Checking sign-in per site…',
  closeBrowser: 'Close browser',
  tryTitle: 'Try a question',
  tryDesc: 'Ask the selected site something to see whether answers come back.',
  ask: 'Ask',
  asking: 'waiting…',
  history: 'Recent questions',
  emptyHistory: 'Nothing asked yet.',
  needEnabled: 'Backup AI is off. Turn on "Enable" in the config above to give the pet webai_ask.',
  opened: 'Window opened. Close that page when you are done signing in.',
  loggedOutOk: 'Login data for this site cleared.',
  ok: 'ok',
  searchOn: 'Search first: on',
  searchOff: 'Search first: off',
  searchOnMsg: 'On. Fresh-info questions go to this world first.',
  searchOffMsg: 'Off. It will not be preferred for search.',
};

const STYLE = `
.wai-row { display: flex; align-items: center; gap: 8px; padding: 6px 4px; border-bottom: 1px solid rgba(128,128,128,.18); }
.wai-row:last-child { border-bottom: none; }
.wai-name { font-weight: 600; min-width: 120px; }
.wai-why { opacity: .6; font-size: 12px; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wai-askrow { display: flex; gap: 8px; align-items: center; margin-top: 8px; }
.wai-askrow input { flex: 1; min-width: 0; }
.wai-answer { white-space: pre-wrap; word-break: break-word; margin-top: 8px; max-height: 320px; overflow: auto; font-size: 13px; }
.wai-hist { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
.wai-item { border: 1px solid rgba(128,128,128,.25); border-radius: 8px; padding: 6px 8px; font-size: 12px; }
.wai-item > summary { cursor: pointer; }
.wai-item .wai-q { font-weight: 600; }
.wai-item .wai-a { white-space: pre-wrap; margin-top: 6px; opacity: .85; }
.wai-bad { color: #d9534f; }
`;

export function consolePanel(ctx) {
  const tx = ctx.language === 'en' ? EN : ZH;
  const ui = ctx.ui;

  const style = document.createElement('style');
  style.textContent = STYLE;
  ctx.root.appendChild(style);

  const sheet = ui.sheet({ title: tx.title, desc: tx.desc });
  ctx.root.appendChild(sheet.el);
  const body = sheet.body;

  const stats = ui.statgrid();
  body.appendChild(stats);

  const bar = ui.rowbar();
  const refreshBtn = ui.button(tx.refresh, { size: 'sm' });
  const closeBtn = ui.button(tx.closeBrowser, { size: 'sm' });
  bar.append(refreshBtn, closeBtn);
  body.appendChild(bar);

  const prefBar = ui.rowbar();
  const prefBtn = ui.button(tx.searchOff, { size: 'sm' });
  prefBar.append(prefBtn);
  body.appendChild(prefBar);

  const notice = ui.msgline('');
  body.appendChild(notice);

  const list = ui.h('div', '');
  body.appendChild(list);

  // 试问
  body.appendChild(ui.section(tx.tryTitle, tx.tryDesc));
  const askRow = ui.h('div', 'wai-askrow');
  const siteSelect = ui.select({});
  const askInput = ui.input({ type: 'text', placeholder: '…' });
  const askBtn = ui.button(tx.ask, { variant: 'primary', size: 'sm' });
  askRow.append(siteSelect, askInput, askBtn);
  body.appendChild(askRow);
  const answerBox = ui.h('div', 'wai-answer');
  body.appendChild(answerBox);

  // 历史
  body.appendChild(ui.section(tx.history, ''));
  const histBox = ui.h('div', 'wai-hist');
  body.appendChild(histBox);

  let siteRows = [];
  let state = { sites: [], defaultSite: '', enabled: false };

  const say = (text, tone) => {
    notice.textContent = text || '';
    if (tone === 'bad') notice.classList.add('wai-bad');
    else notice.classList.remove('wai-bad');
  };

  const statusPill = (site) => {
    if (site.loggedIn === true) return ui.pill(tx.loggedIn, 'on');
    if (site.loggedIn === false) return ui.pill(tx.loggedOut, 'off');
    return ui.pill(tx.unknown, 'warn');
  };

  const renderSites = () => {
    list.replaceChildren();
    siteRows = [];
    for (const site of state.sites) {
      const row = ui.h('div', 'wai-row');
      row.appendChild(ui.h('div', 'wai-name', site.name));
      row.appendChild(statusPill(site));
      if (site.id === state.defaultSite) row.appendChild(ui.pill(tx.defaultTag, 'on'));
      row.appendChild(ui.h('div', 'wai-why', site.why || ''));
      const loginBtn = ui.button(tx.login, { size: 'sm' });
      const logoutBtn = ui.button(tx.logout, { size: 'sm', variant: 'danger' });
      const defBtn = ui.button(tx.setDefault, { size: 'sm' });
      loginBtn.addEventListener('click', () => void run(() => ctx.invoke('login', [site.id]), tx.opened));
      logoutBtn.addEventListener('click', () => void run(() => ctx.invoke('logout', [site.id]), tx.loggedOutOk));
      defBtn.addEventListener('click', () => void run(() => ctx.invoke('setDefault', [site.id]), 'ok', true));
      row.append(loginBtn, logoutBtn, defBtn);
      list.appendChild(row);
      siteRows.push({ site, loginBtn, logoutBtn });
    }
  };

  const renderStats = () => {
    const signed = state.sites.filter((s) => s.loggedIn === true).length;
    const unknown = state.sites.filter((s) => s.loggedIn === null || s.loggedIn === undefined).length;
    const def = state.sites.find((s) => s.id === state.defaultSite);
    stats.replaceChildren(
      ui.stat({ k: '站点', v: String(state.sites.length) }),
      ui.stat({ k: tx.loggedIn, v: String(signed) }),
      ui.stat({ k: tx.unknown, v: String(unknown) }),
      ui.stat({ k: tx.defaultTag, v: def ? def.name : state.defaultSite || '-' }),
    );
  };

  const renderPref = () => {
    prefBtn.textContent = state.preferForSearch ? tx.searchOn : tx.searchOff;
  };

  const renderSelect = () => {
    siteSelect.replaceChildren();
    for (const site of state.sites) {
      const opt = document.createElement('option');
      opt.value = site.id;
      opt.textContent = site.name;
      if (site.id === state.defaultSite) opt.selected = true;
      siteSelect.appendChild(opt);
    }
  };

  const renderHistory = async () => {
    try {
      const data = await ctx.invoke('history', []);
      const items = Array.isArray(data?.items) ? data.items : [];
      histBox.replaceChildren();
      if (!items.length) {
        histBox.appendChild(ui.h('div', 'wai-why', tx.emptyHistory));
        return;
      }
      for (const it of items) {
        const el = document.createElement('details');
        el.className = 'wai-item';
        const sum = document.createElement('summary');
        const when = String(it.at || '').slice(0, 16).replace('T', ' ');
        sum.textContent = `${when} · ${it.siteName || it.site} · ${it.ok ? `${it.seconds}s` : '失败'} · ${String(it.question || '').slice(0, 40)}`;
        el.appendChild(sum);
        if (it.answer) {
          const a = ui.h('div', 'wai-a', it.answer);
          el.appendChild(a);
        }
        if (it.error) {
          const e = ui.h('div', 'wai-a wai-bad', it.error);
          el.appendChild(e);
        }
        histBox.appendChild(el);
      }
    } catch (err) {
      histBox.replaceChildren(ui.h('div', 'wai-why', String(err && err.message ? err.message : err)));
    }
  };

  const loadState = async () => {
    refreshBtn.disabled = true;
    try {
      // 先画名字（快），再逐站探测登录状态（慢，各站要开页面）。
      const s = await ctx.invoke('state', []);
      state = {
        enabled: Boolean(s?.enabled),
        defaultSite: s?.defaultSite || '',
        preferForSearch: Boolean(s?.preferForSearch),
        sites: Array.isArray(s?.sites) ? s.sites.map((it) => ({ ...it, loggedIn: undefined })) : [],
      };
      renderPref();
      renderStats();
      renderSites();
      renderSelect();
      const sw = await ctx.invoke('sites', []);
      if (Array.isArray(sw?.sites) && sw.sites.length) state.sites = sw.sites;
      state.at = sw?.at || null;
      renderStats();
      renderSites();
      renderSelect();
      say(state.at ? `上次检查：${new Date(state.at).toLocaleString()}` : '');
      if (!state.enabled) say(tx.needEnabled, 'bad');
      else if (s?.lastError) say(`上次失败：${s.lastError.message}`, 'bad');
      else say('');
      await renderHistory();
    } catch (err) {
      say(String(err && err.message ? err.message : err), 'bad');
    } finally {
      refreshBtn.disabled = false;
    }
  };

  const run = async (fn, okText, reload) => {
    try {
      answerBox.classList.remove('wai-bad');
      const r = await fn();
      if (okText && okText !== 'ok') say(okText);
      if (r && r.text) {
        answerBox.textContent = r.text;
      }
      if (reload) await loadState();
      return r;
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      say(msg, 'bad');
      ui.toast(msg, 'bad');
      return null;
    }
  };

  const doRefresh = async () => {
    refreshBtn.disabled = true;
    say(tx.probing);
    try {
      const sw = await ctx.invoke('refresh', []);
      if (Array.isArray(sw?.sites) && sw.sites.length) state.sites = sw.sites;
      state.at = sw?.at || null;
      renderStats();
      renderSites();
      say(state.at ? `上次检查：${new Date(state.at).toLocaleString()}` : '');
    } catch (err) {
      say(String(err && err.message ? err.message : err), 'bad');
    } finally {
      refreshBtn.disabled = false;
    }
  };

  prefBtn.addEventListener('click', async () => {
    prefBtn.disabled = true;
    try {
      const on = !state.preferForSearch;
      await ctx.invoke('setPrefer', [on]);
      state.preferForSearch = on;
      renderPref();
      say(on ? tx.searchOnMsg : tx.searchOffMsg);
      ui.toast(on ? tx.searchOnMsg : tx.searchOffMsg);
    } catch (err) {
      say(String(err && err.message ? err.message : err), 'bad');
    } finally {
      prefBtn.disabled = false;
    }
  });

  refreshBtn.addEventListener('click', () => void doRefresh());
  closeBtn.addEventListener('click', () => void run(() => ctx.invoke('closeBrowser', []), 'ok', true));
  askBtn.addEventListener('click', async () => {
    const question = askInput.value.trim();
    if (!question) return;
    askBtn.disabled = true;
    const old = askBtn.textContent;
    askBtn.textContent = tx.asking;
    answerBox.classList.remove('wai-bad');
    answerBox.textContent = '';
    try {
      const r = await ctx.invoke('ask', [siteSelect.value, question]);
      answerBox.textContent = r && r.text ? r.text : '';
      say(`${r && r.name ? r.name : ''} ${r && r.seconds ? `${r.seconds}s` : ''}`.trim());
      await renderHistory();
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      answerBox.classList.add('wai-bad');
      answerBox.textContent = msg;
      say(msg, 'bad');
    } finally {
      askBtn.disabled = false;
      askBtn.textContent = old;
    }
  });

  void loadState();
}

const client = { panels: { console: { mount: consolePanel } } };
export default client;

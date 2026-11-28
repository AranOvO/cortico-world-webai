/**
 * 外援的运行时：一个 Edge 实例 + 每个站点一个标签页。
 * 登录要人看见窗口（headed），提问可以无头；两种模式不能共用同一个 user-data-dir，
 * 所以模式变了就关掉重开。
 */
import { Browser, sleep } from './browser.js';
import { LOGIN_CHECK_JS, SITES } from './sites.js';

const MAX_ANSWER = 8000;

const clip = (s, n = MAX_ANSWER) => (s.length <= n ? s : `${s.slice(0, n)}\n…(截断，原文 ${s.length} 字)`);

/** 候选答案块：宁可多抓，再按「发送前没有、发送后才有」筛。 */
const CANDIDATE_SEL = [
  '[class*="markdown"]',
  '[class*="message-content"]',
  '[class*="message"]',
  '[class*="answer"]',
  '[class*="assistant"]',
  '[data-message-author-role="assistant"]',
  'article',
].join(',');

const LOGIN_WALL = /扫码登录|发送验证码|手机号登录|密码登录|请先登录|登录后|Log in to continue|Sign in to continue/i;

export class Engine {
  constructor({ profileDir, port = 9411, headless = true, idleMs = 0, log }) {
    this.profileDir = profileDir;
    this.port = port;
    this.wantHeadless = headless;
    this.log = log || (() => {});
    this.browser = null;
    this.headed = null;
    this.tabs = new Map();
    this.idleMs = idleMs;
    this.idleTimer = null;
  }

  async currentMode() {
    if (!this.browser) return null;
    return (await this.browser.alive()) ? this.headed : null;
  }

  async ensure({ headless } = {}) {
    const want = headless ?? this.wantHeadless;
    const mode = await this.currentMode();
    // 浏览器开着就别动：有窗的时候可能正在让用户扫码登录，切模式会把窗口关掉。
    if (mode !== null) {
      this.touch();
      return this.browser;
    }
    const browser = new Browser({ profileDir: this.profileDir, port: this.port, headless: want });
    await browser.launch();
    this.browser = browser;
    this.headed = !want;
    this.log(`Edge 起来了(port ${this.port}, ${want ? '无头' : '有窗'})`);
    this.touch();
    return browser;
  }

  async shutdown() {
    this.clearIdle();
    this.tabs.clear();
    this.probe = null;
    if (this.browser) await this.browser.close();
    this.browser = null;
    this.headed = null;
    await sleep(600);
  }

  /** 记一次活动，重置闲置关闭计时。idleMs <= 0 表示不自动关。 */
  touch() {
    if (!this.idleMs || this.idleMs <= 0) return;
    this.clearIdle();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      try { this.log?.('闲置太久，关掉专属 Edge'); } catch {}
      this.shutdown().catch(() => {});
    }, this.idleMs);
    if (typeof this.idleTimer?.unref === "function") this.idleTimer.unref();
  }

  clearIdle() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  async tabFor(siteId) {
    const site = SITES[siteId];
    if (!site) throw new Error(`没有这个站点：${siteId}`);
    const cached = this.tabs.get(siteId);
    if (cached) {
      try {
        await cached.eval('1');
        return cached;
      } catch {
        this.tabs.delete(siteId);
      }
    }
    const origin = new URL(site.url).origin;
    const existing = await this.browser.findTab((t) => (t.url || '').startsWith(origin));
    const tab = existing ? await this.browser.attach(existing) : await this.browser.openTab(site.url);
    if (existing) await sleep(400);
    else await tab.goto(site.url);
    this.tabs.set(siteId, tab);
    return tab;
  }

  /** 状态检测用的那个标签：复用，查完由 closeProbe 关掉。 */
  async probeTab() {
    if (this.probe) {
      try {
        await this.probe.eval('1');
        return this.probe;
      } catch {
        this.probe = null;
      }
    }
    this.probe = await this.browser.openTab('about:blank');
    return this.probe;
  }

  async closeProbe() {
    const tab = this.probe;
    this.probe = null;
    if (tab) await tab.close().catch(() => {});
  }

  /** 登录态：true 已登录 / false 没登录 / null 判断不了。每次自己开一个临时标签，查完就关。 */
  async status(siteId, { fresh = false } = {}) {
    const site = SITES[siteId];
    if (!site) return { id: siteId, ok: false, loggedIn: null, why: '没有这个站点' };
    const alive = this.browser ? await this.browser.alive() : false;
    if (!alive) return { id: siteId, name: site.name, ok: false, loggedIn: null, why: '浏览器没开' };
    this.touch();
    let tab = null;
    try {
      tab = fresh ? await this.tabFor(siteId) : await this.browser.openTab('about:blank');
      // 打不通的站点（DNS 挂掉的那种）别把整张表拖死：12 秒还没开完就算打不开。
      const loaded = await Promise.race([
        tab.goto(site.url).then(() => true),
        sleep(12_000).then(() => false),
      ]).catch(() => false);
      if (!loaded) {
        await tab.send('Page.stopLoading', {}).catch(() => {});
        return { id: siteId, name: site.name, ok: false, loggedIn: null, why: '打不开这个站点（超时 12 秒）' };
      }
      await sleep(fresh ? 2200 : 1500);
      const words = JSON.stringify(site.loginText || ['登录']);
      const res = await tab.eval(LOGIN_CHECK_JS.replace('%WORDS%', words));
      if (/^chrome-error:|ERR_(NAME_NOT_RESOLVED|CONNECTION|TIMED_OUT|INTERNET)/.test(String(res.url || ''))) {
        return { id: siteId, name: site.name, ok: false, loggedIn: null, url: res.url, why: '打不开这个站点（网络不通）' };
      }
      const byUrl = site.loggedOutUrl ? site.loggedOutUrl.test(res.url) : false;
      if (byUrl) return { id: siteId, name: site.name, ok: true, loggedIn: false, url: res.url, why: '被带到登录页' };
      const hits = (res.hits || []).filter((t) => t.length <= 8);
      const loggedIn = hits.length === 0;
      return {
        id: siteId,
        name: site.name,
        ok: true,
        loggedIn,
        url: res.url,
        why: loggedIn ? '已登录' : `页面上有登录入口：${hits.slice(0, 2).join(' / ')}`,
      };
    } catch (e) {
      return { id: siteId, name: site.name, ok: false, loggedIn: null, why: `读不到页面：${e.message}` };
    } finally {
      if (tab && !fresh) await tab.close().catch(() => {});
    }
  }

  async openLogin(siteId) {
    const site = SITES[siteId];
    if (!site) throw new Error(`没有这个站点：${siteId}`);
    // 登录必须看得见：如果是无头在跑，关掉重开成有窗（Cookie 在 profile 里不会丢）。
    const mode = await this.currentMode();
    if (mode === false) await this.shutdown();
    await this.ensure({ headless: false });
    const tab = await this.tabFor(siteId);
    await tab.goto(site.loginUrl || site.url);
    await sleep(1200);
    try {
      await tab.send('Page.bringToFront');
    } catch {}
    return { id: siteId, name: site.name, url: site.loginUrl || site.url };
  }

  /** 清掉某个站点的 Cookie，等于退出登录。 */
  async logout(siteId) {
    const site = SITES[siteId];
    if (!site) throw new Error(`没有这个站点：${siteId}`);
    const origin = new URL(site.url).origin;
    const alive = this.browser ? await this.browser.alive() : false;
    if (!alive) return { ok: true, why: '浏览器没开，本来就没登录' };
    const tab = await this.tabFor(siteId);
    await tab.send('Network.enable').catch(() => {});
    await tab.send('Network.clearBrowserCookies', {}).catch(() => {});
    await tab
      .send('Storage.clearDataForOrigin', { origin, storageTypes: 'cookies,local_storage,session_storage,indexeddb,service_workers,cache_storage' })
      .catch(() => {});
    await tab.goto(site.url);
    await sleep(1500);
    return { ok: true, why: `已清掉 ${origin} 的登录数据` };
  }

  async newChat(siteId) {
    const site = SITES[siteId];
    const tab = await this.tabFor(siteId);
    await tab.goto(site.newChat || site.url);
    await sleep(1400);
    return tab;
  }

  /** 清空输入框（textarea 用选中后覆盖，富文本用全选删除）。 */
  async clearEditor(tab, selector) {
    return await tab.eval(`(() => {
      const sels = ${JSON.stringify(selector)};
      const el = [...document.querySelectorAll(sels)].filter((n) => { const r = n.getBoundingClientRect(); return r.width > 4 && r.height > 4; }).pop();
      if (!el) return false;
      el.focus();
      if (typeof el.value === 'string' && typeof el.setSelectionRange === 'function') {
        el.setSelectionRange(0, el.value.length);
        return true;
      }
      const sel = window.getSelection && window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      return true;
    })()`);
  }

  async focusInput(tab, selector) {
    return !!(await tab.eval(`(() => {
      const sels = ${JSON.stringify(selector)};
      const list = [...document.querySelectorAll(sels)];
      const vis = list.filter((el) => { const r = el.getBoundingClientRect(); return r.width > 4 && r.height > 4 && r.top < innerHeight; });
      const el = vis[vis.length - 1] || list[list.length - 1];
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.focus();
      if (el.isContentEditable) {
        const r = document.createRange();
        r.selectNodeContents(el);
        r.collapse(false);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
      }
      return true;
    })()`));
  }

  /** 输入框里现在有什么（用来判断到底发出去没有）。 */
  async editorText(tab, selector) {
    return tab.eval(`(() => {
      const sels = ${JSON.stringify(selector)};
      const el = [...document.querySelectorAll(sels)].filter((n) => n.getBoundingClientRect().height > 4).pop();
      if (!el) return '';
      return String(el.value ?? el.innerText ?? '').trim();
    })()`);
  }

  /** 找一个「发送」按钮并真的用鼠标点它。 */
  /** 候选发送键，按「离输入框右下角最近 + primary 优先」排序，返回 [{x,y,cls}]。 */
  async sendCandidates(tab, site) {
    return await tab.eval(`(() => {
      const sels = ${JSON.stringify(site.input)};
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 4 && r.height > 4; };
      const sized = (el) => { const r = el.getBoundingClientRect(); return r.width >= 10 && r.width <= 70 && r.height >= 10 && r.height <= 70; };
      const enabled = (el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
      const editor = [...document.querySelectorAll(sels)].filter(vis).pop();
      const er = editor ? editor.getBoundingClientRect() : null;
      if (!er) return [];
      const all = [...document.querySelectorAll('button, [role="button"]')].filter((el) => vis(el) && sized(el) && enabled(el));
      const near = all.filter((el) => {
        const r = el.getBoundingClientRect();
        return r.y > er.bottom - 16 && r.y < er.bottom + 90 && r.x > er.left + er.width * 0.45;
      });
      const rank = (el) => {
        const r = el.getBoundingClientRect();
        const primary = /primary|filled/i.test((el.className || '').toString()) ? -60 : 0;
        return Math.abs(er.right - (r.x + r.width / 2)) + primary;
      };
      return near.sort((a, b) => rank(a) - rank(b)).slice(0, 4).map((el) => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), cls: (el.className || '').toString().slice(0, 48) };
      });
    })()`);
  }

  /** 在页面里直接给第 n 个候选派发指针与点击事件（无头下真鼠标事件有时不理人）。 */
  async clickJs(tab, site, n = 0) {
    return await tab.eval(`(() => {
      const sels = ${JSON.stringify(site.input)};
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 4 && r.height > 4; };
      const sized = (el) => { const r = el.getBoundingClientRect(); return r.width >= 10 && r.width <= 70 && r.height >= 10 && r.height <= 70; };
      const enabled = (el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
      const editor = [...document.querySelectorAll(sels)].filter(vis).pop();
      const er = editor ? editor.getBoundingClientRect() : null;
      if (!er) return 0;
      const all = [...document.querySelectorAll('button, [role="button"]')].filter((el) => vis(el) && sized(el) && enabled(el));
      const near = all.filter((el) => {
        const r = el.getBoundingClientRect();
        return r.y > er.bottom - 16 && r.y < er.bottom + 90 && r.x > er.left + er.width * 0.45;
      });
      const rank = (el) => {
        const r = el.getBoundingClientRect();
        const primary = /primary|filled/i.test((el.className || '').toString()) ? -60 : 0;
        return Math.abs(er.right - (r.x + r.width / 2)) + primary;
      };
      const el = near.sort((a, b) => rank(a) - rank(b))[${n}];
      if (!el) return 0;
      const r = el.getBoundingClientRect();
      const opts = { bubbles: true, cancelable: true, clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2), button: 0 };
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      el.dispatchEvent(new MouseEvent('click', opts));
      return 1;
    })()`);
  }

  /** 依次试：鼠标点候选 → 页面内点候选（前两个）→ 回车；每次都看输入框是否清空。 */
  async sendMessage(tab, site) {
    const cleared = async () => !(await this.editorText(tab, site.input));
    const cands = await this.sendCandidates(tab, site).catch(() => []);
    for (const [i, cand] of cands.entries()) {
      try {
        await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cand.x, y: cand.y, button: 'none' });
        await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cand.x, y: cand.y, button: 'left', clickCount: 1 });
        await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cand.x, y: cand.y, button: 'left', clickCount: 1 });
        await sleep(900);
        if (await cleared()) {
          this.log?.('sent by mouse#' + i);
          return true;
        }
        await this.clickJs(tab, site, i);
        await sleep(900);
        if (await cleared()) {
          this.log?.('sent by js#' + i);
          return true;
        }
      } catch (err) {
        this.log?.('send#' + i + ' failed: ' + (err && err.message ? err.message : err));
      }
    }
    try {
      await this.focusInput(tab, site.input);
      await tab.pressEnter();
      await sleep(1000);
      if (await cleared()) {
        this.log?.('sent by enter');
        return true;
      }
    } catch (err) {
      this.log?.('enter failed: ' + (err && err.message ? err.message : err));
    }
    return false;
  }

  async clickSend(tab, site) {
    const pt = await tab.eval(`(() => {
      const own = ${JSON.stringify(site.sendButton || '')};
      const sels = ${JSON.stringify(site.input)};
      const vis = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 4 && r.height > 4 && r.bottom > 0 && r.top < innerHeight;
      };
      const editor = [...document.querySelectorAll(sels)].filter(vis).pop();
      const er = editor ? editor.getBoundingClientRect() : null;
      const labelOf = (el) => (el.getAttribute('aria-label') || '') + ' ' + (el.title || '') + ' ' + (el.innerText || '');
      const all = [...document.querySelectorAll('button, [role="button"]')].filter(vis);
      const enabled = (el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
      const sized = (el) => {
        const r = el.getBoundingClientRect();
        return r.width >= 10 && r.width <= 70 && r.height >= 10 && r.height <= 70;
      };

      // 1) 明写的选择器；2) 文字/aria 命中「发送」；3) 输入框右下角附近的图标按钮
      let cands = own ? [...document.querySelectorAll(own)].filter((el) => vis(el) && sized(el) && enabled(el)) : [];
      if (!cands.length) cands = all.filter((el) => sized(el) && enabled(el) && /发送|send|submit/i.test(labelOf(el)));
      if (!cands.length && er) {
        cands = all.filter((el) => {
          if (!sized(el) || !enabled(el)) return false;
          const r = el.getBoundingClientRect();
          return r.y > er.bottom - 12 && r.y < er.bottom + 90 && r.x > er.left + er.width * 0.45 && r.x < er.right + 40;
        });
      }
      if (!cands.length) return null;

      const score = (el) => {
        const r = el.getBoundingClientRect();
        const primary = /primary|filled/i.test((el.className || '').toString()) ? -40 : 0;
        if (!er) return r.top + primary;
        const dx = Math.abs(er.right - (r.x + r.width / 2));
        const dy = Math.abs(er.bottom - (r.y + r.height / 2));
        return dx * 2 + dy + primary;
      };
      cands.sort((a, b) => score(a) - score(b));
      const el = cands[0];
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2), (el.className || '').toString().slice(0, 40)];
    })()`);
    if (!pt) return false;
    this.log?.('clickSend at ' + pt[0] + ',' + pt[1] + ' ' + String(pt[2] || ''));
    await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt[0], y: pt[1], button: 'none' });
    await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt[0], y: pt[1], button: 'left', clickCount: 1 });
    await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt[0], y: pt[1], button: 'left', clickCount: 1 });
    return true;
  }

  /** 发送前给候选块拍个快照，之后只看「新出现的」。 */
  async snapshot(tab) {
    const data = await tab.eval(`(() => {
      const sel = ${JSON.stringify(CANDIDATE_SEL)};
      const nodes = [...document.querySelectorAll(sel)].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.height > 8 && r.width > 40;
      });
      const texts = nodes.map((el) => (el.innerText || '').trim()).filter(Boolean);
      return { texts, body: (document.body ? document.body.innerText || '' : '') };
    })()`);
    return { texts: new Set(data.texts), body: data.body || '' };
  }

  /** 发送后抓答案：先看新出现的候选块，再退到正文增量。 */
  async pickAnswer(tab, site, snap) {
    const data = await tab.eval(`(() => {
      const sel = ${JSON.stringify(CANDIDATE_SEL)};
      const own = ${JSON.stringify(site.answer || '')};
      const visible = (el) => { const r = el.getBoundingClientRect(); return r.height > 8 && r.width > 40; };
      const grab = (s) => s ? [...document.querySelectorAll(s)].filter(visible).map((el) => (el.innerText || '').trim()).filter(Boolean) : [];
      const seen = new Set(${JSON.stringify([...snap.texts])});
      const fresh = [];
      for (const t of [...grab(sel), ...grab(own)]) if (!seen.has(t) && t.length > 1) fresh.push(t);
      const body = document.body ? (document.body.innerText || '') : '';
      return { fresh, body };
    })()`);
    const fresh = (data.fresh || []).filter((t) => !LOGIN_WALL.test(t.slice(0, 200)) || t.length > 400);
    // 页面上的免责声明、按钮文字也会被候选选择器扫进来，先剔掉，别让它冒充答案。
    const noise = /^(由\s*AI\s*生成|内容由\s*AI|请仔细甄别|深度思考|智能搜索|联网搜索|停止生成|重新生成|复制|展开|收起)/;
    const real = fresh.filter((t) => t.length >= 12 && !noise.test(t.trim()) && !/请仔细甄别/.test(t.slice(-20)));
    if (real.length) {
      // 同一个答案会被好几层容器同时命中，取最长的那条即可。
      return real.sort((a, b) => b.length - a.length)[0];
    }
    const body = data.body || '';
    if (body.length > snap.body.length) {
      const tail = body.slice(snap.body.length).trim();
      if (tail.length >= 12 && !/^(由\s*AI\s*生成|内容由\s*AI|请仔细甄别)/.test(tail)) return tail;
    }
    return '';
  }

  /** 页面上是不是有「停止生成」这类按钮——用它判断还在不在流式输出。 */
  async streaming(tab) {
    return tab
      .eval(
        `Boolean([...document.querySelectorAll('button, [role="button"]')].some((el) => {
          const t = (el.innerText || el.getAttribute('aria-label') || '').trim();
          const r = el.getBoundingClientRect();
          return r.height > 4 && /停止生成|停止响应|Stop generating|Stop streaming/i.test(t);
        }))`,
      )
      .catch(() => false);
  }

  async pageHasLoginWall(tab) {
    const res = await tab
      .eval(`(() => {
        const body = (document.body ? document.body.innerText : '') || '';
        const dlg = [...document.querySelectorAll('[role="dialog"], [class*="modal"], [class*="dialog"]')]
          .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 120 && r.height > 120; })
          .map((el) => (el.innerText || '').slice(0, 400))
          .join(' ');
        return { url: location.href, tail: body.slice(-1200), dlg };
      })()`)
      .catch(() => ({}));
    if (/from_logout=1/.test(String(res.url || ''))) return true;
    if (LOGIN_WALL.test(String(res.dlg || ''))) return true;
    return LOGIN_WALL.test(String(res.tail || ''));
  }

  /**
   * 问一句，等答案。
   * 返回 { text, seconds, site }；需要登录时抛 code='NEEDS_LOGIN'。
   */
  async ask(siteId, { question, images = [], timeoutMs = 120_000, settleMs = 2800, freshChat = true, onEvent }) {
    const site = SITES[siteId];
    if (!site) throw new Error(`没有这个站点：${siteId}`);
    const emit = onEvent || (() => {});
    const q = String(question || '').trim();
    if (!q) throw new Error('问题是空的');

    await this.ensure();
    this.touch();
    const tab = freshChat ? await this.newChat(siteId) : await this.tabFor(siteId);
    await sleep(500);
    const lz = (m) => { try { this.log?.(m); } catch {} };
    lz(`ask start site=${siteId} tab=${await tab.eval('location.href').catch(() => '?')}`);

    const hasInput = await this.focusInput(tab, site.input);
    if (!hasInput) {
      if (await this.pageHasLoginWall(tab)) {
        const err = new Error(`${site.name} 需要先登录`);
        err.code = 'NEEDS_LOGIN';
        err.site = siteId;
        throw err;
      }
      throw new Error(`${site.name} 页面上找不到输入框（可能没登录或改版了）`);
    }

    if (images.length) {
      const uploaded = await tab.setFiles(images).catch(() => false);
      emit({ stage: 'upload', ok: uploaded, count: images.length });
      await sleep(2500);
    }

    const snap = await this.snapshot(tab);
    await this.clearEditor(tab, site.input);
    await tab.insertText(q);
    await sleep(350);

    const typed = await this.editorText(tab, site.input);
    if (!typed) {
      // 富文本编辑器有时要再点一下才吃输入
      await tab.eval(`(() => { const sels = ${JSON.stringify(site.input)}; const el = [...document.querySelectorAll(sels)].pop(); el && el.dispatchEvent(new InputEvent('input', { bubbles: true })); return 1; })()`);
      await sleep(200);
    }
    await this.focusInput(tab, site.input);
    const sent = await this.sendMessage(tab, site);
    emit({ stage: 'sent', ok: sent });
    lz(`ask sent=${sent} editor=${JSON.stringify(await this.editorText(tab, site.input).catch(() => '?'))} url=${await tab.eval('location.href').catch(() => '?')}`);

    const t0 = Date.now();
    let best = '';
    let lastChange = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      await sleep(800);
      const text = await this.pickAnswer(tab, site, snap);
      if (text && text !== best) {
        best = text;
        lastChange = Date.now();
      }
      const stillStreaming = await this.streaming(tab);
      emit({ stage: 'poll', elapsed: Date.now() - t0, len: best.length, streaming: stillStreaming });
      if ((Date.now() - t0) % 8000 < 900) lz(`ask poll ${Math.round((Date.now() - t0) / 1000)}s len=${best.length} url=${await tab.eval('location.href').catch(() => '?')}`);
      if (best && Date.now() - lastChange >= settleMs && !stillStreaming) break;
      if (!best && Date.now() - t0 > 3000 && (await this.pageHasLoginWall(tab))) {
        const err = new Error(`${site.name} 弹了登录框，需要先登录`);
        err.code = 'NEEDS_LOGIN';
        err.site = siteId;
        throw err;
      }
    }

    if (!best) {
      if (await this.pageHasLoginWall(tab)) {
        const err = new Error(`${site.name} 需要先登录`);
        err.code = 'NEEDS_LOGIN';
        err.site = siteId;
        throw err;
      }
      throw new Error(`${site.name} 没有回话（等了 ${Math.round((Date.now() - t0) / 1000)} 秒）`);
    }
    if (LOGIN_WALL.test(best.slice(0, 200)) && best.length < 300) {
      const err = new Error(`${site.name} 抓到的还是登录提示，需要先登录`);
      err.code = 'NEEDS_LOGIN';
      err.site = siteId;
      throw err;
    }
    return { site: siteId, name: site.name, text: clip(best), seconds: Math.round((Date.now() - t0) / 100) / 10 };
  }
}

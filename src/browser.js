/**
 * Edge + CDP 的最小驱动：起浏览器、开标签、执行 JS、发键盘、上传文件。
 * 不依赖第三方包，只用 node 内置 fetch 与全局 WebSocket（Node 21+）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

export function findEdge() {
  for (const p of EDGE_CANDIDATES) if (fs.existsSync(p)) return p;
  throw new Error('找不到 msedge.exe');
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function httpJson(url, init, timeoutMs = 3000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(url, { ...init, signal: ac.signal });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) : null, text };
  } finally {
    clearTimeout(timer);
  }
}

let WebSocketImpl = globalThis.WebSocket;
if (!WebSocketImpl) {
  try {
    ({ WebSocket: WebSocketImpl } = await import('ws'));
  } catch {
    throw new Error('这个 Node 既没有全局 WebSocket，也装不上 ws，没法连 CDP');
  }
}

/** 一个标签页的 CDP 连接。 */
export class Tab {
  constructor(ws, id) {
    this.ws = ws;
    this.id = id;
    this.seq = 0;
    this.pending = new Map();
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message || 'CDP error'}`));
        else resolve(msg.result);
      }
    };
    ws.onclose = () => {
      for (const { reject } of this.pending.values()) reject(new Error('标签页连接断了'));
      this.pending.clear();
    };
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, 30_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  async eval(expression, { timeout } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
      ...(timeout ? {} : {}),
    });
    if (r?.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`${d.text || '页面里报错'} ${d.exception?.description || ''}`.trim().slice(0, 300));
    }
    return r?.result?.value;
  }

  async waitFor(expression, timeoutMs = 20_000, everyMs = 400) {
    const t0 = Date.now();
    let lastErr = null;
    while (Date.now() - t0 < timeoutMs) {
      try {
        const v = await this.eval(expression);
        if (v) return v;
      } catch (e) {
        lastErr = e;
      }
      await sleep(everyMs);
    }
    if (lastErr) throw lastErr;
    return null;
  }

  async goto(url) {
    await this.send('Page.navigate', { url });
    await sleep(600);
    await this.waitFor('document.readyState === "complete"', 25_000);
  }

  /** 往当前焦点处插入文字（不改剪贴板）。 */
  async insertText(text) {
    await this.send('Input.insertText', { text });
  }

  async pressEnter({ shift = false } = {}) {
    const base = { windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, key: 'Enter', code: 'Enter', text: '\r' };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, modifiers: shift ? 8 : 0 });
    const cr = String.fromCharCode(13);
    await this.send('Input.dispatchKeyEvent', { type: 'char', text: cr, unmodifiedText: cr, key: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, key: 'Enter', code: 'Enter' });
  }

  /** 给页面上第一个（或指定） file input 塞文件。 */
  async setFiles(files, selector = 'input[type="file"]') {
    await this.send('DOM.enable');
    const { root } = await this.send('DOM.getDocument', { depth: 1 });
    let nodeId = null;
    try {
      const q = await this.send('DOM.querySelector', { nodeId: root.nodeId, selector });
      nodeId = q?.nodeId || null;
    } catch {
      nodeId = null;
    }
    if (!nodeId) return false;
    await this.send('DOM.setFileInputFiles', { nodeId, files });
    return true;
  }

  async close() {
    try {
      this.ws.close();
    } catch {}
  }
}

/** 一个 Edge 实例。 */
export class Browser {
  constructor({ profileDir, port, headless = true, exe }) {
    this.profileDir = profileDir;
    this.port = port;
    this.headless = headless;
    this.exe = exe || findEdge();
    this.child = null;
  }

  get base() {
    return `http://127.0.0.1:${this.port}`;
  }

  async alive() {
    try {
      const r = await httpJson(`${this.base}/json/version`, undefined, 1500);
      return r.status === 200;
    } catch {
      return false;
    }
  }

  async version() {
    const r = await httpJson(`${this.base}/json/version`, undefined, 3000);
    return r.json;
  }

  async launch() {
    if (await this.alive()) return this;
    fs.mkdirSync(this.profileDir, { recursive: true });
    const args = [
      `--remote-debugging-port=${this.port}`,
      `--user-data-dir=${this.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-features=msEdgeSidebarV2,msEdgeCollections',
      '--disable-background-networking',
      '--disable-component-update',
      '--window-size=1280,900',
      ...(this.headless ? ['--headless=new', '--disable-gpu'] : []),
      'about:blank',
    ];
    const child = spawn(this.exe, args, { detached: true, stdio: 'ignore', windowsHide: this.headless });
    child.unref();
    this.child = child;
    const t0 = Date.now();
    while (Date.now() - t0 < 25_000) {
      if (await this.alive()) {
        await sleep(800);
        return this;
      }
      await sleep(300);
    }
    throw new Error('Edge 25 秒内没把调试端口打开，可能被杀毒软件挡了');
  }

  async close() {
    try {
      const v = await this.version();
      const url = v?.webSocketDebuggerUrl;
      if (url) {
        const ws = new WebSocketImpl(url);
        await new Promise((res) => {
          ws.onopen = res;
          ws.onerror = res;
          setTimeout(res, 2000);
        });
        try {
          ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
        } catch {}
        await sleep(600);
        try {
          ws.close();
        } catch {}
      }
    } catch {}
  }

  async tabs() {
    const r = await httpJson(`${this.base}/json/list`, undefined, 3000);
    return (r.json || []).filter((t) => t.type === 'page');
  }

  async openTab(url) {
    const r = await httpJson(`${this.base}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' }, 8000);
    const t = r.json;
    if (!t?.webSocketDebuggerUrl) throw new Error('开不了新标签页');
    const ws = new WebSocketImpl(t.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error('连不上标签页'));
    });
    const tab = new Tab(ws, t.id);
    await tab.send('Page.enable').catch(() => {});
    await tab.send('Runtime.enable').catch(() => {});
    return tab;
  }

  async findTab(predicate) {
    const list = await this.tabs();
    return list.find(predicate) || null;
  }

  async attach(tabInfo) {
    const ws = new WebSocketImpl(tabInfo.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error('连不上标签页'));
    });
    const tab = new Tab(ws, tabInfo.id);
    await tab.send('Page.enable').catch(() => {});
    await tab.send('Runtime.enable').catch(() => {});
    return tab;
  }
}

export { path };

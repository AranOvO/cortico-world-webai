/**
 * DeepSeek 网页版的「内部接口」通道。
 *
 * 网页端 UI 在无头浏览器里时灵时不灵（点发送靠合成事件、答案要靠 DOM 猜），
 * 但站点自己用的那套 HTTP 接口很稳：登录态在浏览器 profile 里，
 * 拿 token + cookie + 一次 SHA3 工作量证明就能直接对话，还能带图。
 *
 * 凭证、协议、PoW 实现参照市场里的 cortico-provider-deepseek-web@0.6.1。
 */

const BASE = 'https://chat.deepseek.com';
const COMPLETION_PATH = '/api/v0/chat/completion';
const CHALLENGE_PATH = '/api/v0/chat/create_pow_challenge';
const SESSION_PATH = '/api/v0/chat_session/create';
const DELETE_SESSION_PATH = '/api/v0/chat_session/delete';
const UPLOAD_PATH = '/api/v0/file/upload_file';
const DEFAULT_WASM = 'https://fe-static.deepseek.com/chat/static/sha3_wasm_bg.7b9ca65ddd.wasm';
const CLIENT_VERSION = '2.7.0';

let modulePromise = null;
let wasmUrl = '';

/** 从浏览器标签页里读出登录态。 */
export async function readAuth(engine, tab) {
  const raw = await tab.eval(`(() => {
    const ls = localStorage;
    const read = (k) => { try { return ls.getItem(k) || ''; } catch { return ''; } };
    let token = '';
    const t = read('userToken');
    try { token = (JSON.parse(t).value || '').trim(); } catch { token = ''; }
    let dev = read('deepseek-device-id:chat');
    try { const d = JSON.parse(dev); dev = d.value || d.id || dev; } catch {}
    return { token, cookie: document.cookie || '', deviceId: dev, hifLeim: read('hif_leim_cached'), hifDliq: read('hif_dliq_cached') };
  })()`);
  if (!raw || !raw.token) throw new Error('DeepSeek 未登录（页面上找不到 userToken）');
  // wasm 地址随网页版本变，先试页面脚本里出现的那份，再退到内置默认值。
  wasmUrl = wasmUrl || DEFAULT_WASM;
  return { ...raw, wasmUrl };
}

export async function fetchWasmUrl(tab) {
  try {
    const urls = await tab.eval(`[...new Set([...document.querySelectorAll('script[src]')].map(s => s.src))].filter(u => /static|assets/.test(u))`);
    for (const u of urls || []) {
      try {
        const r = await fetch(u);
        const text = await r.text();
        const m = text.match(/sha3_wasm_bg\.[a-z0-9]+\.wasm/);
        if (m) return `https://fe-static.deepseek.com/chat/static/${m[0]}`;
      } catch {}
    }
  } catch {}
  return DEFAULT_WASM;
}

function headers(auth, extra = {}) {
  return {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36 Edg/148.0.0.0',
    'x-client-platform': 'web',
    'x-client-version': CLIENT_VERSION,
    'x-client-bundle-id': 'com.deepseek.chat',
    'x-client-locale': 'zh_CN',
    'x-client-timezone-offset': String(-new Date().getTimezoneOffset() * 60),
    'x-app-version': CLIENT_VERSION,
    ...(auth.deviceId ? { 'x-device-id': auth.deviceId } : {}),
    Authorization: `Bearer ${auth.token}`,
    'x-hif-dliq': auth.hifDliq || '',
    'x-hif-leim': auth.hifLeim || '',
    Origin: BASE,
    Referer: `${BASE}/`,
    Cookie: auth.cookie,
    ...extra,
  };
}

async function loadModule(url) {
  if (modulePromise) return modulePromise;
  modulePromise = (async () => {
    const res = await fetch(url || DEFAULT_WASM, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`下载 PoW wasm 失败：HTTP ${res.status}`);
    return WebAssembly.compile(await res.arrayBuffer());
  })();
  modulePromise.catch(() => { modulePromise = null; });
  return modulePromise;
}

async function solvePow(challenge) {
  const mod = await loadModule(challenge.wasmUrl || wasmUrl || DEFAULT_WASM);
  const { exports: ex } = await WebAssembly.instantiate(mod, { wbg: {} });
  const alloc = ex.__wbindgen_export_0;
  const stack = ex.__wbindgen_add_to_stack_pointer;
  const enc = new TextEncoder();
  const prefix = `${challenge.salt}_${challenge.expire_at}_`;
  const cb = enc.encode(challenge.challenge);
  const pb = enc.encode(prefix);
  const cp = alloc(cb.length, 1) >>> 0;
  const pp = alloc(pb.length, 1) >>> 0;
  new Uint8Array(ex.memory.buffer, cp, cb.length).set(cb);
  new Uint8Array(ex.memory.buffer, pp, pb.length).set(pb);
  const sp = stack(-16);
  try {
    ex.wasm_solve(sp, cp, cb.length, pp, pb.length, challenge.difficulty);
    const view = new DataView(ex.memory.buffer);
    const code = view.getInt32(sp, true);
    const answer = view.getFloat64(sp + 8, true);
    if (!code || !Number.isFinite(answer) || answer < 0) throw new Error('PoW 无解，挑战可能过期');
    return Math.floor(answer);
  } finally {
    stack(16);
  }
}

async function powHeader(auth, path) {
  const res = await fetch(BASE + CHALLENGE_PATH, {
    method: 'POST',
    headers: headers(auth, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ target_path: path }),
  });
  const text = await res.text();
  let ch = null;
  try { ch = JSON.parse(text)?.data?.biz_data?.challenge; } catch {}
  if (!ch) {
    if (/login|401|未登录/i.test(text) || res.status === 401) throw new Error('DeepSeek 登录已失效，请在面板里重新登录');
    throw new Error(`DeepSeek 没给 PoW 挑战：HTTP ${res.status} ${text.slice(0, 120)}`);
  }
  const answer = await solvePow({ ...ch, wasmUrl: auth.wasmUrl });
  return Buffer.from(JSON.stringify({
    algorithm: ch.algorithm, challenge: ch.challenge, salt: ch.salt, answer,
    signature: ch.signature, target_path: path,
  })).toString('base64');
}

export async function createSession(auth) {
  const res = await fetch(BASE + SESSION_PATH, {
    method: 'POST',
    headers: headers(auth, { 'Content-Type': 'application/json' }),
    body: '{}',
  });
  const text = await res.text();
  let biz = null;
  try { biz = JSON.parse(text)?.data?.biz_data; } catch {}
  const id = biz?.chat_session?.id ?? biz?.id;
  if (!id) throw new Error(`DeepSeek 建会话失败：HTTP ${res.status} ${text.slice(0, 150)}`);
  return id;
}

export async function deleteSession(auth, id) {
  try {
    await fetch(BASE + DELETE_SESSION_PATH, {
      method: 'POST',
      headers: headers(auth, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ chat_session_id: id }),
    });
  } catch {}
}

/** 上传一张图，返回 file id。 */
export async function uploadImage(auth, { buffer, mime = 'image/png', name = 'image.png' }) {
  const pow = await powHeader(auth, UPLOAD_PATH);
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime }), name);
  const res = await fetch(BASE + UPLOAD_PATH, {
    method: 'POST',
    headers: { ...headers(auth), 'X-DS-PoW-Response': pow },
    body: form,
  });
  const text = await res.text();
  let biz = null;
  try { biz = JSON.parse(text)?.data?.biz_data; } catch {}
  const id = biz?.id ?? biz?.file_id ?? biz?.file?.id;
  if (!id) throw new Error(`图片上传失败：HTTP ${res.status} ${text.slice(0, 120)}`);
  return String(id);
}

const FRAGMENT_KIND = (type) => {
  const t = String(type || '').toUpperCase();
  if (t === 'THINK' || t === 'REASONING') return 'think';
  if (t === 'RESPONSE' || t === 'SEARCH') return 'text';
  return 'other';
};

/**
 * 问一句。
 * 返回 { text, think }；流式补丁的组装规则抄自 provider 的 assembly.ts。
 */
export async function ask(auth, { prompt, chatSessionId, parentMessageId = null, images = [], thinking = false, search = false, timeoutMs = 150000, onEvent }) {
  const sid = chatSessionId || (await createSession(auth));
  const pow = await powHeader(auth, COMPLETION_PATH);
  const body = {
    chat_session_id: sid,
    parent_message_id: parentMessageId,
    model_type: null,
    prompt,
    ref_file_ids: images,
    thinking_enabled: Boolean(thinking),
    search_enabled: Boolean(search),
    action: null,
    preempt: false,
  };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('超时')), timeoutMs);
  let res;
  try {
    res = await fetch(BASE + COMPLETION_PATH, {
      method: 'POST',
      headers: { ...headers(auth, { 'Content-Type': 'application/json' }), 'X-DS-PoW-Response': pow },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    if (res.status === 401 || res.status === 403) throw new Error('DeepSeek 登录已失效，请重新登录');
    if (res.status === 429) throw new Error('DeepSeek 限流了，等几分钟再问');
    throw new Error(`DeepSeek 拒绝了请求：HTTP ${res.status} ${t.slice(0, 120)}`);
  }

  const fragments = [];
  const dec = new TextDecoder();
  let buf = '';
  let status = 'WIP';
  let messageId = null;
  let lastText = '';
  let lastThink = '';

  const snapshot = () => fragments.map((f) => f.content).join('');
  const textOf = () => fragments.filter((f) => FRAGMENT_KIND(f.type) === 'text').map((f) => f.content).join('');
  const thinkOf = () => fragments.filter((f) => FRAGMENT_KIND(f.type) === 'think').map((f) => f.content).join('');

  const apply = (j) => {
    if (typeof j.response_message_id === 'number') messageId = j.response_message_id;
    if (typeof j.v === 'string' && !j.p) {
      if (fragments.length) fragments[fragments.length - 1].content += j.v;
      return;
    }
    if (j.v && typeof j.v === 'object' && j.v.response) {
      const r = j.v.response;
      if (Array.isArray(r.fragments)) {
        // 快照是权威全量：整段覆盖，别和增量拼出重复或缺口。
        fragments.length = r.fragments.length;
        r.fragments.forEach((f, i) => {
          fragments[i] = { type: f.type, content: f.content || '' };
        });
      }
      if (typeof r.status === 'string') status = r.status;
      if (typeof r.message_id === 'number') messageId = r.message_id;
      return;
    }
    if (j.p === 'response/fragments' && Array.isArray(j.v)) {
      for (const f of j.v) fragments.push({ type: f.type, content: f.content || '' });
      return;
    }
    if (/^response\/fragments\/-?\d+\/content$/.test(j.p || '') && typeof j.v === 'string') {
      const i = Number(j.p.split('/')[2]);
      const target = fragments[i < 0 ? fragments.length + i : i];
      if (target) target.content += j.v;
      return;
    }
    if (/^response\/fragments\/-1\/(status|type)$/.test(j.p || '')) return;
    if (j.p === 'response/status' && typeof j.v === 'string') { status = j.v; return; }
    if (/^response\/(message_id|quasi_status|accumulated_token_usage)/.test(j.p || '')) return;
  };

  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const payload = t.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let j;
      try { j = JSON.parse(payload); } catch { continue; }
      if (globalThis.__dsDump) globalThis.__dsDump.push(payload);
      apply(j);
      const text = textOf();
      if (text !== lastText) {
        lastText = text;
        onEvent?.({ type: 'text', text });
      }
      const think = thinkOf();
      if (think !== lastThink) {
        lastThink = think;
        onEvent?.({ type: 'think', text: think });
      }
      if (status === 'FINISHED') break;
    }
    if (status === 'FINISHED') break;
  }

  const text = textOf().replace(/<ds_safety>[\s\S]*?<\/ds_safety>\s*(?:Safe|Unsafe)?/gi, '').trim();
  const think = thinkOf().trim();
  if (!text && !think) {
    throw new Error(`DeepSeek 没有回话（会话 ${sid}）`);
  }
  return { text: text || '(只有思考，没有正文)', think, chatSessionId: sid, messageId };
}

export { COMPLETION_PATH, CHALLENGE_PATH, SESSION_PATH, DEFAULT_WASM };

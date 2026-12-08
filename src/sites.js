/**
 * 站点表：每个站点怎么开、怎么判断有没有登录、输入框在哪、答案往哪取。
 * 全部可用 worlds.webai.sites.<id> 覆盖（见 world.js 的 readSite）。
 */
export const SITES = {
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek 网页版',
    // 有内部接口：登录态从浏览器 profile 里读，问答走 HTTP，不用点页面（更稳、还能带图）。
    api: true,
    url: 'https://chat.deepseek.com/',
    loginUrl: 'https://chat.deepseek.com/sign_in',
    // 未登录会被跳到 /sign_in
    loggedOutUrl: /\/sign_in/i,
    input: 'textarea#chat-input, textarea, [contenteditable="true"]',
    answer: '.ds-markdown, .ds-markdown--block',
    sendButton: 'div[role="button"][aria-disabled="false"], button[type="submit"]',
    newChat: 'https://chat.deepseek.com/',
    loginText: ['登录', '登 录', 'Sign in', 'Log in', '扫码登录'],
  },
  doubao: {
    id: 'doubao',
    name: '豆包',
    url: 'https://www.doubao.com/chat/',
    loginUrl: 'https://www.doubao.com/chat/',
    // 实测：游客发一句会被踢成 from_logout=1 并弹登录框，必须登录
    guestOk: false,
    logoutHint: /from_logout=1/,
    input: 'div.tiptap.ProseMirror, [contenteditable="true"], textarea',
    answer: '[class*="message-content"], [class*="markdown-body"], [data-testid*="message"]',
    sendButton: 'button[data-testid="chat_input_send_button"], button[class*="send"]',
    newChat: 'https://www.doubao.com/chat/',
    loginText: ['登录', '扫码登录', '手机号登录', '验证码登录'],
  },
  kimi: {
    id: 'kimi',
    name: 'Kimi',
    url: 'https://www.kimi.com/',
    loginUrl: 'https://www.kimi.com/',
    guestOk: true,
    input: 'div.chat-input-editor, [contenteditable="true"], textarea',
    answer: '.markdown, [class*="segment-content"], [class*="message-content"]',
    sendButton: 'button[type="submit"], [class*="send-button"], [class*="sendBtn"]',
    newChat: 'https://www.kimi.com/',
    loginText: ['登录', '登录以同步历史会话'],
  },
  qianwen: {
    id: 'qianwen',
    name: '千问（通义）',
    url: 'https://www.qianwen.com/',
    loginUrl: 'https://www.qianwen.com/',
    // 千问网页版能先聊，长对话或上传文件才要登录
    guestOk: true,
    input: 'div[contenteditable="true"], textarea',
    answer: '[class*="markdown"], [class*="message-content"], [class*="answer"], [class*="chat-item"]',
    sendButton: 'button[type="submit"], [class*="send"], [class*="sendBtn"]',
    newChat: 'https://www.qianwen.com/',
    loginText: ['登录', '立即登录', '扫码登录', '登录/注册'],
  },
  chatgpt: {
    id: 'chatgpt',
    name: 'ChatGPT 网页版',
    url: 'https://chatgpt.com/',
    loginUrl: 'https://chatgpt.com/auth/login',
    input: 'div#prompt-textarea, textarea',
    answer: '[data-message-author-role="assistant"]',
    loginText: ['Log in', 'Sign up'],
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini 网页版',
    url: 'https://gemini.google.com/app',
    loginUrl: 'https://gemini.google.com/app',
    input: 'div.ql-editor[contenteditable="true"], rich-textarea textarea',
    answer: 'message-content, .model-response-text',
    loginText: ['Sign in', '登录'],
  },
};

export const SITE_IDS = Object.keys(SITES);

/** 页面里找可见的「登录」类按钮/链接。 */
export const LOGIN_CHECK_JS = `(() => {
  const words = %WORDS%;
  const seen = [];
  const els = document.querySelectorAll('button, a, [role="button"], [class*="login"]');
  for (const el of els) {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    const t = (el.innerText || el.getAttribute('aria-label') || el.textContent || '').trim();
    if (!t || t.length > 20) continue;
    for (const w of words) if (t === w || t.indexOf(w) === 0) { seen.push(t); break; }
    if (seen.length >= 3) break;
  }
  return { url: location.href, hits: seen, text: (document.body ? document.body.innerText : '').slice(0, 160) };
})()`;

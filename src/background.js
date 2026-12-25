importScripts('oauth/claude-flow.js', 'oauth/claude-token-parser.js', 'oauth/antigravity.js', 'oauth/grok-sso.js', 'oauth/grok-oauth.js', 'oauth/claude-session.js', 'oauth/creds-google.js');

// background.js v4.1.1
// 两条获取路径：
//   A) 插件自己发起 PKCE → 拦截 localhost:1455 回调 → 换 Token
//   B) content.js 从 chatgpt.com 页面直接捕获 Token 响应

// ================================================================
// PKCE
// ================================================================
function b64url(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
}
async function newVerifier() { return b64url(crypto.getRandomValues(new Uint8Array(32))); }
async function mkChallenge(v) {
  return b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)));
}
function newState() { return b64url(crypto.getRandomValues(new Uint8Array(32))); }

// ================================================================
// 常量
// ================================================================
const CLIENT_ID    = 'app_EMoamEEZ73f0CkXaXp7hrann';
const REDIRECT_URI = 'http://localhost:1455/auth/callback';
const AUTH_BASE    = 'https://auth.openai.com/oauth/authorize';   // ← 与 Node.js 参考一致
const TOKEN_URL    = 'https://auth.openai.com/oauth/token';
const SCOPE        = 'openid profile email offline_access';        // ← 与 Node.js 参考一致
const CHATGPT_URL  = 'https://chatgpt.com/';
// ChatGPT 服务端通过 Set-Cookie 写入 Domain=.chatgpt.com 的会话 Cookie；导入时必须使用同一作用域，
// 否则服务端轮换后的 Cookie 会与导入的 host-only Cookie 同名并存，导致后续请求读到旧 token。
const CHATGPT_COOKIE_DOMAIN = '.chatgpt.com';
const SESSION_COOKIE_BASE = '__Secure-next-auth.session-token';
const SESSION_COOKIE_CHUNK_SIZE = 3933;
const SESSION_COOKIE_BASES = [
  SESSION_COOKIE_BASE,
  '__Secure-authjs.session-token',
  'next-auth.session-token',
  'authjs.session-token'
];
// 与旧账号绑定的身份/会话 Cookie；切换账号时清除，避免页面继续显示或提交上一账号信息。
// 保留 oai-did、Cloudflare 验证 Cookie（cf_clearance 等）与同意偏好，避免重新触发人机验证。
const CHATGPT_ACCOUNT_COOKIE_NAMES = new Set([
  'oai-client-auth-info',
  '_puid',
  'oai-sc',
  'oai-gn',
  'oai-client-session-epoch',
  'codex_sidebar_layout',
  'codex_sidebar_health_position',
  'oai-home-model-picker-hint',
  'oai_pl_permission_state'
]);
const CHATGPT_ACCOUNT_COOKIE_PREFIXES = ['oai-pp-', 'oai-tpp-'];

const GROK_URL = 'https://grok.com/';
const GROK_SSO_COOKIE_NAMES = [...GrokSSO.SSO_COOKIE_NAMES, ...GrokSSO.USERID_COOKIE_NAMES];

const CLAUDE_COOKIE_URLS = ['https://claude.com/', 'https://claude.ai/'];
const CLAUDE_CREDENTIAL_COOKIES = ['anthropic-device-id', 'lastActiveOrg', 'sessionKey', 'routingHint'];
const OPENAI_SESSION_URL = 'https://chatgpt.com/api/auth/session';

const CLAUDE_KEYS = {
  active: 'claudeCaptureActive',
  attachedTabs: 'claudeCaptureAttachedTabs',
  token: 'claudeCapturedToken',
  error: 'claudeCaptureError',
  oauthVerifier: 'claudeOAuthCodeVerifier',
  oauthState: 'claudeOAuthState',
  oauthURL: 'claudeOAuthAuthorizeURL',
  oauthStartedAt: 'claudeOAuthStartedAt',
  exchanging: 'claudeOAuthExchangeInProgress'
};
const CLAUDE_PAGE_HOSTS = new Set([
  'claude.com',
  'platform.claude.com',
  'console.anthropic.com',
  'api.anthropic.com'
]);
const claudePendingTokenRequests = new Map();
let claudeAttachQueue = Promise.resolve();

const ANTIGRAVITY_KEYS = {
  token: 'antigravityCapturedToken',
  error: 'antigravityError',
  oauthState: 'antigravityOAuthState',
  oauthURL: 'antigravityOAuthAuthorizeURL',
  oauthStartedAt: 'antigravityOAuthStartedAt',
  exchanging: 'antigravityOAuthExchangeInProgress'
};
const handledAntigravityCodes = new Set();

const GROK_OAUTH_KEYS = {
  token: 'grokOAuthToken',
  error: 'grokOAuthError',
  oauthState: 'grokOAuthState',
  oauthVerifier: 'grokOAuthCodeVerifier',
  oauthURL: 'grokOAuthAuthorizeURL',
  oauthStartedAt: 'grokOAuthStartedAt',
  exchanging: 'grokOAuthExchangeInProgress'
};
const handledGrokCodes = new Set();

// ================================================================
// 构建授权 URL
// forceNew=false: 若 session 中已有未使用的 PKCE（5分钟内）则复用，避免
//                 多次点击导致 state 失效
// forceNew=true : 强制重新生成（用户明确要刷新时）
// ================================================================
async function buildAuthURL(forceNew = false) {
  const existing = await chrome.storage.session.get(['pkce_verifier','pkce_state','pkce_ch','pkce_ts']);
  const age = Date.now() - (existing.pkce_ts || 0);
  const FIVE_MIN = 5 * 60 * 1000;

  let verifier, ch, state;

  if (!forceNew && existing.pkce_verifier && existing.pkce_ch && age < FIVE_MIN) {
    // 复用已有的 PKCE，不重新生成，state 不变
    verifier = existing.pkce_verifier;
    ch       = existing.pkce_ch;
    state    = existing.pkce_state;
  } else {
    // 生成全新 PKCE
    verifier = await newVerifier();
    ch       = await mkChallenge(verifier);
    state    = newState();
    await chrome.storage.session.set({
      pkce_verifier : verifier,
      pkce_ch       : ch,
      pkce_state    : state,
      pkce_ts       : Date.now()
    });
  }

  const p = new URLSearchParams({
    response_type              : 'code',               // Node.js 参考中的顺序
    client_id                  : CLIENT_ID,
    redirect_uri               : REDIRECT_URI,
    scope                      : SCOPE,
    code_challenge             : ch,
    code_challenge_method      : 'S256',
    state,
    id_token_add_organizations : 'true',
    codex_cli_simplified_flow  : 'true',
    originator                 : 'codex_cli_rs'
  });
  return `${AUTH_BASE}?${p}`;
}

// ================================================================
// Token 存储
// ================================================================
let tokens = [];

async function loadTokens() {
  const r = await chrome.storage.local.get('tokens');
  tokens = r.tokens || [];
  setBadge(tokens.length);
}

async function storeToken(data, source) {
  // 去重：access_token 末尾 30 字符
  const key = (data.access_token||'').slice(-30);
  if (key && tokens.some(t => t.access_token.slice(-30) === key)) return null;

  const entry = {
    id           : Date.now(),
    capturedAt   : new Date().toISOString(),
    source,
    access_token : data.access_token  || '',
    refresh_token: data.refresh_token || '',
    id_token     : data.id_token      || '',
    token_type   : data.token_type    || 'bearer',
    scope        : data.scope         || '',
    expires_in   : data.expires_in    || 0
  };
  tokens.unshift(entry);
  if (tokens.length > 20) tokens = tokens.slice(0,20);
  await chrome.storage.local.set({ tokens });
  setBadge(tokens.length);

  return entry;
}

function setBadge(n) {
  chrome.action.setBadgeText({ text: n > 0 ? String(n) : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#10b981' });
}

// ================================================================
// 换 Token（POST /oauth/token）
// ================================================================
async function exchangeToken(code, verifier) {
  const res = await fetch(TOKEN_URL, {
    method : 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept'      : 'application/json',               // ← 与 Node.js 参考一致
      'User-Agent'  : 'OpenAI-Codex-CLI/1.0'           // ← 与 Node.js 参考一致
    },
    body: new URLSearchParams({
      grant_type    : 'authorization_code',
      client_id     : CLIENT_ID,
      code,
      redirect_uri  : REDIRECT_URI,
      code_verifier : verifier
    }).toString()
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error(`解析失败(${res.status}): ${text.slice(0,150)}`); }
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${data.error_description||data.error||text.slice(0,100)}`);
  if (!data.access_token) throw new Error('响应无 access_token');
  return data;
}

// ================================================================
// 处理回调 URL（tabs / webNavigation）
// ================================================================
const handledCodes = new Set();

async function handleCallbackURL(url) {
  let u; try { u = new URL(url); } catch { return; }
  if (!['localhost','127.0.0.1'].includes(u.hostname)) return;
  if (u.port !== '1455') return;
  if (!u.pathname.startsWith('/auth/callback')) return;

  const code = u.searchParams.get('code');
  if (!code) return;
  if (handledCodes.has(code.slice(0,30))) return;
  handledCodes.add(code.slice(0,30));
  setTimeout(() => handledCodes.delete(code.slice(0,30)), 120000);

  await doExchange(code);
}

async function doExchange(code) {
  const sess = await chrome.storage.session.get(['pkce_verifier','pkce_state']);
  if (!sess.pkce_verifier) {
    await chrome.storage.local.set({ pendingCode: code });
    notify('⚠️ 已捕获授权码', '点击插件图标 → 手动换取（需填 verifier）');
    return;
  }
  notify('🔄 正在换取 Token…','');
  try {
    const data = await exchangeToken(code, sess.pkce_verifier);
    await storeToken(data, 'auto_callback');
    await chrome.storage.session.remove(['pkce_verifier','pkce_state','pkce_ts']);
    await chrome.storage.local.remove(['pendingCode','pendingVerifier']);
    notify('✅ Token 已获取！','点击插件图标查看并导出');
  } catch (err) {
    await chrome.storage.local.set({ pendingCode: code, pendingVerifier: sess.pkce_verifier });
    notify('❌ 换取失败', err.message.slice(0,100));
  }
}

// ================================================================
// 监听 tabs / webNavigation
// ================================================================
chrome.webNavigation.onBeforeNavigate.addListener(
  d => {
    if (d.frameId !== 0) return;
    void handleCallbackURL(d.url);
    void handleAntigravityCallbackURL(d.url);
    void handleGrokCallbackURL(d.url);
  }
);
chrome.tabs.onUpdated.addListener((id, info) => {
  if (!info.url) return;
  void handleCallbackURL(info.url);
  void handleAntigravityCallbackURL(info.url);
  void handleGrokCallbackURL(info.url);
});

// ================================================================
// 消息处理
// ================================================================

// ================================================================
// ChatGPT sessionToken import login
// ================================================================
function parseChatGPTSessionImport(input) {
  const text = String(input || '').trim();
  if (!text) throw new Error('请粘贴 sessionToken 或 /api/auth/session 返回的 JSON');

  const cookieToken = extractSessionTokenFromCookieHeader(text);
  if (cookieToken) return { sessionToken: cookieToken };

  let data = null;
  if (text.startsWith('{')) {
    try { data = JSON.parse(text); }
    catch (e) { throw new Error('JSON 解析失败: ' + e.message); }
  }

  if (!data) {
    const m = text.match(/"sessionToken"\s*:\s*"((?:\\.|[^"\\])+)"/);
    if (m) {
      try { data = { sessionToken: JSON.parse('"' + m[1] + '"') }; }
      catch { data = { sessionToken: m[1] }; }
    }
  }

  if (!data) data = { sessionToken: text };

  const sessionToken = data.sessionToken || data.session_token || data.token;
  if (!isLikelyChatGPTSessionToken(sessionToken)) {
    throw new Error('未找到有效的 ChatGPT sessionToken');
  }

  return {
    sessionToken,
    expires: data.expires,
    accessToken: data.accessToken || data.access_token || '',
    user: data.user || null,
    account: data.account || null
  };
}

function extractSessionTokenFromCookieHeader(text) {
  const chunks = [];
  let single = '';
  text.split(/;\s*/).forEach(part => {
    const i = part.indexOf('=');
    if (i <= 0) return;
    const name = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (name === SESSION_COOKIE_BASE) single = value;
    if (name.startsWith(SESSION_COOKIE_BASE + '.')) {
      const n = Number(name.slice(SESSION_COOKIE_BASE.length + 1));
      if (Number.isInteger(n) && n >= 0) chunks[n] = value;
    }
  });
  if (chunks.length && chunks.filter(v => typeof v === 'string').length === chunks.length) return chunks.join('');
  return single;
}

function isLikelyChatGPTSessionToken(value) {
  if (typeof value !== 'string') return false;
  const token = value.trim();
  if (token.length < 100) return false;
  const parts = token.split('.');
  return parts.length === 5 && token.startsWith('eyJ');
}

function chunkString(value, size) {
  const chunks = [];
  for (let i = 0; i < value.length; i += size) chunks.push(value.slice(i, i + size));
  return chunks;
}

function parseCookieExpiry(expires) {
  if (expires) {
    const ms = Date.parse(expires);
    if (!Number.isFinite(ms)) throw new Error('expires 时间格式无效');
    if (ms <= Date.now()) throw new Error('sessionToken 已过期');
    return Math.floor(ms / 1000);
  }
  return Math.floor((Date.now() + 30 * 24 * 60 * 60 * 1000) / 1000);
}

function cookiesGetAll(details) {
  return new Promise((resolve, reject) => {
    chrome.cookies.getAll(details, cookies => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message)); else resolve(cookies || []);
    });
  });
}

function cookiesGet(details) {
  return new Promise((resolve, reject) => {
    chrome.cookies.get(details, cookie => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message)); else resolve(cookie);
    });
  });
}

function cookiesSet(details) {
  return new Promise((resolve, reject) => {
    chrome.cookies.set(details, cookie => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else if (!cookie) reject(new Error('Cookie 写入失败'));
      else resolve(cookie);
    });
  });
}

function cookiesRemove(details) {
  return new Promise((resolve, reject) => {
    chrome.cookies.remove(details, removed => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message)); else resolve(removed);
    });
  });
}

function isChatGPTSessionCookieName(name) {
  return SESSION_COOKIE_BASES.some(base => name === base || name.startsWith(base + '.'));
}

function isChatGPTStaleAccountCookieName(name) {
  return CHATGPT_ACCOUNT_COOKIE_NAMES.has(name) ||
    CHATGPT_ACCOUNT_COOKIE_PREFIXES.some(prefix => name.startsWith(prefix));
}

function isChatGPTCookieDomain(domain) {
  return String(domain || '').toLowerCase().replace(/^\./, '') === 'chatgpt.com';
}

async function getChatGPTCookies() {
  const byKey = new Map();
  let succeeded = 0;
  let lastError = null;
  for (const query of [{ domain: 'chatgpt.com' }, { url: CHATGPT_URL }]) {
    try {
      const cookies = await cookiesGetAll(query);
      succeeded++;
      for (const cookie of cookies || []) {
        if (!isChatGPTCookieDomain(cookie.domain)) continue;
        const key = [
          cookie.storeId || '',
          String(cookie.domain || '').toLowerCase(),
          cookie.path || '/',
          cookie.name,
          cookie.partitionKey ? JSON.stringify(cookie.partitionKey) : ''
        ].join('|');
        if (!byKey.has(key)) byKey.set(key, cookie);
      }
    } catch (error) {
      lastError = error;
    }
  }
  if (!succeeded && lastError) throw lastError;
  return [...byKey.values()];
}

function chatGPTCookieUrl(cookie) {
  const host = String(cookie.domain || 'chatgpt.com').replace(/^\./, '');
  const path = String(cookie.path || '/').startsWith('/') ? cookie.path : '/';
  return `https://${host}${path}`;
}

async function removeChatGPTCookies(predicate) {
  let remaining = [];
  for (let pass = 0; pass < 4; pass++) {
    const targets = (await getChatGPTCookies()).filter(predicate);
    if (!targets.length) return;
    for (const cookie of targets) {
      try {
        await cookiesRemove({ url: chatGPTCookieUrl(cookie), name: cookie.name });
      } catch {
        // 单个 Cookie 删除失败时继续处理其余 Cookie，最终以复查结果为准。
      }
    }
    remaining = (await getChatGPTCookies()).filter(predicate);
    if (!remaining.length) return;
  }
  if (remaining.length) {
    const names = remaining.map(cookie => `${cookie.name}@${cookie.domain}${cookie.path || '/'}`);
    throw new Error(`无法清除旧的 ChatGPT Cookie：${names.join(', ')}`);
  }
}

async function clearChatGPTCookies() {
  if (!chrome.cookies) throw new Error('缺少 cookies 权限，请重新加载扩展');
  await removeChatGPTCookies(cookie =>
    isChatGPTSessionCookieName(cookie.name) ||
    isChatGPTStaleAccountCookieName(cookie.name)
  );
}

async function writeChatGPTSessionCookies(sessionToken, expires) {
  await clearChatGPTCookies();

  const expirationDate = parseCookieExpiry(expires);
  const chunks = chunkString(sessionToken.trim(), SESSION_COOKIE_CHUNK_SIZE);
  const baseDetails = {
    url: CHATGPT_URL,
    domain: CHATGPT_COOKIE_DOMAIN,
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'lax',
    expirationDate
  };

  if (chunks.length === 1) {
    await cookiesSet({ ...baseDetails, name: SESSION_COOKIE_BASE, value: chunks[0] });
  } else {
    for (let i = 0; i < chunks.length; i++) {
      await cookiesSet({ ...baseDetails, name: SESSION_COOKIE_BASE + '.' + i, value: chunks[i] });
    }
  }

  await cookiesSet({
    url: CHATGPT_URL,
    path: '/',
    name: '__Secure-next-auth.callback-url',
    value: 'https%3A%2F%2Fchatgpt.com',
    secure: true,
    httpOnly: false,
    sameSite: 'lax',
    expirationDate
  });

  return { chunkCount: chunks.length, expiresAt: new Date(expirationDate * 1000).toISOString() };
}

function jwtExpiresIn(token) {
  try {
    const part = String(token).split('.')[1];
    if (!part) return 0;
    const json = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
    return json.exp ? Math.max(0, json.exp - Math.floor(Date.now() / 1000)) : 0;
  } catch { return 0; }
}

async function importChatGPTSession(input) {
  const parsed = parseChatGPTSessionImport(input);
  const cookieInfo = await writeChatGPTSessionCookies(parsed.sessionToken, parsed.expires);

  let accessTokenStored = false;
  if (parsed.accessToken) {
    await loadTokens();
    const entry = await storeToken({
      access_token: parsed.accessToken,
      token_type: 'bearer',
      expires_in: jwtExpiresIn(parsed.accessToken)
    }, 'session_import');
    accessTokenStored = !!entry;
  }

  await chrome.storage.local.set({
    lastChatGPTSessionImport: {
      importedAt: new Date().toISOString(),
      email: parsed.user && parsed.user.email || '',
      planType: parsed.account && parsed.account.planType || '',
      expiresAt: cookieInfo.expiresAt,
      chunkCount: cookieInfo.chunkCount,
      accessTokenStored
    }
  });

  return {
    ok: true,
    email: parsed.user && parsed.user.email || '',
    planType: parsed.account && parsed.account.planType || '',
    expiresAt: cookieInfo.expiresAt,
    chunkCount: cookieInfo.chunkCount,
    accessTokenStored
  };
}

// ================================================================
// Grok SSO Cookie import login
// ================================================================
async function clearGrokSSOCookies() {
  if (!chrome.cookies) throw new Error('缺少 cookies 权限，请重新加载扩展');
  const cookies = await cookiesGetAll({ url: GROK_URL });
  const targets = cookies.filter(c => GROK_SSO_COOKIE_NAMES.includes(c.name));
  await Promise.all(targets.map(c => cookiesRemove({ url: GROK_URL, name: c.name })));
}

async function writeGrokSSOCookies(parsed) {
  await clearGrokSSOCookies();

  const expirationDate = Math.floor((Date.now() + 30 * 24 * 60 * 60 * 1000) / 1000);
  const baseDetails = {
    url: GROK_URL,
    path: '/',
    secure: true,
    httpOnly: false,
    sameSite: 'lax',
    expirationDate
  };

  await cookiesSet({ ...baseDetails, name: 'sso', value: parsed.sso });
  await cookiesSet({ ...baseDetails, name: 'sso-rw', value: parsed.ssoRw || parsed.sso });
  if (parsed.userId) {
    await cookiesSet({ ...baseDetails, name: 'x-userid', value: parsed.userId });
  }

  return { expiresAt: new Date(expirationDate * 1000).toISOString() };
}

async function importGrokSSO(input) {
  const parsed = GrokSSO.parseGrokSSOImport(input);
  const cookieInfo = await writeGrokSSOCookies(parsed);

  await chrome.storage.local.set({
    lastGrokSSOImport: {
      importedAt: new Date().toISOString(),
      email: parsed.email || '',
      xUsername: parsed.xUsername || '',
      expiresAt: cookieInfo.expiresAt
    }
  });

  return {
    ok: true,
    email: parsed.email || '',
    xUsername: parsed.xUsername || '',
    expiresAt: cookieInfo.expiresAt
  };
}

// ================================================================
// 账户凭据捕获（从已登录站点读取，导出 JSON）
// ================================================================
async function readCookie(url, name) {
  if (!chrome.cookies) throw new Error('缺少 cookies 权限，请重新加载扩展');
  const cookie = await cookiesGet({ url, name });
  return cookie ? cookie.value : '';
}

async function readCookieFromAny(urls, name) {
  for (const url of urls) {
    const value = await readCookie(url, name);
    if (value) return value;
  }
  return '';
}

function joinChatGPTSessionChunks(cookies, base) {
  const chunks = [];
  let single = '';
  for (const cookie of cookies) {
    if (cookie.name === base) single = cookie.value;
    else if (cookie.name.startsWith(base + '.')) {
      const index = Number(cookie.name.slice(base.length + 1));
      if (Number.isInteger(index) && index >= 0) chunks[index] = cookie.value;
    }
  }
  const filled = chunks.filter(value => typeof value === 'string');
  if (filled.length && filled.length === chunks.length) return chunks.join('');
  return single;
}

async function readChatGPTSessionToken() {
  const cookies = await cookiesGetAll({ url: CHATGPT_URL });
  const groups = new Map();
  for (const cookie of cookies || []) {
    if (!isChatGPTSessionCookieName(cookie.name)) continue;
    const key = [cookie.storeId || '', cookie.domain || '', cookie.path || '/'].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(cookie);
  }
  // 服务端轮换后的 Cookie 位于 .chatgpt.com 域；优先读取该作用域，避免与旧 host-only 分片混拼。
  const ordered = [...groups.values()].sort((a, b) =>
    (String(a[0].domain || '').startsWith('.') ? 0 : 1) -
    (String(b[0].domain || '').startsWith('.') ? 0 : 1)
  );
  for (const base of SESSION_COOKIE_BASES) {
    for (const group of ordered) {
      const token = joinChatGPTSessionChunks(group, base);
      if (token) return token;
    }
  }
  return '';
}

async function fetchOpenAISession() {
  const response = await fetch(OPENAI_SESSION_URL, {
    headers: { 'Accept': 'application/json' },
    credentials: 'include'
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('ChatGPT session 响应不是有效 JSON'); }
  if (!response.ok) throw new Error(`/api/auth/session 请求失败（HTTP ${response.status}）`);
  if (!data || !data.user) throw new Error('未检测到 ChatGPT 登录状态');
  return data;
}

async function captureOpenAICredentials() {
  const [session, sessionToken] = await Promise.all([
    fetchOpenAISession(),
    readChatGPTSessionToken().catch(() => '')
  ]);
  return {
    provider: 'openai',
    capturedAt: new Date().toISOString(),
    sessionToken,
    accessToken: session.accessToken || '',
    expires: session.expires || '',
    user: session.user || null,
    session
  };
}

async function captureClaudeCredentials() {
  const values = {};
  for (const name of CLAUDE_CREDENTIAL_COOKIES) {
    values[name] = await readCookieFromAny(CLAUDE_COOKIE_URLS, name);
  }
  if (!values.sessionKey) throw new Error('未检测到 Claude 登录 Cookie（sessionKey）');
  return {
    provider: 'claude',
    capturedAt: new Date().toISOString(),
    anthropicDeviceId: values['anthropic-device-id'],
    lastActiveOrg: values.lastActiveOrg,
    sessionKey: values.sessionKey,
    routingHint: values.routingHint
  };
}

async function captureGrokCredentials() {
  const [sso, ssoRw, xUserid] = await Promise.all([
    readCookie(GROK_URL, 'sso'),
    readCookie(GROK_URL, 'sso-rw'),
    readCookie(GROK_URL, 'x-userid')
  ]);
  if (!sso && !ssoRw) throw new Error('未检测到 Grok 登录 Cookie（sso）');
  return {
    provider: 'grok',
    capturedAt: new Date().toISOString(),
    sso,
    ssoRw: ssoRw || sso,
    xUserid
  };
}

async function captureCredentials(provider) {
  const targets = provider === 'all' ? ['openai', 'claude', 'grok'] : [provider];
  const credentials = {};
  const errors = {};
  for (const target of targets) {
    try {
      if (target === 'openai') credentials.openai = await captureOpenAICredentials();
      else if (target === 'claude') credentials.claude = await captureClaudeCredentials();
      else if (target === 'grok') credentials.grok = await captureGrokCredentials();
    } catch (error) {
      errors[target] = error.message;
    }
  }
  return { capturedAt: new Date().toISOString(), credentials, errors };
}

// ================================================================
// Claude sessionKey / Cookie import login
// ================================================================
async function clearClaudeSessionCookies() {
  if (!chrome.cookies) throw new Error('缺少 cookies 权限，请重新加载扩展');
  for (const url of CLAUDE_COOKIE_URLS) {
    const cookies = await cookiesGetAll({ url });
    const targets = cookies.filter(c => CLAUDE_CREDENTIAL_COOKIES.includes(c.name));
    await Promise.all(targets.map(c => cookiesRemove({ url, name: c.name })));
  }
}

async function writeClaudeSessionCookies(parsed) {
  await clearClaudeSessionCookies();

  const expirationDate = Math.floor((Date.now() + 30 * 24 * 60 * 60 * 1000) / 1000);
  const entries = [
    ['sessionKey', parsed.sessionKey],
    ['lastActiveOrg', parsed.lastActiveOrg],
    ['anthropic-device-id', parsed.anthropicDeviceId],
    ['routingHint', parsed.routingHint]
  ];
  for (const url of CLAUDE_COOKIE_URLS) {
    for (const [name, value] of entries) {
      if (!value) continue;
      await cookiesSet({
        url,
        path: '/',
        name,
        value,
        secure: true,
        httpOnly: false,
        sameSite: 'lax',
        expirationDate
      });
    }
  }
  return { expiresAt: new Date(expirationDate * 1000).toISOString() };
}

async function importClaudeSession(input) {
  const parsed = ClaudeSession.parseClaudeSessionImport(input);
  const cookieInfo = await writeClaudeSessionCookies(parsed);

  await chrome.storage.local.set({
    lastClaudeSessionImport: {
      importedAt: new Date().toISOString(),
      expiresAt: cookieInfo.expiresAt
    }
  });

  return { ok: true, expiresAt: cookieInfo.expiresAt };
}

// ================================================================
// Claude OAuth 与兼容捕获
// ================================================================
function randomBase64URL(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return b64url(bytes);
}

async function createPKCE() {
  const verifier = randomBase64URL(32);
  return { verifier, challenge: await mkChallenge(verifier) };
}

function isAllowedClaudePage(rawURL) {
  try {
    const { protocol, hostname } = new URL(rawURL);
    return protocol === 'https:'
      && (CLAUDE_PAGE_HOSTS.has(hostname) || hostname.endsWith('.claude.com'));
  } catch {
    return false;
  }
}

function debuggerAttach(tabId) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, '1.3', () => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      chrome.debugger.sendCommand({ tabId }, 'Network.enable', {}, () => {
        const enableError = chrome.runtime.lastError;
        if (enableError) {
          chrome.debugger.detach({ tabId }, () => reject(new Error(enableError.message)));
          return;
        }
        resolve();
      });
    });
  });
}

function debuggerDetach(tabId) {
  return new Promise(resolve => chrome.debugger.detach({ tabId }, () => resolve()));
}

function debuggerCommand(tabId, method, params = {}) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params, result => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(result);
    });
  });
}

async function waitForTabComplete(tabId, timeoutMs = 20000) {
  const currentTab = await chrome.tabs.get(tabId);
  if (currentTab.status === 'complete') return;
  await new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
    };
    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId !== tabId || changeInfo.status !== 'complete') return;
      cleanup();
      resolve();
    };
    timer = setTimeout(() => {
      cleanup();
      reject(new Error('Claude Token 页面加载超时'));
    }, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

async function generateClaudeAuthorizationURL() {
  await stopClaudeCapture();
  const pkce = await createPKCE();
  const state = randomBase64URL(32);
  const url = ClaudeOAuthFlow.buildAuthorizeURL(pkce.challenge, state);
  await chrome.storage.session.set({
    [CLAUDE_KEYS.oauthVerifier]: pkce.verifier,
    [CLAUDE_KEYS.oauthState]: state,
    [CLAUDE_KEYS.oauthURL]: url,
    [CLAUDE_KEYS.oauthStartedAt]: new Date().toISOString(),
    [CLAUDE_KEYS.exchanging]: false
  });
  await chrome.storage.session.remove([CLAUDE_KEYS.token, CLAUDE_KEYS.error]);
  await chrome.tabs.create({ url, active: true });
  return url;
}

async function exchangeTokenInClaudeTab(payload) {
  const tab = await chrome.tabs.create({ url: ClaudeOAuthFlow.TOKEN_URL, active: false });
  if (!Number.isInteger(tab.id)) throw new Error('无法创建 Claude Token 交换标签页');

  let attached = false;
  try {
    await waitForTabComplete(tab.id);
    await debuggerAttach(tab.id);
    attached = true;
    await debuggerCommand(tab.id, 'Network.setUserAgentOverride', {
      userAgent: 'claude-cli/2.1.97 (external, cli)',
      acceptLanguage: 'en-US,en;q=0.9',
      platform: 'Windows'
    });
    const requestBody = JSON.stringify(payload);
    const expression = `
      (async () => {
        const response = await fetch(${JSON.stringify(ClaudeOAuthFlow.TOKEN_URL)}, {
          method: 'POST',
          headers: {
            'Accept': 'application/json, text/plain, */*',
            'Content-Type': 'application/json'
          },
          body: ${JSON.stringify(requestBody)}
        });
        return {
          status: response.status,
          retryAfter: response.headers.get('retry-after') || '',
          body: await response.text()
        };
      })()
    `;
    const evaluation = await debuggerCommand(tab.id, 'Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (evaluation?.exceptionDetails) throw new Error('Claude 浏览器上下文执行 Token 交换失败');
    const result = evaluation?.result?.value;
    if (!result || !Number.isInteger(result.status)) {
      throw new Error('Claude Token 交换没有返回有效响应');
    }
    return result;
  } finally {
    if (attached) await debuggerDetach(tab.id);
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function exchangeClaudeAuthorizationCode(rawValue) {
  const stored = await chrome.storage.session.get([
    CLAUDE_KEYS.oauthVerifier,
    CLAUDE_KEYS.oauthState,
    CLAUDE_KEYS.exchanging
  ]);
  if (stored[CLAUDE_KEYS.exchanging]) return;
  const verifier = stored[CLAUDE_KEYS.oauthVerifier];
  const expectedState = stored[CLAUDE_KEYS.oauthState];
  if (!verifier || !expectedState) throw new Error('请先生成 Claude 授权 URL');

  const callback = ClaudeOAuthFlow.extractAuthorizationCode(rawValue, expectedState);
  if (!callback?.code) throw new Error('没有找到有效的 authorization code');
  await chrome.storage.session.set({ [CLAUDE_KEYS.exchanging]: true });
  try {
    const response = await exchangeTokenInClaudeTab({
      grant_type: 'authorization_code',
      client_id: ClaudeOAuthFlow.CLIENT_ID,
      code: callback.code,
      redirect_uri: callback.redirectURI || ClaudeOAuthFlow.REDIRECT_URI,
      code_verifier: verifier,
      state: expectedState
    });
    if (response.status < 200 || response.status >= 300) {
      const retryHint = response.retryAfter ? `，${response.retryAfter} 秒后重试` : '';
      throw new Error(`Claude Token 交换失败（HTTP ${response.status}${retryHint}）`);
    }
    const token = ClaudeOAuthTokenParser.parseTokenResponse(response.body, ClaudeOAuthFlow.TOKEN_URL);
    if (!token) throw new Error('Token 响应中没有同时找到 access_token 和 refresh_token');
    await chrome.storage.session.set({
      [CLAUDE_KEYS.token]: token,
      [CLAUDE_KEYS.error]: '',
      [CLAUDE_KEYS.exchanging]: false
    });
    await chrome.storage.session.remove([
      CLAUDE_KEYS.oauthVerifier,
      CLAUDE_KEYS.oauthState,
      CLAUDE_KEYS.oauthStartedAt
    ]);
    await stopClaudeCapture();
  } catch (error) {
    await chrome.storage.session.set({
      [CLAUDE_KEYS.error]: error.message,
      [CLAUDE_KEYS.exchanging]: false
    });
    throw error;
  }
}

async function getClaudeAttachedTabs() {
  const stored = await chrome.storage.session.get(CLAUDE_KEYS.attachedTabs);
  const tabIds = stored[CLAUDE_KEYS.attachedTabs];
  return Array.isArray(tabIds) ? tabIds.filter(Number.isInteger) : [];
}

async function setClaudeAttachedTabs(tabIds) {
  await chrome.storage.session.set({ [CLAUDE_KEYS.attachedTabs]: [...new Set(tabIds)] });
}

async function attachClaudeTab(tabId, rawURL) {
  if (!Number.isInteger(tabId) || !isAllowedClaudePage(rawURL)) return;
  const attachedTabs = await getClaudeAttachedTabs();
  if (attachedTabs.includes(tabId)) return;
  try {
    await debuggerAttach(tabId);
    await setClaudeAttachedTabs([...attachedTabs, tabId]);
    await chrome.storage.session.remove(CLAUDE_KEYS.error);
  } catch (error) {
    await chrome.storage.session.set({
      [CLAUDE_KEYS.error]: `无法监听 Claude 标签页：${error.message}`
    });
  }
}

async function attachExistingClaudeTabs() {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) await attachClaudeTab(tab.id, tab.url);
}

async function stopClaudeCapture() {
  const attachedTabs = await getClaudeAttachedTabs();
  await Promise.all(attachedTabs.map(debuggerDetach));
  await chrome.storage.session.set({
    [CLAUDE_KEYS.active]: false,
    [CLAUDE_KEYS.attachedTabs]: []
  });
}

async function startClaudeCapture() {
  await stopClaudeCapture();
  await chrome.storage.session.set({
    [CLAUDE_KEYS.active]: true,
    [CLAUDE_KEYS.attachedTabs]: []
  });
  await chrome.storage.session.remove([CLAUDE_KEYS.token, CLAUDE_KEYS.error]);
  await attachExistingClaudeTabs();
}

function decodeBase64UTF8(value) {
  const binary = atob(value);
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function captureClaudeResponseBody(debuggee, requestId, sourceURL) {
  try {
    const result = await debuggerCommand(debuggee.tabId, 'Network.getResponseBody', { requestId });
    const rawBody = result.base64Encoded ? decodeBase64UTF8(result.body) : result.body;
    const token = ClaudeOAuthTokenParser.parseTokenResponse(rawBody, sourceURL);
    if (!token) {
      await chrome.storage.session.set({
        [CLAUDE_KEYS.error]: 'Token 响应中没有同时找到 access_token 和 refresh_token'
      });
      return;
    }
    await chrome.storage.session.set({
      [CLAUDE_KEYS.token]: token,
      [CLAUDE_KEYS.error]: ''
    });
    await stopClaudeCapture();
  } catch (error) {
    await chrome.storage.session.set({
      [CLAUDE_KEYS.error]: error.message || '读取 Token 响应失败'
    });
  }
}

async function getClaudeState() {
  const state = await chrome.storage.session.get(Object.values(CLAUDE_KEYS));
  return {
    captureActive: Boolean(state[CLAUDE_KEYS.active]),
    capturedToken: state[CLAUDE_KEYS.token] || null,
    captureError: state[CLAUDE_KEYS.error] || '',
    oauthAuthorizeURL: state[CLAUDE_KEYS.oauthURL] || '',
    oauthCodeVerifier: state[CLAUDE_KEYS.oauthVerifier] || '',
    oauthState: state[CLAUDE_KEYS.oauthState] || '',
    oauthExchangeInProgress: Boolean(state[CLAUDE_KEYS.exchanging])
  };
}

// ================================================================
// Antigravity Google OAuth
// ================================================================
async function generateAntigravityAuthorizationURL() {
  const state = randomBase64URL(32);
  const authURL = AntigravityOAuth.buildAuthorizeURL(state);
  await chrome.storage.session.set({
    [ANTIGRAVITY_KEYS.oauthState]: state,
    [ANTIGRAVITY_KEYS.oauthURL]: authURL,
    [ANTIGRAVITY_KEYS.oauthStartedAt]: new Date().toISOString(),
    [ANTIGRAVITY_KEYS.exchanging]: false
  });
  await chrome.storage.session.remove([ANTIGRAVITY_KEYS.token, ANTIGRAVITY_KEYS.error]);
  await chrome.tabs.create({ url: authURL, active: true });
  return authURL;
}

function antigravityTokenError(status, body) {
  try {
    const data = JSON.parse(body);
    return data.error_description || data.error || `HTTP ${status}`;
  } catch {
    return body.slice(0, 160) || `HTTP ${status}`;
  }
}

async function fetchAntigravityUserInfo(accessToken) {
  const response = await fetch(AntigravityOAuth.USERINFO_URL, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (!response.ok) throw new Error(`Google 用户信息请求失败（HTTP ${response.status}）`);
  const data = await response.json();
  return {
    email: typeof data.email === 'string' ? data.email : '',
    name: typeof data.name === 'string' ? data.name : ''
  };
}

async function exchangeAntigravityAuthorizationCode(rawValue) {
  const stored = await chrome.storage.session.get([
    ANTIGRAVITY_KEYS.oauthState,
    ANTIGRAVITY_KEYS.exchanging
  ]);
  if (stored[ANTIGRAVITY_KEYS.exchanging]) return;
  const expectedState = stored[ANTIGRAVITY_KEYS.oauthState];
  if (!expectedState) throw new Error('请先生成 Antigravity 授权 URL');

  const callback = AntigravityOAuth.extractAuthorizationCode(rawValue, expectedState);
  if (!callback?.code) throw new Error('没有找到有效的 Antigravity authorization code');
  await chrome.storage.session.set({ [ANTIGRAVITY_KEYS.exchanging]: true });

  try {
    const response = await fetch(AntigravityOAuth.TOKEN_URL, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({
        client_id: AntigravityOAuth.CLIENT_ID,
        client_secret: AntigravityOAuth.CLIENT_SECRET,
        code: callback.code,
        redirect_uri: AntigravityOAuth.REDIRECT_URI,
        grant_type: 'authorization_code'
      }).toString()
    });
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`Antigravity Token 交换失败：${antigravityTokenError(response.status, body)}`);
    }
    const parsed = AntigravityOAuth.parseTokenResponse(body);
    if (!parsed) throw new Error('Antigravity Token 响应缺少 access_token');

    let userInfo = { email: '', name: '' };
    let userInfoError = '';
    try {
      userInfo = await fetchAntigravityUserInfo(parsed.access_token);
    } catch (error) {
      userInfoError = error.message;
    }
    const capturedAt = new Date();
    const token = {
      provider: 'antigravity',
      ...parsed,
      email: userInfo.email,
      name: userInfo.name,
      userinfo_error: userInfoError,
      captured_at: capturedAt.toISOString(),
      expires_at: parsed.expires_in
        ? new Date(capturedAt.getTime() + parsed.expires_in * 1000).toISOString()
        : '',
      oauth_client_key: 'antigravity_enterprise',
      client_id: AntigravityOAuth.CLIENT_ID,
      redirect_uri: AntigravityOAuth.REDIRECT_URI,
      token_url: AntigravityOAuth.TOKEN_URL
    };
    await chrome.storage.session.set({
      [ANTIGRAVITY_KEYS.token]: token,
      [ANTIGRAVITY_KEYS.error]: '',
      [ANTIGRAVITY_KEYS.exchanging]: false
    });
    await chrome.storage.session.remove([
      ANTIGRAVITY_KEYS.oauthState,
      ANTIGRAVITY_KEYS.oauthStartedAt
    ]);
    return token;
  } catch (error) {
    await chrome.storage.session.set({
      [ANTIGRAVITY_KEYS.error]: error.message,
      [ANTIGRAVITY_KEYS.exchanging]: false
    });
    throw error;
  }
}

async function getAntigravityState() {
  const state = await chrome.storage.session.get(Object.values(ANTIGRAVITY_KEYS));
  return {
    capturedToken: state[ANTIGRAVITY_KEYS.token] || null,
    error: state[ANTIGRAVITY_KEYS.error] || '',
    oauthAuthorizeURL: state[ANTIGRAVITY_KEYS.oauthURL] || '',
    oauthPending: Boolean(state[ANTIGRAVITY_KEYS.oauthState]),
    exchanging: Boolean(state[ANTIGRAVITY_KEYS.exchanging])
  };
}

async function handleAntigravityCallbackURL(rawURL) {
  let url;
  try {
    url = new URL(rawURL);
  } catch {
    return;
  }
  if (!AntigravityOAuth.isCallbackURL(url)) return;
  const code = url.searchParams.get('code');
  if (!code) {
    const oauthError = url.searchParams.get('error');
    if (oauthError) {
      await chrome.storage.session.set({
        [ANTIGRAVITY_KEYS.error]: `Google 授权失败：${oauthError}`
      });
    }
    return;
  }
  const codeKey = code.slice(0, 40);
  if (handledAntigravityCodes.has(codeKey)) return;
  handledAntigravityCodes.add(codeKey);
  setTimeout(() => handledAntigravityCodes.delete(codeKey), 120000);
  try {
    await exchangeAntigravityAuthorizationCode(rawURL);
    notify('Antigravity Token 已获取', '点击扩展图标查看并复制');
  } catch (error) {
    notify('Antigravity Token 获取失败', error.message.slice(0, 100));
  }
}

// ================================================================
// Grok OAuth（authorization code + PKCE + loopback 回调）
// ================================================================
async function generateGrokAuthorizationURL() {
  const pkce = await createPKCE();
  const state = randomBase64URL(32);
  const authURL = GrokOAuth.buildAuthorizeURL(pkce.challenge, state);
  await chrome.storage.session.set({
    [GROK_OAUTH_KEYS.oauthVerifier]: pkce.verifier,
    [GROK_OAUTH_KEYS.oauthState]: state,
    [GROK_OAUTH_KEYS.oauthURL]: authURL,
    [GROK_OAUTH_KEYS.oauthStartedAt]: new Date().toISOString(),
    [GROK_OAUTH_KEYS.exchanging]: false
  });
  await chrome.storage.session.remove([GROK_OAUTH_KEYS.token, GROK_OAUTH_KEYS.error]);
  await chrome.tabs.create({ url: authURL, active: true });
  return authURL;
}

function grokTokenError(status, body) {
  try {
    const data = JSON.parse(body);
    return data.error_description || data.error || `HTTP ${status}`;
  } catch {
    return body.slice(0, 160) || `HTTP ${status}`;
  }
}

async function exchangeGrokAuthorizationCode(rawValue) {
  const stored = await chrome.storage.session.get([
    GROK_OAUTH_KEYS.oauthVerifier,
    GROK_OAUTH_KEYS.oauthState,
    GROK_OAUTH_KEYS.exchanging
  ]);
  if (stored[GROK_OAUTH_KEYS.exchanging]) return;
  const verifier = stored[GROK_OAUTH_KEYS.oauthVerifier];
  const expectedState = stored[GROK_OAUTH_KEYS.oauthState];
  if (!verifier || !expectedState) throw new Error('请先生成 Grok 授权 URL');

  const callback = GrokOAuth.extractAuthorizationCode(rawValue, expectedState);
  if (!callback?.code) throw new Error('没有找到有效的 Grok authorization code');
  await chrome.storage.session.set({ [GROK_OAUTH_KEYS.exchanging]: true });

  try {
    const response = await fetch(GrokOAuth.TOKEN_URL, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: GrokOAuth.CLIENT_ID,
        code: callback.code,
        redirect_uri: GrokOAuth.REDIRECT_URI,
        code_verifier: verifier
      }).toString()
    });
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`Grok Token 交换失败：${grokTokenError(response.status, body)}`);
    }
    const parsed = GrokOAuth.parseTokenResponse(body);
    if (!parsed) throw new Error('Grok Token 响应缺少 access_token');

    const identity = GrokOAuth.decodeIDToken(parsed.id_token);
    const capturedAt = new Date();
    const token = {
      provider: 'grok',
      ...parsed,
      email: identity.email,
      name: identity.name,
      captured_at: capturedAt.toISOString(),
      expires_at: parsed.expires_in
        ? new Date(capturedAt.getTime() + parsed.expires_in * 1000).toISOString()
        : '',
      client_id: GrokOAuth.CLIENT_ID,
      redirect_uri: GrokOAuth.REDIRECT_URI,
      token_url: GrokOAuth.TOKEN_URL
    };
    await chrome.storage.session.set({
      [GROK_OAUTH_KEYS.token]: token,
      [GROK_OAUTH_KEYS.error]: '',
      [GROK_OAUTH_KEYS.exchanging]: false
    });
    await chrome.storage.session.remove([
      GROK_OAUTH_KEYS.oauthVerifier,
      GROK_OAUTH_KEYS.oauthState,
      GROK_OAUTH_KEYS.oauthStartedAt
    ]);
    return token;
  } catch (error) {
    await chrome.storage.session.set({
      [GROK_OAUTH_KEYS.error]: error.message,
      [GROK_OAUTH_KEYS.exchanging]: false
    });
    throw error;
  }
}

async function getGrokState() {
  const state = await chrome.storage.session.get(Object.values(GROK_OAUTH_KEYS));
  return {
    capturedToken: state[GROK_OAUTH_KEYS.token] || null,
    error: state[GROK_OAUTH_KEYS.error] || '',
    oauthAuthorizeURL: state[GROK_OAUTH_KEYS.oauthURL] || '',
    oauthPending: Boolean(state[GROK_OAUTH_KEYS.oauthState]),
    exchanging: Boolean(state[GROK_OAUTH_KEYS.exchanging])
  };
}

async function handleGrokCallbackURL(rawURL) {
  let url;
  try {
    url = new URL(rawURL);
  } catch {
    return;
  }
  if (!GrokOAuth.isCallbackURL(url)) return;
  const code = url.searchParams.get('code');
  if (!code) {
    const oauthError = url.searchParams.get('error');
    if (oauthError) {
      await chrome.storage.session.set({
        [GROK_OAUTH_KEYS.error]: `Grok 授权失败：${oauthError}`
      });
    }
    return;
  }
  const codeKey = code.slice(0, 40);
  if (handledGrokCodes.has(codeKey)) return;
  handledGrokCodes.add(codeKey);
  setTimeout(() => handledGrokCodes.delete(codeKey), 120000);
  try {
    await exchangeGrokAuthorizationCode(rawURL);
    notify('Grok Token 已获取', '点击扩展图标查看并复制');
  } catch (error) {
    notify('Grok Token 获取失败', error.message.slice(0, 100));
  }
}

function notify(title, message) {
  chrome.notifications.create('oai'+Date.now(), {
    type:'basic', iconUrl:'assets/icons/icon48.png', title, message
  });
}

chrome.runtime.onMessage.addListener((msg, sender, send) => {
  run(msg, sender).then(send).catch(e => send({ ok:false, error:e.message }));
  return true;
});

async function run(msg, sender) {
  switch (msg.type) {

    // ── 路径 A：插件主动发起授权 ──
    // forceNew=true 时强制刷新 PKCE（popup 点「重新生成」时用）
    case 'START_AUTH': {
      const url = await buildAuthURL(msg.forceNew || false);
      await chrome.tabs.create({ url });
      return { ok: true, url };
    }

    // ── 仅获取授权 URL，不打开新标签（popup 展示用）──
    case 'GET_AUTH_URL': {
      const url = await buildAuthURL(msg.forceNew || false);
      return { ok: true, url };
    }

    // ── 路径 B：content.js 从页面捕获到完整 Token ──
    case 'TOKEN_FROM_PAGE': {
      if (!msg.data || !msg.data.access_token) return { ok:false };
      const entry = await storeToken(msg.data, 'page_capture');
      if (entry) notify('✅ 已从页面捕获 Token！','点击插件图标查看并导出');
      return { ok: !!entry };
    }

    // ── 路径 B 辅助：content.js 捕获到回调 code ──
    case 'CALLBACK_CODE': {
      if (!msg.code) return { ok:false };
      if (handledCodes.has(msg.code.slice(0,30))) return { ok:true };
      handledCodes.add(msg.code.slice(0,30));
      setTimeout(() => handledCodes.delete(msg.code.slice(0,30)), 120000);
      await doExchange(msg.code);
      return { ok:true };
    }

    // ── Popup 请求 ──
    case 'GET_TOKENS': {
      const r = await chrome.storage.local.get(['tokens','pendingCode','pendingVerifier']);
      return { ok:true, tokens:r.tokens||[], pendingCode:r.pendingCode||'', pendingVerifier:r.pendingVerifier||'' };
    }

    case 'MANUAL_EXCHANGE': {
      if (!msg.code || !msg.verifier) throw new Error('code 和 verifier 均必填');
      const data = await exchangeToken(msg.code, msg.verifier);
      await storeToken(data, 'manual');
      await chrome.storage.local.remove(['pendingCode','pendingVerifier']);
      return { ok:true };
    }

    case 'IMPORT_CHATGPT_SESSION': {
      const result = await importChatGPTSession(msg.payload);
      if (msg.openChatGPT) await chrome.tabs.create({ url: CHATGPT_URL });
      notify('ChatGPT session 已导入', result.email || 'Cookie 已写入 chatgpt.com');
      return result;
    }

    case 'IMPORT_GROK_SSO': {
      const result = await importGrokSSO(msg.payload);
      if (msg.openGrok) await chrome.tabs.create({ url: GROK_URL });
      notify('Grok SSO 已导入', result.email || 'Cookie 已写入 grok.com');
      return result;
    }

    case 'CAPTURE_CREDENTIALS': {
      const provider = msg.provider || 'all';
      if (!['all', 'openai', 'claude', 'grok'].includes(provider)) throw new Error('无效的 provider');
      const result = await captureCredentials(provider);
      return { ok: true, ...result };
    }

    case 'IMPORT_CLAUDE_SESSION': {
      const result = await importClaudeSession(msg.payload);
      if (msg.openClaude) await chrome.tabs.create({ url: CLAUDE_COOKIE_URLS[0] });
      notify('Claude session 已导入', 'Cookie 已写入 Claude');
      return result;
    }

    case 'CLEAR_TOKENS': {
      tokens = [];
      await chrome.storage.local.set({ tokens:[] });
      setBadge(0);
      return { ok:true };
    }

    // ── Google One / Gemini 订阅：多账户列表与精准切换 ──
    case 'GOOGLE_LIST_ACCOUNTS': {
      const result = await GoogleCreds.listAccounts();
      return { ok: true, ...result };
    }

    case 'GOOGLE_SWITCH_ACCOUNT': {
      if (!msg.account) throw new Error('请先选择目标 Google 账号');
      const result = await GoogleCreds.switchAccount(msg.account, {
        syncTabs: msg.syncTabs !== false,
        openSites: msg.openSites,
        openLoginIfNeeded: Boolean(msg.openLoginIfNeeded),
      });
      return result;
    }

    // ── Google One / Gemini 订阅：一键取 Cookie ──
    case 'GOOGLE_CAPTURE_CREDENTIALS': {
      const payload = await GoogleCreds.capture({
        script: msg.script,
        account: msg.account || null,
        switchBeforeCapture: msg.switchBeforeCapture !== false,
        syncTabs: Boolean(msg.syncTabs),
      });
      return { ok: true, ...payload };
    }

    // 探测各站点登录态（优先读标签页真实上下文，无标签页才退 fetch）
    case 'GOOGLE_PROBE_SITES': {
      if (msg.reset) GoogleCreds.resetProbeCache();
      const sites = await GoogleCreds.probeSites(msg.sites, { force: Boolean(msg.reset) });
      return { ok: true, sites };
    }

    // 主动打开缺的站点（支持按选中 Google 账号精准定位 authuser）
    case 'GOOGLE_OPEN_SITES': {
      const opened = await GoogleCreds.openSites(msg.sites || ['accounts', 'play', 'one'], {
        account: msg.account || null,
      });
      return { ok: true, opened };
    }

    // 一条龙：体检 -> 缺就开 -> 回来报告
    case 'GOOGLE_ENSURE_COMPLETE': {
      const result = await GoogleCreds.ensureComplete();
      return { ok: true, ...result };
    }

    case 'GOOGLE_LAST_EXPORT':
      return { ok: true, info: await GoogleCreds.getLastExport() };

    case 'GOOGLE_PROBE':
      return {
        ok: true,
        state: await GoogleCreds.probe({
          account: msg.account || null,
          authuser: msg.authuser,
        }),
      };

    // ── Google One / Gemini 订阅：Cookie 注入登录 ──
    case 'GOOGLE_INJECT_COOKIES': {
      const parsed = GoogleCreds.parseCookieInput(msg.payload);
      if (!parsed.length) throw new Error('没解析出任何 Cookie');
      const result = await GoogleCreds.installCookies(parsed, {
        clearFirst: msg.clearFirst !== false
      });
      let opened = false;
      if (msg.openTarget) {
        const target = msg.openTarget === 'subscriptions'
          ? 'https://play.google.com/store/account/subscriptions'
          : msg.openTarget === 'gemini' ? 'https://gemini.google.com/app'
            : 'https://one.google.com/u/0/ai';
        await chrome.tabs.create({ url: target });
        opened = true;
      }
      if (result.ok) {
        notify('Google Cookie 已注入', `${result.written.length} 条 · 回滚快照 ${result.backupCount} 条`);
      }
      return { ok: result.ok, ...result, opened, parsedCount: parsed.length };
    }

    case 'GOOGLE_BACKUP_INFO':
      return { ok: true, info: await GoogleCreds.getBackupInfo() };

    case 'GOOGLE_RESTORE_BACKUP': {
      const result = await GoogleCreds.restoreBackup();
      notify('Google 登录态已回滚', `${result.restored} 条 Cookie 已恢复`);
      return { ok: result.ok, ...result };
    }

    case 'GOOGLE_CLEAR_BACKUP':
      await GoogleCreds.clearBackup();
      return { ok: true };

    case 'CLEAR_PENDING':
      await chrome.storage.local.remove(['pendingCode','pendingVerifier']);
      return { ok:true };

    // ── 只打开 URL（不重新生成 PKCE）──
    case 'OPEN_URL': {
      if (!msg.url) throw new Error('No URL');
      await chrome.tabs.create({ url: msg.url });
      return { ok: true };
    }

    // ── 返回当前 session 里的 verifier（供 popup 填入手动换取框）──
    case 'GET_VERIFIER': {
      const s = await chrome.storage.session.get('pkce_verifier');
      return { ok: true, verifier: s.pkce_verifier || '' };
    }

    case 'CLAUDE_GET_STATE':
      return { ok: true, state: await getClaudeState() };

    case 'CLAUDE_GENERATE_AUTH':
      return { ok: true, url: await generateClaudeAuthorizationURL() };

    case 'CLAUDE_EXCHANGE':
    case 'CLAUDE_CALLBACK_CANDIDATE':
      await exchangeClaudeAuthorizationCode(msg.value);
      return { ok: true };

    case 'CLAUDE_CAPTURE_START':
      await startClaudeCapture();
      return { ok: true };

    case 'CLAUDE_CAPTURE_STOP':
      await stopClaudeCapture();
      return { ok: true };

    case 'CLAUDE_CLEAR':
      await stopClaudeCapture();
      await chrome.storage.session.remove([
        CLAUDE_KEYS.token,
        CLAUDE_KEYS.error,
        CLAUDE_KEYS.oauthVerifier,
        CLAUDE_KEYS.oauthState,
        CLAUDE_KEYS.oauthURL,
        CLAUDE_KEYS.oauthStartedAt,
        CLAUDE_KEYS.exchanging
      ]);
      return { ok: true };

    case 'ANTIGRAVITY_GET_STATE':
      return { ok: true, state: await getAntigravityState() };

    case 'ANTIGRAVITY_GENERATE_AUTH':
      return {
        ok: true,
        url: await generateAntigravityAuthorizationURL()
      };

    case 'ANTIGRAVITY_EXCHANGE':
      await exchangeAntigravityAuthorizationCode(msg.value);
      return { ok: true };

    case 'ANTIGRAVITY_CLEAR':
      await chrome.storage.session.remove(Object.values(ANTIGRAVITY_KEYS));
      return { ok: true };

    case 'GROK_GET_STATE':
      return { ok: true, state: await getGrokState() };

    case 'GROK_GENERATE_AUTH':
      return { ok: true, url: await generateGrokAuthorizationURL() };

    case 'GROK_EXCHANGE':
      await exchangeGrokAuthorizationCode(msg.value);
      return { ok: true };

    case 'GROK_CLEAR':
      await chrome.storage.session.remove(Object.values(GROK_OAUTH_KEYS));
      return { ok: true };

    default: throw new Error('Unknown: '+msg.type);
  }
}

// ================================================================
// 初始化
// ================================================================
chrome.runtime.onInstalled.addListener(loadTokens);
chrome.runtime.onStartup.addListener(loadTokens);
loadTokens();

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && !tab.url) return;
  chrome.storage.session.get(CLAUDE_KEYS.active).then(stored => {
    if (!stored[CLAUDE_KEYS.active]) return;
    claudeAttachQueue = claudeAttachQueue.then(
      () => attachClaudeTab(tabId, changeInfo.url || tab.url)
    );
  });
});

chrome.debugger.onEvent.addListener((debuggee, method, params) => {
  if (method === 'Network.responseReceived') {
    const sourceURL = params?.response?.url || '';
    if (ClaudeOAuthTokenParser.isClaudeTokenEndpoint(sourceURL)) {
      claudePendingTokenRequests.set(`${debuggee.tabId}:${params.requestId}`, sourceURL);
    }
  }
  if (method === 'Network.loadingFinished') {
    const key = `${debuggee.tabId}:${params.requestId}`;
    const sourceURL = claudePendingTokenRequests.get(key);
    if (sourceURL) {
      claudePendingTokenRequests.delete(key);
      void captureClaudeResponseBody(debuggee, params.requestId, sourceURL);
    }
  }
  if (method === 'Network.loadingFailed') {
    claudePendingTokenRequests.delete(`${debuggee.tabId}:${params.requestId}`);
  }
});

chrome.debugger.onDetach.addListener(debuggee => {
  if (!Number.isInteger(debuggee.tabId)) return;
  void getClaudeAttachedTabs().then(tabIds => (
    setClaudeAttachedTabs(tabIds.filter(tabId => tabId !== debuggee.tabId))
  ));
});

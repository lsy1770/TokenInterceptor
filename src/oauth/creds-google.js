/* ============================================================
 * creds-google.js — Google One / Gemini 订阅凭据导出与 Cookie 注入
 *
 * 两件事：
 *   1) 一键导出「取消订阅所需的最小 Cookie 集」（Netscape cookies.txt / header 串 / JSON / Python）
 *      —— 对齐 workbench 里 google_one_daichong.py 的客户端要求：
 *         SAPISID（或 __Secure-1PAPISID / __Secure-3PAPISID，用来算 SAPISIDHASH）
 *         + SID/HSID/SSID/APISID（Google 账号的强会话）
 *         + Gemini / Play / One 三端的页面会话
 *   2) 把一份 Cookie 自动写回浏览器，实现「注入登录」，落库前先备份当前登录态，支持回滚
 * ============================================================ */
'use strict';

const GoogleCreds = (() => {

  // ---------------------------------------------------------------
  // 常量
  // ---------------------------------------------------------------

  // 强会话校验：缺了这几个，SAPISIDHASH 签出来也过不了 401
  const AUTH_CORE_NAMES = ['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID', 'APISID'];

  // 取消订阅只要签名材料（SAPISID 系）+ 账号强会话（SID/HSID/SSID）；
  // __Secure-1PSID* 这类轮换 token 只做附加导出，不参与“是否齐备”的判定。
  const CREDENTIAL_NAMES = [
    'SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID', 'APISID',
    'SID', 'HSID', 'SSID',
    '__Secure-1PSID', '__Secure-3PSID',
    '__Secure-1PSIDTS', '__Secure-3PSIDTS',
    'LSID', '__Host-1PLSID', '__Host-3PLSID', '__Host-GAPS',
  ];

  // 取消订阅阶段真正会被服务端读到的作用域
  const DOMAIN_COOKIES = [
    { domain: 'play.google.com',   role: 'Play Store 订阅列表 / 取消续费（oC6RJb · UN6cfe · ekQxif · pHecBc）' },
    { domain: 'one.google.com',    role: 'Google One 套餐页（bTEHyc 购买意图 / GI6Jdd）' },
    { domain: 'accounts.google.com', role: 'Google 账号强会话（SID/HSID/SSID/SAPISID）' },
  ];

  // 注入时必须回写、用于「恢复上一账号」的名字前缀（Google 会用 __Secure-1PSID 这种）
  const BACKUP_PREFIX = '_gci_backup_';
  const BACKUP_KEY = 'googleCookieBackup';
  const LAST_EXPORT_KEY = 'lastGoogleCredsExport';
  const SELECTED_ACCOUNT_KEY = 'selectedGoogleAccount';

  const MAX_ACCOUNT_SLOTS = 32;
  const SLOT_PROBE_BATCH_SIZE = 4;

  const LIST_ACCOUNTS_ENDPOINTS = [
    {
      url: 'https://accounts.google.com/ListAccounts?gpsia=1&source=ogb&mo=1&json=standard',
      init: {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: ' ',
      },
    },
  ];

  const IGNORED_EMAIL_PATTERN = /^(?:no-?reply|support|help|admin|info|privacy|press|sales|security)@|@(?:example\.com|w3\.org|schema\.org|googleapis\.com)$/i;

  const FLOW_MAIN_NAMES = new Set([
    'SID', 'HSID', 'SSID', 'APISID', 'SAPISID',
    '__Secure-1PSID', '__Secure-3PSID', '__Secure-1PAPISID', '__Secure-3PAPISID',
    '__Secure-1PSIDTS', '__Secure-3PSIDTS', '__Host-3PLSID', '__Host-GAPS',
    'LSID', '__Host-1PLSID',
  ]);

  // Google 现在主要发 __Secure-1PSID / __Secure-3PSID 两个影子会话，
  // 很多账号根本不会下发 SID / HSID，所以缺它们只标「degraded」，不直接判死。
  const STRONG_SESSION_NAMES = ['SID', 'HSID', 'SSID'];

  // 这几个缺了就会让 play.google.com / one.google.com / payments.google.com 掉到登录页。
  // 实测：SID + HSID 共 170 字符，决定 Play 能不能用。
  const CRITICAL_COOKIE_NAMES = [
    'SID', 'HSID', 'SSID', 'APISID', 'SAPISID',
    '__Secure-1PSID', '__Secure-3PSID',
    '__Secure-1PAPISID', '__Secure-3PAPISID',
  ];

  // Google 实时会话校验令牌（任一存在即可）
  const SESSION_CHECK_COOKIE_NAMES = [
    'SIDCC', '__Secure-1PSIDCC', '__Secure-3PSIDCC',
  ];

  // 需要登录态的站点点位（用于自动补全：打开这些站点让浏览器自己种 cookie）
  //
  // 硬性约束：这里只能放「能在标签页里直接打开并渲染」的页面地址。
  // accounts.google.com/ListAccounts 这类接口端点（返回 )]}' 开头的 proto 文本、
  // 且要求 x-requested-with: XmlHttpRequest）永远不能放进来 —— 浏览器导航打开只会得到 400。
  // SID / HSID 不需要打接口：只要在任意 Google 站点走一遍正常登录，Set-Cookie 就会下发。
  const SITE_TARGETS = [
    {
      key: 'accounts',
      // 登录入口专用：登录完成后 myaccount / play / one 的会话会一并建立，
      // SID / HSID / LSID 也随之下发。不要用 myaccount.google.com 当打开地址 ——
      // 未登录时它会 302 到 ServiceLogin，绕一圈还容易触发限流。
      url: 'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fmyaccount.google.com%2F',
      host: 'accounts.google.com',
      label: 'Google 账号登录页',
      why: '统一登录入口（获取 SID / HSID / SSID / SAPISID 与 accounts 域 LSID）',
      probe: /@[a-z0-9.-]+\.[a-z]{2,}/i,
      autoOpen: true,
      allowLoginPage: true,  // 它本身就是登录入口，rejectOpenReason 要放行
      skipProbe: true,     // 它本身就是登录页，探测没有意义（会把登录页误判成未登录的死循环）
    },
    {
      key: 'play',
      url: 'https://play.google.com/store/account/subscriptions',
      host: 'play.google.com',
      label: 'Google Play 订阅页',
      why: 'Play 订阅页（获取 play.google.com 域 OSID / __Secure-OSID，查订阅与自动取消必需）',
      probe: /SNlM0e\\?"\s*:/,
      autoOpen: true,
    },
    {
      key: 'one',
      url: 'https://one.google.com/u/0/ai',
      host: 'one.google.com',
      label: 'Google One 套餐页',
      why: 'Google One 套餐页（刷新 SIDCC 会话校验令牌与开通结算入口）',
      probe: /SNlM0e\\?"\s*:/,
      autoOpen: true,
    },
    {
      key: 'payments',
      url: 'https://payments.google.com/gp/w/u/0/home/paymentmethods',
      host: 'payments.google.com',
      label: 'Google Payments 付款方式',
      why: 'Google 付款中心（绑卡与解绑卡相关）',
      probe: /payment|instrument|b3-/i,
      autoOpen: true,
      skipProbe: true,
    },
    {
      key: 'gemini',
      url: 'https://gemini.google.com/app',
      host: 'gemini.google.com',
      label: 'Gemini 应用页',
      why: 'Gemini 应用页（可选参考）',
      probe: /SNlM0e\\?"\s*:/,
      autoOpen: true,
    },
  ];

  // 探测节流：同站点 60s 内不重复打，两次探测之间至少间隔 1.5s
  const PROBE_CACHE_MS = 60_000;
  const PROBE_MIN_GAP_MS = 1500;
  const probeCache = new Map();   // key -> { at, result }
  let lastProbeAt = 0;

  // 绝对不能当页面打开的内部端点（防止以后误加进 SITE_TARGETS）
  const NON_NAVIGABLE_PATTERNS = [
    /ListAccounts/i,
    /batchexecute/i,
    /\/batch(?:exec)?(?:[/?]|$)/i,
    /\/_\/[A-Za-z]+\/data\//i,
    /\/v3\/signin\//i,
    /RotateCookies/i,
  ];

  // 判定「页面是应用页还是登录页」——和 Python 端 detect_login_page 保持一致
  const LOGGED_OUT_MARKERS = [
    '/v3/signin/_/AccountsSignInUi',
    'Im6cmf":"/v3/signin',
    'accounts.google.com/v3/signin',
    'ServiceLogin',
  ];

  /**
   * 校验一个 URL 能不能塞进标签页打开。
   * 返回 '' 表示可以，否则返回拒绝原因。
   */
  function rejectOpenReason(url, { allowLoginPage = false } = {}) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return 'URL 非法';
    }
    if (parsed.protocol !== 'https:') return '只允许 https';
    for (const pattern of NON_NAVIGABLE_PATTERNS) {
      if (pattern.test(parsed.pathname) || pattern.test(parsed.search)) {
        return `这是内部接口端点（命中 ${pattern}），浏览器打开只会得到 400/404`;
      }
    }
    if (!allowLoginPage) {
      // 登录入口本身就是允许打开的（accounts 点位用），其他点位不应指向登录页
      if (/ServiceLogin|AccountChooser|\/v3\/signin/i.test(parsed.pathname + parsed.search)) {
        return '这是登录跳转地址，只允许 accounts 点位使用';
      }
    }
    return '';
  }

  // ---------------------------------------------------------------
  // 基础工具
  // ---------------------------------------------------------------

  function cookiesGetAll(details) {
    return new Promise((resolve, reject) => {
      if (!chrome.cookies) return reject(new Error('缺少 cookies 权限，请重新加载扩展'));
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
        if (err) reject(new Error(err.message)); else resolve(cookie || null);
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
      chrome.cookies.remove(details, () => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message)); else resolve(true);
      });
    });
  }

  function isSameSiteSupported(value) {
    return ['no_restriction', 'lax', 'strict', 'unspecified'].includes(value);
  }

  // 找登录页标记
  function detectLoginPage(html) {
    const text = String(html || '');
    for (const marker of LOGGED_OUT_MARKERS) {
      if (text.includes(marker)) return marker;
    }
    if (/"S06Grb"\s*:\s*""/.test(text) && /accounts\.google\.com\/(v3\/signin|ServiceLogin)/.test(text)) {
      return 'signin-link + empty gaia';
    }
    return '';
  }

  function toChromeSameSite(raw) {
    if (!raw) return 'unspecified';
    const v = String(raw).toLowerCase();
    if (v === 'none' || v === 'no_restriction') return 'no_restriction';
    if (v === 'lax') return 'lax';
    if (v === 'strict') return 'strict';
    return 'unspecified';
  }

  function normalizeDomain(domain) {
    const d = String(domain || '').trim().toLowerCase().replace(/^\./, '');
    return d || '';
  }

  // Google 的 domain cookie 至少要挂在 google.com 这一级，否则子域读不到
  function isGoogleDomain(domain) {
    const d = normalizeDomain(domain);
    return d === 'google.com' || d.endsWith('.google.com');
  }

  // Chrome 对 SameSite=None 的 cookie 强制要求 Secure，Python 侧无所谓
  function buildSetDetails(cookie) {
    const domain = normalizeDomain(cookie.domain);
    const sameSite = isSameSiteSupported(toChromeSameSite(cookie.sameSite))
      ? toChromeSameSite(cookie.sameSite) : 'unspecified';
    const secure = Boolean(cookie.secure) || sameSite === 'no_restriction';
    const details = {
      url: `https://${domain.replace(/^\./, '')}${cookie.path || '/'}`,
      name: cookie.name,
      value: cookie.value,
      path: cookie.path || '/',
      secure,
      httpOnly: Boolean(cookie.httpOnly),
      sameSite,
    };
    // 只对 google.com 这一级下 domain cookie；host-only 的走 url 默认
    if (cookie.hostOnly === false && isGoogleDomain(domain)) {
      details.domain = '.' + domain;
    }
    const exp = Number(cookie.expirationDate);
    if (cookie.session) {
      details.expirationDate = undefined;
    } else if (Number.isFinite(exp) && exp > Date.now() / 1000) {
      details.expirationDate = Math.floor(exp);
    } else {
      details.expirationDate = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
    }
    return details;
  }

  // ---------------------------------------------------------------
  // 1) 导出
  // ---------------------------------------------------------------

  async function collectAll() {
    // The domain filter includes subdomains, host-only and HttpOnly cookies on every path.
    const cookies = await cookiesGetAll({ domain: 'google.com' });
    return cookies.sort((a, b) => {
      const d = normalizeDomain(a.domain).localeCompare(normalizeDomain(b.domain));
      return d !== 0 ? d : a.name.localeCompare(b.name);
    });
  }

  function pickCredentials(cookies) {
    const out = {};
    for (const name of CREDENTIAL_NAMES) {
      const hit = cookies.find(c => c.name === name
        && /(^|\.)google\.com$/.test(normalizeDomain(c.domain)));
      if (hit) out[name] = hit.value;
    }
    return out;
  }

  function classify(cookies) {
    const groups = {};
    for (const c of cookies) {
      const d = normalizeDomain(c.domain);
      const bucket = d.includes('accounts.google.com') ? 'accounts'
        : d.includes('play.google.com') ? 'play'
          : d.includes('one.google.com') ? 'one'
            : d.includes('gemini.google.com') ? 'gemini'
              : d.includes('payments.google.com') ? 'payments'
                : d.includes('www.google.com') ? 'www'
                  : d === 'google.com' || d.endsWith('.google.com') ? 'google' : 'other';
      (groups[bucket] = groups[bucket] || []).push(c.name);
    }
    for (const key of Object.keys(groups)) groups[key] = [...new Set(groups[key])].sort();
    return groups;
  }

  function toCookieHeader(cookies) {
    // 只输出 .google.com 级的 domain cookie。
    //
    // 注意：这是**有损**导出。play.google.com / one.google.com 的 host-only cookie
    // （__Secure-OSID、OSID）不会进来，但 Play 少了它们会直接掉登录页。
    // 要喂给 google_one_daichong.py，请用带 domain 的 JSON 导出，
    // 那边的 CookieJar 会按 host 分别下发；这里只适合快速肉眼检查账号级 cookie。
    return cookies
      .filter(c => !c.hostOnly && /(^|\.)google\.com$/.test(normalizeDomain(c.domain)))
      .map(c => `${c.name}=${c.value}`)
      .join('; ');
  }

  function toNetscape(cookies, meta = null) {
    const account = meta && meta.account ? meta.account : null;
    const lines = [
      '# Netscape HTTP Cookie File',
      '# 由 Token Interceptor 导出 — 供 google_one_daichong.py 使用',
      `# exported_at: ${new Date().toISOString()}`,
    ];
    if (account) {
      if (account.email) lines.push(`# account: ${account.email}`);
      if (Number.isInteger(account.authuser)) lines.push(`# authuser: ${account.authuser}`);
      if (account.gaia) lines.push(`# gaia: ${account.gaia}`);
    }
    lines.push('');
    for (const c of cookies) {
      const hostOnly = Boolean(c.hostOnly) || !String(c.domain || '').startsWith('.');
      const domain = normalizeDomain(c.domain);
      const secure = c.secure ? 'TRUE' : 'FALSE';
      const expires = c.session ? '0' : String(Math.floor(Number(c.expirationDate) || 0));
      lines.push([
        hostOnly ? domain : '.' + domain,
        hostOnly ? 'FALSE' : 'TRUE',
        c.path || '/',
        secure,
        expires,
        c.name,
        c.value,
      ].join('\t'));
    }
    return lines.join('\n') + '\n';
  }

  function toPythonLiteral(cookies, meta = null) {
    const account = meta && meta.account ? meta.account : null;
    const pairs = cookies.map(c => `    ("${normalizeDomain(c.domain)}", "${c.name}", "${String(c.value).replace(/"/g, '\\"')}"),`);
    const accountLines = account ? [
      `ACCOUNT_EMAIL = ${JSON.stringify(account.email || '')}`,
      `ACCOUNT_GAIA = ${JSON.stringify(account.gaia || '')}`,
      `AUTHUSER = ${Number.isInteger(account.authuser) ? account.authuser : 0}`,
      '',
    ] : [];
    const authUserHeaderHint = account && Number.isInteger(account.authuser)
      ? ['# 多账号场景请求头建议附带: {"X-Goog-AuthUser": str(AUTHUSER)}', '']
      : [];
    return [
      '# 贴进 google_one_daichong.py 的自定义 session 里即可',
      '#   from curl_cffi import requests as cffi_requests',
      '#   s = cffi_requests.Session(impersonate="chrome"); _install(s, COOKIES)',
      ...authUserHeaderHint,
      ...accountLines,
      'COOKIES = [',
      ...pairs,
      ']',
      '',
      'def _install(sess, cookies):',
      '    """去掉 chunk 分片后整体灌进 session（不走 domain 校验）"""',
      '    for domain, name, value in cookies:',
      '        sess.cookies.set(name, value, domain=domain, path="/")',
      '    return sess',
      '',
      'SAPISID = next(v for d, n, v in COOKIES if n == "SAPISID")',
      '',
      'def sapisidhash(sapisid, origin="https://play.google.com"):',
      '    import hashlib, time',
      '    ts = int(time.time())',
      '    return "SAPISIDHASH %d_%s" % (ts, hashlib.sha1(f"{ts} {sapisid} {origin}".encode()).hexdigest())',
      '',
    ].join('\n');
  }

  function normalizeAuthuser(value) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    if (!Number.isInteger(num) || num < 0) return null;
    return num;
  }

  function buildSiteUrl(siteOrKey, account = null) {
    const site = typeof siteOrKey === 'string' ? siteByKey(siteOrKey) : siteOrKey;
    if (!site) return '';
    const authuser = normalizeAuthuser(account && account.authuser);
    const email = String((account && account.email) || '').trim();

    if (site.key === 'accounts') {
      if (email) {
        const cont = authuser !== null
          ? `https://myaccount.google.com/u/${authuser}/`
          : 'https://myaccount.google.com/';
        return `https://accounts.google.com/AccountChooser?Email=${encodeURIComponent(email)}&continue=${encodeURIComponent(cont)}`;
      }
      return site.url;
    }
    if (authuser === null) return site.url;
    if (site.key === 'play') {
      return `https://play.google.com/store/account/subscriptions?authuser=${authuser}`;
    }
    if (site.key === 'one') {
      return `https://one.google.com/u/${authuser}/ai`;
    }
    if (site.key === 'payments') {
      return `https://payments.google.com/gp/w/u/${authuser}/home/paymentmethods`;
    }
    if (site.key === 'gemini') {
      return `https://gemini.google.com/u/${authuser}/app`;
    }
    return site.url;
  }

  function parseListAccountsResponse(rawText) {
    let text = String(rawText || '').trim();
    if (!text) return [];
    // Google XSSI 防护前缀：)]}'\n
    text = text.replace(/^\)\]\}'\s*/, '');
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      try {
        const unescaped = text.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => (
          String.fromCharCode(parseInt(hex, 16))
        ));
        parsed = JSON.parse(unescaped);
      } catch {
        return [];
      }
    }
    let rows = [];
    if (Array.isArray(parsed)) {
      if (parsed[0] === 'gaia.l.a.r' && Array.isArray(parsed[1])) {
        rows = parsed[1];
      } else if (parsed.length && Array.isArray(parsed[0]) && parsed[0][0] === 'gaia.l.a') {
        rows = parsed;
      }
    }
    const seen = new Set();
    const accounts = [];
    let hasExplicitDefault = false;

    rows.forEach((row, index) => {
      if (!Array.isArray(row)) return;
      const email = typeof row[3] === 'string'
        ? row[3].trim()
        : (row.find(v => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) || '').trim();
      if (!email) return;
      const key = email.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);

      const name = typeof row[2] === 'string' ? row[2].trim() : '';
      const avatar = typeof row[4] === 'string' ? row[4].trim() : '';
      const gaiaRaw = row[10];
      const gaia = (typeof gaiaRaw === 'string' || typeof gaiaRaw === 'number')
        ? String(gaiaRaw).trim()
        : '';
      const validFlag = row[1] !== 0 && row[1] !== false;
      const signedIn = row[5] !== 0 && row[5] !== false && validFlag;
      const isDefault = row[6] === 1 || row[6] === true;
      if (isDefault) hasExplicitDefault = true;
      const needsReauth = row[7] === 1 || row[7] === true || !signedIn;
      const authuser = index;

      accounts.push({
        authuser,
        email,
        name,
        avatar,
        gaia,
        signedIn,
        isDefault,
        needsReauth,
        valid: signedIn && !needsReauth,
      });
    });

    if (!hasExplicitDefault && accounts.length) {
      accounts[0].isDefault = true;
    }
    return accounts;
  }

  function parsePlayActiveAccount(cookies) {
    const hit = (cookies || []).find(c => c && c.name === 'PLAY_ACTIVE_ACCOUNT' && c.value);
    if (!hit) return { raw: '', email: '', gaia: '' };
    let raw = String(hit.value);
    try { raw = decodeURIComponent(raw); } catch { /* ignore */ }
    const emailMatch = raw.match(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/);
    const gaiaMatch = raw.match(/\b(\d{15,25})\b/);
    return {
      raw,
      email: emailMatch ? emailMatch[1].toLowerCase() : '',
      gaia: gaiaMatch ? gaiaMatch[1] : '',
    };
  }

  function resolveAccount(target, accounts) {
    const list = Array.isArray(accounts) ? accounts : [];
    if (!list.length || target == null) return null;

    if (typeof target === 'number') {
      return list.find(a => a.authuser === target) || null;
    }
    if (typeof target === 'string') {
      const trimmed = target.trim();
      if (!trimmed) return null;
      if (/^\d+$/.test(trimmed)) {
        const byGaia = list.find(a => a.gaia && a.gaia === trimmed);
        if (byGaia) return byGaia;
        const idx = Number(trimmed);
        return list.find(a => a.authuser === idx) || null;
      }
      const lower = trimmed.toLowerCase();
      return list.find(a => String(a.email || '').toLowerCase() === lower) || null;
    }
    if (typeof target === 'object') {
      const gaia = String(target.gaia || '').trim();
      if (gaia) {
        const hit = list.find(a => a.gaia && a.gaia === gaia);
        if (hit) return hit;
      }
      const email = String(target.email || '').trim().toLowerCase();
      if (email) {
        const hit = list.find(a => String(a.email || '').toLowerCase() === email);
        if (hit) return hit;
      }
      const idx = normalizeAuthuser(target.authuser);
      if (idx !== null) {
        return list.find(a => a.authuser === idx) || null;
      }
    }
    return null;
  }

  function verifyAccountIdentity(expectedAccount, probed) {
    if (!expectedAccount || !probed) {
      return { matched: false, mismatch: false, reason: '' };
    }
    const expGaia = String(expectedAccount.gaia || '').trim();
    const gotGaia = String(probed.gaia || '').trim();
    if (expGaia && gotGaia) {
      if (expGaia === gotGaia) return { matched: true, mismatch: false, reason: 'gaia' };
      return {
        matched: false,
        mismatch: true,
        reason: `GAIA 不匹配（期望 ${expGaia}，实际返回 ${gotGaia}）`,
      };
    }
    const expEmail = String(expectedAccount.email || '').trim().toLowerCase();
    const gotEmail = String(probed.email || '').trim().toLowerCase();
    if (expEmail && gotEmail) {
      if (expEmail === gotEmail) return { matched: true, mismatch: false, reason: 'email' };
      return {
        matched: false,
        mismatch: true,
        reason: `邮箱不匹配（期望 ${expectedAccount.email}，实际返回 ${probed.email}）`,
      };
    }
    return { matched: false, mismatch: false, reason: '' };
  }

  async function getSelectedAccount() {
    if (!chrome.storage || !chrome.storage.local || !chrome.storage.local.get) return null;
    const stored = await chrome.storage.local.get(SELECTED_ACCOUNT_KEY);
    return stored[SELECTED_ACCOUNT_KEY] || null;
  }

  async function setSelectedAccount(account) {
    if (!chrome.storage || !chrome.storage.local || !chrome.storage.local.set) return null;
    if (!account) {
      if (chrome.storage.local.remove) await chrome.storage.local.remove(SELECTED_ACCOUNT_KEY);
      return null;
    }
    const record = {
      authuser: normalizeAuthuser(account.authuser),
      email: String(account.email || '').trim(),
      name: String(account.name || '').trim(),
      gaia: String(account.gaia || '').trim(),
      isDefault: Boolean(account.isDefault),
      updatedAt: new Date().toISOString(),
    };
    await chrome.storage.local.set({ [SELECTED_ACCOUNT_KEY]: record });
    return record;
  }

  function extractUrlAuthuser(rawUrl) {
    if (!rawUrl) return null;
    try {
      const parsed = new URL(rawUrl);
      const q = parsed.searchParams.get('authuser');
      if (q !== null && /^\d+$/.test(q)) return Number(q);
      const m = parsed.pathname.match(/\/u\/(\d+)(?:\/|$)/);
      if (m) return Number(m[1]);
    } catch { /* ignore */ }
    return null;
  }

  function extractPageIdentity(html, finalUrl = '') {
    const text = String(html || '');
    const signal = (text.match(/(?:\\?"|\\x22)SNlM0e(?:\\?"|\\x22)\s*:\s*(?:\\?"|\\x22)([^"\\]+)/) || [])[1] || '';
    const gaia = (text.match(/(?:\\?"|\\x22)S06Grb(?:\\?"|\\x22)\s*:\s*(?:\\?"|\\x22)(\d{6,25})(?:\\?"|\\x22)/) || [])[1] || '';

    // Google WIZ 页面标准字段：oPEP7c 为当前登录用户的精确邮箱
    let email = (text.match(/(?:\\?"|\\x22)oPEP7c(?:\\?"|\\x22)\s*:\s*(?:\\?"|\\x22)([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?:\\?"|\\x22)/) || [])[1] || '';
    if (!email) {
      const matches = text.matchAll(/(?:\\?"|\\x22)([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?:\\?"|\\x22)/g);
      for (const m of matches) {
        const candidate = m[1];
        if (!IGNORED_EMAIL_PATTERN.test(candidate)) {
          email = candidate;
          break;
        }
      }
    }

    const signinRedirect = /accounts\.google\.com\/(v3\/signin|ServiceLogin|AccountChooser|InteractiveLogin)/i.test(String(finalUrl || ''));
    // 注意：已登录的 myaccount / one / play 页面本身往往带有「添加其他账号」的 ServiceLogin 链接，
    // 不能用简单的 text.includes('ServiceLogin') 判未登录，只识别真正的 AccountsSignInUi 页面！
    const isSignInUi = text.includes('/v3/signin/_/AccountsSignInUi')
      || text.includes('Im6cmf":"/v3/signin');
    const urlAuthuser = extractUrlAuthuser(finalUrl);
    const loggedIn = !signinRedirect && !isSignInUi && (Boolean(gaia) || (Boolean(signal) && Boolean(email)));

    return {
      signal,
      gaia,
      email,
      urlAuthuser,
      signinRedirect,
      loginMarker: isSignInUi ? 'AccountsSignInUi' : '',
      loggedIn,
      finalUrl: String(finalUrl || ''),
    };
  }

  function parseAccountChooserHtml(html) {
    const text = String(html || '');
    if (!text) return [];

    // 若页面直接内嵌了 gaia.l.a.r 结构，优先复用标准解析器
    const gaiaBlock = text.match(/\[\s*(?:\\x22|")gaia\.l\.a\.r(?:\\x22|")[\s\S]{10,20000}?\]\s*\]/);
    if (gaiaBlock) {
      const parsed = parseListAccountsResponse(gaiaBlock[0]);
      if (parsed.length) return parsed;
    }

    const seen = new Set();
    const out = [];
    const attrMatches = text.matchAll(/data-(?:identifier|email)=["']([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})["']/gi);
    for (const m of attrMatches) {
      const email = m[1].trim();
      const key = email.toLowerCase();
      if (!email || seen.has(key) || IGNORED_EMAIL_PATTERN.test(email)) continue;
      seen.add(key);
      out.push({ email, name: '', gaia: '' });
    }
    return out;
  }

  async function listAccountsViaOpenTab() {
    if (!chrome.tabs || !chrome.tabs.query || !chrome.scripting || !chrome.scripting.executeScript) {
      return [];
    }
    const tabs = await new Promise(resolve => {
      chrome.tabs.query({ url: 'https://accounts.google.com/*' }, list => {
        if (chrome.runtime.lastError) return resolve([]);
        resolve(list || []);
      });
    });
    const tab = (tabs || []).find(t => t && Number.isInteger(t.id));
    if (!tab) return [];

    const rawText = await new Promise(resolve => {
      chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: async () => {
          try {
            const res = await fetch('https://accounts.google.com/ListAccounts?gpsia=1&source=ogb&mo=1&json=standard', {
              method: 'POST',
              credentials: 'include',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: ' ',
            });
            if (!res.ok) return '';
            return await res.text();
          } catch {
            return '';
          }
        },
      }, results => {
        if (chrome.runtime.lastError) return resolve('');
        resolve((results && results[0] && results[0].result) || '');
      });
    });

    return rawText ? parseListAccountsResponse(rawText) : [];
  }

  async function probeAccountSlot(slotIndex) {
    // myaccount.google.com 对所有 Google 账号（含 Workspace / 无 Google One 账号）均有效，
    // 且不会因为地区/订阅资格跳到营销页；若未取到再回退 one.google.com。
    const candidates = [
      `https://myaccount.google.com/u/${slotIndex}/`,
      `https://one.google.com/u/${slotIndex}/ai`,
    ];

    let best = null;
    for (const url of candidates) {
      try {
        const res = await fetch(url, { credentials: 'include', redirect: 'follow' });
        const html = await res.text();
        const identity = extractPageIdentity(html, res.url || url);
        const item = {
          authuser: slotIndex,
          status: res.status,
          ...identity,
        };
        if (res.status === 429) {
          return { ...item, ratelimited: true };
        }
        // 若已重定向到登录页或跳回其它槽位（如 u/0），直接返回，无需继续请求兜底页
        if (identity.signinRedirect || (slotIndex > 0 && identity.urlAuthuser !== null && identity.urlAuthuser !== slotIndex)) {
          return item;
        }
        if (identity.email || identity.gaia) {
          return item;
        }
        best = item;
      } catch (e) {
        best = best || { authuser: slotIndex, error: e.message, loggedIn: false, email: '', gaia: '' };
      }
    }
    return best || { authuser: slotIndex, loggedIn: false, email: '', gaia: '' };
  }

  async function discoverAccountsBySlotProbing(options = {}) {
    const maxSlots = Number.isInteger(options.maxSlots) ? options.maxSlots : MAX_ACCOUNT_SLOTS;
    const batchSize = Number.isInteger(options.batchSize) ? options.batchSize : SLOT_PROBE_BATCH_SIZE;
    const accounts = [];
    const seenGaias = new Set();
    const seenEmails = new Set();
    let consecutiveMisses = 0;

    for (let start = 0; start < maxSlots; start += batchSize) {
      const indices = [];
      for (let i = start; i < Math.min(start + batchSize, maxSlots); i += 1) {
        indices.push(i);
      }
      const batchResults = await Promise.all(indices.map(idx => probeAccountSlot(idx)));

      let shouldStop = false;
      for (const slot of batchResults) {
        if (!slot || slot.ratelimited) {
          shouldStop = true;
          break;
        }

        // Google 对越界槽位（i > 0）通常会 302 回 u/0 或返回已出现过的默认账号
        if (slot.authuser > 0 && slot.urlAuthuser !== null && slot.urlAuthuser !== slot.authuser) {
          shouldStop = true;
          break;
        }

        const normEmail = String(slot.email || '').trim().toLowerCase();
        const normGaia = String(slot.gaia || '').trim();

        if ((normGaia && seenGaias.has(normGaia)) || (normEmail && seenEmails.has(normEmail))) {
          shouldStop = true;
          break;
        }

        if (!slot.loggedIn || (!normEmail && !normGaia)) {
          consecutiveMisses += 1;
          if (slot.authuser === 0 || consecutiveMisses >= 2) {
            shouldStop = true;
            break;
          }
          continue;
        }

        consecutiveMisses = 0;
        if (normGaia) seenGaias.add(normGaia);
        if (normEmail) seenEmails.add(normEmail);

        accounts.push({
          authuser: slot.authuser,
          email: slot.email || `Google 账号 (u/${slot.authuser})`,
          name: '',
          avatar: '',
          gaia: normGaia,
          signedIn: true,
          isDefault: slot.authuser === 0,
          needsReauth: false,
          valid: true,
        });
      }

      if (shouldStop) break;
    }

    return accounts;
  }

  async function listAccounts(options = {}) {
    let accounts = [];
    let source = '';
    let lastError = '';

    // 策略 1：若浏览器已打开 accounts.google.com 标签页，同源调用 ListAccounts（零 Origin 拦截，最全最快）
    try {
      const tabAccounts = await listAccountsViaOpenTab();
      if (tabAccounts.length) {
        accounts = tabAccounts;
        source = 'ListAccounts(tab)';
      }
    } catch (_) { /* ignore */ }

    // 策略 2：尝试 Service Worker 直连 ListAccounts
    if (!accounts.length) {
      for (const endpoint of LIST_ACCOUNTS_ENDPOINTS) {
        try {
          const res = await fetch(endpoint.url, endpoint.init);
          const text = await res.text();
          if (res.ok) {
            const parsed = parseListAccountsResponse(text);
            if (parsed.length) {
              accounts = parsed;
              source = 'ListAccounts';
              break;
            }
          } else {
            lastError = `ListAccounts HTTP ${res.status}`;
          }
        } catch (e) {
          lastError = e.message;
        }
      }
    }

    // 策略 3：并行多槽位探测（u/0, u/1, u/2, ...）——绕过扩展 POST Origin: chrome-extension:// 限制
    if (!accounts.length && options.fallbackProbe !== false) {
      try {
        const probedAccounts = await discoverAccountsBySlotProbing({
          maxSlots: options.maxSlots,
          batchSize: options.batchSize,
        });
        if (probedAccounts.length) {
          accounts = probedAccounts;
          source = 'multi_slot_probe';
        }
      } catch (e) {
        lastError = lastError || e.message;
      }
    }

    // 补充：若通过多槽位探测拿到账户，尝试用 AccountChooser 补充显示名（不阻塞失败）
    if (source === 'multi_slot_probe' && options.enrichFromChooser !== false) {
      try {
        const chooserRes = await fetch(
          'https://accounts.google.com/AccountChooser?continue=https%3A%2F%2Fone.google.com%2F',
          { credentials: 'include', redirect: 'follow' }
        );
        if (chooserRes.ok) {
          const chooserAccounts = parseAccountChooserHtml(await chooserRes.text());
          const byEmail = new Map(chooserAccounts.map(a => [a.email.toLowerCase(), a]));
          for (const acc of accounts) {
            const match = byEmail.get(String(acc.email || '').toLowerCase());
            if (match) {
              if (!acc.name && match.name) acc.name = match.name;
              if (!acc.gaia && match.gaia) acc.gaia = match.gaia;
            }
          }
        }
      } catch (_) { /* ignore */ }
    }

    // 标注当前 Play Store 活跃账号
    try {
      const cookies = await collectAll();
      const playActive = parsePlayActiveAccount(cookies);
      if (playActive.email || playActive.gaia) {
        for (const acc of accounts) {
          acc.isPlayActive = Boolean(
            (playActive.gaia && acc.gaia && acc.gaia === playActive.gaia)
            || (playActive.email && acc.email && acc.email.toLowerCase() === playActive.email)
          );
        }
      }
    } catch (_) { /* ignore */ }

    const stored = await getSelectedAccount().catch(() => null);
    let selected = resolveAccount(stored, accounts);
    if (!selected && accounts.length) {
      selected = accounts.find(a => a.isPlayActive && a.valid)
        || accounts.find(a => a.valid)
        || accounts[0];
    }

    return {
      accounts,
      selected,
      source: source || (accounts.length ? 'ListAccounts' : 'none'),
      fetchedAt: new Date().toISOString(),
      error: accounts.length ? '' : lastError,
    };
  }

  async function syncOpenGoogleTabs(account) {
    if (!chrome.tabs || !chrome.tabs.query || !chrome.tabs.update) return [];
    const tabs = await new Promise(resolve => {
      chrome.tabs.query({}, list => {
        if (chrome.runtime.lastError) return resolve([]);
        resolve(list || []);
      });
    });
    const hostToKey = {
      'play.google.com': 'play',
      'one.google.com': 'one',
      'payments.google.com': 'payments',
      'gemini.google.com': 'gemini',
    };
    const synced = [];
    for (const tab of tabs) {
      if (!tab || !tab.id || !tab.url) continue;
      let parsed;
      try { parsed = new URL(tab.url); } catch { continue; }
      const key = hostToKey[parsed.hostname];
      if (!key) continue;
      const targetUrl = buildSiteUrl(key, account);
      if (!targetUrl) continue;
      try {
        await new Promise((resolve, reject) => {
          chrome.tabs.update(tab.id, { url: targetUrl }, updated => {
            if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
            else resolve(updated);
          });
        });
        synced.push({ key, tabId: tab.id, url: targetUrl });
      } catch (_) { /* ignore single tab failure */ }
    }
    return synced;
  }

  async function switchAccount(target, options = {}) {
    const accounts = Array.isArray(options.accounts)
      ? options.accounts
      : (await listAccounts({ fallbackProbe: true })).accounts;

    const resolved = resolveAccount(target, accounts);
    if (!resolved) {
      const desc = typeof target === 'object'
        ? (target.email || target.gaia || `u/${target.authuser}`)
        : String(target ?? '');
      throw new Error(`未在当前浏览器已登录的 Google 账户中找到目标账号：${desc || '未知'}`);
    }

    resetProbeCache();

    // 账号在 ListAccounts 中已标记为失效/需重新登录
    if (resolved.needsReauth) {
      const loginUrl = buildSiteUrl('accounts', resolved);
      await setSelectedAccount(resolved);
      if (options.openLoginIfNeeded) {
        await openSites(['accounts'], { account: resolved });
      }
      return {
        ok: false,
        switched: false,
        needsReauth: true,
        account: resolved,
        loginUrl,
        syncedTabs: [],
        error: `账号 ${resolved.email} 会话已失效，请先重新登录该账号`,
      };
    }

    // 1) 探测 one.google.com/u/{authuser}/ai，刷新 SIDCC 并核验真实邮箱/GAIA
    const oneProbe = await probe({ account: resolved, skipCookies: true });
    const identity = verifyAccountIdentity(resolved, oneProbe);

    // 合并最新探测到的 gaia/email
    const enriched = {
      ...resolved,
      gaia: resolved.gaia || oneProbe.gaia || '',
      email: resolved.email || oneProbe.email || '',
    };

    if (oneProbe.finalUrl && /accounts\.google\.com\/(v3\/signin|ServiceLogin)/i.test(oneProbe.finalUrl)) {
      const loginUrl = buildSiteUrl('accounts', enriched);
      await setSelectedAccount(enriched);
      return {
        ok: false,
        switched: false,
        needsReauth: true,
        account: enriched,
        probe: oneProbe,
        loginUrl,
        syncedTabs: [],
        error: `账号 ${enriched.email}（u/${enriched.authuser}）已掉登录，请重新登录该账号`,
      };
    }

    if (identity.mismatch) {
      return {
        ok: false,
        switched: false,
        mismatch: true,
        account: enriched,
        actual: { email: oneProbe.email || '', gaia: oneProbe.gaia || '' },
        probe: oneProbe,
        syncedTabs: [],
        error: `账号校验防串号拦截：${identity.reason}。请刷新账户列表后重试。`,
      };
    }

    // 2) 同步 play.google.com 的活跃账号上下文（刷新 OSID / __Secure-OSID / PLAY_ACTIVE_ACCOUNT）
    let playOk = false;
    let playStatus = 0;
    let playFinalUrl = '';
    try {
      const playUrl = buildSiteUrl('play', enriched);
      const r = await fetch(playUrl, { credentials: 'include', redirect: 'follow' });
      const html = await r.text();
      playStatus = r.status;
      playFinalUrl = r.url || playUrl;
      const playIdentity = extractPageIdentity(html, playFinalUrl);
      playOk = r.ok && !playIdentity.signinRedirect && !playIdentity.loginMarker
        && (Boolean(playIdentity.signal) || Boolean(playIdentity.gaia));
    } catch (_) {
      playOk = false;
    }

    // 3) 可选：把当前已打开的 Google 服务标签页同步切到目标账户
    const syncedTabs = options.syncTabs ? await syncOpenGoogleTabs(enriched) : [];

    // 4) 可选：打开指定站点到目标账户
    if (Array.isArray(options.openSites) && options.openSites.length) {
      await openSites(options.openSites, { account: enriched });
    }

    const verified = identity.matched || Boolean(oneProbe.loggedIn);
    await setSelectedAccount(enriched);

    const warning = enriched.authuser > 0
      ? `当前已精准选中并同步多账号槽位 u/${enriched.authuser}（${enriched.email}）。导出结果将包含 authuser=${enriched.authuser} 与 Play 活跃账号状态；若下游脚本仅读取 u/0，建议使用独立浏览器配置文件单独登录此账号。`
      : '';

    return {
      ok: true,
      switched: true,
      verified,
      account: { ...enriched, verified },
      probe: oneProbe,
      playOk,
      playStatus,
      playFinalUrl,
      syncedTabs,
      warning,
    };
  }

  function summarize(cookies, creds, options = {}) {
    const account = options && options.account ? options.account : null;
    const hasSapisid = Boolean(creds.SAPISID || creds['__Secure-1PAPISID'] || creds['__Secure-3PAPISID']);

    // 关键 cookie 逐项点名：这些缺任何一个，Python 侧都会掉进登录页或无法结算。
    // 实测 play.google.com 少 SID+HSID 就只返回登录页（1.24MB 的 signin 页面）。
    const nonEmptyCookies = (cookies || []).filter(c => c && c.name && String(c.value || '').trim());
    const nameSet = new Set(nonEmptyCookies.map(c => c.name));
    const criticalPresent = CRITICAL_COOKIE_NAMES.filter(n => nameSet.has(n));
    const criticalMissing = CRITICAL_COOKIE_NAMES.filter(n => !nameSet.has(n));
    const hasSessionCheck = SESSION_CHECK_COOKIE_NAMES.some(n => nameSet.has(n));
    const missingStrongFields = STRONG_SESSION_NAMES.filter(name => !creds[name]);
    const hasStrong = missingStrongFields.length === 0;
    const hasShadowSession = Boolean(creds['__Secure-1PSID'] || creds['__Secure-3PSID']);
    const buckets = classify(nonEmptyCookies);

    // 哪些域需要拿到「登录态证据」——按域里有没有登录相关 cookie 判断，
    // 不能只看「域里有没有 cookie」：OTZ / COMPASS / PLAY_ACTIVE_ACCOUNT / ACCOUNT_CHOOSER
    // 这类遥测或记忆指针在未登录状态下也会存在，会把死会话误判成活的。
    const SITE_EVIDENCE = {
      gemini: name => /^(?:__Secure-1PSID|__Secure-3PSID|SID|COMPASS)$/.test(name),
      play: name => /^(?:__Secure-OSID|OSID|SID|__Secure-1PSID)$/.test(name),
      one: name => /^(?:__Secure-OSID|OSID|SID|__Secure-1PSID)$/.test(name),
      accounts: name => /^(?:LSID|SID|__Host-.*PLSID)$/.test(name),
      payments: name => /^(?:__Secure-OSID|OSID|S)$/.test(name),
    };
    const siteNames = { gemini: [], play: [], one: [], accounts: [], payments: [] };
    for (const c of nonEmptyCookies) {
      const d = String(c.domain || '').replace(/^\./, '').toLowerCase();
      if (d.startsWith('gemini.google.com')) siteNames.gemini.push(c.name);
      else if (d.startsWith('play.google.com')) siteNames.play.push(c.name);
      else if (d.startsWith('one.google.com')) siteNames.one.push(c.name);
      else if (d.startsWith('accounts.google.com')) siteNames.accounts.push(c.name);
      else if (d.startsWith('payments.google.com')) siteNames.payments.push(c.name);
    }
    // 实测 HAR：one.google.com 依赖 .google.com 核心会话 + SIDCC，并不总是下发宿主级 OSID。
    const siteReady = {
      gemini: siteNames.gemini.some(SITE_EVIDENCE.gemini),
      play: siteNames.play.some(SITE_EVIDENCE.play),
      one: siteNames.one.some(SITE_EVIDENCE.one) || (criticalMissing.length === 0 && hasSessionCheck),
      accounts: siteNames.accounts.some(SITE_EVIDENCE.accounts),
      payments: siteNames.payments.some(SITE_EVIDENCE.payments)
        || (criticalMissing.length === 0 && hasSessionCheck && nameSet.has('S')),
    };

    // 导出门禁：逐项点名缺失的 Cookie 与对应需要打开获取的域名（与服务端门禁一致）
    const missingCookies = [];
    const domainMissingMap = new Map();
    const recordDomainMissing = (key, item) => {
      if (!domainMissingMap.has(key)) domainMissingMap.set(key, []);
      domainMissingMap.get(key).push(item);
    };

    for (const name of criticalMissing) {
      missingCookies.push(name);
      recordDomainMissing('accounts', name);
    }
    if (!siteReady.accounts) {
      const label = 'accounts.google.com: LSID/__Host-1PLSID/__Host-3PLSID';
      missingCookies.push(label);
      recordDomainMissing('accounts', 'LSID/__Host-1PLSID/__Host-3PLSID');
    }
    if (!hasSessionCheck) {
      const label = 'SIDCC/__Secure-1PSIDCC/__Secure-3PSIDCC';
      missingCookies.push(label);
      recordDomainMissing('one', label);
    }
    if (!siteReady.play) {
      const label = 'play.google.com: OSID/__Secure-OSID';
      missingCookies.push(label);
      recordDomainMissing('play', 'OSID/__Secure-OSID');
    }

    const missingDomains = ['accounts', 'play', 'one']
      .filter(key => domainMissingMap.has(key))
      .map(key => {
        const site = siteByKey(key) || { key, host: `${key}.google.com`, url: `https://${key}.google.com`, label: key, why: '' };
        const targetUrl = siteByKey(key) ? buildSiteUrl(site, account) : site.url;
        return {
          key: site.key,
          host: site.host,
          url: targetUrl,
          label: site.label || site.host,
          why: site.why || '',
          missing: domainMissingMap.get(key),
        };
      });

    const missingSites = missingDomains.map(d => d.key);
    const exportAllowed = missingCookies.length === 0;
    const message = exportAllowed
      ? ''
      : `Cookie 不完整，暂不允许导出。缺少：${missingCookies.join('、')}。`
        + `请先打开 ${missingDomains.map(d => `${d.host}（${d.url}）`).join('、')} 确认已登录后再重新获取。`;

    let verdict = 'invalid';
    if (exportAllowed) verdict = 'ok';
    else if (hasSapisid && (hasStrong || hasShadowSession)) verdict = 'incomplete';

    return {
      total: nonEmptyCookies.length,
      buckets,
      siteNames,
      siteReady,
      hasSapisid,
      hasStrong,
      hasShadowSession,
      hasSessionCheck,
      missingStrongFields,
      criticalPresent,
      criticalMissing,
      canCancel: hasSapisid && siteReady.play && (hasStrong || hasShadowSession),
      missing: missingCookies,
      missingCookies,
      missingDomains,
      missingSites,
      exportAllowed,
      complete: exportAllowed,
      verdict,
      message,
      chunked: nonEmptyCookies.filter(c => /^__Secure-.*session-token\.\d+$/.test(c.name)).length,
    };
  }


  async function capture(options = {}) {
    let resolvedAccount = null;
    let multiAccountWarning = '';

    // 当显式指定目标账户时，先执行精准定位、防串号核验并同步 play/one 会话上下文
    if (options && options.account) {
      if (options.switchBeforeCapture !== false) {
        const switched = await switchAccount(options.account, {
          syncTabs: Boolean(options.syncTabs),
          accounts: options.accounts,
        });
        if (!switched.ok) {
          if (switched.needsReauth) {
            const loginUrl = switched.loginUrl || buildSiteUrl('accounts', switched.account || options.account);
            const acc = switched.account || options.account;
            return {
              provider: 'google',
              capturedAt: new Date().toISOString(),
              purpose: 'google_one_subscription_cancel',
              exportAllowed: false,
              needsLogin: true,
              needsReauth: true,
              account: acc,
              missingCookies: ['当前所选账号登录态失效'],
              missingDomains: [{
                key: 'accounts',
                host: 'accounts.google.com',
                url: loginUrl,
                label: `重新登录 ${acc.email || '目标账号'}`,
                why: '刷新该指定 Google 账号的有效登录会话',
                missing: ['有效会话'],
              }],
              missingSites: ['accounts'],
              message: switched.error || '目标账号需要重新登录',
            };
          }
          throw new Error(switched.error || '切换到目标 Google 账号失败');
        }
        resolvedAccount = switched.account;
        multiAccountWarning = switched.warning || '';
      } else {
        resolvedAccount = {
          authuser: normalizeAuthuser(options.account.authuser),
          email: String(options.account.email || '').trim(),
          name: String(options.account.name || '').trim(),
          gaia: String(options.account.gaia || '').trim(),
          isDefault: Boolean(options.account.isDefault),
          verified: Boolean(options.account.verified),
        };
        if (resolvedAccount.authuser !== null && resolvedAccount.authuser > 0) {
          multiAccountWarning = `当前为多账号槽位 u/${resolvedAccount.authuser}（${resolvedAccount.email}），导出已附带 authuser 元信息。`;
        }
      }
    }

    const cookies = await collectAll();
    const creds = pickCredentials(cookies);
    const summary = summarize(cookies, creds, { account: resolvedAccount });

    if (!cookies.length) {
      throw new Error('当前扩展上下文未读到 Google Cookie。请检查扩展的 Google 网站访问权限，并确认插件与已登录页面位于同一浏览器配置文件；无痕窗口需单独允许扩展运行。');
    }

    // 严格导出门禁：关键 Cookie 或核心站点会话不全时禁止导出，明确返回缺哪些 Cookie 及需打开哪些域名。
    if (!summary.exportAllowed) {
      return {
        provider: 'google',
        capturedAt: new Date().toISOString(),
        purpose: 'google_one_subscription_cancel',
        exportAllowed: false,
        needsLogin: true,
        account: resolvedAccount,
        summary,
        missingCookies: summary.missingCookies,
        missingDomains: summary.missingDomains,
        missingSites: summary.missingSites,
        message: summary.message,
      };
    }

    const exportMeta = resolvedAccount ? { account: resolvedAccount } : null;
    const payload = {
      provider: 'google',
      capturedAt: new Date().toISOString(),
      purpose: 'google_one_subscription_cancel',
      exportAllowed: true,
      needsLogin: false,
      ...(resolvedAccount ? { account: resolvedAccount } : {}),
      ...(multiAccountWarning ? { multiAccountWarning } : {}),
      summary,
      credentials: creds,
      cookieHeader: toCookieHeader(cookies),
      cookiesTxt: toNetscape(cookies, exportMeta),
      cookies: cookies.map(c => ({
        domain: c.domain,
        name: c.name,
        value: c.value,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
        sameSite: c.sameSite,
        hostOnly: c.hostOnly,
        session: c.session,
        expirationDate: c.expirationDate || null,
      })),
      python: toPythonLiteral(cookies, exportMeta),
      roles: DOMAIN_COOKIES,
    };

    await chrome.storage.local.set({
      [LAST_EXPORT_KEY]: {
        capturedAt: payload.capturedAt,
        summary,
        account: resolvedAccount ? {
          email: resolvedAccount.email,
          gaia: resolvedAccount.gaia,
          authuser: resolvedAccount.authuser,
        } : null,
        script: options.script || 'google_one_daichong.py',
      },
    });
    return payload;
  }

  async function getLastExport() {
    const stored = await chrome.storage.local.get(LAST_EXPORT_KEY);
    return stored[LAST_EXPORT_KEY] || null;
  }

  // ---------------------------------------------------------------
  // 自动补全：缺 cookie 就打开对应站点，让浏览器自己把会话种上
  // ---------------------------------------------------------------

  function siteByKey(key) {
    return SITE_TARGETS.find(site => site.key === key) || null;
  }

  async function openSites(keys, options = {}) {
    // 只开 autoOpen 的站点：像 accounts 这种「本来就没有会话」的域，打开只是把人送去登录页，
    // 还会连带把后续探测推到限流区。
    const account = options && options.account ? options.account : null;
    const list = (keys || [])
      .map(siteByKey)
      .filter(site => site && site.autoOpen !== false);
    const opened = [];
    for (const site of list) {
      const targetUrl = buildSiteUrl(site, account) || site.url;
      // 双重保险：表里就算写错，也不允许把内部端点当页面打开
      const reason = rejectOpenReason(targetUrl, { allowLoginPage: site.allowLoginPage === true });
      if (reason) {
        opened.push({ key: site.key, url: targetUrl, error: reason });
        continue;
      }
      try {
        // 复用已开着的标签，避免每次点都新开一堆
        const existing = await chrome.tabs.query({ url: `${new URL(targetUrl).origin}/*` });
        if (existing && existing.length) {
          const tab = existing[0];
          await chrome.tabs.update(tab.id, { url: targetUrl, active: true });
          opened.push({ key: site.key, url: targetUrl, tabId: tab.id, reused: true });
        } else {
          const tab = await chrome.tabs.create({ url: targetUrl, active: opened.length === 0 });
          opened.push({ key: site.key, url: targetUrl, tabId: tab.id, reused: false });
        }
      } catch (e) {
        opened.push({ key: site.key, url: targetUrl, error: e.message });
      }
    }
    if (opened.length) {
      await chrome.storage.local.set({
        googlePendingSites: {
          openedAt: new Date().toISOString(),
          sites: opened.map(o => o.key),
          account: account ? { email: account.email, authuser: account.authuser, gaia: account.gaia } : null,
        },
      });
    }
    return opened;
  }

  /**
   * 逐个站点检查「到底登没登」：
   *   拿页面 HTML → 有没有 SNlM0e（应用页标志）
   *   → 有没有登录页标记（假登录态）
   *   → GAIA 是不是空
   * 返回每个站点的状态，供 popup 显示「哪个站点还需要登录」。
   */
  // ── 标签页探测：在真实页面上下文里判断登录态 ──────────────────────────
  //
  // 为什么不用 background fetch：
  //   service worker 里的 fetch 用的是 chrome.cookies 视角的 cookie，和标签页里
  //   用户刚刚登出来的会话不保证同步；而且 redirect:'follow' 会把整条跳转链吃掉，
  //   最终只看得到最后一页，无法区分「真未登录」和「跳到登录页但已带会话」。
  //   用户明明在页面里登好了，扩展却报未登录，就是这么来的。
  //   改成：复用/打开标签页 → 等加载完成 → 用 chrome.scripting 在页面上下文里读状态。

  /**
   * 找一个「属于该站点」的标签页 —— 包括两种情况：
   *   ① 标签页就停在目标域
   *   ② 标签页被 302 到 accounts.google.com/v3/signin?...continue=<目标域>
   *      （用户点进去后 Google 把标签页换成了登录页，这是最常见的真实情形）
   * 只按 host 匹配会漏掉第 ② 种，于是误判「没有标签页」→ 退回 fetch → 又报未登录。
   */
  function tabBelongsToSite(tab, site) {
    let parsed;
    try {
      parsed = new URL(tab.url || '');
    } catch {
      return false;
    }
    if (parsed.hostname === site.host) return true;
    // accounts 域名下：看 continue / followup 指向哪里
    if (/accounts\.google\.com$/.test(parsed.hostname)) {
      const params = parsed.searchParams;
      const targets = [params.get('continue'), params.get('followup'), params.get('service')]
        .filter(Boolean)
        .map(v => {
          try { return decodeURIComponent(v); } catch { return v; }
        });
      return targets.some(v => {
        try {
          return new URL(v).hostname === site.host;
        } catch {
          return v.includes(site.host);
        }
      });
    }
    return false;
  }

  function findTabForSite(site) {
    return new Promise(resolve => {
      if (!chrome.tabs || !chrome.tabs.query) return resolve(null);
      chrome.tabs.query({}, tabs => {
        const err = chrome.runtime.lastError;
        if (err) return resolve(null);
        const hit = (tabs || []).find(tab => tabBelongsToSite(tab, site));
        resolve(hit || null);
      });
    });
  }

  function runInPage(tabId) {
    return new Promise(resolve => {
      if (!chrome.scripting || !chrome.scripting.executeScript) return resolve(null);
      chrome.scripting.executeScript({
        target: { tabId },
        func: () => ({
          href: location.href,
          title: document.title,
          // 应用页标志 / 登录页标志
          hasAt: /SNlM0e\\?"\s*:/.test(document.documentElement.innerHTML),
          hasGaia: /"S06Grb\\?"\s*:\s*\\?"(\d{6,25})/.test(document.documentElement.innerHTML),
          signinUi: /AccountsSignInUi|Im6cmf":"\/v3\/signin|ServiceLogin/.test(location.href)
            || /Sign in - Google Accounts/i.test(document.title),
          bodyLen: document.body ? document.body.innerText.length : 0,
        }),
      }, results => {
        const err = chrome.runtime.lastError;
        if (err) return resolve({ error: err.message });
        const first = results && results[0];
        resolve(first && first.result ? first.result : null);
      });
    });
  }

  /**
   * 用标签页判断某个站点是否已登录。
   * 三种结果：
   *   ok=true            页面本身就是应用页，且没有登录 UI
   *   reason='signin'    确实停在登录页（需要人工登录）
   *   reason='redirect'  仍被 302 到 accounts（会话没建立）
   */
  async function probeByTab(site) {
    const tab = await findTabForSite(site);
    if (!tab) return { opened: false, result: null };

    // 标签页已经在目标站上，直接读它当前状态（这就是用户眼里的事实）
    const state = await runInPage(tab.id);
    if (!state || state.error) {
      return { opened: true, result: { key: site.key, ok: false, tabId: tab.id,
        hint: `读取标签页失败：${state && state.error ? state.error : '无结果'}` } };
    }

    const onTargetHost = (() => {
      try { return new URL(state.href).hostname === site.host; } catch { return false; }
    })();
    const signin = state.signinUi || !onTargetHost;

    const item = {
      key: site.key,
      url: site.url,
      why: site.why,
      tabId: tab.id,
      finalUrl: state.href,
      title: state.title,
      via: 'tab',
      hasToken: Boolean(state.hasAt),
      gaia: state.hasGaia ? 'present' : '',
      loginPage: signin ? 'tab-signin' : '',
      ok: false,
    };
    if (site.key === 'accounts') {
      item.ok = !signin;
      item.hint = item.ok ? '已登录' : '停在登录页，请在该标签完成登录';
    } else {
      item.ok = !signin && state.hasAt;
      item.hint = item.ok
        ? '已登录'
        : (signin ? '停在登录页（该标签页尚未完成登录）' : '页面已打开但不是应用页，可能需要刷新');
    }
    return { opened: true, result: item };
  }

  /**
   * 探测站点登录态。
   *
   * 顺序：先看标签页（真实上下文最准）→ 标签页不存在才退回 background fetch。
   * 这样「用户明明登好了」不会再被误报。
   */
  async function probeSites(keys, options = {}) {
    const list = (keys && keys.length ? keys : SITE_TARGETS.map(s => s.key))
      .map(siteByKey)
      .filter(site => site && !site.skipProbe);
    const results = [];

    for (const site of list) {
      // ① 缓存：只有「用户没主动刷新」时才用
      const cached = probeCache.get(site.key);
      if (!options.force && cached && Date.now() - cached.at < PROBE_CACHE_MS) {
        results.push({ ...cached.result, cached: true });
        continue;
      }

      // ② 标签页优先
      let item = null;
      try {
        const byTab = await probeByTab(site);
        if (byTab.opened && byTab.result) item = byTab.result;
      } catch (e) {
        item = null;
      }

      // ③ 没有标签页 → 退回 fetch（保守判定：只在明确看到应用页标志时才判 ok）
      if (!item) {
        if (!options.force) {
          const gap = Date.now() - lastProbeAt;
          if (gap < PROBE_MIN_GAP_MS) {
            await new Promise(resolve => setTimeout(resolve, PROBE_MIN_GAP_MS - gap));
          }
          lastProbeAt = Date.now();
        }
        item = { key: site.key, url: site.url, why: site.why, via: 'fetch', ok: false };
        try {
          const r = await fetch(site.url, { credentials: 'include', redirect: 'follow' });
          const html = await r.text();
          item.status = r.status;
          item.finalUrl = r.url;
          item.hasToken = /SNlM0e\\?"\s*:/.test(html);
          item.loginPage = detectLoginPage(html) || '';

          if (r.status === 429) {
            item.ratelimited = true;
            item.hint = '请求过于频繁（Google 限流 429），等 1~2 分钟再点';
          } else if (r.status === 401 || r.status === 403) {
            item.hint = `会话无效（HTTP ${r.status}），需要重新登录`;
          } else if (r.status >= 500) {
            item.hint = `Google 服务端临时故障（HTTP ${r.status}），稍后重试`;
          } else if (r.status >= 400) {
            item.hint = `站点返回 HTTP ${r.status}`;
          } else if (site.key === 'accounts') {
            item.ok = site.probe.test(html) && !item.loginPage;
            item.hint = item.ok ? '已登录' : '未登录（该域无会话）';
          } else {
            item.ok = item.hasToken && !item.loginPage;
            item.hint = item.ok ? '已登录（后台探测）'
              : (item.loginPage ? '后台探测返回登录页 —— 打开该站点确认后再试' : '页面没有会话标志');
          }
        } catch (e) {
          item.error = e.message;
          item.hint = `探测失败：${e.message}`;
        }
      }

      // 429 / 网络错误不写缓存，避免把暂时性失败固化
      if (!item.ratelimited && !item.error) {
        probeCache.set(site.key, { at: Date.now(), result: { ...item } });
      }
      results.push(item);
    }
    return results;
  }

  /** 清掉探测缓存（用户登录完主动重试时用） */
  function resetProbeCache() {
    probeCache.clear();
    lastProbeAt = 0;
  }

  /**
   * 补全后再抓一次：先 openSites（如果还没开），等用户登录后由 popup 调 capture({_retried:true})。
   * 这里提供「一步到位」：探测 → 缺就开 → 返回状态。
   */
  async function ensureComplete() {
    const cookies = await collectAll();
    const creds = pickCredentials(cookies);
    const summary = cookies.length ? summarize(cookies, creds) : summarize([], {});
    const need = summary.missingSites;
    if (!need.length) {
      return { complete: true, summary, opened: [], sites: [] };
    }
    const opened = await openSites(need);
    // 只探测真正能自动补的站点（accounts 只提示不探，省一次无意义的跳转）
    const probeKeys = need.filter(key => (siteByKey(key) || {}).autoOpen !== false);
    const sites = await probeSites(probeKeys);
    return { complete: false, summary, opened, sites };
  }

  // ---------------------------------------------------------------
  // 2) 注入
  // ---------------------------------------------------------------

  function parseCookieInput(input) {
    const text = String(input || '').trim();
    if (!text) throw new Error('请粘贴 cookies.txt / Cookie 字符串 / 导出的 JSON');

    // (a) 本插件导出的 JSON
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        const data = JSON.parse(text);
        const list = Array.isArray(data) ? data : data.cookies;
        if (Array.isArray(list) && list.length) {
          return list
            .filter(c => c && c.name && typeof c.value === 'string')
            .map(c => ({
              domain: c.domain || '.google.com',
              name: String(c.name).trim(),
              value: c.value,
              path: c.path || '/',
              secure: c.secure !== false,
              httpOnly: Boolean(c.httpOnly),
              sameSite: toChromeSameSite(c.sameSite),
              session: Boolean(c.session),
              expirationDate: c.expirationDate || null,
              hostOnly: c.hostOnly === undefined ? !String(c.domain || '').startsWith('.') : Boolean(c.hostOnly),
            }));
        }
        // 只给了 credentials 字典
        if (data.credentials && typeof data.credentials === 'object') {
          return Object.entries(data.credentials)
            .filter(([, v]) => typeof v === 'string' && v)
            .map(([name, value]) => ({
              domain: '.google.com', name, value, path: '/', secure: true,
              httpOnly: true, sameSite: 'lax', session: false, expirationDate: null, hostOnly: false,
            }));
        }
      } catch (e) {
        if (text.startsWith('[')) throw new Error('JSON 解析失败: ' + e.message);
      }
    }

    // (b) Netscape cookies.txt
    if (/\t/.test(text) && text.split('\n').some(l => l.split('\t').length >= 7)) {
      const out = [];
      for (const raw of text.split('\n')) {
        const line = raw.replace(/\r$/, '');
        if (!line.trim() || line.startsWith('#')) continue;
        const p = line.split('\t');
        if (p.length < 7) continue;
        const [, , path, secure, expires, name, value] = p;
        if (!name) continue;
        out.push({
          domain: (p[0].startsWith('.') ? '' : '.') + p[0].replace(/^\./, ''),
          name,
          value,
          path: path || '/',
          secure: secure === 'TRUE',
          httpOnly: name.startsWith('__Secure') || name.startsWith('__Host') || name === 'SID',
          sameSite: 'lax',
          session: String(expires) === '0',
          expirationDate: String(expires) === '0' ? null : Number(expires),
          hostOnly: p[1] !== 'TRUE',
        });
      }
      if (out.length) return out;
    }

    // (c) header 串 / 单行 key=value
    const out = [];
    for (const part of text.replace(/\n/g, ';').split(/;\s*/)) {
      const i = part.indexOf('=');
      if (i <= 0) continue;
      const name = part.slice(0, i).trim();
      const value = part.slice(i + 1).trim();
      if (!name || !value || /\s/.test(name)) continue;
      out.push({
        domain: '.google.com',
        name,
        value,
        path: '/',
        secure: true,
        httpOnly: name.startsWith('__Secure') || name.startsWith('__Host') || /^(SID|HSID|SSID|SAPISID|APISID)$/.test(name),
        sameSite: 'lax',
        session: false,
        expirationDate: null,
        hostOnly: false,
      });
    }
    if (!out.length) throw new Error('没解析出任何 Cookie — 检查一下格式');
    return out;
  }

  async function snapshotGoogleCookies() {
    const all = await collectAll();
    return all.map(c => ({
      domain: c.domain,
      name: c.name,
      value: c.value,
      path: c.path,
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
      sameSite: c.sameSite || 'lax',
      hostOnly: Boolean(c.hostOnly),
      session: Boolean(c.session),
      expirationDate: c.expirationDate || null,
    }));
  }

  function looksLikeGoogleSessionCookie(cookie) {
    return isGoogleDomain(cookie.domain);
  }

  // 登录态相关的名字：注入前清理这些，避免旧账号 hash 残留
  function isSessionCookieName(name) {
    if (FLOW_MAIN_NAMES.has(name)) return true;
    if (/^__(Secure|Host)-(?:\d)?(?:P|3P)?(?:SID|PSID|LSID|PSIDTS|PSIDCC)(?:TS|CC)?$/i.test(name)) return true;
    if (/^[A-Za-z]*IDS?TS?$/.test(name) && /^(SID|OLSID|OSID|ACCOUNT_CHOOSER)$/.test(name)) return true;
    if (/session-token/.test(name)) return true;
    return false;
  }

  async function installCookies(cookies, options = {}) {
    const backup = await snapshotGoogleCookies();
    const written = [];
    const overwritten = [];
    const errors = [];

    if (options.clearFirst !== false) {
      const existing = await collectAll();
      const targets = existing.filter(c => looksLikeGoogleSessionCookie(c) && isSessionCookieName(c.name));
      for (const c of targets) {
        try {
          await cookiesRemove({ url: `https://${normalizeDomain(c.domain)}${c.path || '/'}`, name: c.name });
        } catch (e) {
          errors.push(`清理 ${c.name}: ${e.message}`);
        }
      }
    }

    for (const cookie of cookies) {
      try {
        const before = await cookiesGet({
          url: `https://${normalizeDomain(cookie.domain).replace(/^\./, '')}${cookie.path || '/'}`,
          name: cookie.name,
        }).catch(() => null);
        if (before) overwritten.push(before.name);
        await cookiesSet(buildSetDetails(cookie));
        written.push(cookie.name);
      } catch (e) {
        errors.push(`${cookie.name}: ${e.message}`);
      }
    }

    await chrome.storage.local.set({
      [BACKUP_KEY]: {
        savedAt: new Date().toISOString(),
        cookies: backup,
        written: written.length,
      },
    });

    // 验证：确认写入成功。用 getAll({domain}) 回读，能同时覆盖 domain cookie 和 host-only 两种写法
    const sapisid = await (async () => {
      const all = await cookiesGetAll({ domain: 'google.com' }).catch(() => []);
      for (const name of ['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID']) {
        const hit = all.find(c => c.name === name && c.value);
        if (hit) return hit.value;
      }
      return '';
    })();

    return {
      ok: written.length > 0,
      written: [...new Set(written)],
      overwritten: [...new Set(overwritten)],
      errors,
      backupCount: backup.length,
      hasSapisid: Boolean(sapisid),
    };
  }

  async function getBackupInfo() {
    const stored = await chrome.storage.local.get(BACKUP_KEY);
    const backup = stored[BACKUP_KEY];
    if (!backup) return { exists: false };
    return {
      exists: true,
      savedAt: backup.savedAt,
      count: (backup.cookies || []).length,
      written: backup.written || 0,
    };
  }

  async function restoreBackup() {
    const stored = await chrome.storage.local.get(BACKUP_KEY);
    const backup = stored[BACKUP_KEY];
    if (!backup || !Array.isArray(backup.cookies) || !backup.cookies.length) {
      throw new Error('没有可回滚的备份');
    }
    // 先清掉当前 Google 会话，再把备份写回
    const existing = await collectAll();
    for (const c of existing.filter(looksLikeGoogleSessionCookie)) {
      await cookiesRemove({ url: `https://${normalizeDomain(c.domain)}${c.path || '/'}`, name: c.name })
        .catch(() => null);
    }
    let n = 0;
    for (const c of backup.cookies) {
      try { await cookiesSet(buildSetDetails(c)); n += 1; } catch (_) { /* ignore */ }
    }
    return { ok: n > 0, restored: n, savedAt: backup.savedAt };
  }

  async function clearBackup() {
    await chrome.storage.local.remove(BACKUP_KEY);
    return { ok: true };
  }

  // ---------------------------------------------------------------
  // 3) 实时态（给 popup 显示「现在登的是谁」）
  // ---------------------------------------------------------------

  async function probe(options = {}) {
    const account = options && options.account ? options.account : null;
    const authuser = normalizeAuthuser(
      options && options.authuser !== undefined ? options.authuser : (account && account.authuser)
    );
    const targetAuthuser = authuser !== null ? authuser : 0;
    const targetUrl = `https://one.google.com/u/${targetAuthuser}/ai`;
    const out = {
      authuser: targetAuthuser,
      signal: '',
      hasSapisid: false,
      hasStrong: false,
      domains: [],
    };
    try {
      const r = await fetch(targetUrl, { credentials: 'include', redirect: 'follow' });
      const text = await r.text();
      const identity = extractPageIdentity(text, r.url || targetUrl);
      out.status = r.status;
      out.signal = identity.signal;
      out.gaia = identity.gaia;
      out.email = identity.email;
      out.loggedIn = identity.loggedIn;
      out.finalUrl = identity.finalUrl;
    } catch (e) {
      out.error = e.message;
    }
    if (!options.skipCookies) {
      const cookies = await collectAll();
      const creds = pickCredentials(cookies);
      const nameSet = new Set(cookies.map(c => c.name));
      out.criticalPresent = CRITICAL_COOKIE_NAMES.filter(n => nameSet.has(n));
      out.criticalMissing = CRITICAL_COOKIE_NAMES.filter(n => !nameSet.has(n));
      out.hasSapisid = Boolean(creds.SAPISID || creds['__Secure-1PAPISID'] || creds['__Secure-3PAPISID']);
      out.hasStrong = Boolean(creds.SID && creds.HSID && creds.SSID);
      out.domains = [...new Set(cookies.map(c => normalizeDomain(c.domain)))].sort();
    }
    return out;
  }

  return {
    capture,
    getLastExport,
    openSites,
    probeSites,
    resetProbeCache,
    ensureComplete,
    parseCookieInput,
    installCookies,
    getBackupInfo,
    restoreBackup,
    clearBackup,
    probe,
    listAccounts,
    switchAccount,
    getSelectedAccount,
    setSelectedAccount,
    buildSiteUrl,
    snapshotGoogleCookies,
    // 导出给测试用
    _internals: {
      toNetscape, toCookieHeader, toPythonLiteral, pickCredentials, classify, summarize, buildSetDetails,
      parseListAccountsResponse, parsePlayActiveAccount, resolveAccount, verifyAccountIdentity,
      buildSiteUrl, normalizeAuthuser, extractPageIdentity, extractUrlAuthuser,
      parseAccountChooserHtml, discoverAccountsBySlotProbing,
      DOMAIN_COOKIES, AUTH_CORE_NAMES, FLOW_MAIN_NAMES, CRITICAL_COOKIE_NAMES, SESSION_CHECK_COOKIE_NAMES,
      __collectAllForTest: collectAll,
      SITE_TARGETS, NON_NAVIGABLE_PATTERNS, rejectOpenReason, siteByKey,
    },
  };
})();

if (typeof globalThis !== 'undefined') globalThis.GoogleCreds = GoogleCreds;
// CommonJS 导出仅供 tests/creds-google.test.js 使用（扩展环境里 module 不存在，不会走到）
if (typeof module !== 'undefined' && module.exports) module.exports = GoogleCreds;

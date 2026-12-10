'use strict';

const assert = require('node:assert/strict');
const GoogleCreds = require('../src/oauth/creds-google.js');

const {
  parseListAccountsResponse,
  parsePlayActiveAccount,
  resolveAccount,
  verifyAccountIdentity,
  buildSiteUrl,
  toNetscape,
  toPythonLiteral,
  rejectOpenReason,
} = GoogleCreds._internals;

function cookie(domain, name, value, extra = {}) {
  return {
    domain,
    name,
    value,
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'lax',
    hostOnly: !domain.startsWith('.'),
    session: false,
    expirationDate: 1893456000,
    ...extra,
  };
}

// 1) 解析标准 ListAccounts 响应（包含 XSSI 前缀、多账户、含失效账号）
const listAccountsRaw = `)]}'\n[
  "gaia.l.a.r",
  [
    ["gaia.l.a", 1, "Alice Primary", "alice@gmail.com", "https://lh3.example/a.jpg", 1, 1, 0, null, 1, "100000000000000000001", null, null, null, null, 1],
    ["gaia.l.a", 1, "Bob Secondary", "bob@gmail.com", "https://lh3.example/b.jpg", 1, 0, 0, null, 1, "100000000000000000002", null, null, null, null, 1],
    ["gaia.l.a", 1, "Charlie Expired", "charlie@gmail.com", "", 0, 0, 1, null, 0, "100000000000000000003", null, null, null, null, 1],
    ["gaia.l.a", 1, "Dave Target", "dave@gmail.com", "", 1, 0, 0, null, 1, "100000000000000000004", null, null, null, null, 1]
  ]
]`;

const parsed = parseListAccountsResponse(listAccountsRaw);
assert.equal(parsed.length, 4);
assert.equal(parsed[0].authuser, 0);
assert.equal(parsed[0].email, 'alice@gmail.com');
assert.equal(parsed[0].isDefault, true);
assert.equal(parsed[0].valid, true);
assert.equal(parsed[2].email, 'charlie@gmail.com');
assert.equal(parsed[2].needsReauth, true);
assert.equal(parsed[2].valid, false);
assert.equal(parsed[3].authuser, 3);
assert.equal(parsed[3].gaia, '100000000000000000004');

// 兼容 \x22 十六进制转义的 ListAccounts 响应
const hexEscaped = `)]}'\n[\\x22gaia.l.a.r\\x22,[[\\x22gaia.l.a\\x22,1,\\x22Hex User\\x22,\\x22hex@gmail.com\\x22,\\x22\\x22,1,1,0,null,1,\\x22100000000000000000099\\x22]]]`;
const hexParsed = parseListAccountsResponse(hexEscaped);
assert.equal(hexParsed.length, 1);
assert.equal(hexParsed[0].email, 'hex@gmail.com');
assert.equal(hexParsed[0].gaia, '100000000000000000099');

// 2) resolveAccount 优先按 GAIA/邮箱匹配，防止 authuser 索引漂移
const resolvedAfterShift = resolveAccount(
  { email: 'dave@gmail.com', gaia: '100000000000000000004', authuser: 1 },
  parsed
);
assert.equal(resolvedAfterShift.authuser, 3, '索引漂移后必须按 GAIA/邮箱重新定位到实时 authuser=3');
assert.equal(resolveAccount('BOB@GMAIL.COM', parsed).authuser, 1);
assert.equal(resolveAccount('100000000000000000002', parsed).email, 'bob@gmail.com');
assert.equal(resolveAccount(2, parsed).email, 'charlie@gmail.com');

// 3) buildSiteUrl 精准带上指定账号的 authuser 或 Email
const dave = parsed[3];
assert.equal(buildSiteUrl('play', dave), 'https://play.google.com/store/account/subscriptions?authuser=3');
assert.equal(buildSiteUrl('one', dave), 'https://one.google.com/u/3/ai');
assert.equal(buildSiteUrl('payments', dave), 'https://payments.google.com/gp/w/u/3/home/paymentmethods');
assert.equal(buildSiteUrl('gemini', dave), 'https://gemini.google.com/u/3/app');
const daveLoginUrl = buildSiteUrl('accounts', dave);
assert.ok(daveLoginUrl.includes('AccountChooser'));
assert.ok(daveLoginUrl.includes('Email=dave%40gmail.com'));
assert.equal(rejectOpenReason(daveLoginUrl, { allowLoginPage: true }), '');
assert.notEqual(rejectOpenReason(daveLoginUrl, { allowLoginPage: false }), '');

// 4) parsePlayActiveAccount 解析 PLAY_ACTIVE_ACCOUNT
const playActive = parsePlayActiveAccount([
  cookie('play.google.com', 'PLAY_ACTIVE_ACCOUNT', 'token=dave%40gmail.com'),
]);
assert.equal(playActive.email, 'dave@gmail.com');

// 5) verifyAccountIdentity 防串号校验
assert.equal(verifyAccountIdentity(dave, { gaia: '100000000000000000004', email: 'dave@gmail.com' }).matched, true);
assert.equal(verifyAccountIdentity(dave, { gaia: '100000000000000000001', email: 'alice@gmail.com' }).mismatch, true);

// 6) toNetscape & toPythonLiteral 输出包含目标账号元信息
const netscapeWithAcc = toNetscape([cookie('.google.com', 'SAPISID', 'sig')], { account: dave });
assert.ok(netscapeWithAcc.includes('# account: dave@gmail.com'));
assert.ok(netscapeWithAcc.includes('# authuser: 3'));
assert.ok(netscapeWithAcc.includes('# gaia: 100000000000000000004'));

const pyWithAcc = toPythonLiteral([cookie('.google.com', 'SAPISID', 'sig')], { account: dave });
assert.ok(pyWithAcc.includes('ACCOUNT_EMAIL = "dave@gmail.com"'));
assert.ok(pyWithAcc.includes('AUTHUSER = 3'));
assert.ok(pyWithAcc.includes('X-Goog-AuthUser'));

// 7) 端到端异步测试：listAccounts -> switchAccount -> capture(account)
const storageData = {};
const tabUpdates = [];
const fetchLog = [];
let simulatedMismatch = false;

const fullCookies = [
  cookie('.google.com', 'SID', 'sid-v'),
  cookie('.google.com', 'HSID', 'hsid-v'),
  cookie('.google.com', 'SSID', 'ssid-v'),
  cookie('.google.com', 'APISID', 'apisid-v'),
  cookie('.google.com', 'SAPISID', 'sapisid-v'),
  cookie('.google.com', '__Secure-1PSID', '1psid-v'),
  cookie('.google.com', '__Secure-3PSID', '3psid-v'),
  cookie('.google.com', '__Secure-1PAPISID', '1papisid-v'),
  cookie('.google.com', '__Secure-3PAPISID', '3papisid-v'),
  cookie('.google.com', 'SIDCC', 'sidcc-v'),
  cookie('play.google.com', '__Secure-OSID', 'play-osid'),
  cookie('play.google.com', 'PLAY_ACTIVE_ACCOUNT', 'abc=bob@gmail.com'),
  cookie('accounts.google.com', 'LSID', 'acc-lsid'),
];

global.chrome = {
  runtime: { lastError: null },
  cookies: {
    getAll(_details, cb) { cb(fullCookies); },
  },
  storage: {
    local: {
      async get(keys) {
        if (typeof keys === 'string') return { [keys]: storageData[keys] };
        return { ...storageData };
      },
      async set(values) { Object.assign(storageData, values); },
      async remove(key) { delete storageData[key]; },
    },
  },
  tabs: {
    query(_query, cb) {
      const list = [
        { id: 10, url: 'https://play.google.com/store/account/subscriptions' },
        { id: 11, url: 'https://one.google.com/u/0/ai' },
        { id: 12, url: 'https://mail.google.com/mail/u/0/' },
      ];
      if (typeof cb === 'function') return cb(list);
      return Promise.resolve(list);
    },
    update(tabId, props, cb) {
      tabUpdates.push({ tabId, ...props });
      if (typeof cb === 'function') return cb({ id: tabId, ...props });
      return Promise.resolve({ id: tabId, ...props });
    },
    create(props, cb) {
      const tab = { id: 99, ...props };
      if (typeof cb === 'function') return cb(tab);
      return Promise.resolve(tab);
    },
  },
};

global.fetch = async (url, init) => {
  fetchLog.push({ url: String(url), method: (init && init.method) || 'GET' });
  const u = String(url);
  if (u.includes('accounts.google.com/ListAccounts')) {
    return { ok: true, status: 200, url: u, async text() { return listAccountsRaw; } };
  }
  if (u.includes('one.google.com/u/3/ai')) {
    const body = simulatedMismatch
      ? '"SNlM0e":"tok","S06Grb":"100000000000000000001","alice@gmail.com"'
      : '"SNlM0e":"tok3","S06Grb":"100000000000000000004","dave@gmail.com"';
    return { ok: true, status: 200, url: u, async text() { return body; } };
  }
  if (u.includes('play.google.com/store/account/subscriptions?authuser=3')) {
    return { ok: true, status: 200, url: u, async text() { return '"SNlM0e":"play3"'; } };
  }
  return { ok: true, status: 200, url: u, async text() { return ''; } };
};

(async () => {
  const listed = await GoogleCreds.listAccounts();
  assert.equal(listed.accounts.length, 4);
  assert.equal(listed.accounts[1].isPlayActive, true, 'PLAY_ACTIVE_ACCOUNT 指向 bob 时应标为 Play 活跃');
  assert.equal(listed.selected.email, 'bob@gmail.com', '未保存历史选择时优先选 Play 活跃账号');

  // 切换到失效账号 charlie -> 返回 needsReauth 与精准登录地址
  const expiredSwitch = await GoogleCreds.switchAccount({ email: 'charlie@gmail.com' });
  assert.equal(expiredSwitch.ok, false);
  assert.equal(expiredSwitch.needsReauth, true);
  assert.ok(expiredSwitch.loginUrl.includes('Email=charlie%40gmail.com'));

  // 精准切换到 dave (u/3)，并同步已打开的 Play / One 标签页（不影响 Gmail）
  tabUpdates.length = 0;
  const switched = await GoogleCreds.switchAccount({ email: 'dave@gmail.com', authuser: 0 }, { syncTabs: true });
  assert.equal(switched.ok, true);
  assert.equal(switched.switched, true);
  assert.equal(switched.verified, true);
  assert.equal(switched.account.authuser, 3);
  assert.equal(switched.playOk, true);
  assert.equal(tabUpdates.length, 2, '只应同步 play/one 标签页，不误触 mail.google.com');
  assert.ok(tabUpdates.some(t => t.tabId === 10 && t.url.includes('authuser=3')));
  assert.ok(tabUpdates.some(t => t.tabId === 11 && t.url.includes('/u/3/ai')));
  assert.equal(storageData.selectedGoogleAccount.email, 'dave@gmail.com');
  assert.equal(storageData.selectedGoogleAccount.authuser, 3);

  // 定向获取 dave 的 Cookie
  const captured = await GoogleCreds.capture({ account: { email: 'dave@gmail.com' } });
  assert.equal(captured.exportAllowed, true);
  assert.equal(captured.account.email, 'dave@gmail.com');
  assert.equal(captured.account.authuser, 3);
  assert.ok(captured.cookiesTxt.includes('# account: dave@gmail.com'));
  assert.ok(captured.cookiesTxt.includes('# authuser: 3'));
  assert.ok(captured.python.includes('AUTHUSER = 3'));
  assert.ok(captured.multiAccountWarning.includes('u/3'));
  assert.equal(storageData.lastGoogleCredsExport.account.email, 'dave@gmail.com');

  // 模拟防串号场景：请求 u/3 但 Google 返回了 u/0 (alice) -> 必须拦截拒绝导出！
  simulatedMismatch = true;
  await assert.rejects(
    GoogleCreds.capture({ account: { email: 'dave@gmail.com', gaia: '100000000000000000004' } }),
    /防串号拦截/
  );

  // 8) 真实 MV3 Service Worker 场景回归：
  //    accounts.google.com/ListAccounts 因 Origin: chrome-extension:// 返回 HTTP 400 时，
  //    必须通过并行多槽位探测（myaccount.google.com/u/0..N）完整发现全部 6 个已登录账号，
  //    且不能被页面里「添加其他账号」的 ServiceLogin 链接误判为未登录！
  const slotAccounts = [
    { gaia: '200000000000000000000', email: 'acc0@gmail.com' },
    { gaia: '200000000000000000001', email: 'acc1@gmail.com' },
    { gaia: '200000000000000000002', email: 'acc2@gmail.com' },
    { gaia: '200000000000000000003', email: 'acc3@gmail.com' },
    { gaia: '200000000000000000004', email: 'acc4@gmail.com' },
    { gaia: '200000000000000000005', email: 'acc5@gmail.com' },
  ];
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('accounts.google.com/ListAccounts')) {
      return { ok: false, status: 400, url: u, async text() { return 'Bad Request'; } };
    }
    if (u.includes('accounts.google.com/AccountChooser')) {
      return { ok: true, status: 200, url: u, async text() { return '<html></html>'; } };
    }
    const myAccMatch = u.match(/myaccount\.google\.com\/u\/(\d+)\//);
    if (myAccMatch) {
      const idx = Number(myAccMatch[1]);
      if (idx < slotAccounts.length) {
        const a = slotAccounts[idx];
        // 故意包含 ServiceLogin 链接（模拟真实的「添加其他账号」按钮）和转义后的 oPEP7c / S06Grb
        const html = `<a href="https://accounts.google.com/ServiceLogin">Add</a>`
          + `\\"oPEP7c\\":\\"${a.email}\\",\\"S06Grb\\":\\"${a.gaia}\\",\\"SNlM0e\\":\\"tok${idx}\\"`;
        return { ok: true, status: 200, url: `https://myaccount.google.com/u/${idx}/?pli=1`, async text() { return html; } };
      }
      // 越界槽位：模拟 Google 跳回 u/0 并返回 u/0 的账号内容
      const primary = slotAccounts[0];
      return {
        ok: true,
        status: 200,
        url: 'https://myaccount.google.com/u/0/',
        async text() {
          return `"oPEP7c":"${primary.email}","S06Grb":"${primary.gaia}","SNlM0e":"tok0"`;
        },
      };
    }
    return { ok: false, status: 404, url: u, async text() { return ''; } };
  };

  delete storageData.selectedGoogleAccount;
  const fallbackListed = await GoogleCreds.listAccounts();
  assert.equal(fallbackListed.source, 'multi_slot_probe');
  assert.equal(fallbackListed.accounts.length, 6, 'ListAccounts 400 时必须通过多槽位探测找齐全部 6 个账号');
  assert.deepEqual(
    fallbackListed.accounts.map(a => `${a.authuser}:${a.email}`),
    slotAccounts.map((a, i) => `${i}:${a.email}`)
  );

  console.log('creds-google multiaccount tests passed');
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});

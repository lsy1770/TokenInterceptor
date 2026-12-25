'use strict';

const $ = id => document.getElementById(id);
let openAITokens = [];
let previousOpenAICount = 0;
let currentClaudeToken = null;
let claudeTokensRevealed = false;
let currentAntigravityToken = null;
let antigravityTokensRevealed = false;
let currentGrokToken = null;
let grokTokensRevealed = false;
let capturedCredentials = null;
let openAIPollTimer = null;
let toastTimer = null;

function send(type, payload = {}) {
  return new Promise(resolve => {
    chrome.runtime.sendMessage({ type, ...payload }, response => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false, error: '后台未返回结果' });
    });
  });
}

function showToast(message) {
  const toast = $('toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2300);
}

async function copyText(value, successMessage) {
  if (!value) return;
  await navigator.clipboard.writeText(value);
  showToast(successMessage);
}

function setButtonBusy(button, busy, busyText, idleText) {
  button.disabled = busy;
  button.textContent = busy ? busyText : idleText;
}

// Platform navigation
function selectPlatform(platform) {
  document.body.dataset.platform = platform;
  document.querySelectorAll('.platform-button').forEach(button => {
    button.classList.toggle('active', button.dataset.platform === platform);
  });
  document.querySelectorAll('.platform-panel').forEach(panel => {
    panel.classList.toggle('active', panel.id === `platform-${platform}`);
  });
  void chrome.storage.local.set({ selectedPlatform: platform });
  if (platform === 'claude') void refreshClaudeState();
  if (platform === 'antigravity') void refreshAntigravityState();
  if (platform === 'grok') void refreshGrokState();
  if (platform === 'google') void initializeGoogle();
}

document.querySelectorAll('.platform-button').forEach(button => {
  button.addEventListener('click', () => selectPlatform(button.dataset.platform));
});

document.querySelectorAll('.subtab').forEach(button => {
  button.addEventListener('click', () => {
    document.querySelectorAll('.subtab').forEach(item => item.classList.remove('active'));
    document.querySelectorAll('.subtab-panel').forEach(panel => panel.classList.remove('active'));
    button.classList.add('active');
    $(`openai-tab-${button.dataset.tab}`).classList.add('active');
  });
});

// OpenAI flow
function setOpenAIStep(step) {
  for (let index = 1; index <= 4; index += 1) {
    const element = $(`openaiStep${index}`);
    element.classList.toggle('done', index < step);
    element.classList.toggle('active', index === step);
  }
}

async function syncOpenAIVerifier() {
  const response = await send('GET_VERIFIER');
  if (response.ok && response.verifier && !$('openaiVerifier').value) {
    $('openaiVerifier').value = response.verifier;
  }
}

function showOpenAIURL(url, opened) {
  $('openaiURL').value = url;
  $('openaiURLPanel').hidden = false;
  $('openaiURLStatus').textContent = opened ? '等待授权' : '已生成';
  void syncOpenAIVerifier();
}

async function initializeOpenAIURL() {
  const response = await send('GET_AUTH_URL');
  if (response.ok && response.url) {
    showOpenAIURL(response.url, false);
    setOpenAIStep(1);
  }
}

function startOpenAIPolling() {
  clearInterval(openAIPollTimer);
  setOpenAIStep(3);
  let polls = 0;
  openAIPollTimer = setInterval(async () => {
    polls += 1;
    const delta = await loadOpenAITokens();
    if (delta > 0) {
      clearInterval(openAIPollTimer);
      openAIPollTimer = null;
      setOpenAIStep(4);
      $('openaiStatus').textContent = '已完成';
      $('openaiStart').textContent = '再次发起授权';
      showToast('OpenAI Token 获取成功');
    } else if (polls >= 180) {
      clearInterval(openAIPollTimer);
      openAIPollTimer = null;
      $('openaiStatus').textContent = '已超时';
      $('openaiStart').textContent = '重新发起授权';
      showToast('等待回调超时，请重新发起');
    }
  }, 1000);
}

$('openaiStart').addEventListener('click', async () => {
  const button = $('openaiStart');
  setButtonBusy(button, true, '正在生成...', '生成并打开授权 URL');
  const response = await send('START_AUTH');
  setButtonBusy(button, false, '', response.ok ? '授权页已打开' : '重新发起授权');
  if (!response.ok) {
    showToast(`发起失败：${response.error || '未知错误'}`);
    return;
  }
  showOpenAIURL(response.url, true);
  setOpenAIStep(2);
  $('openaiStatus').textContent = '等待回调';
  startOpenAIPolling();
});

$('openaiOpenURL').addEventListener('click', async () => {
  const response = await send('OPEN_URL', { url: $('openaiURL').value });
  if (!response.ok) return showToast(`打开失败：${response.error}`);
  $('openaiURLStatus').textContent = '等待授权';
  $('openaiStatus').textContent = '等待回调';
  setOpenAIStep(2);
  startOpenAIPolling();
});

$('openaiCopyURL').addEventListener('click', () => copyText($('openaiURL').value, 'OpenAI 授权 URL 已复制'));

$('openaiRegenerate').addEventListener('click', async () => {
  if (!confirm('重新生成会使当前授权 URL 失效，确定继续吗？')) return;
  const response = await send('GET_AUTH_URL', { forceNew: true });
  if (!response.ok) return showToast(`生成失败：${response.error}`);
  showOpenAIURL(response.url, false);
  setOpenAIStep(1);
  $('openaiStatus').textContent = '就绪';
  showToast('已生成新的 OpenAI 授权 URL');
});

function escapeHTML(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function tokenField(label, value) {
  if (!value) return '';
  return `<div class="token-row"><div class="token-row-label"><span>${label}</span><span>点击复制</span></div>`
    + `<div class="token-value" data-token-value="${encodeURIComponent(value)}">${escapeHTML(value)}</div></div>`;
}

const ICON = {
  empty: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'
    + '<rect x="3.5" y="10.5" width="17" height="10.5" rx="2.5"/><path d="M7.5 10.5V7a4.5 4.5 0 0 1 9 0v3.5"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'
    + '<rect x="9" y="9" width="11.5" height="11.5" rx="2.5"/><path d="M5.5 15H4.8A1.3 1.3 0 0 1 3.5 13.7V4.8A1.3 1.3 0 0 1 4.8 3.5h8.9A1.3 1.3 0 0 1 15 4.8v.7"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M12 3.5v11m0 0 4-4m-4 4-4-4"/><path d="M4 16v2.5A2 2 0 0 0 6 20.5h12a2 2 0 0 0 2-2V16"/></svg>'
};

function renderOpenAITokens(tokens) {
  if (!tokens.length) {
    $('tokenList').innerHTML = `<div class="empty-state"><span class="empty-mark">${ICON.empty}</span>`
      + '<strong>尚无 Token</strong><p>从上方发起 OpenAI 授权后会显示在这里</p></div>';
    return;
  }

  const sources = {
    auto_callback: '自动回调',
    manual: '手动换取',
    page_capture: '页面捕获',
    session_import: 'Session 导入'
  };
  $('tokenList').innerHTML = tokens.map((token, index) => {
    const capturedAt = token.capturedAt ? new Date(token.capturedAt).toLocaleString('zh-CN') : '-';
    const hours = token.expires_in ? `${Math.round(token.expires_in / 3600)}h` : '未知时长';
    const scopes = String(token.scope || '').split(' ').filter(Boolean)
      .map(scope => `<span>${escapeHTML(scope)}</span>`).join('');
    return `<article class="token-card"><header class="token-card-header">`
      + `<span class="token-index">${index + 1}</span><div class="token-card-title">`
      + `<strong>${escapeHTML(sources[token.source] || token.source || 'OpenAI Token')}</strong>`
      + `<small>${escapeHTML(capturedAt)} · ${hours}</small></div>`
      + `<button class="icon-button" data-copy-openai="${index}" type="button" title="复制全部字段">${ICON.copy}</button>`
      + `<button class="icon-button" data-export-openai="${index}" type="button" title="导出 TXT">${ICON.download}</button></header>`
      + `<div class="token-fields">${tokenField('access_token', token.access_token)}`
      + `${tokenField('refresh_token', token.refresh_token)}${tokenField('id_token', token.id_token)}`
      + `${scopes ? `<div class="token-row"><div class="token-row-label"><span>scope</span></div><div class="scope-list">${scopes}</div></div>` : ''}`
      + '</div></article>';
  }).join('');
}

async function loadOpenAITokens() {
  const response = await send('GET_TOKENS');
  if (!response.ok) return 0;
  openAITokens = response.tokens || [];
  $('tokenCount').textContent = openAITokens.length;
  renderOpenAITokens(openAITokens);
  $('pendingCodePanel').hidden = !response.pendingCode;
  $('pendingCode').textContent = response.pendingCode || '';
  if (response.pendingCode && !$('openaiCode').value) $('openaiCode').value = response.pendingCode;
  if (response.pendingVerifier && !$('openaiVerifier').value) $('openaiVerifier').value = response.pendingVerifier;
  const delta = Math.max(0, openAITokens.length - previousOpenAICount);
  previousOpenAICount = openAITokens.length;
  return delta;
}

function formatOpenAIToken(token, index) {
  return [
    '='.repeat(64),
    `# OpenAI Token ${index + 1} · ${token.capturedAt || '-'} · ${token.source || '-'}`,
    '='.repeat(64),
    '', '[access_token]', token.access_token || '',
    '', '[refresh_token]', token.refresh_token || '',
    '', '[id_token]', token.id_token || '',
    '', '[token_type]', token.token_type || 'bearer',
    '', '[scope]', token.scope || '', ''
  ].join('\n');
}

function download(content, filename, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

$('tokenList').addEventListener('click', event => {
  const valueElement = event.target.closest('[data-token-value]');
  if (valueElement) {
    void copyText(decodeURIComponent(valueElement.dataset.tokenValue), 'Token 字段已复制');
    return;
  }
  const copyButton = event.target.closest('[data-copy-openai]');
  if (copyButton) {
    const index = Number(copyButton.dataset.copyOpenai);
    void copyText(formatOpenAIToken(openAITokens[index], index), 'OpenAI Token 已复制');
    return;
  }
  const exportButton = event.target.closest('[data-export-openai]');
  if (exportButton) {
    const index = Number(exportButton.dataset.exportOpenai);
    download(formatOpenAIToken(openAITokens[index], index), `openai_token_${Date.now()}.txt`, 'text/plain');
  }
});

$('exportOpenAITxt').addEventListener('click', () => {
  if (!openAITokens.length) return showToast('暂无 OpenAI Token');
  download(openAITokens.map(formatOpenAIToken).join('\n'), `openai_tokens_${Date.now()}.txt`, 'text/plain');
});
$('exportOpenAIJson').addEventListener('click', () => {
  if (!openAITokens.length) return showToast('暂无 OpenAI Token');
  download(JSON.stringify(openAITokens, null, 2), `openai_tokens_${Date.now()}.json`, 'application/json');
});
$('clearOpenAI').addEventListener('click', async () => {
  if (!confirm('确认清除全部 OpenAI Token 记录吗？')) return;
  const response = await send('CLEAR_TOKENS');
  if (!response.ok) return showToast(`清除失败：${response.error}`);
  openAITokens = [];
  previousOpenAICount = 0;
  $('tokenCount').textContent = '0';
  renderOpenAITokens([]);
  setOpenAIStep(0);
  $('openaiStatus').textContent = '就绪';
  showToast('OpenAI Token 已清除');
});

$('pendingCodePanel').addEventListener('click', () => copyText($('pendingCode').textContent, '授权码已复制'));
$('openaiManualExchange').addEventListener('click', async () => {
  const code = $('openaiCode').value.trim();
  const verifier = $('openaiVerifier').value.trim();
  if (!code || !verifier) return showToast('Authorization Code 和 Code Verifier 均为必填');
  const button = $('openaiManualExchange');
  setButtonBusy(button, true, '正在换取...', '手动换取 Token');
  const response = await send('MANUAL_EXCHANGE', { code, verifier });
  setButtonBusy(button, false, '', '手动换取 Token');
  if (!response.ok) return showToast(`换取失败：${response.error}`);
  await send('CLEAR_PENDING');
  await loadOpenAITokens();
  document.querySelector('.subtab[data-tab="tokens"]').click();
  showToast('OpenAI Token 换取成功');
});

$('importSession').addEventListener('click', async () => {
  const payload = $('sessionPayload').value.trim();
  if (!payload) return showToast('请粘贴 Session JSON 或 sessionToken');
  const button = $('importSession');
  const status = $('sessionStatus');
  setButtonBusy(button, true, '正在导入...', '导入并登录');
  status.textContent = '正在清理旧 Cookie 并写入 chatgpt.com Session...';
  const response = await send('IMPORT_CHATGPT_SESSION', {
    payload,
    openChatGPT: $('openChatGPTAfterImport').checked
  });
  setButtonBusy(button, false, '', '导入并登录');
  if (!response.ok) {
    status.textContent = response.error || '导入失败';
    status.style.color = 'var(--danger)';
    return showToast(`导入失败：${response.error}`);
  }
  const details = [response.email, response.planType, response.expiresAt
    ? `有效至 ${new Date(response.expiresAt).toLocaleString('zh-CN')}` : ''].filter(Boolean);
  status.textContent = `导入成功${details.length ? ` · ${details.join(' · ')}` : ''}`;
  status.style.color = 'var(--success)';
  $('openaiStatus').textContent = 'Session 已导入';
  if (response.accessTokenStored) await loadOpenAITokens();
  showToast('ChatGPT Session 已导入');
});

// Grok SSO import flow
$('importGrokSSO').addEventListener('click', async () => {
  const payload = $('grokSSOPayload').value.trim();
  if (!payload) return showToast('请粘贴 Grok sso Cookie 或 Session JSON');
  const button = $('importGrokSSO');
  const status = $('grokSSOStatus');
  setButtonBusy(button, true, '正在导入...', '导入并登录');
  status.textContent = '正在写入 grok.com Cookie...';
  const response = await send('IMPORT_GROK_SSO', {
    payload,
    openGrok: $('openGrokAfterImport').checked
  });
  setButtonBusy(button, false, '', '导入并登录');
  if (!response.ok) {
    status.textContent = response.error || '导入失败';
    status.style.color = 'var(--danger)';
    return showToast(`导入失败：${response.error}`);
  }
  const details = [response.email, response.xUsername, response.expiresAt
    ? `有效至 ${new Date(response.expiresAt).toLocaleString('zh-CN')}` : ''].filter(Boolean);
  status.textContent = `导入成功${details.length ? ` · ${details.join(' · ')}` : ''}`;
  status.style.color = 'var(--success)';
  showToast('Grok SSO 已导入');
});

// Claude flow
function formatTime(value) {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '-' : date.toLocaleString('zh-CN', { hour12: false });
}

function renderClaudeState(state) {
  const active = Boolean(state.captureActive);
  const exchanging = Boolean(state.oauthExchangeInProgress);
  const pending = Boolean(state.oauthCodeVerifier && state.oauthState);
  currentClaudeToken = state.capturedToken || null;
  $('claudeStateDot').className = 'state-dot';

  if (currentClaudeToken) {
    $('claudeStateDot').classList.add('success');
    $('claudeStatusTitle').textContent = 'Token 已捕获';
    $('claudeStatusDetail').textContent = '捕获已停止，Token 仅保存在本次浏览器会话。';
  } else if (exchanging) {
    $('claudeStateDot').classList.add('active');
    $('claudeStatusTitle').textContent = '正在交换 Token';
    $('claudeStatusDetail').textContent = '已识别 authorization code，正在请求 Claude Token 端点。';
  } else if (active) {
    $('claudeStateDot').classList.add('active');
    $('claudeStatusTitle').textContent = '正在监听 Claude';
    $('claudeStatusDetail').textContent = '请在 Claude 标签页完成 OAuth 请求。';
  } else if (pending) {
    $('claudeStateDot').classList.add('active');
    $('claudeStatusTitle').textContent = '等待 Claude 授权回调';
    $('claudeStatusDetail').textContent = '完成官方页面授权后将自动交换 Token。';
  } else {
    $('claudeStatusTitle').textContent = '未开始';
    $('claudeStatusDetail').textContent = '生成授权 URL，或监听已有 Claude Token 请求。';
  }

  $('claudeOpenAuth').disabled = exchanging;
  $('claudeExchange').disabled = exchanging;
  $('claudeListen').disabled = active;
  $('claudeStop').disabled = !active;
  $('claudeURLPanel').hidden = !state.oauthAuthorizeURL;
  $('claudeURL').value = state.oauthAuthorizeURL || '';
  $('claudeTokenPanel').hidden = !currentClaudeToken;
  $('claudeError').hidden = !state.captureError;
  $('claudeError').textContent = state.captureError || '';

  if (currentClaudeToken) {
    $('claudeAccessToken').value = currentClaudeToken.access_token || '';
    $('claudeRefreshToken').value = currentClaudeToken.refresh_token || '';
    $('claudeExpires').textContent = currentClaudeToken.expires_in ? `${currentClaudeToken.expires_in} 秒` : '-';
    $('claudeCapturedAt').textContent = formatTime(currentClaudeToken.captured_at);
  }
}

async function refreshClaudeState() {
  const response = await send('CLAUDE_GET_STATE');
  if (!response.ok) {
    $('claudeError').hidden = false;
    $('claudeError').textContent = response.error || '读取 Claude 状态失败';
    return;
  }
  renderClaudeState(response.state);
}

$('claudeOpenAuth').addEventListener('click', async () => {
  const button = $('claudeOpenAuth');
  setButtonBusy(button, true, '正在生成...', '生成并打开授权 URL');
  const response = await send('CLAUDE_GENERATE_AUTH');
  setButtonBusy(button, false, '', '生成并打开授权 URL');
  await refreshClaudeState();
  if (!response.ok) showToast(`Claude 授权失败：${response.error}`);
});
$('claudeCopyURL').addEventListener('click', () => copyText($('claudeURL').value, 'Claude 授权 URL 已复制'));
$('claudeExchange').addEventListener('click', async () => {
  const value = $('claudeCode').value.trim();
  if (!value) return showToast('请粘贴 Claude authorization code 或回调 URL');
  const response = await send('CLAUDE_EXCHANGE', { value });
  await refreshClaudeState();
  showToast(response.ok ? 'Claude Token 交换成功' : `交换失败：${response.error}`);
});
$('claudeListen').addEventListener('click', async () => {
  const response = await send('CLAUDE_CAPTURE_START');
  await refreshClaudeState();
  showToast(response.ok ? 'Claude 请求监听已启动' : `监听失败：${response.error}`);
});
$('claudeStop').addEventListener('click', async () => {
  await send('CLAUDE_CAPTURE_STOP');
  await refreshClaudeState();
});
$('claudeReveal').addEventListener('click', () => {
  claudeTokensRevealed = !claudeTokensRevealed;
  const type = claudeTokensRevealed ? 'text' : 'password';
  $('claudeAccessToken').type = type;
  $('claudeRefreshToken').type = type;
  $('claudeReveal').textContent = claudeTokensRevealed ? '隐藏 Token' : '显示 Token';
});
$('claudeCopy').addEventListener('click', () => {
  if (currentClaudeToken) void copyText(JSON.stringify(currentClaudeToken, null, 2), 'Claude Token JSON 已复制');
});
$('claudeClear').addEventListener('click', async () => {
  await send('CLAUDE_CLEAR');
  currentClaudeToken = null;
  claudeTokensRevealed = false;
  $('claudeAccessToken').type = 'password';
  $('claudeRefreshToken').type = 'password';
  $('claudeReveal').textContent = '显示 Token';
  await refreshClaudeState();
  showToast('Claude 会话数据已清除');
});

$('importClaudeSession').addEventListener('click', async () => {
  const payload = $('claudeSessionPayload').value.trim();
  if (!payload) return showToast('请粘贴 Claude sessionKey 或 Cookie 字符串');
  const button = $('importClaudeSession');
  const status = $('claudeSessionStatus');
  setButtonBusy(button, true, '正在导入...', '导入并登录');
  status.textContent = '正在写入 Claude Cookie...';
  const response = await send('IMPORT_CLAUDE_SESSION', {
    payload,
    openClaude: $('openClaudeAfterImport').checked
  });
  setButtonBusy(button, false, '', '导入并登录');
  if (!response.ok) {
    status.textContent = response.error || '导入失败';
    status.style.color = 'var(--danger)';
    return showToast(`导入失败：${response.error}`);
  }
  const details = [response.expiresAt
    ? `有效至 ${new Date(response.expiresAt).toLocaleString('zh-CN')}` : ''].filter(Boolean);
  status.textContent = `导入成功${details.length ? ` · ${details.join(' · ')}` : ''}`;
  status.style.color = 'var(--success)';
  showToast('Claude Session 已导入');
});

// Antigravity flow
function renderAntigravityState(state) {
  currentAntigravityToken = state.capturedToken || null;
  $('antigravityStateDot').className = 'state-dot';

  if (currentAntigravityToken) {
    $('antigravityStateDot').classList.add('success');
    $('antigravityStatusTitle').textContent = 'Token 已获取';
    $('antigravityStatusDetail').textContent = '凭据仅保存在本次浏览器会话，可复制 JSON 导出。';
  } else if (state.exchanging) {
    $('antigravityStateDot').classList.add('active');
    $('antigravityStatusTitle').textContent = '正在交换 Token';
    $('antigravityStatusDetail').textContent = '正在请求 Google OAuth Token 端点。';
  } else if (state.oauthPending) {
    $('antigravityStateDot').classList.add('active');
    $('antigravityStatusTitle').textContent = '等待 Google 授权回调';
    $('antigravityStatusDetail').textContent = '回调到 localhost:1456 后将自动完成 Token 交换。';
  } else {
    $('antigravityStatusTitle').textContent = '未开始';
    $('antigravityStatusDetail').textContent = '点击按钮生成 Google 授权 URL。';
  }

  $('antigravityOpenAuth').disabled = state.exchanging;
  $('antigravityExchange').disabled = state.exchanging;
  $('antigravityURLPanel').hidden = !state.oauthAuthorizeURL;
  $('antigravityURL').value = state.oauthAuthorizeURL || '';
  $('antigravityTokenPanel').hidden = !currentAntigravityToken;
  $('antigravityError').hidden = !state.error;
  $('antigravityError').textContent = state.error || '';

  if (currentAntigravityToken) {
    $('antigravityEmail').textContent = currentAntigravityToken.email || '-';
    $('antigravityName').textContent = currentAntigravityToken.name || '-';
    $('antigravityAccessToken').value = currentAntigravityToken.access_token || '';
    $('antigravityRefreshToken').value = currentAntigravityToken.refresh_token || '';
    $('antigravityIDToken').value = currentAntigravityToken.id_token || '';
    $('antigravityExpires').textContent = currentAntigravityToken.expires_in
      ? `${currentAntigravityToken.expires_in} 秒`
      : '-';
    $('antigravityCapturedAt').textContent = formatTime(currentAntigravityToken.captured_at);
  }
}

async function refreshAntigravityState() {
  const response = await send('ANTIGRAVITY_GET_STATE');
  if (!response.ok) {
    $('antigravityError').hidden = false;
    $('antigravityError').textContent = response.error || '读取 Antigravity 状态失败';
    return;
  }
  renderAntigravityState(response.state);
}

$('antigravityOpenAuth').addEventListener('click', async () => {
  const button = $('antigravityOpenAuth');
  setButtonBusy(button, true, '正在生成...', '生成并打开授权 URL');
  const response = await send('ANTIGRAVITY_GENERATE_AUTH');
  setButtonBusy(button, false, '', '生成并打开授权 URL');
  await refreshAntigravityState();
  showToast(response.ok ? 'Antigravity 授权页已打开' : `生成失败：${response.error}`);
});

$('antigravityCopyURL').addEventListener('click', () => (
  copyText($('antigravityURL').value, 'Antigravity 授权 URL 已复制')
));

$('antigravityExchange').addEventListener('click', async () => {
  const value = $('antigravityCode').value.trim();
  if (!value) return showToast('请粘贴 Antigravity authorization code 或回调 URL');
  const response = await send('ANTIGRAVITY_EXCHANGE', { value });
  await refreshAntigravityState();
  showToast(response.ok ? 'Antigravity Token 交换成功' : `交换失败：${response.error}`);
});

$('antigravityReveal').addEventListener('click', () => {
  antigravityTokensRevealed = !antigravityTokensRevealed;
  const type = antigravityTokensRevealed ? 'text' : 'password';
  $('antigravityAccessToken').type = type;
  $('antigravityRefreshToken').type = type;
  $('antigravityIDToken').type = type;
  $('antigravityReveal').textContent = antigravityTokensRevealed ? '隐藏 Token' : '显示 Token';
});

$('antigravityCopy').addEventListener('click', () => {
  if (currentAntigravityToken) {
    void copyText(JSON.stringify(currentAntigravityToken, null, 2), 'Antigravity Token JSON 已复制');
  }
});

$('antigravityClear').addEventListener('click', async () => {
  await send('ANTIGRAVITY_CLEAR');
  currentAntigravityToken = null;
  antigravityTokensRevealed = false;
  $('antigravityAccessToken').type = 'password';
  $('antigravityRefreshToken').type = 'password';
  $('antigravityIDToken').type = 'password';
  $('antigravityReveal').textContent = '显示 Token';
  await refreshAntigravityState();
  showToast('Antigravity 会话数据已清除');
});

// Grok OAuth flow
function renderGrokState(state) {
  currentGrokToken = state.capturedToken || null;
  $('grokStateDot').className = 'state-dot';

  if (currentGrokToken) {
    $('grokStateDot').classList.add('success');
    $('grokStatusTitle').textContent = 'Token 已获取';
    $('grokStatusDetail').textContent = '凭据仅保存在本次浏览器会话，可复制 JSON 导出。';
  } else if (state.exchanging) {
    $('grokStateDot').classList.add('active');
    $('grokStatusTitle').textContent = '正在交换 Token';
    $('grokStatusDetail').textContent = '已识别 authorization code，正在请求 Grok Token 端点。';
  } else if (state.oauthPending) {
    $('grokStateDot').classList.add('active');
    $('grokStatusTitle').textContent = '等待 Grok 授权回调';
    $('grokStatusDetail').textContent = '回调到 127.0.0.1:51234 后将自动完成 Token 交换。';
  } else {
    $('grokStatusTitle').textContent = '未开始';
    $('grokStatusDetail').textContent = '点击按钮生成 Grok 授权 URL。';
  }

  $('grokOpenAuth').disabled = state.exchanging;
  $('grokExchange').disabled = state.exchanging;
  $('grokURLPanel').hidden = !state.oauthAuthorizeURL;
  $('grokURL').value = state.oauthAuthorizeURL || '';
  $('grokTokenPanel').hidden = !currentGrokToken;
  $('grokError').hidden = !state.error;
  $('grokError').textContent = state.error || '';

  if (currentGrokToken) {
    $('grokEmail').textContent = currentGrokToken.email || '-';
    $('grokName').textContent = currentGrokToken.name || '-';
    $('grokAccessToken').value = currentGrokToken.access_token || '';
    $('grokRefreshToken').value = currentGrokToken.refresh_token || '';
    $('grokIDToken').value = currentGrokToken.id_token || '';
    $('grokExpires').textContent = currentGrokToken.expires_in
      ? `${currentGrokToken.expires_in} 秒`
      : '-';
    $('grokCapturedAt').textContent = formatTime(currentGrokToken.captured_at);
  }
}

async function refreshGrokState() {
  const response = await send('GROK_GET_STATE');
  if (!response.ok) {
    $('grokError').hidden = false;
    $('grokError').textContent = response.error || '读取 Grok 状态失败';
    return;
  }
  renderGrokState(response.state);
}

$('grokOpenAuth').addEventListener('click', async () => {
  const button = $('grokOpenAuth');
  setButtonBusy(button, true, '正在生成...', '生成并打开授权 URL');
  const response = await send('GROK_GENERATE_AUTH');
  setButtonBusy(button, false, '', '生成并打开授权 URL');
  await refreshGrokState();
  showToast(response.ok ? 'Grok 授权页已打开' : `生成失败：${response.error}`);
});

$('grokCopyURL').addEventListener('click', () => (
  copyText($('grokURL').value, 'Grok 授权 URL 已复制')
));

$('grokExchange').addEventListener('click', async () => {
  const value = $('grokCode').value.trim();
  if (!value) return showToast('请粘贴 Grok authorization code 或回调 URL');
  const response = await send('GROK_EXCHANGE', { value });
  await refreshGrokState();
  showToast(response.ok ? 'Grok Token 交换成功' : `交换失败：${response.error}`);
});

$('grokReveal').addEventListener('click', () => {
  grokTokensRevealed = !grokTokensRevealed;
  const type = grokTokensRevealed ? 'text' : 'password';
  $('grokAccessToken').type = type;
  $('grokRefreshToken').type = type;
  $('grokIDToken').type = type;
  $('grokReveal').textContent = grokTokensRevealed ? '隐藏 Token' : '显示 Token';
});

$('grokCopy').addEventListener('click', () => {
  if (currentGrokToken) {
    void copyText(JSON.stringify(currentGrokToken, null, 2), 'Grok Token JSON 已复制');
  }
});

$('grokClear').addEventListener('click', async () => {
  await send('GROK_CLEAR');
  currentGrokToken = null;
  grokTokensRevealed = false;
  $('grokAccessToken').type = 'password';
  $('grokRefreshToken').type = 'password';
  $('grokIDToken').type = 'password';
  $('grokReveal').textContent = '显示 Token';
  await refreshGrokState();
  showToast('Grok 会话数据已清除');
});

// Google One / Gemini 订阅凭据
let googleCaptureResult = null;
let googleAccounts = [];
let selectedGoogleAccount = null;

function accountIdentityKey(account) {
  if (!account) return '';
  if (account.gaia) return `gaia:${account.gaia}`;
  if (account.email) return `email:${account.email.toLowerCase()}`;
  return Number.isInteger(account.authuser) ? `u:${account.authuser}` : '';
}

function isSameGoogleAccount(a, b) {
  if (!a || !b) return false;
  if (a.gaia && b.gaia) return String(a.gaia) === String(b.gaia);
  if (a.email && b.email) return a.email.toLowerCase() === b.email.toLowerCase();
  return Number.isInteger(a.authuser) && Number.isInteger(b.authuser) && a.authuser === b.authuser;
}

function updateGoogleAccountNotice(account, customWarning) {
  const notice = $('googleMultiAccountNotice');
  if (!account) {
    notice.hidden = true;
    notice.textContent = '';
    return;
  }
  if (customWarning) {
    notice.hidden = false;
    notice.textContent = customWarning;
    return;
  }
  if (account.needsReauth) {
    notice.hidden = false;
    notice.textContent = `账号 ${account.email}（u/${account.authuser}）会话已过期，点击「去登录」将直接定位该账号登录。`;
    return;
  }
  if (Number.isInteger(account.authuser) && account.authuser > 0) {
    notice.hidden = false;
    notice.textContent = `已锁定多账号槽位 u/${account.authuser}（${account.email}）。点击「获取选中账户 Cookie」将自动同步 Play/One 上下文、核验防串号并在导出中标注 authuser=${account.authuser}。`;
    return;
  }
  notice.hidden = true;
  notice.textContent = '';
}

function updateGoogleAccountButtons() {
  const hasSelected = Boolean(selectedGoogleAccount);
  $('googleSwitchAccount').disabled = !hasSelected;
  $('googleOpenAccountPlay').disabled = !hasSelected;
  $('googleCapture').textContent = hasSelected
    ? `获取 u/${selectedGoogleAccount.authuser} Cookie`
    : '获取选中账户 Cookie';
}

function renderGoogleAccountList() {
  const listEl = $('googleAccountList');
  const countEl = $('googleAccountCount');
  const keyword = ($('googleAccountSearch').value || '').trim().toLowerCase();

  countEl.textContent = googleAccounts.length
    ? `已登录 ${googleAccounts.length} 个`
    : '未检测到账户';

  if (!googleAccounts.length) {
    listEl.innerHTML = '<div class="account-empty">未读取到已登录的 Google 账户。请先在浏览器登录 Google 后点击「刷新列表」。</div>';
    updateGoogleAccountButtons();
    updateGoogleAccountNotice(null);
    return;
  }

  const filtered = googleAccounts.filter(acc => {
    if (!keyword) return true;
    const haystack = [
      acc.email,
      acc.name,
      acc.gaia,
      `u/${acc.authuser}`,
      `authuser=${acc.authuser}`,
      String(acc.authuser),
    ].filter(Boolean).join(' ').toLowerCase();
    return haystack.includes(keyword);
  });

  if (!filtered.length) {
    listEl.innerHTML = `<div class="account-empty">没有匹配「${escapeHtml(keyword)}」的 Google 账户</div>`;
    updateGoogleAccountButtons();
    return;
  }

  listEl.innerHTML = filtered.map(acc => {
    const selected = isSameGoogleAccount(acc, selectedGoogleAccount);
    const classes = ['account-item'];
    if (selected) classes.push('selected');
    if (acc.needsReauth) classes.push('reauth');

    const subParts = [acc.name, acc.gaia ? `GAIA ${acc.gaia}` : ''].filter(Boolean);
    const badges = [];
    if (acc.isDefault) badges.push('<span class="account-badge default">默认</span>');
    if (acc.isPlayActive) badges.push('<span class="account-badge play">Play</span>');
    if (acc.needsReauth) {
      badges.push('<span class="account-badge reauth">需重登</span>');
      badges.push(`<button class="account-relogin-btn" type="button" data-relogin-authuser="${acc.authuser}">去登录</button>`);
    } else if (selected) {
      badges.push('<span class="account-badge selected">已选</span>');
    }

    return `<div class="${classes.join(' ')}" role="option" aria-selected="${selected ? 'true' : 'false'}" tabindex="0" data-account-authuser="${acc.authuser}">`
      + `<span class="account-slot">u/${acc.authuser}</span>`
      + `<div class="account-meta">`
      + `<span class="account-email" title="${escapeHtml(acc.email)}">${escapeHtml(acc.email)}</span>`
      + (subParts.length ? `<span class="account-sub">${escapeHtml(subParts.join(' · '))}</span>` : '')
      + `</div>`
      + `<div class="account-badges">${badges.join('')}</div>`
      + `</div>`;
  }).join('');

  updateGoogleAccountButtons();
  updateGoogleAccountNotice(selectedGoogleAccount);
}

async function refreshGoogleAccounts(options = {}) {
  const btn = $('googleRefreshAccounts');
  const countEl = $('googleAccountCount');
  btn.disabled = true;
  btn.textContent = '扫描中…';
  countEl.textContent = '正在扫描多账户…';
  const response = await send('GOOGLE_LIST_ACCOUNTS');
  btn.disabled = false;
  btn.textContent = '刷新列表';

  if (!response.ok) {
    googleAccounts = [];
    selectedGoogleAccount = null;
    renderGoogleAccountList();
    if (!options.silent) showToast(`读取 Google 账户失败：${response.error || '未知错误'}`);
    return null;
  }

  googleAccounts = Array.isArray(response.accounts) ? response.accounts : [];
  countEl.title = response.source ? `账户发现来源: ${response.source}` : '';
  if (response.selected) {
    selectedGoogleAccount = response.selected;
  } else if (selectedGoogleAccount) {
    selectedGoogleAccount = googleAccounts.find(a => isSameGoogleAccount(a, selectedGoogleAccount)) || googleAccounts[0] || null;
  } else {
    selectedGoogleAccount = googleAccounts[0] || null;
  }
  renderGoogleAccountList();
  return selectedGoogleAccount;
}

async function switchToSelectedGoogleAccount(account, options = {}) {
  const target = account || selectedGoogleAccount;
  if (!target) {
    showToast('请先在上方选择一个 Google 账户');
    return null;
  }
  selectedGoogleAccount = target;
  renderGoogleAccountList();

  const btn = $('googleSwitchAccount');
  setButtonBusy(btn, true, '正在切换校验…', '切换并校验账户');
  setGoogleStatus(`切换 u/${target.authuser}…`, 'warning');
  $('googleExportStatus').textContent = `正在切换并核验 ${target.email}（u/${target.authuser}）…`;

  const response = await send('GOOGLE_SWITCH_ACCOUNT', {
    account: target,
    syncTabs: $('googleSyncTabs').checked,
    openSites: options.openSites,
    openLoginIfNeeded: Boolean(options.openLoginIfNeeded),
  });
  setButtonBusy(btn, false, '', '切换并校验账户');

  if (!response.ok) {
    if (response.needsReauth) {
      setGoogleStatus('该账号需重登', 'warning');
      $('googleExportStatus').textContent = response.error || `账号 ${target.email} 需要重新登录`;
      updateGoogleAccountNotice({ ...target, needsReauth: true }, response.error);
      showToast(response.error || '该账号需要重新登录');
      return response;
    }
    setGoogleStatus('切换失败', 'error');
    $('googleExportStatus').textContent = response.error || '切换账户失败';
    showToast(`切换失败：${response.error || '未知错误'}`);
    return response;
  }

  if (response.account) {
    selectedGoogleAccount = response.account;
    googleAccounts = googleAccounts.map(acc => (
      isSameGoogleAccount(acc, response.account)
        ? { ...acc, ...response.account, isPlayActive: Boolean(response.playOk || acc.isPlayActive) }
        : { ...acc, isPlayActive: response.playOk ? false : acc.isPlayActive }
    ));
    renderGoogleAccountList();
  }

  updateGoogleAccountNotice(selectedGoogleAccount, response.warning || '');
  if (response.probe) {
    renderGoogleReadout({
      ...response.probe,
      email: (response.account && response.account.email) || response.probe.email,
      gaia: (response.account && response.account.gaia) || response.probe.gaia,
      authuser: response.account ? response.account.authuser : response.probe.authuser,
    });
  }

  const syncedCount = Array.isArray(response.syncedTabs) ? response.syncedTabs.length : 0;
  setGoogleStatus(`已切至 u/${selectedGoogleAccount.authuser}`, 'ok');
  $('googleExportStatus').textContent = [
    `已精准切换并核验：${selectedGoogleAccount.email}（u/${selectedGoogleAccount.authuser}）`,
    response.playOk ? 'Play 会话已同步' : 'Play 待打开确认',
    syncedCount ? `已同步 ${syncedCount} 个标签页` : '',
  ].filter(Boolean).join(' · ');
  if (!options.silent) {
    showToast(`已切换到 ${selectedGoogleAccount.email}（u/${selectedGoogleAccount.authuser}）`);
  }
  return response;
}

$('googleAccountSearch').addEventListener('input', () => renderGoogleAccountList());
$('googleRefreshAccounts').addEventListener('click', async () => {
  const acc = await refreshGoogleAccounts();
  if (acc) showToast(`已加载 ${googleAccounts.length} 个 Google 账户`);
});

$('googleAccountList').addEventListener('click', async (event) => {
  const reloginBtn = event.target.closest('[data-relogin-authuser]');
  if (reloginBtn) {
    event.stopPropagation();
    const idx = Number(reloginBtn.getAttribute('data-relogin-authuser'));
    const acc = googleAccounts.find(a => a.authuser === idx);
    if (!acc) return;
    selectedGoogleAccount = acc;
    renderGoogleAccountList();
    const res = await send('GOOGLE_OPEN_SITES', { sites: ['accounts'], account: acc });
    if (!res.ok) return showToast(`打开登录页失败：${res.error}`);
    showToast(`已打开 ${acc.email} 的精准登录页`);
    return;
  }

  const item = event.target.closest('[data-account-authuser]');
  if (!item) return;
  const idx = Number(item.getAttribute('data-account-authuser'));
  const acc = googleAccounts.find(a => a.authuser === idx);
  if (!acc) return;
  await switchToSelectedGoogleAccount(acc);
});

$('googleAccountList').addEventListener('keydown', async (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const item = event.target.closest('[data-account-authuser]');
  if (!item) return;
  event.preventDefault();
  const idx = Number(item.getAttribute('data-account-authuser'));
  const acc = googleAccounts.find(a => a.authuser === idx);
  if (!acc) return;
  await switchToSelectedGoogleAccount(acc);
});

$('googleSwitchAccount').addEventListener('click', () => {
  void switchToSelectedGoogleAccount(selectedGoogleAccount);
});

$('googleOpenAccountPlay').addEventListener('click', async () => {
  if (!selectedGoogleAccount) return showToast('请先选择目标 Google 账户');
  const res = await send('GOOGLE_OPEN_SITES', {
    sites: ['play'],
    account: selectedGoogleAccount,
  });
  if (!res.ok) return showToast(`打开 Play 失败：${res.error}`);
  showToast(`已打开 ${selectedGoogleAccount.email}（u/${selectedGoogleAccount.authuser}）的 Play 订阅页`);
});

document.querySelectorAll('[data-google-tab]').forEach(button => {
  button.addEventListener('click', () => {
    document.querySelectorAll('[data-google-tab]').forEach(item => item.classList.remove('active'));
    document.querySelectorAll('#platform-google .subtab-panel').forEach(panel => panel.classList.remove('active'));
    button.classList.add('active');
    $(`google-tab-${button.dataset.googleTab}`).classList.add('active');
  });
});

function setGoogleStatus(text, tone) {
  $('googleStatus').textContent = text;
  const status = $('googleExportStatus');
  if (status) {
    status.style.color = tone === 'error' ? 'var(--danger)'
      : tone === 'warning' ? 'var(--warning)' : 'var(--success)';
  }
}

function renderGoogleReadout(state) {
  const readout = $('googleReadout');
  if (!state) {
    readout.hidden = true;
    return;
  }
  readout.hidden = false;
  const slotPrefix = Number.isInteger(state.authuser) ? `[u/${state.authuser}] ` : '';
  $('googleAccount').textContent = state.email
    ? `${slotPrefix}${state.email}`
    : (state.loggedIn ? `${slotPrefix}已登录（未解析到邮箱）` : `${slotPrefix}未登录`);
  $('googleGaia').textContent = state.gaia || '-';
  const caps = [];
  if (state.hasSapisid !== undefined) caps.push(state.hasSapisid ? 'SAPISID ✓' : 'SAPISID ✗');
  if (state.hasStrong !== undefined) caps.push(state.hasStrong ? '强会话 ✓' : '强会话 ✗');
  if (state.finalUrl && /signin/.test(state.finalUrl)) caps.push('需登录');
  $('googleCapability').textContent = caps.join(' · ') || (state.loggedIn ? '已登录' : '未登录');
}

async function probeGoogle() {
  const response = await send('GOOGLE_PROBE', {
    account: selectedGoogleAccount || null,
  });
  if (!response.ok) {
    setGoogleStatus('检测失败', 'error');
    $('googleExportStatus').textContent = response.error || '检测失败';
    return;
  }
  renderGoogleReadout(response.state);
  setGoogleStatus(response.state && response.state.hasSapisid ? '凭据齐备' : '缺少强会话');
}

$('googleProbe').addEventListener('click', () => { void probeGoogle(); });

const SITE_LABELS = {
  gemini: 'Gemini',
  play: 'Play 订阅页 (play.google.com)',
  one: 'Google One (one.google.com)',
  payments: '付款中心 (payments.google.com)',
  accounts: '账号中心 (accounts.google.com)',
};

const GOOGLE_EXPORT_BUTTON_IDS = [
  'googleCopyTxt',
  'googleSaveTxt',
  'googleCopyHeader',
  'googleCopyJson',
  'googleCopyPython',
];

let googlePendingSites = [];

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function setGoogleExportEnabled(enabled) {
  for (const id of GOOGLE_EXPORT_BUTTON_IDS) {
    const el = $(id);
    if (el) el.disabled = !enabled;
  }
}

function clearGoogleExportOutputs() {
  googleCaptureResult = null;
  $('googleCookiesTxt').value = '';
  $('googleCookieHeader').value = '';
  $('googleCredsJSON').value = '';
  $('googlePythonSnippet').value = '';
  setGoogleExportEnabled(false);
}

function renderGoogleMissingGate(response) {
  clearGoogleExportOutputs();
  const panel = $('googleSitePanel');
  const box = $('googleMissingCookies');
  const list = $('googleSiteList');
  const missingCookies = response.missingCookies || (response.summary && response.summary.missingCookies) || [];
  const missingDomains = response.missingDomains || (response.summary && response.summary.missingDomains) || [];

  panel.hidden = false;
  if (missingCookies.length) {
    box.hidden = false;
    box.textContent = `缺少 Cookie（${missingCookies.length} 项）：${missingCookies.join('、')}`;
  } else {
    box.hidden = true;
    box.textContent = '';
  }

  googlePendingSites = missingDomains.map(d => d.key);
  $('googleSiteHint').textContent = missingDomains.length
    ? `缺 ${missingCookies.length} 项 · 需打开 ${missingDomains.length} 个域名`
    : 'Cookie 不完整，禁止导出';

  list.innerHTML = missingDomains.map(domain => {
    const label = escapeHtml(domain.label || SITE_LABELS[domain.key] || domain.host || domain.key);
    const hostUrl = escapeHtml(domain.url || domain.host || '');
    const need = escapeHtml((domain.missing || []).join('、'));
    const key = escapeHtml(domain.key);
    return `<li><span class="site-dot"></span>`
      + `<div class="site-item-body">`
      + `<span class="site-name">${label}</span>`
      + `<span class="site-note">打开：${hostUrl}</span>`
      + (need ? `<span class="site-note">补齐：${need}</span>` : '')
      + `</div>`
      + `<button class="site-open-btn" type="button" data-open-site-key="${key}">打开</button>`
      + `</li>`;
  }).join('');

  setGoogleStatus('Cookie 不全（禁止导出）', 'warning');
  $('googleExportStatus').textContent = response.message || 'Cookie 不完整，暂不允许导出';
  showToast(response.message || 'Cookie 不完整，暂不允许导出');
}

function renderGoogleSites(sites, hintText) {
  const panel = $('googleSitePanel');
  const box = $('googleMissingCookies');
  const list = $('googleSiteList');
  if (!sites || !sites.length) {
    panel.hidden = true;
    box.hidden = true;
    box.textContent = '';
    list.innerHTML = '';
    return;
  }
  panel.hidden = false;
  box.hidden = true;
  box.textContent = '';
  googlePendingSites = sites.filter(s => !s.ok).map(s => s.key);
  $('googleSiteHint').textContent = hintText
    || (googlePendingSites.length ? `${googlePendingSites.length} 个站点待登录` : '全部就绪');
  list.innerHTML = sites.map(site => {
    const ok = site && site.ok;
    const label = escapeHtml(SITE_LABELS[site.key] || site.key);
    const note = escapeHtml(site.hint || (site.error ? site.error : ''));
    return `<li class="${ok ? 'ok' : ''}"><span class="site-dot"></span>`
      + `<div class="site-item-body"><span class="site-name">${label}</span>`
      + `<span class="site-note">${note}</span></div></li>`;
  }).join('');
}

$('googleSiteList').addEventListener('click', async (event) => {
  const btn = event.target.closest('[data-open-site-key]');
  if (!btn) return;
  const key = btn.getAttribute('data-open-site-key');
  if (!key) return;
  const response = await send('GOOGLE_OPEN_SITES', {
    sites: [key],
    account: selectedGoogleAccount || null,
  });
  if (!response.ok) return showToast(`打开失败：${response.error}`);
  showToast(`已打开 ${SITE_LABELS[key] || key}`);
});

$('googleCapture').addEventListener('click', async () => {
  const button = $('googleCapture');
  const idleLabel = selectedGoogleAccount
    ? `获取 u/${selectedGoogleAccount.authuser} Cookie`
    : '获取选中账户 Cookie';
  setButtonBusy(button, true, '正在校验并读取…', idleLabel);
  $('googleExportStatus').textContent = selectedGoogleAccount
    ? `正在精准切换并校验 ${selectedGoogleAccount.email}（u/${selectedGoogleAccount.authuser}）的 Cookie…`
    : '正在检查 google.com 域下的关键 Cookie 完整性…';
  const response = await send('GOOGLE_CAPTURE_CREDENTIALS', {
    account: selectedGoogleAccount || null,
    switchBeforeCapture: Boolean(selectedGoogleAccount),
    syncTabs: $('googleSyncTabs').checked,
  });
  setButtonBusy(button, false, '', idleLabel);
  if (!response.ok) {
    clearGoogleExportOutputs();
    setGoogleStatus('导出失败', 'error');
    $('googleExportStatus').textContent = response.error || '导出失败';
    showToast(response.error || '导出失败');
    return;
  }
  // 严格门禁：关键 Cookie 或站点会话不全时禁止导出，明确列出缺失项与待打开域名
  if (response.needsLogin || response.exportAllowed === false) {
    renderGoogleMissingGate(response);
    return;
  }
  await applyGoogleCapture(response);
});

async function applyGoogleCapture(response) {
  if (!response || response.exportAllowed === false || !response.cookiesTxt) {
    renderGoogleMissingGate(response || {});
    return;
  }
  googleCaptureResult = response;
  if (response.account) {
    selectedGoogleAccount = { ...(selectedGoogleAccount || {}), ...response.account };
    renderGoogleAccountList();
  }
  updateGoogleAccountNotice(selectedGoogleAccount, response.multiAccountWarning || '');

  $('googleCookiesTxt').value = response.cookiesTxt || '';
  $('googleCookieHeader').value = response.cookieHeader || '';
  $('googleCredsJSON').value = JSON.stringify({
    provider: response.provider,
    capturedAt: response.capturedAt,
    purpose: response.purpose,
    ...(response.account ? { account: response.account } : {}),
    ...(response.multiAccountWarning ? { multiAccountWarning: response.multiAccountWarning } : {}),
    summary: response.summary,
    credentials: response.credentials,
    cookies: response.cookies
  }, null, 2);
  $('googlePythonSnippet').value = response.python || '';
  setGoogleExportEnabled(true);
  $('googleSitePanel').hidden = true;
  $('googleMissingCookies').hidden = true;
  googlePendingSites = [];

  const summary = response.summary || {};
  const bucketText = Object.entries(summary.buckets || {})
    .map(([key, names]) => `${key}:${names.length}`).join(' ');
  const accountLabel = response.account && response.account.email
    ? `${response.account.email} (u/${response.account.authuser})`
    : '';
  $('googleExportStatus').textContent = [
    accountLabel,
    `共 ${summary.total || 0} 条 Cookie`,
    '关键 Cookie 与站点会话齐全（可导出）',
    bucketText,
  ].filter(Boolean).join(' · ');

  // PSIDTS 是否在导出前被刷新过（旧值会让脚本一跑就 302 到登录页）
  const refresh = response.sessionRefresh || {};
  if (refresh.rotated && refresh.rotated.length) {
    $('googleExportStatus').textContent += ` · 已刷新 ${refresh.rotated.join('/')}`;
  }

  setGoogleStatus(response.account ? `u/${response.account.authuser} · 可导出` : '齐全 · 可导出', 'ok');
  renderGoogleReadout({
    email: response.account ? response.account.email : '',
    gaia: response.account ? response.account.gaia : '',
    authuser: response.account ? response.account.authuser : undefined,
    hasSapisid: summary.hasSapisid,
    hasStrong: summary.hasStrong,
    loggedIn: true
  });
  showToast(accountLabel
    ? `已校验并获取 ${accountLabel} 的 ${summary.total || 0} 条 Cookie`
    : `已校验齐全并取到 ${summary.total || 0} 条 Google Cookie`);
}

$('googleRetryCapture').addEventListener('click', async () => {
  const button = $('googleRetryCapture');
  setButtonBusy(button, true, '正在核对…', '我已登录，重新检查');
  const response = await send('GOOGLE_CAPTURE_CREDENTIALS', {
    retried: true,
    force: true,
    account: selectedGoogleAccount || null,
    switchBeforeCapture: Boolean(selectedGoogleAccount),
    syncTabs: $('googleSyncTabs').checked,
  });
  setButtonBusy(button, false, '', '我已登录，重新检查');
  if (!response.ok) {
    clearGoogleExportOutputs();
    $('googleExportStatus').textContent = response.error || '仍然取不到 Cookie';
    setGoogleStatus('导出失败', 'error');
    return;
  }
  if (response.needsLogin || response.exportAllowed === false) {
    renderGoogleMissingGate(response);
    return;
  }
  await applyGoogleCapture(response);
  document.querySelector('[data-google-tab="export"]').click();
});

$('googleOpenMissing').addEventListener('click', async () => {
  const keys = googlePendingSites.length ? googlePendingSites : ['accounts', 'play', 'one'];
  const response = await send('GOOGLE_OPEN_SITES', {
    sites: keys,
    account: selectedGoogleAccount || null,
  });
  if (!response.ok) return showToast(`打开失败：${response.error}`);
  showToast(`已打开 ${response.opened.length} 个缺失域名`);
});

function requireGoogleExportReady() {
  if (!googleCaptureResult || !googleCaptureResult.exportAllowed || !$('googleCookiesTxt').value) {
    showToast('Cookie 不完整，补齐后才允许导出');
    return false;
  }
  return true;
}

$('googleCopyTxt').addEventListener('click', () => {
  if (!requireGoogleExportReady()) return;
  void copyText($('googleCookiesTxt').value, 'cookies.txt 已复制');
});

$('googleCopyHeader').addEventListener('click', () => {
  if (!requireGoogleExportReady()) return;
  void copyText($('googleCookieHeader').value, 'Cookie Header 已复制');
});

$('googleCopyJson').addEventListener('click', () => {
  if (!requireGoogleExportReady()) return;
  void copyText($('googleCredsJSON').value, 'JSON 已复制');
});

$('googleCopyPython').addEventListener('click', () => {
  if (!requireGoogleExportReady()) return;
  void copyText($('googlePythonSnippet').value, 'Python 片段已复制');
});

$('googleSaveTxt').addEventListener('click', () => {
  if (!requireGoogleExportReady()) return;
  const acc = googleCaptureResult.account || selectedGoogleAccount;
  const emailTag = acc && acc.email
    ? acc.email.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40)
    : '';
  const slotTag = acc && Number.isInteger(acc.authuser) ? `u${acc.authuser}` : '';
  const suffix = [emailTag, slotTag, Date.now()].filter(Boolean).join('_');
  download(googleCaptureResult.cookiesTxt, `google_cookies_${suffix}.txt`, 'text/plain');
});

async function refreshGoogleBackupInfo() {
  const response = await send('GOOGLE_BACKUP_INFO');
  const info = response.ok ? response.info : null;
  $('googleBackupInfo').textContent = info && info.exists
    ? `${info.count} 条 · ${new Date(info.savedAt).toLocaleString('zh-CN', { hour12: false })}`
    : '无';
}

$('googleInject').addEventListener('click', async () => {
  const payload = $('googleInjectPayload').value.trim();
  const status = $('googleInjectStatus');
  if (!payload) return showToast('请粘贴 cookie 内容');
  const button = $('googleInject');
  setButtonBusy(button, true, '正在注入…', '注入并登录');
  status.textContent = '正在写入 Cookie…';
  status.style.color = '';
  const response = await send('GOOGLE_INJECT_COOKIES', {
    payload,
    clearFirst: $('googleClearBeforeInject').checked,
    openTarget: $('googleOpenAfterInject').checked ? 'subscriptions' : ''
  });
  setButtonBusy(button, false, '', '注入并登录');
  if (!response.ok) {
    status.textContent = response.error || (response.errors || []).join('；') || '注入失败';
    status.style.color = 'var(--danger)';
    setGoogleStatus('注入失败', 'error');
    return;
  }
  status.style.color = 'var(--success)';
  status.textContent = `写入 ${response.written.length} 条（覆盖 ${response.overwritten.length} 条）`
    + `${response.hasSapisid ? ' · SAPISID 已生效' : ' · 未检测到 SAPISID'}`
    + `${response.opened ? ' · 已打开订阅页' : ''}`;
  setGoogleStatus('已注入', 'ok');
  await refreshGoogleBackupInfo();
  await probeGoogle();
  showToast('Google Cookie 已注入');
});

$('googleRestore').addEventListener('click', async () => {
  const response = await send('GOOGLE_RESTORE_BACKUP');
  if (!response.ok) return showToast(`回滚失败：${response.error}`);
  showToast(`已恢复 ${response.restored} 条 Cookie`);
  await refreshGoogleBackupInfo();
  await probeGoogle();
});

$('googleClearBackup').addEventListener('click', async () => {
  await send('GOOGLE_CLEAR_BACKUP');
  await refreshGoogleBackupInfo();
  showToast('快照已清除');
});

async function initializeGoogle() {
  const response = await send('GOOGLE_LAST_EXPORT');
  if (response.ok && response.info) {
    const accLabel = response.info.account && response.info.account.email
      ? ` · ${response.info.account.email} (u/${response.info.account.authuser})`
      : '';
    $('googleExportStatus').textContent =
      `上次导出：${new Date(response.info.capturedAt).toLocaleString('zh-CN', { hour12: false })}`
      + `${accLabel} · ${response.info.summary ? response.info.summary.total : 0} 条`;
  }
  await refreshGoogleBackupInfo();
  await refreshGoogleAccounts({ silent: true });
  await probeGoogle();
}

// Credential capture
function renderCredentials(result) {
  capturedCredentials = {
    capturedAt: result.capturedAt,
    ...(result.credentials || {})
  };
  $('credentialsJSON').value = JSON.stringify(capturedCredentials, null, 2);
  const capturedCount = Object.keys(result.credentials || {}).length;
  const errorCount = Object.keys(result.errors || {}).length;
  if (capturedCount && errorCount) {
    $('credentialStatus').textContent = `${capturedCount} 项成功 · ${errorCount} 项失败`;
  } else if (capturedCount) {
    $('credentialStatus').textContent = `已捕获 ${capturedCount} 项`;
  } else if (errorCount) {
    $('credentialStatus').textContent = '捕获失败';
  } else {
    $('credentialStatus').textContent = '就绪';
  }
}

async function doCapture(provider) {
  const status = $('credentialsStatus');
  status.textContent = '正在捕获…';
  const response = await send('CAPTURE_CREDENTIALS', { provider });
  if (!response.ok) {
    status.textContent = response.error || '捕获失败';
    status.style.color = 'var(--danger)';
    return;
  }
  renderCredentials(response);
  const errors = Object.values(response.errors || {});
  status.textContent = errors.length ? `部分失败：${errors.join('；')}` : '捕获完成';
  status.style.color = errors.length ? 'var(--warning)' : 'var(--success)';
}

$('captureAllCredentials').addEventListener('click', () => doCapture('all'));
$('captureOpenAI').addEventListener('click', () => doCapture('openai'));
$('captureClaude').addEventListener('click', () => doCapture('claude'));
$('captureGrok').addEventListener('click', () => doCapture('grok'));

$('copyCredentials').addEventListener('click', () => {
  if (!capturedCredentials) return showToast('尚未捕获凭据');
  void copyText(JSON.stringify(capturedCredentials, null, 2), '凭据 JSON 已复制');
});

$('exportCredentials').addEventListener('click', () => {
  if (!capturedCredentials) return showToast('尚未捕获凭据');
  download(JSON.stringify(capturedCredentials, null, 2), `credentials_${Date.now()}.json`, 'application/json');
});

$('clearCredentials').addEventListener('click', () => {
  capturedCredentials = null;
  $('credentialsJSON').value = '';
  $('credentialStatus').textContent = '就绪';
  $('credentialsStatus').textContent = '';
  showToast('已清除凭据');
});

chrome.storage.onChanged.addListener((_changes, areaName) => {
  if (areaName === 'session') {
    void refreshClaudeState();
    void refreshAntigravityState();
    void refreshGrokState();
  }
});

async function initialize() {
  try {
    const manifest = chrome.runtime && chrome.runtime.getManifest ? chrome.runtime.getManifest() : null;
    if (manifest && manifest.version) $('appVersion').textContent = `v${manifest.version}`;
  } catch (_) { /* ignore */ }
  const stored = await chrome.storage.local.get('selectedPlatform');
  const validPlatforms = new Set(['openai', 'claude', 'antigravity', 'grok', 'google', 'credentials']);
  selectPlatform(validPlatforms.has(stored.selectedPlatform) ? stored.selectedPlatform : 'openai');
  await Promise.all([
    initializeOpenAIURL(),
    loadOpenAITokens(),
    refreshClaudeState(),
    refreshAntigravityState(),
    refreshGrokState(),
    refreshGoogleBackupInfo()
  ]);
  setInterval(loadOpenAITokens, 2000);
}

void initialize();

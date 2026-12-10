'use strict';

const PAIRING_STORAGE_KEY = 'wf_pairing';
const LOOPBACK_PREFIX = 'http://127.0.0.1:';

function parsePairCode(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed.startsWith(LOOPBACK_PREFIX)) {
    return { ok: false, error: '配对码须以 http://127.0.0.1:<端口>#<令牌> 开头' };
  }
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx <= LOOPBACK_PREFIX.length) {
    return { ok: false, error: '配对码缺少 #令牌 片段，请复制完整单行配对码' };
  }
  const endpoint = trimmed.slice(0, hashIdx);
  const token = trimmed.slice(hashIdx + 1);
  const portStr = endpoint.slice(LOOPBACK_PREFIX.length);
  if (!/^\d{1,5}$/.test(portStr)) {
    return { ok: false, error: '配对码端口无效' };
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: '配对码端口超出有效范围 (1-65535)' };
  }
  if (!/^[0-9a-fA-F]{16,128}$/.test(token)) {
    return { ok: false, error: '配对令牌格式无效，请检查是否复制完整' };
  }
  return {
    ok: true,
    endpoint: `${LOOPBACK_PREFIX}${port}`,
    token,
    pairCode: `${LOOPBACK_PREFIX}${port}#${token}`
  };
}

function maskEndpoint(endpoint) {
  if (!endpoint || !endpoint.startsWith(LOOPBACK_PREFIX)) return '';
  return endpoint.replace(/^http:\/\//, '');
}

async function readPairing() {
  const data = await chrome.storage.local.get(PAIRING_STORAGE_KEY);
  const item = data && data[PAIRING_STORAGE_KEY];
  if (!item || typeof item !== 'object') return null;
  if (typeof item.endpoint !== 'string' || !item.endpoint.startsWith(LOOPBACK_PREFIX) || typeof item.token !== 'string' || !item.token) {
    return null;
  }
  return {
    endpoint: item.endpoint,
    token: item.token,
    pairCode: typeof item.pairCode === 'string' ? item.pairCode : `${item.endpoint}#${item.token}`
  };
}

async function ensureTrustedStorageAccess() {
  if (chrome.storage && chrome.storage.local && typeof chrome.storage.local.setAccessLevel === 'function') {
    try {
      await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    } catch (err) {
      const detail = err && err.message ? String(err.message) : String(err || 'unknown error');
      const error = new Error(`无法将 chrome.storage.local 设为 TRUSTED_CONTEXTS，已拒绝保存配对凭证：${detail}`);
      error.code = 'storage_access_denied';
      throw error;
    }
  }
}

void ensureTrustedStorageAccess().catch(() => {});

async function writePairing(pairing) {
  await ensureTrustedStorageAccess();
  await chrome.storage.local.set({
    [PAIRING_STORAGE_KEY]: {
      endpoint: pairing.endpoint,
      token: pairing.token,
      pairCode: pairing.pairCode
    }
  });
}

async function clearPairing() {
  await chrome.storage.local.remove(PAIRING_STORAGE_KEY);
}

async function checkHealth(pairing) {
  if (!pairing) {
    return { connected: false, error: '尚未配对本地接收器' };
  }
  try {
    const res = await fetch(`${pairing.endpoint}/health`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${pairing.token}`
      },
      cache: 'no-store'
    });
    let body = null;
    try { body = await res.json(); } catch { /* ignore */ }
    if (res.ok && body && body.ok) {
      return {
        connected: true,
        expiresAt: body.expiresAt || null,
        batchCount: typeof body.batchCount === 'number' ? body.batchCount : 0,
        outLabel: body.outLabel || null
      };
    }
    if (res.status === 401 || res.status === 403) {
      return { connected: false, error: '配对令牌无效或已被拒绝，请重新粘贴配对码' };
    }
    return {
      connected: false,
      error: (body && body.message) || `本地接收器返回异常状态 (${res.status})`
    };
  } catch {
    return {
      connected: false,
      error: '无法连接本地接收器（可能已停止、超时过期或端口不可达）'
    };
  }
}

function mapSubmitErrorCode(status, bodyCode) {
  if (status === 401 || status === 403) return 'unauthorized';
  if (bodyCode === 'idempotencyConflict') return 'conflict';
  if (status === 410) return 'expired';
  if (status === 413 || bodyCode === 'too_large' || bodyCode === 'payloadTooLarge') return 'too_large';
  if (status === 415 || status === 422 || bodyCode === 'invalid_image' || bodyCode === 'invalidImage') return 'invalid_image';
  return 'server_error';
}

async function submitBatch(pairing, payload) {
  if (!pairing) {
    return {
      ok: false,
      code: 'offline',
      message: '尚未配对本地接收器，请点击浏览器工具栏扩展图标粘贴配对码。'
    };
  }
  if (!payload || typeof payload !== 'object') {
    return {
      ok: false,
      code: 'server_error',
      message: '提交载荷无效'
    };
  }
  try {
    const res = await fetch(`${pairing.endpoint}/batches`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${pairing.token}`
      },
      body: JSON.stringify(payload)
    });
    let body = null;
    try { body = await res.json(); } catch { /* ignore */ }
    if ((res.status === 200 || res.status === 201) && body && body.ok) {
      return {
        ok: true,
        batchId: body.batchId,
        deduplicated: Boolean(body.deduplicated)
      };
    }
    const code = mapSubmitErrorCode(res.status, body && body.code);
    const defaultMessages = {
      unauthorized: '配对令牌无效或已过期，请在扩展弹窗重新配对',
      expired: '本地接收器会话已过期，请重新启动接收器并配对',
      conflict: '提交幂等键冲突（同键载荷不一致），请重试',
      too_large: '提交载荷超过 32 MiB 或单图超过 10 MiB 上限',
      invalid_image: '存在不支持或损坏的图片附件',
      server_error: `本地接收器处理失败 (${res.status})`
    };
    return {
      ok: false,
      code,
      message: (body && body.message) || defaultMessages[code] || '发送失败'
    };
  } catch {
    return {
      ok: false,
      code: 'offline',
      message: '无法连接本地接收器（可能已停止或超时），草稿与图片已完整保留。'
    };
  }
}

async function checkFileSchemeAllowed() {
  try {
    if (chrome.extension && typeof chrome.extension.isAllowedFileSchemeAccess === 'function') {
      return await new Promise(resolve => {
        chrome.extension.isAllowedFileSchemeAccess(allowed => resolve(Boolean(allowed)));
      });
    }
  } catch {
    // Ignore
  }
  return null;
}

async function detectRestrictedPage(url) {
  if (!url || typeof url !== 'string') {
    return {
      restricted: true,
      message: '无法读取当前标签页地址。请切换到普通网页标签后重试。'
    };
  }

  const lower = url.toLowerCase();
  if (
    lower.startsWith('chrome://') ||
    lower.startsWith('edge://') ||
    lower.startsWith('brave://') ||
    lower.startsWith('opera://') ||
    lower.startsWith('vivaldi://')
  ) {
    return {
      restricted: true,
      message: '浏览器内置设置页受安全策略限制，无法挂载批注浮层。请切换到普通网页标签页后再点击「开始批注」。'
    };
  }

  if (lower.startsWith('chrome-extension://') || lower.startsWith('moz-extension://')) {
    return {
      restricted: true,
      message: '扩展内部页面不支持挂载批注浮层，请切换到目标网页标签页。'
    };
  }

  if (lower.startsWith('about:')) {
    return {
      restricted: true,
      message: '当前为空白页或 about: 内部页，不支持挂载批注浮层。请先打开目标网页。'
    };
  }

  if (lower.startsWith('view-source:') || lower.startsWith('devtools://')) {
    return {
      restricted: true,
      message: '源码视图或开发者工具页面受限，无法挂载批注浮层。'
    };
  }

  let parsed = null;
  try {
    parsed = new URL(url);
  } catch {
    return {
      restricted: true,
      message: '当前标签页地址格式不受支持，无法挂载批注浮层。'
    };
  }

  const hostnameLower = parsed.hostname.toLowerCase();
  const pathnameLower = parsed.pathname.toLowerCase();
  if (
    hostnameLower === 'chromewebstore.google.com' ||
    (hostnameLower === 'chrome.google.com' && pathnameLower.startsWith('/webstore'))
  ) {
    return {
      restricted: true,
      message: 'Chrome 应用商店页面受浏览器安全策略保护，禁止扩展脚本注入。请切换到其它网页。'
    };
  }

  if (parsed.protocol === 'file:') {
    const allowed = await checkFileSchemeAllowed();
    if (allowed === false) {
      return {
        restricted: true,
        message: '本地 file:// 页面未开启访问权限。请打开 chrome://extensions → 点击 Web Feedback「详情」→ 开启「允许访问文件网址」后再重试（或改用离线 pack 页面内置配对入口）。'
      };
    }
    return { restricted: false };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      restricted: true,
      message: `不支持在 ${parsed.protocol} 页面挂载批注浮层，请切换到常规网页。`
    };
  }

  return { restricted: false };
}

async function mountOverlayOnTab(requestedTabId) {
  let tab = null;
  try {
    if (typeof requestedTabId === 'number') {
      tab = await chrome.tabs.get(requestedTabId);
    } else {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      tab = tabs && tabs[0] ? tabs[0] : null;
    }
  } catch {
    return {
      ok: false,
      code: 'tab_not_found',
      message: '未找到可操作的活动标签页，请重新打开目标页面后再试。'
    };
  }

  if (!tab || typeof tab.id !== 'number') {
    return {
      ok: false,
      code: 'tab_not_found',
      message: '当前窗口无可用活动标签页。'
    };
  }

  const check = await detectRestrictedPage(tab.url);
  if (check.restricted) {
    return {
      ok: false,
      code: 'restricted_page',
      message: check.message
    };
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'ISOLATED',
      func: tabTitle => {
        window.__WF_BOOTSTRAP__ = {
          mode: 'standalone',
          source: 'chrome-extension',
          title: tabTitle || document.title || null,
          revision: null
        };
      },
      args: [tab.title || null]
    });

    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'ISOLATED',
      files: ['overlay.js']
    });

    return { ok: true, tabId: tab.id };
  } catch (err) {
    const detail = err && err.message ? String(err.message) : '';
    if (/file/i.test(detail)) {
      return {
        ok: false,
        code: 'restricted_page',
        message: '本地文件页注入被拒绝。请在 chrome://extensions 中打开 Web Feedback 详情并启用「允许访问文件网址」。'
      };
    }
    return {
      ok: false,
      code: 'inject_failed',
      message: `无法向当前页面挂载浮层（浏览器安全限制或受限文档类型）。${detail ? `详情：${detail}` : ''}`
    };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
    return false;
  }

  const isPopupOrigin = !sender || !sender.tab;

  (async () => {
    try {
      if (msg.type === 'wf:health') {
        const pairing = await readPairing();
        if (!pairing) {
          sendResponse({ ok: true, paired: false, connected: false, error: '尚未在扩展弹窗配对本地接收器' });
          return;
        }
        const health = await checkHealth(pairing);
        sendResponse({
          ok: true,
          paired: true,
          connected: health.connected,
          expiresAt: health.expiresAt || undefined,
          batchCount: health.batchCount,
          outLabel: health.outLabel || undefined,
          error: health.error || undefined
        });
        return;
      }

      if (msg.type === 'wf:submit') {
        const pairing = await readPairing();
        const result = await submitBatch(pairing, msg.payload);
        sendResponse(result);
        return;
      }

      // Popup-only management routes must never be callable from web page content scripts
      if (!isPopupOrigin) {
        sendResponse({ ok: false, code: 'forbidden', message: '仅允许从扩展弹窗调用此操作' });
        return;
      }

      if (msg.type === 'wf:popup-state') {
        const pairing = await readPairing();
        if (!pairing) {
          sendResponse({ ok: true, paired: false, connected: false });
          return;
        }
        const health = await checkHealth(pairing);
        sendResponse({
          ok: true,
          paired: true,
          endpointMasked: maskEndpoint(pairing.endpoint),
          connected: health.connected,
          expiresAt: health.expiresAt || undefined,
          batchCount: health.batchCount,
          outLabel: health.outLabel || undefined,
          error: health.error || undefined
        });
        return;
      }

      if (msg.type === 'wf:popup-save-pair') {
        const parsed = parsePairCode(msg.pairCode);
        if (!parsed.ok) {
          sendResponse({ ok: false, message: parsed.error });
          return;
        }
        const health = await checkHealth(parsed);
        if (!health.connected) {
          sendResponse({ ok: false, message: health.error || '无法连接本地接收器，请检查配对码' });
          return;
        }
        await writePairing(parsed);
        sendResponse({
          ok: true,
          paired: true,
          endpointMasked: maskEndpoint(parsed.endpoint),
          connected: true,
          expiresAt: health.expiresAt || undefined,
          batchCount: health.batchCount,
          outLabel: health.outLabel || undefined
        });
        return;
      }

      if (msg.type === 'wf:popup-clear-pair') {
        await clearPairing();
        sendResponse({ ok: true, paired: false, connected: false });
        return;
      }

      if (msg.type === 'wf:popup-mount') {
        const result = await mountOverlayOnTab(msg.tabId);
        sendResponse(result);
        return;
      }

      sendResponse({ ok: false, message: '未知消息类型' });
    } catch (err) {
      sendResponse({
        ok: false,
        code: (err && err.code) || 'server_error',
        message: (err && err.code === 'storage_access_denied' && err.message) || '扩展后台处理请求时发生异常'
      });
    }
  })();

  return true;
});

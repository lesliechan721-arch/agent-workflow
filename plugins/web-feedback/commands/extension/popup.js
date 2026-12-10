'use strict';

(() => {
  const statusDot = document.getElementById('status-dot');
  const statusBadge = document.getElementById('status-badge');
  const statusMeta = document.getElementById('status-meta');
  const statusEndpoint = document.getElementById('status-endpoint');
  const statusTtl = document.getElementById('status-ttl');
  const statusDetail = document.getElementById('status-detail');
  const btnRefresh = document.getElementById('btn-refresh');
  const btnClearPair = document.getElementById('btn-clear-pair');
  const pairInput = document.getElementById('pair-input');
  const btnSavePair = document.getElementById('btn-save-pair');
  const pairFeedback = document.getElementById('pair-feedback');
  const btnMount = document.getElementById('btn-mount');
  const mountFeedback = document.getElementById('mount-feedback');

  let currentExpiresAt = null;
  let currentConnected = false;

  function formatRemaining(expiresAt) {
    if (!expiresAt) return '--:--';
    const diffSec = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
    if (!Number.isFinite(diffSec)) return '--:--';
    const h = Math.floor(diffSec / 3600);
    const m = Math.floor((diffSec % 3600) / 60);
    const s = diffSec % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function showBox(el, kind, text) {
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.className = `wf-msg is-${kind}`;
    el.textContent = text;
    el.hidden = false;
  }

  function sendMessage(msg) {
    return new Promise(resolve => {
      chrome.runtime.sendMessage(msg, resp => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, message: '无法连接扩展后台服务，请重试。' });
          return;
        }
        resolve(resp || { ok: false, message: '扩展后台未返回结果。' });
      });
    });
  }

  function renderState(res) {
    currentConnected = Boolean(res && res.connected);
    currentExpiresAt = res && res.expiresAt ? res.expiresAt : null;

    if (res && res.paired && res.connected) {
      statusDot.className = 'wf-dot is-ok';
      statusBadge.className = 'wf-status-badge is-ok';
      statusBadge.textContent = '已连接';
      statusMeta.hidden = false;
      const batchTxt = typeof res.batchCount === 'number' ? ` · 已收 ${res.batchCount} 批` : '';
      statusEndpoint.textContent = `${res.endpointMasked || '127.0.0.1'}${batchTxt}`;
      statusTtl.textContent = `剩余 ${formatRemaining(currentExpiresAt)}`;
      btnClearPair.hidden = false;
      showBox(statusDetail, 'warn', '');
    } else if (res && res.paired) {
      statusDot.className = 'wf-dot is-warn';
      statusBadge.className = 'wf-status-badge is-offline';
      statusBadge.textContent = '已断连';
      statusMeta.hidden = false;
      statusEndpoint.textContent = res.endpointMasked || '127.0.0.1';
      statusTtl.textContent = '未连通';
      btnClearPair.hidden = false;
      showBox(statusDetail, 'warn', res.error || '本地接收器不可达，请确认接收器已启动或重新配对。');
    } else {
      statusDot.className = 'wf-dot';
      statusBadge.className = 'wf-status-badge is-offline';
      statusBadge.textContent = '未配对';
      statusMeta.hidden = true;
      btnClearPair.hidden = true;
      showBox(statusDetail, 'warn', '尚未配对本地接收器。未配对时仍可挂载浮层并使用离线复制 Markdown / 下载 JSON。');
    }
  }

  async function refreshState() {
    btnRefresh.disabled = true;
    const res = await sendMessage({ type: 'wf:popup-state' });
    btnRefresh.disabled = false;
    renderState(res);
  }

  async function handleSavePair() {
    const code = pairInput.value.trim();
    if (!code) {
      showBox(pairFeedback, 'error', '请先粘贴单行配对码（http://127.0.0.1:端口#令牌）。');
      pairInput.focus();
      return;
    }
    btnSavePair.disabled = true;
    showBox(pairFeedback, 'warn', '正在校验本地接收器连接...');
    const res = await sendMessage({ type: 'wf:popup-save-pair', pairCode: code });
    btnSavePair.disabled = false;
    if (res && res.ok) {
      pairInput.value = '';
      renderState(res);
      showBox(pairFeedback, 'ok', '配对成功，本地接收器已连通。');
    } else {
      showBox(pairFeedback, 'error', (res && res.message) || '配对失败，请核对配对码。');
    }
  }

  async function handleClearPair() {
    btnClearPair.disabled = true;
    const res = await sendMessage({ type: 'wf:popup-clear-pair' });
    btnClearPair.disabled = false;
    renderState(res);
    showBox(pairFeedback, 'ok', '已解除本地接收器配对。');
  }

  async function handleMount() {
    btnMount.disabled = true;
    showBox(mountFeedback, 'warn', '正在向当前标签页挂载批注浮层...');
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const activeTab = tabs && tabs[0] ? tabs[0] : null;
      const res = await sendMessage({
        type: 'wf:popup-mount',
        tabId: activeTab ? activeTab.id : undefined
      });
      if (res && res.ok) {
        showBox(mountFeedback, 'ok', '批注浮层已挂载到当前页面，可关闭弹窗开始批注。');
      } else {
        showBox(mountFeedback, 'error', (res && res.message) || '无法在当前页面挂载批注浮层。');
      }
    } catch {
      showBox(mountFeedback, 'error', '读取当前标签页失败，请重试。');
    } finally {
      btnMount.disabled = false;
    }
  }

  btnRefresh.addEventListener('click', refreshState);
  btnSavePair.addEventListener('click', handleSavePair);
  btnClearPair.addEventListener('click', handleClearPair);
  btnMount.addEventListener('click', handleMount);
  pairInput.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSavePair();
    }
  });

  setInterval(() => {
    if (!currentConnected || !currentExpiresAt) return;
    statusTtl.textContent = `剩余 ${formatRemaining(currentExpiresAt)}`;
  }, 1000);

  refreshState();
})();

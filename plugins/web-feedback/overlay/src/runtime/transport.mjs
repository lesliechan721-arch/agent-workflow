export function mapHttpErrorCode(status, bodyCode) {
  if (status === 401 || status === 403) return 'unauthorized';
  if (bodyCode === 'idempotencyConflict') return 'conflict';
  if (status === 410) return 'expired';
  if (status === 413 || bodyCode === 'too_large' || bodyCode === 'payloadTooLarge') return 'too_large';
  if (status === 415 || status === 422 || bodyCode === 'invalid_image' || bodyCode === 'invalidImage') return 'invalid_image';
  return 'server_error';
}

export function createExtensionBridgeTransport() {
  function sendExtMessage(msg) {
    return new Promise((resolve) => {
      try {
        if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
          resolve({ ok: false, code: 'offline', message: '未检测到 Chrome 扩展运行环境' });
          return;
        }
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, code: 'offline', message: '扩展后台连接失败，请刷新页面或重新点击扩展图标' });
            return;
          }
          resolve(resp || { ok: false, code: 'offline', message: '扩展后台未返回响应' });
        });
      } catch {
        resolve({ ok: false, code: 'offline', message: '调用扩展后台失败' });
      }
    });
  }

  return {
    kind: 'extension-bridge',
    async checkHealth() {
      const res = await sendExtMessage({ type: 'wf:health' });
      if (res && res.connected) {
        return {
          connected: true,
          paired: Boolean(res.paired),
          expiresAt: res.expiresAt,
          batchCount: res.batchCount,
          outLabel: res.outLabel,
        };
      }
      return {
        connected: false,
        paired: Boolean(res && res.paired),
        error: (res && (res.error || res.message)) || '本地接收器未连接',
      };
    },
    async submit(payload) {
      const res = await sendExtMessage({ type: 'wf:submit', payload });
      if (res && res.ok) {
        return { ok: true, batchId: res.batchId, deduplicated: Boolean(res.deduplicated) };
      }
      return {
        ok: false,
        code: (res && res.code) || 'offline',
        message: (res && res.message) || '发送到本地接收器失败，已保留全部草稿与图片',
      };
    },
  };
}

export function createDirectReceiverHttpTransport(getPairing) {
  return {
    kind: 'direct-receiver-http',
    async checkHealth() {
      const pairing = getPairing();
      if (!pairing) {
        return { connected: false, error: '尚未粘贴配对码' };
      }
      try {
        const res = await fetch(`${pairing.endpoint}/health`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${pairing.token}` },
          cache: 'no-store',
        });
        let data = null;
        try { data = await res.json(); } catch { /* ignore */ }
        if (res.ok && data && data.ok) {
          return {
            connected: true,
            expiresAt: data.expiresAt,
            batchCount: data.batchCount,
            outLabel: data.outLabel,
          };
        }
        if (res.status === 401 || res.status === 403) {
          return { connected: false, error: '配对令牌无效或已被拒绝，请重新粘贴配对码' };
        }
        return { connected: false, error: (data && data.message) || `接收器响应异常 (${res.status})` };
      } catch {
        return { connected: false, error: '无法连接本地接收器（可能已停止、过期或端口不可达）' };
      }
    },
    async submit(payload) {
      const pairing = getPairing();
      if (!pairing) {
        return { ok: false, code: 'offline', message: '尚未配对本地接收器，请粘贴配对码或改用离线导出' };
      }
      try {
        const res = await fetch(`${pairing.endpoint}/batches`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${pairing.token}`,
          },
          body: JSON.stringify(payload),
        });
        let data = null;
        try { data = await res.json(); } catch { /* ignore */ }
        if ((res.status === 200 || res.status === 201) && data && data.ok) {
          return { ok: true, batchId: data.batchId, deduplicated: Boolean(data.deduplicated) };
        }
        const code = mapHttpErrorCode(res.status, data && data.code);
        const fallbackMsg = {
          unauthorized: '接收器鉴权失败（令牌无效或已过期），请重新配对',
          expired: '接收器会话已过期，请重启接收器并重新配对',
          conflict: '幂等键冲突（内容已变更），请重试或重新提交',
          too_large: '提交载荷超过 32 MiB 或单图超过 10 MiB 上限',
          invalid_image: '包含不被允许或损坏的图片附件',
          server_error: `本地接收器处理失败 (${res.status})`,
        }[code] || '发送失败';
        return {
          ok: false,
          code,
          message: (data && data.message) || fallbackMsg,
        };
      } catch {
        return {
          ok: false,
          code: 'offline',
          message: '无法连接本地接收器（已停止或网络不可达），草稿与图片已完整保留',
        };
      }
    },
  };
}

export function createAgentBrowserPullTransport(onLock) {
  return {
    kind: 'agent-browser-pull',
    async checkHealth() {
      return { connected: true };
    },
    async submit(payload) {
      onLock(payload);
      return { ok: true, batchId: 'pending-pull', deduplicated: false };
    },
  };
}

export function createOfflineExportTransport() {
  return {
    kind: 'offline-export',
    async checkHealth() {
      return { connected: false, error: '离线模式（未配对本地接收器）' };
    },
    async submit() {
      return { ok: false, code: 'offline', message: '当前处于离线模式，请粘贴配对码直连或使用复制 Markdown / 下载 JSON' };
    },
  };
}

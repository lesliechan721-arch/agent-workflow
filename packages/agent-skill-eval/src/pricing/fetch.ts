import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import { json } from 'node:stream/consumers';
import { ensure } from '../common.js';

function proxyFor(url: URL, env: NodeJS.ProcessEnv): URL | undefined {
  const secure = url.protocol === 'https:';
  const address = (secure && (env.https_proxy || env.HTTPS_PROXY)) || env.http_proxy || env.HTTP_PROXY;
  if (!address) return;
  const port = url.port || (secure ? '443' : '80');
  for (const entry of (env.no_proxy || env.NO_PROXY || '').toLowerCase().split(/[\s,]+/)) {
    if (!entry) continue;
    if (entry === '*') return;
    const host = entry.replace(/:\d+$/, '');
    if (host !== entry && entry !== host + ':' + port) continue;
    const domain = host.replace(/^\*?\./, '');
    if (url.hostname === domain || url.hostname.endsWith('.' + domain)) return;
  }
  const proxy = new URL(address);
  ensure(['http:', 'https:'].includes(proxy.protocol), 'HTTP(S) proxy');
  return proxy;
}

// Node 22 releases before proxyEnv silently ignore that Agent option. Use one
// explicit proxy connection per sync, with the same deadline through CONNECT and body.
export async function fetchPrices(url: URL, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<unknown> {
  const signal = AbortSignal.timeout(timeoutMs);
  const proxy = proxyFor(url, env);
  if (!proxy) {
    const response = await fetch(url, { signal, redirect: 'error' });
    if (!response.ok) await response.body?.cancel();
    ensure(response.ok, 'pricing response');
    return response.json();
  }
  const transport = proxy.protocol === 'https:' ? https : http;
  const secure = url.protocol === 'https:';
  const host = secure ? url.hostname + ':' + (url.port || '443') : url.host;
  const headers: http.OutgoingHttpHeaders = { host };
  if (proxy.username || proxy.password) {
    const auth = decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password);
    headers['proxy-authorization'] = 'Basic ' + Buffer.from(auth).toString('base64');
    proxy.username = proxy.password = '';
  }
  const request = transport.request(proxy, {
    method: secure ? 'CONNECT' : 'GET', path: secure ? host : url.origin + url.pathname + url.search,
    signal, agent: false, headers,
  });
  let tunnel: Duplex | undefined;
  try {
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      request.on('error', reject);
      if (secure) {
        request.on('connect', (reply, socket) => {
          tunnel = socket;
          if (reply.statusCode !== 200) return reject(new Error('Proxy refused CONNECT'));
          const agent = new https.Agent({ socket });
          https.get(url, { agent, signal }, resolve).on('error', reject);
        });
      } else request.on('response', resolve);
      request.end();
    });
    ensure(response.statusCode === 200, 'pricing response');
    return await json(response);
  } finally {
    tunnel?.destroy();
    request.destroy();
  }
}

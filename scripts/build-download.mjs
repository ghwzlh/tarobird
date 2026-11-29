import * as http from 'node:http';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const transientCodes = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH',
  'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET']);
const transientStatuses = new Set([408, 429, 500, 502, 503, 504]);
let proxyKey;

/** Build processes only. Never guess a local proxy port or change system settings. */
export function configureBuildProxy(env = process.env, configure = http.setGlobalProxyFromEnv) {
  const proxyEnv = Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']
    .filter(key => env[key] !== undefined).map(key => [key, env[key]]));
  if (!['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'].some(key => proxyEnv[key])) return;
  const key = JSON.stringify(proxyEnv);
  if (configure === http.setGlobalProxyFromEnv && proxyKey === key) return;
  if (typeof configure === 'function') configure(proxyEnv);
  else {
    // Node 24 before setGlobalProxyFromEnv: reuse Electron's optional proxy runtime.
    const require = createRequire(new URL('../client/package.json', import.meta.url));
    let undici;
    try { undici = require('undici'); }
    catch { throw new Error('Build proxy support requires Node 24.14+ or Electron optional dependencies; reinstall client dependencies without --omit=optional.'); }
    undici.setGlobalDispatcher(new undici.EnvHttpProxyAgent({
      httpProxy: proxyEnv.http_proxy ?? proxyEnv.HTTP_PROXY,
      httpsProxy: proxyEnv.https_proxy ?? proxyEnv.HTTPS_PROXY,
      noProxy: proxyEnv.no_proxy ?? proxyEnv.NO_PROXY,
    }));
  }
  if (configure === http.setGlobalProxyFromEnv) proxyKey = key;
}

function failureCode(error) {
  for (let current = error, depth = 0; current && depth < 5; current = current.cause, depth++) {
    if (current.name === 'TimeoutError') return 'ETIMEDOUT';
    if (current.code) return String(current.code);
  }
  return undefined;
}
function downloadLabel(url) {
  const parsed = new URL(url);
  return `${parsed.hostname}${parsed.pathname}`;
}

/** Only idempotent public artifact downloads use this retry boundary. */
export async function withDownloadRetry(url, operation, { attempts = 3, delayMs = 1000, log = console.warn, signal } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    signal?.throwIfAborted();
    try { return await operation(); }
    catch (error) {
      signal?.throwIfAborted();
      const code = failureCode(error);
      const reason = error.status ? `HTTP ${error.status}` : code ??
        (error.message === 'Download is larger than pinned' ? error.message : 'download failed');
      const transient = transientCodes.has(code) || transientStatuses.has(error.status);
      if (!transient || attempt === attempts) {
        throw new Error(`Build download failed: ${downloadLabel(url)} (${reason}; ${attempt} attempt${attempt === 1 ? '' : 's'}). Check HTTPS_PROXY/HTTP_PROXY or retry when the network is available.`);
      }
      log(`Retrying build download: ${downloadLabel(url)} (${reason}; ${attempt}/${attempts})`);
      await sleep(delayMs * 2 ** (attempt - 1), undefined, { signal });
    }
  }
}

async function responseFor(url, { fetchImpl = globalThis.fetch, signal, timeoutMs = 30 * 60_000 }) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetchImpl(url, { redirect: 'follow', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok) {
    await response.body?.cancel?.();
    throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
  }
  if (!response.body) throw new Error('Download response body is empty');
  return response;
}
async function* chunks(response, maxBytes = Infinity) {
  if (Number(response.headers?.get?.('content-length')) > maxBytes) {
    await response.body?.cancel?.();
    throw new Error('Download is larger than pinned');
  }
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error('Download is larger than pinned');
    yield chunk;
  }
}

export async function fetchBuildBytes(url, options = {}) {
  configureBuildProxy();
  return withDownloadRetry(url, async () => {
    const parts = [];
    for await (const chunk of chunks(await responseFor(url, options), options.maxBytes)) parts.push(chunk);
    return Buffer.concat(parts);
  }, options);
}

/** @electron/get Downloader: stream to a unique file; its SHA verification stays enabled. */
export function createBuildDownloader(defaults = {}) {
  return { async download(url, target, options = {}) {
    configureBuildProxy();
    const settings = { ...defaults, ...options };
    await mkdir(path.dirname(target), { recursive: true });
    return withDownloadRetry(url, async () => {
      const temporary = `${target}.${randomUUID()}.part`;
      try {
        const response = await responseFor(url, settings);
        const file = await open(temporary, 'wx');
        let transferred = 0;
        const total = Number(response.headers?.get?.('content-length')) || null;
        try {
          for await (const chunk of chunks(response, settings.maxBytes)) {
            await file.writeFile(chunk);
            transferred += chunk.length;
            await settings.getProgressCallback?.({ transferred, total, percent: total ? transferred / total : 0 });
          }
        } finally { await file.close(); }
        await rename(temporary, target);
        await settings.getProgressCallback?.({ transferred, total, percent: 1 });
      } finally { await rm(temporary, { force: true }); }
    }, settings);
  } };
}

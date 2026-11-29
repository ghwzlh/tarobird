import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configureBuildProxy, createBuildDownloader, fetchBuildBytes, withDownloadRetry } from '../../../scripts/build-download.mjs';

const retry = { delayMs: 0, log: () => {} };
const reset = () => new TypeError('fetch failed', { cause: Object.assign(new Error('read reset'), { code: 'ECONNRESET' }) });

test('retries a reset while reading the body, then replaces only the complete file', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tarobird-download-'));
  const target = path.join(root, 'electron.zip');
  await writeFile(target, 'previous verified bytes');
  let calls = 0;
  const downloader = createBuildDownloader({ ...retry, fetchImpl: async () => {
    calls++;
    return { ok: true, headers: new Headers(), body: (async function* () {
      yield Buffer.from('complete');
      if (calls === 1) throw reset();
    })() };
  } });
  try {
    await downloader.download('https://example.invalid/electron.zip', target);
    assert.equal(calls, 2);
    assert.equal(await readFile(target, 'utf8'), 'complete');
    assert.deepEqual(await readdir(root), ['electron.zip']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('exhausted connection failures retain the old file and redact URLs and causes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tarobird-download-'));
  const target = path.join(root, 'electron.zip');
  await writeFile(target, 'previous');
  let calls = 0;
  const logs = [];
  try {
    await assert.rejects(createBuildDownloader({ ...retry, log: value => logs.push(value), fetchImpl: async () => { calls++; throw reset(); } })
      .download('https://name:secret@example.invalid/file?token=private', target), error => {
        assert.ok(error.message.includes('example.invalid/file'));
        assert.match(error.message, /ECONNRESET/);
        assert.doesNotMatch(error.message, /secret|private|name:/);
        return true;
      });
    assert.equal(calls, 3);
    assert.equal(await readFile(target, 'utf8'), 'previous');
    assert.deepEqual(await readdir(root), ['electron.zip']);
    assert.equal(logs.length, 2);
    assert.doesNotMatch(logs.join(' '), /secret|private|name:/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('retries transient HTTP failures but does not retry 404, certificates, or integrity failures', async () => {
  let calls = 0;
  const bytes = await fetchBuildBytes('https://example.invalid/file', { ...retry, fetchImpl: async () => {
    calls++;
    return calls === 1 ? new Response(null, { status: 503 }) : new Response('ok');
  } });
  assert.equal(bytes.toString(), 'ok');
  assert.equal(calls, 2);
  for (const error of [Object.assign(new Error('certificate'), { code: 'CERT_HAS_EXPIRED' }), new Error('Runtime archive integrity failed')]) {
    let attempts = 0;
    await assert.rejects(withDownloadRetry('https://example.invalid/file', async () => { attempts++; throw error; }, retry));
    assert.equal(attempts, 1);
  }
  calls = 0;
  await assert.rejects(fetchBuildBytes('https://example.invalid/file', { ...retry, fetchImpl: async () => { calls++; return new Response(null, { status: 404 }); } }), /HTTP 404/);
  assert.equal(calls, 1);
});

test('download cancellation is not retried and oversized plugin bytes are refused', async () => {
  const signal = AbortSignal.abort();
  let calls = 0;
  await assert.rejects(fetchBuildBytes('https://example.invalid/file', { ...retry, signal, fetchImpl: async () => { calls++; throw signal.reason; } }), /abort/i);
  assert.equal(calls, 0);
  await assert.rejects(fetchBuildBytes('https://example.invalid/plugin', { ...retry, maxBytes: 3, fetchImpl: async () => new Response('large') }), /larger than pinned/);
});

test('a download timeout retries but an explicit in-flight cancellation does not', async () => {
  let calls = 0;
  const bytes = await fetchBuildBytes('https://example.invalid/file', { ...retry, fetchImpl: async () => {
    if (++calls === 1) throw new DOMException('timed out', 'TimeoutError');
    return new Response('complete');
  } });
  assert.equal(calls, 2);
  assert.equal(bytes.toString(), 'complete');
  const controller = new AbortController();
  calls = 0;
  await assert.rejects(fetchBuildBytes('https://example.invalid/file', { ...retry, signal: controller.signal, fetchImpl: async () => {
    calls++; controller.abort(); throw reset();
  } }), /abort/i);
  assert.equal(calls, 1);
});

test('explicit proxy configuration is applied once and never logged; direct mode needs no proxy API', () => {
  let configured;
  configureBuildProxy({ HTTPS_PROXY: 'http://name:secret@127.0.0.1:1234', NO_PROXY: 'localhost' }, env => { configured = env; });
  assert.equal(configured.HTTPS_PROXY, 'http://name:secret@127.0.0.1:1234');
  assert.equal(configured.NO_PROXY, 'localhost');
  configureBuildProxy({}, () => assert.fail('direct network requires no proxy setup'));
});

test('a build child actually routes requests through HTTPS/HTTP proxy and honors NO_PROXY', async () => {
  let tunneled = 0;
  const target = createServer((request, response) => response.end('proxy fixture'));
  const proxy = createServer();
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  proxy.on('connect', (request, socket, head) => {
    tunneled++;
    const upstream = connect(target.address().port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream); upstream.pipe(socket);
    });
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const env = { ...process.env, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, NO_PROXY: '127.0.0.1', http_proxy: '', https_proxy: '', no_proxy: '' };
  try {
    const script = `import { fetchBuildBytes } from ${JSON.stringify(new URL('../../../scripts/build-download.mjs', import.meta.url).href)};
      await fetchBuildBytes('http://example.invalid/download', { attempts: 1, timeoutMs: 3000 });
      await fetchBuildBytes('http://127.0.0.1:${target.address().port}/direct', { attempts: 1, timeoutMs: 3000 });`;
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { env, timeout: 10_000 });
    assert.equal(tunneled, 1);
  } finally {
    proxy.closeAllConnections(); target.closeAllConnections();
    await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => target.close(resolve))]);
  }
});

test('real Electron download API retries a reset and still verifies checksums', async () => {
  const { downloadArtifact } = await import('@electron/get');
  const root = await mkdtemp(path.join(os.tmpdir(), 'tarobird-electron-download-'));
  let calls = 0;
  const server = createServer((request, response) => {
    calls++;
    if (calls === 1) { request.socket.destroy(); return; }
    response.end('verified electron fixture');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/electron.zip`;
  const checksum = createHash('sha256').update('verified electron fixture').digest('hex');
  try {
    const options = { version: '45.3.0', artifactName: 'electron.zip', isGeneric: true, cacheRoot: root,
      tempDirectory: root, mirrorOptions: { resolveAssetURL: async () => url }, checksums: { 'electron.zip': checksum }, downloader: createBuildDownloader(retry) };
    const file = await downloadArtifact(options);
    assert.equal(calls, 2);
    assert.equal(await readFile(file, 'utf8'), 'verified electron fixture');
    await assert.rejects(downloadArtifact({ ...options, force: true, checksums: { 'electron.zip': '0'.repeat(64) } }), /checksum|hash/i);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }); }
});

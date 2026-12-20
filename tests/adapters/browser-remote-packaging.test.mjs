import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { readBrowserRemoteConfig, browserRemoteHeaders, loadBrowserRemoteConfig } from '../../lib/browser-remote/browserRemoteConfig.mjs';
import { startBrowserPreview } from '../../scripts/browser-remote/preview.mjs';
async function removeOwnFixture(root) {
  const resolved = await realpath(root);
  assert.equal(path.dirname(resolved).toLowerCase(), (await realpath(os.tmpdir())).toLowerCase());
  assert.ok(path.basename(resolved).startsWith('browser-preview-'));
  await rm(resolved, { recursive: true, force: true });
}

test('missing public configuration requests setup, never a connected identity', () => {
  const config = readBrowserRemoteConfig(null);
  assert.equal(config.setupRequired, true);
  assert.equal(config.relayBaseUrl, null);
  assert.equal('deviceId' in config, false);
});
test('startup loads public config without cache, verifies viewer scope and distinguishes missing from failure', async () => {
  const valid = { version: 1, relayBaseUrl: 'https://relay.example', allowedViewerOrigins: ['https://viewer.example'] };
  let captured;
  const config = await loadBrowserRemoteConfig({ viewerOrigin: 'https://viewer.example', fetchImplementation: async (input, options) => { captured = { input, options }; return new Response(JSON.stringify(valid)); } });
  assert.equal(config.setupRequired, false);
  assert.equal(captured.input, '/browser-remote-config.json');
  assert.equal(captured.options.cache, 'no-store');
  assert.equal(captured.options.credentials, 'omit');
  await assert.rejects(loadBrowserRemoteConfig({ viewerOrigin: 'https://wrong.example', fetchImplementation: async () => new Response(JSON.stringify(valid)) }), /viewer_origin_refused/);
  assert.equal((await loadBrowserRemoteConfig({ fetchImplementation: async () => new Response('', {status:404}) })).setupRequired, true);
  await assert.rejects(loadBrowserRemoteConfig({ fetchImplementation: async () => new Response('', {status:503}) }), /public_config_unavailable/);
  await assert.rejects(loadBrowserRemoteConfig({ fetchImplementation: async () => new Response('<html>fallback</html>') }), /public_config_invalid_json/);
});
test('public config rejects secret fields, credential/query URLs and uncontrolled origins', () => {
  for (const value of [
    { version: 1, deviceSecret: 'fixture' },
    { version: 1, relayBaseUrl: 'https://user:pass@relay.example' },
    { version: 1, relayBaseUrl: 'https://relay.example/?secret=fixture' },
    { version: 1, relayBaseUrl: 'http://relay.example' },
    { version: 1, relayBaseUrl: 'https://relay.example', allowedViewerOrigins: ['https://viewer.example/path'] },
  ]) assert.throws(() => readBrowserRemoteConfig(value));
  assert.throws(() => readBrowserRemoteConfig({ version: 1, relayBaseUrl: 'https://relay.example', allowedViewerOrigins: ['https://viewer.example'] }, { viewerOrigin: 'https://other.example' }), /viewer_origin_refused/);
});
test('headers bind connect CSP to explicit relay and never cache pairing/config state', () => {
  const config = readBrowserRemoteConfig({ version: 1, relayBaseUrl: 'https://relay.example/companion', allowedViewerOrigins: ['https://viewer.example'] });
  const headers = browserRemoteHeaders(config, '/browser-remote-config.json');
  assert.equal(headers['Cache-Control'], 'no-store');
  assert.match(headers['Content-Security-Policy'], /connect-src 'self' https:\/\/relay.example wss:\/\/relay.example;/);
  assert.match(headers['Content-Security-Policy'], /frame-ancestors 'none'/);
  assert.doesNotMatch(headers['Content-Security-Policy'], /unsafe-eval|connect-src[^;]*\*/);
  assert.match(browserRemoteHeaders(config, '/assets/studio.abcdef123456.js')['Cache-Control'], /immutable/);
});
test('configured HTTPS relay CSP permits only its equivalent WSS host and port', () => {
  const config = readBrowserRemoteConfig({version:1,relayBaseUrl:'https://relay.example:8443/relay',allowedViewerOrigins:['https://viewer.example']});
  const policy = browserRemoteHeaders(config,'/')['Content-Security-Policy'];
  assert.match(policy,/connect-src 'self' https:\/\/relay\.example:8443 wss:\/\/relay\.example:8443;/);
  assert.doesNotMatch(policy,/connect-src[^;]*(?:\*|\bws:|\bwss:\s)/);
});
test('real preview serves own bundle, denies API and traversal and closes its handle', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'browser-preview-sol5-'));
  let preview;
  try {
    await mkdir(path.join(root, 'assets'));
    await writeFile(path.join(root, 'index.html'), '<!doctype html><title>fixture</title>');
    await writeFile(path.join(root, 'assets/studio.abcdef123456.js'), 'globalThis.fixture=true;');
    await writeFile(path.join(root, 'manifest.json'), '{"fixture":true}');
    preview = await startBrowserPreview({ directory: root, port: 0 });
    const html = await fetch(preview.url + '/');
    assert.equal(html.status, 200);
    assert.equal(html.headers.get('cache-control'), 'no-store');
    assert.match(await html.text(), /fixture/);
    assert.equal((await fetch(preview.url + '/studio')).status, 200);
    const config = await fetch(preview.url + '/browser-remote-config.json');
    assert.equal((await config.json()).relayBaseUrl, null);
    assert.equal((await fetch(preview.url + '/api/anything')).status, 404);
    assert.equal((await fetch(preview.url + '/manifest.json')).status, 404);
    assert.equal((await fetch(preview.url + '/%2e%2e%2foutside')).status, 400);
    assert.equal((await fetch(preview.url + '/', { method: 'POST', body: '{}' })).status, 405);
    assert.equal((await fetch(preview.url + '/assets/studio.abcdef123456.js')).headers.get('cache-control'), 'public, max-age=31536000, immutable');
    await preview.close();
    await assert.rejects(fetch(preview.url));
  } finally {
    await preview?.close();
    await removeOwnFixture(root);
  }
});
test('preview defaults to the built public config and uses the same relay CSP', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'browser-preview-config-sol5-'));
  let preview;
  try {
    await writeFile(path.join(root, 'index.html'), '<!doctype html><title>fixture</title>');
    await writeFile(path.join(root, 'browser-remote-config.json'), JSON.stringify({ version:1,relayBaseUrl:'https://relay.example',allowedViewerOrigins:['https://viewer.example'] }));
    preview = await startBrowserPreview({directory:root,port:0});
    const response = await fetch(preview.url+'/browser-remote-config.json');
    assert.equal((await response.json()).relayBaseUrl,'https://relay.example');
    assert.match(response.headers.get('content-security-policy'),/connect-src 'self' https:\/\/relay.example wss:\/\/relay.example;/);
  } finally { await preview?.close(); await removeOwnFixture(root); }
});

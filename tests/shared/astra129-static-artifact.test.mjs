import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, symlink, rm, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import messageContract from '../../lib/generated/contracts/agent-message/manifest.json' with { type: 'json' }
import { compatibleMessageContractFingerprint, contractFingerprint } from '../../desktop/studio-static/components/messageContractFingerprint.ts'

const builderUrl = new URL('../../scripts/astra129/build-static-studio.mjs', import.meta.url)
async function builder() {
  const module = await import(builderUrl.href).catch(() => ({}))
  assert.equal(typeof module.buildStaticStudioManifest, 'function', 'static export manifest builder is available')
  return module.buildStaticStudioManifest
}
async function fixture(t, html = '<script>window.first=1</script><script src="/_next/static/app.js"></script><script>self.__next_f.push([1,"boot"])</script>') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'studio-static-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, '_next/static'), { recursive: true })
  await writeFile(path.join(root, '_next/static/app.js'), 'window.loaded=true')
  await writeFile(path.join(root, 'studio.html'), html)
  await writeFile(path.join(root, 'studio.txt'), '0:"rsc"')
  await writeFile(path.join(root, '404.html'), '<script>self.missing=true</script>')
  return root
}

test('exported HTML hashes authorize every exact inline script body and only same-origin external scripts', async t => {
  const build = await builder()
  const root = await fixture(t)
  const manifest = await build(root)
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.entrypoint, '/studio.html')
  assert.deepEqual(manifest.documents['/studio'].scriptSrc, [
    "'self'",
    `'sha256-${createHash('sha256').update('window.first=1').digest('base64')}'`,
    `'sha256-${createHash('sha256').update('self.__next_f.push([1,"boot"])').digest('base64')}'`,
  ])
  assert.equal(manifest.documents['/studio'].file, 'studio.html')
  assert.equal(manifest.assets['/studio.txt'].contentType, 'text/x-component; charset=utf-8')
  assert.equal(manifest.assets['/_next/static/app.js'].sha256, createHash('sha256').update('window.loaded=true').digest('hex'))
  assert.equal(manifest.assets['/studio.html'], undefined)
})

test('external script origins cannot enter the static CSP contract', async t => {
  const build = await builder()
  for (const src of ['https://example.invalid/boot.js', '//example.invalid/boot.js', 'data:text/javascript,alert(1)']) {
    const root = await fixture(t, `<script src="${src}"></script>`)
    await assert.rejects(build(root), /script source/i)
  }
})

test('missing and encoded traversal script references fail artifact verification', async t => {
  const build = await builder()
  for (const src of ['/_next/static/missing.js', '/%2e%2e/private.js', '/_next/%2f..%2fprivate.js']) {
    const root = await fixture(t, `<script src="${src}"></script>`)
    await assert.rejects(build(root), /script source|not exported|path/i)
  }
})

test('symlinks cannot export files outside the immutable static artifact', async t => {
  const build = await builder()
  const root = await fixture(t)
  await symlink(path.join(root, 'studio.html'), path.join(root, 'leaked.html'))
  await assert.rejects(build(root), /symlink/i)
})

test('event handlers and javascript links cannot bypass the hash script policy', async t => {
  const build = await builder()
  for (const html of ['<body onload="alert(1)"></body>', '<a href="javascript:alert(1)">open</a>']) {
    const root = await fixture(t, html)
    await assert.rejects(build(root), /inline handler|javascript/i)
  }
})

test('static CSP preserves the shared document policy while replacing request nonces with exact hashes', async t => {
  const build = await builder()
  const { buildCodevalancheDocumentContentSecurityPolicy } = await import('../../lib/security/codevalancheContentSecurityPolicy.ts')
  const manifest = await build(await fixture(t))
  const document = manifest.documents['/studio']
  const directives = value => new Map(value.split('; ').map(part => [part.split(' ')[0], part]))
  const current = directives(buildCodevalancheDocumentContentSecurityPolicy({ nonce: 'test' }))
  const exported = directives(document.contentSecurityPolicy ?? '')
  for (const [name, directive] of current) {
    if (name !== 'script-src') assert.equal(exported.get(name), directive, `${name} keeps the shared security policy`)
  }
  assert.equal(exported.get('script-src'), `script-src ${document.scriptSrc.join(' ')} 'wasm-unsafe-eval'`)
  assert.doesNotMatch(document.contentSecurityPolicy, /nonce-|script-src[^;]*'unsafe-inline'|'unsafe-eval'/)
})

test('public text and JavaScript modules retain browser MIME types while RSC stays a component stream', async t => {
  const build = await builder()
  const root = await fixture(t)
  await writeFile(path.join(root, 'notice.txt'), 'license text')
  await writeFile(path.join(root, 'worker.mjs'), 'export const ready = true')
  const manifest = await build(root)
  assert.equal(manifest.assets['/notice.txt'].contentType, 'text/plain; charset=utf-8')
  assert.equal(manifest.assets['/worker.mjs'].contentType, 'text/javascript; charset=utf-8')
  assert.equal(manifest.assets['/studio.txt'].contentType, 'text/x-component; charset=utf-8')
})


test('native static policy template and exported CSP preserve the complete shared security authority', async t => {
  const { buildCodevalancheDocumentContentSecurityPolicy } = await import('../../lib/security/codevalancheContentSecurityPolicy.ts')
  const template = (await readFile(new URL('../../desktop/src-tauri/src/proxy/studio_static_policy.txt', import.meta.url), 'utf8')).trim()
  const expected = buildCodevalancheDocumentContentSecurityPolicy({ nonce: 'contract-check' })
    .split('; ').map(directive => directive.startsWith('script-src ') ? 'script-src @SCRIPT_SOURCES@' : directive).join('; ')
  assert.equal(template, expected)
  const manifest = await (await builder())(await fixture(t))
  for (const document of Object.values(manifest.documents)) {
    assert.equal(document.contentSecurityPolicy,
      template.replace('@SCRIPT_SOURCES@', `${document.scriptSrc.join(' ')} 'wasm-unsafe-eval'`))
  }
})

test('static manifest publishes message contract revision independently of its manifest schema', async t => {
  const build = await builder()
  const manifest = await build(await fixture(t))
  assert.equal(manifest.messageContractRevision, messageContract.revision)
  assert.equal(manifest.messageContractFingerprint, contractFingerprint)
})

test("rev 1 retains the reviewed legacy wire and checks the engine fingerprint", () => {
  const isLegacy = messageContract.wireSha256 === messageContract.legacyRevision1WireSha256
  assert.match(contractFingerprint, /^[a-f0-9]{64}$/u)
  assert.equal(compatibleMessageContractFingerprint(contractFingerprint), true)
  assert.equal(compatibleMessageContractFingerprint("different-wire"), false)
  assert.equal(compatibleMessageContractFingerprint(null), isLegacy)
  assert.equal(compatibleMessageContractFingerprint(messageContract.legacyRevision1WireSha256), isLegacy)
})

test('the static Studio export ships the PDF preview assets it loads from /vendor/pdfjs', async t => {
  const module = await import(builderUrl.href)
  const root = await fixture(t)
  await assert.rejects(module.assertStaticStudioPdfAssets(root), /vendor\/pdfjs\/wasm/u,
    'a fresh checkout without the staged pdfjs copies must not ship a Studio whose PDF preview cannot load')
  for (const directory of module.STATIC_STUDIO_PDF_ASSET_DIRECTORIES) {
    await mkdir(path.join(root, 'vendor/pdfjs', directory), { recursive: true })
    await writeFile(path.join(root, 'vendor/pdfjs', directory, 'asset'), 'x')
  }
  await module.assertStaticStudioPdfAssets(root)
  const source = await readFile(builderUrl, 'utf8')
  const build = source.slice(source.indexOf('export async function buildStaticStudio('))
  assert.ok(build.indexOf('scripts/stage-chat-pdf-assets.mjs') > 0, 'the build stages the pdfjs copies itself')
  assert.ok(build.indexOf('scripts/stage-chat-pdf-assets.mjs') < build.indexOf("path.join(repositoryRoot, 'public'), publicRoot"),
    'staged before public/ is copied into the static application')
})

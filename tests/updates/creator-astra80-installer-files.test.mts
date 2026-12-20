import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, writeFile, rm, readdir, symlink, copyFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createCodevalancheDesktopUpdateService } from '../../lib/desktop/updates/codevalancheDesktopUpdateService.ts'
import { fetchCodevalancheDesktopUpdateCandidate } from '../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts'
import { signTestFeed, TEST_FEED_TRUSTED_KEYS, OTHER_FEED_KEY } from '../_helpers/codevalancheDesktopUpdateFeedSigningFixture.mts'

const api = await import('../../lib/desktop/codevalancheDesktopInstallerFiles.ts').catch(() => ({})) as Record<string, any>
const downloaderTarget = path.resolve(process.env.CARGO_TARGET_DIR || "desktop/native/rust/target")
const size = 65536
const fixed = Buffer.alloc(size, 1), old = Buffer.alloc(size, 2), fresh = Buffer.alloc(size, 3)
const sha = (b: Buffer, algorithm = 'sha256') => createHash(algorithm).update(b).digest(algorithm === 'sha512' ? 'base64' : 'hex')

async function fixture() {
  assert.equal(typeof api.stageCodevalancheInstallerFiles, 'function')
  const root = await mkdtemp(path.join(tmpdir(), 'astra80-files-'))
  const target = Buffer.concat([fixed, fresh])
  const candidate = { version: '1.0.2', commit: 'a'.repeat(40), channel: 'stable',
    fileName: 'Setup.exe', artifactUrl: 'https://updates.example.test/Setup.exe',
    expectedTotalBytes: target.length, sha512: sha(target, 'sha512') }
  const body = { version: candidate.version, commit: candidate.commit, channel: candidate.channel,
    installer: { url: candidate.artifactUrl, fileName: candidate.fileName, sizeBytes: target.length, sha512: candidate.sha512 },
    installerFiles: { schema: 'codevalanche.installer-files@1', chunkSize: size,
      files: [fixed, fresh].map(b => ({ sha256: sha(b), sizeBytes: b.length })) } }
  await writeFile(path.join(root, 'base.exe'), Buffer.concat([fixed, old]))
  const calls: string[] = [], publications: string[] = []
  const input = { enabled: true, candidate, signedFeed: signTestFeed(body),
    trustedKeys: TEST_FEED_TRUSTED_KEYS, baseInstallerPath: path.join(root, 'base.exe'),
    versionDir: root, partialPath: path.join(root, 'installer.part'),
    publishInstaller: async (assembledPath: string) => {
      publications.push(assembledPath)
      await copyFile(assembledPath, path.join(root, 'installer.part'), constants.COPYFILE_EXCL)
    },
    downloadFile: async (request: { url: string; destinationPath: string; expectedSizeBytes: number; expectedSha256: string }) => {
      assert.equal(request.url, `${candidate.artifactUrl}.chunks/${sha(fresh)}`)
      assert.equal(request.expectedSizeBytes, size)
      calls.push(request.url)
      await writeFile(request.destinationPath, fresh, { flag: 'wx' })
    } }
  return { root, target, body, input, calls, publications, cleanup: () => rm(root, { recursive: true, force: true }) }
}

test('opt-in reuses only hash-matching base bytes and reconstructs the exact installer', async () => {
  const f = await fixture()
  try {
    assert.equal(await api.stageCodevalancheInstallerFiles(f.input), true)
    assert.deepEqual(await readFile(f.input.partialPath), f.target)
    assert.equal(f.calls.length, 1)
    assert.equal(f.publications.length, 1, 'publication must be delegated to the native transfer interface')
    assert.deepEqual(await readFile(f.input.baseInstallerPath), Buffer.concat([fixed, old]))
    assert.deepEqual((await readdir(f.root)).sort(), ['base.exe', 'installer.part'])
  } finally { await f.cleanup() }
})

test('default-off never inspects the manifest or opens the base installer', async () => {
  const f = await fixture()
  try {
    for (const enabled of [undefined, false, '1']) {
      assert.equal(await api.stageCodevalancheInstallerFiles({ ...f.input, enabled,
        signedFeed: null, baseInstallerPath: 'missing' }), false)
    }
    assert.equal(f.calls.length, 0)
    assert.deepEqual((await readdir(f.root)).sort(), ['base.exe'])
  } finally { await f.cleanup() }
})

test('bad signature, unsigned manifest, wrong release and invalid chunk sizes are refused before download', async () => {
  const f = await fixture()
  try {
    for (const signedFeed of [f.body, signTestFeed(f.body, OTHER_FEED_KEY),
      { ...f.input.signedFeed, commit: 'b'.repeat(40) },
      signTestFeed({ ...f.body, version: '9.9.9' }),
      signTestFeed({ ...f.body, installerFiles: { ...f.body.installerFiles, chunkSize: 0 } }),
      signTestFeed({ ...f.body, installerFiles: { ...f.body.installerFiles,
        files: [{ sha256: '../bad', sizeBytes: size }] } }),
    ]) assert.equal(await api.stageCodevalancheInstallerFiles({ ...f.input, signedFeed }), false)
    assert.equal(f.calls.length, 0)
    assert.deepEqual((await readdir(f.root)).sort(), ['base.exe'])
  } finally { await f.cleanup() }
})

test('corrupt chunk and interrupted download leave no partial candidate and allow a clean retry', async () => {
  const f = await fixture()
  try {
    for (const mode of ['corrupt', 'interrupted']) {
      assert.equal(await api.stageCodevalancheInstallerFiles({ ...f.input, downloadFile: async (r: any) => {
        await writeFile(r.destinationPath, Buffer.alloc(mode === 'corrupt' ? size : 17, 9))
        if (mode === 'interrupted') throw new Error('connection reset')
      } }), false)
      assert.deepEqual((await readdir(f.root)).sort(), ['base.exe'])
    }
    assert.equal(await api.stageCodevalancheInstallerFiles(f.input), true)
    assert.deepEqual(await readFile(f.input.partialPath), f.target)
  } finally { await f.cleanup() }
})

test('final SHA-512 disagreement, occupied destination and symlink base fail closed', async () => {
  const f = await fixture()
  try {
    const wrong = sha(Buffer.from('wrong'), 'sha512')
    assert.equal(await api.stageCodevalancheInstallerFiles({ ...f.input,
      candidate: { ...f.input.candidate, sha512: wrong },
      signedFeed: signTestFeed({ ...f.body, installer: { ...f.body.installer, sha512: wrong } }) }), false)
    await writeFile(f.input.partialPath, 'keep')
    assert.equal(await api.stageCodevalancheInstallerFiles(f.input), false)
    assert.equal(await readFile(f.input.partialPath, 'utf8'), 'keep')
    await rm(f.input.partialPath)
    await symlink(f.input.baseInstallerPath, path.join(f.root, 'link.exe'))
    assert.equal(await api.stageCodevalancheInstallerFiles({ ...f.input, baseInstallerPath: path.join(f.root, 'link.exe') }), false)
  } finally { await f.cleanup() }
})

test('cancellation during download does not publish or continue fetching', async () => {
  const f = await fixture()
  const controller = new AbortController()
  try {
    assert.equal(await api.stageCodevalancheInstallerFiles({ ...f.input, signal: controller.signal,
      downloadFile: async () => { controller.abort() } }), false)
    assert.deepEqual((await readdir(f.root)).sort(), ['base.exe'])
  } finally { await f.cleanup() }
})

test('signed optional manifest survives feed selection while the existing feed parser remains compatible', async () => {
  const f = await fixture()
  try {
    const selected = await fetchCodevalancheDesktopUpdateCandidate({
      feedUrl: 'https://updates.example.test/feed.json', currentVersion: '1.0.1', expectedChannel: 'stable', signerPins: null,
      trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
      feedFetch: async () => Response.json(signTestFeed({ ...f.body, appName: 'Codevalanche',
        autoUpdateReady: true, generatedAt: '2026-10-26T00:00:00Z', updateSource: 'public-github-releases',
        releasesUrl: 'https://updates.example.test/releases' })),
    })
    assert.ok(selected)
    assert.ok('installerFilesFeed' in selected)
  } finally { await f.cleanup() }
})

for (const mode of ['off', 'valid', 'interrupted', 'corrupt', 'native-refusal']) {
  test(`update service ${mode}: verified differential or fallback uses the ordinary installer metadata`, async () => {
    const f = await fixture()
    let full = 0, chunks = 0
    try {
      const service = createCodevalancheDesktopUpdateService({
        stagingRoot: f.root, currentVersion: '1.0.1',
        experimentalInstallerFiles: mode === 'off' ? undefined : { enabled: true, baseInstallerPath: f.input.baseInstallerPath },
        checkForUpdate: async () => ({ ...f.input.candidate, signerPins: null, installerFilesFeed: f.input.signedFeed }),
        dependencies: {
          stageInstallerFiles: (input: any) => api.stageCodevalancheInstallerFiles({ ...input, trustedKeys: TEST_FEED_TRUSTED_KEYS }),
          withRelay: async (_url: string, run: any, deps: any) => run(deps?.fetchImpl ? 'http://127.0.0.1/assembled' : 'http://127.0.0.1/artifact'),
          runRustDownload: async (r: any) => {
            if (r.expectedSha256) {
              chunks++
              await writeFile(r.destinationPath, mode === 'corrupt' ? old : fresh)
              if (mode === 'interrupted') throw new Error('reset')
            } else {
              if (!r.url.endsWith('/assembled')) full++
              const { mkdir } = await import('node:fs/promises')
              await mkdir(r.stagingDir, { recursive: true })
              await writeFile(r.destinationPath, f.target)
            }
            return { kind: 'published', path: r.destinationPath, sha256: sha(f.target), bytes: r.expectedSizeBytes, resumed: false }
          },
          inspectRustStaging: async (r: any) => {
            const bytes = await readFile(r.destinationPath).catch(() => null)
            if (!bytes) return { kind: 'inspected', state: 'absent', bytes: 0 }
            assert.equal(sha(bytes, 'sha512'), r.expectedSha512)
            return { kind: 'inspected', state: mode === 'native-refusal' ? 'partial' : 'published', bytes: bytes.length }
          },
          clearRustStaging: async (r: any) => { await rm(r.destinationPath, { force: true }); return { kind: 'cleared', staging: 'removed' } },
          sweepRustStaging: async () => ({ kind: 'swept', removedVersions: [], reclaimedBytes: 0, skippedEntries: [] }),
        },
      } as any)
      assert.equal((await service.check()).ok, true)
      assert.equal((await service.download()).ok, true)
      await service.settle()
      assert.equal(service.getState().status, 'ready_to_install')
      assert.equal(full, mode === 'valid' ? 0 : 1)
      assert.equal(chunks, mode === 'off' ? 0 : 1)
      const dir = path.join(f.root, '1.0.2')
      assert.deepEqual(await readFile(path.join(dir, 'Setup.exe')), f.target)
      const metadata = JSON.parse(await readFile(path.join(dir, 'download.json'), 'utf8'))
      assert.equal(metadata.sha512, f.input.candidate.sha512)
    } finally { await f.cleanup() }
  })
}

test('pausing during a chunk never starts a full-installer fallback', async () => {
  const f = await fixture()
  let full = 0
  try {
    const service = createCodevalancheDesktopUpdateService({
      stagingRoot: f.root, currentVersion: '1.0.1',
      experimentalInstallerFiles: { enabled: true, baseInstallerPath: f.input.baseInstallerPath },
      checkForUpdate: async () => ({ ...f.input.candidate, signerPins: null, installerFilesFeed: f.input.signedFeed }),
      dependencies: {
        stageInstallerFiles: (input: any) => api.stageCodevalancheInstallerFiles({ ...input, trustedKeys: TEST_FEED_TRUSTED_KEYS }),
        withRelay: async (_url: string, run: any) => run('http://127.0.0.1/artifact'),
        runRustDownload: async (r: any) => {
          if (r.expectedSha256) service.pause()
          else full++
          return { kind: 'crashed', exitCode: null, detail: 'aborted' }
        },
        inspectRustStaging: async () => ({ kind: 'inspected', state: 'absent', bytes: 0 }),
        sweepRustStaging: async () => ({ kind: 'swept', removedVersions: [], reclaimedBytes: 0, skippedEntries: [] }),
      },
    } as any)
    await service.check()
    await service.download()
    await service.settle()
    assert.equal(full, 0)
    assert.equal(service.getState().status, 'paused')
  } finally { await f.cleanup() }
})

for (const mode of ['valid', 'corrupt', 'truncated']) {
  test(`real Rust downloader and loopback relay: ${mode} reaches the ordinary verified installer`, async () => {
    const f = await fixture()
    let fullRequests = 0, chunkRequests = 0
    try {
      const service = createCodevalancheDesktopUpdateService({
        stagingRoot: f.root, currentVersion: '1.0.1',
        experimentalInstallerFiles: { enabled: true, baseInstallerPath: f.input.baseInstallerPath },
        checkForUpdate: async () => ({ ...f.input.candidate, signerPins: null, installerFilesFeed: f.input.signedFeed }),
        dependencies: {
          stageInstallerFiles: (input: any) => api.stageCodevalancheInstallerFiles({ ...input, trustedKeys: TEST_FEED_TRUSTED_KEYS }),
          rust: { executablePath: process.env.CODEVALANCHE_RUST_DOWNLOADER_EXE
            ?? path.join(downloaderTarget, `debug/codevalanche-downloader${process.platform === 'win32' ? '.exe' : ''}`) },
          relay: { fetchImpl: async (url: string) => {
            const isFull = url === f.input.candidate.artifactUrl
            if (isFull) fullRequests++
            else chunkRequests++
            const body = isFull ? f.target : mode === 'corrupt' ? old : mode === 'truncated' ? fresh.subarray(0, 17) : fresh
            return new Response(body, { headers: { 'content-length': String(isFull ? f.target.length : size) } })
          } },
        },
      } as any)
      assert.equal((await service.check()).ok, true)
      assert.equal((await service.download()).ok, true)
      await service.settle()
      assert.equal(service.getState().status, 'ready_to_install', JSON.stringify(service.getState()))
      assert.equal(chunkRequests, 1)
      assert.equal(fullRequests, mode === 'valid' ? 0 : 1)
      const final = path.join(f.root, '1.0.2/Setup.exe')
      assert.deepEqual(await readFile(final), f.target)
      const { lstat } = await import('node:fs/promises')
      assert.equal((await lstat(final)).nlink, 1)
    } finally { await f.cleanup() }
  })
}

test('pause while a relay opens prevents starting a native child with an already aborted signal', async () => {
  const f = await fixture()
  let children = 0
  try {
    const service = createCodevalancheDesktopUpdateService({
      stagingRoot: f.root, currentVersion: '1.0.1',
      experimentalInstallerFiles: { enabled: true, baseInstallerPath: f.input.baseInstallerPath },
      checkForUpdate: async () => ({ ...f.input.candidate, signerPins: null, installerFilesFeed: f.input.signedFeed }),
      dependencies: {
        stageInstallerFiles: (input: any) => api.stageCodevalancheInstallerFiles({ ...input, trustedKeys: TEST_FEED_TRUSTED_KEYS }),
        withRelay: async (_url: string, run: any) => { service.pause(); return run('http://127.0.0.1/artifact') },
        runRustDownload: async () => { children++; return { kind: 'crashed', exitCode: null, detail: 'aborted' } },
        inspectRustStaging: async () => ({ kind: 'inspected', state: 'absent', bytes: 0 }),
        sweepRustStaging: async () => ({ kind: 'swept', removedVersions: [], reclaimedBytes: 0, skippedEntries: [] }),
      },
    } as any)
    await service.check(); await service.download(); await service.settle()
    assert.equal(children, 0)
    assert.equal(service.getState().status, 'paused')
  } finally { await f.cleanup() }
})

test('process death during a chunk leaves no admitted installer and the full native transfer recovers', async () => {
  const f = await fixture()
  try {
    const dir = path.join(f.root, '1.0.2')
    const config = { ...f.input, versionDir: dir, partialPath: path.join(dir, 'installer.part') }
    const moduleUrl = new URL('../../lib/desktop/codevalancheDesktopInstallerFiles.ts', import.meta.url).href
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { writeFile } from 'node:fs/promises';
      const { stageCodevalancheInstallerFiles } = await import(${JSON.stringify(moduleUrl)});
      const input = JSON.parse(process.argv[1]);
      await stageCodevalancheInstallerFiles({ ...input,
        downloadFile: async r => { await writeFile(r.destinationPath, Buffer.alloc(17)); process.exit(77) },
        publishInstaller: async () => { throw new Error('must not publish') },
      });
    `, JSON.stringify(config)], { encoding: 'utf8' })
    assert.equal(child.status, 77, child.stderr)
    assert.equal((await readdir(dir)).some(name => name === 'installer.part'), false)
    assert.equal((await readdir(dir)).filter(name => name.startsWith('.installer-files-')).length, 1)
    const service = createCodevalancheDesktopUpdateService({
      stagingRoot: f.root, currentVersion: '1.0.1',
      checkForUpdate: async () => ({ ...f.input.candidate, signerPins: null }),
      dependencies: {
        rust: { executablePath: process.env.CODEVALANCHE_RUST_DOWNLOADER_EXE
          ?? path.join(downloaderTarget, `debug/codevalanche-downloader${process.platform === 'win32' ? '.exe' : ''}`) },
        relay: { fetchImpl: async () => new Response(f.target, { headers: { 'content-length': String(f.target.length) } }) },
      },
    })
    await service.check(); await service.download(); await service.settle()
    assert.equal(service.getState().status, 'ready_to_install')
    assert.deepEqual(await readFile(path.join(dir, 'Setup.exe')), f.target)
  } finally { await f.cleanup() }
})

import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { verifyPreviewInspectorAssets } from '../../desktop/native/rust/codevalanche-workspace-preview/inspector.mjs'
import { buildCodevalancheDocumentContentSecurityPolicy } from '../../lib/security/codevalancheContentSecurityPolicy.ts'
import messageContract from '../../lib/generated/contracts/agent-message/manifest.json' with { type: 'json' }
import { COMPUTER_USE_GLOW_FILE, computerUseGlowDocument } from './computer-use-glow-document.mjs'
import { assertNoVitrinaContent, STATIC_APPLICATION_DOCUMENTS, STATIC_STUDIO_MANIFEST_FILE, staticStudioFiles, staticStudioHash as hash, verifyStaticStudioExport } from './verify-static-studio-export.mjs'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const applicationRoot = path.join(repositoryRoot, 'desktop/studio-static')
export { STATIC_APPLICATION_DOCUMENTS, STATIC_STUDIO_MANIFEST_FILE }

const contentTypes = {
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.avif': 'image/avif',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.wasm': 'application/wasm', '.pdf': 'application/pdf', '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.map': 'application/json; charset=utf-8',
}

/** Hash the bytes that the browser will execute, including Next's RSC bootstrap. */
export function parseStaticStudioScripts(html) {
  const inline = []
  const external = []
  const withoutScripts = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/giu, (_all, attributes, body) => {
    const source = attributes.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu)
    if (source) external.push(source[1] ?? source[2] ?? source[3])
    else inline.push(body)
    return ''
  })
  if (/<[^>]+\s+on[a-z]+\s*=/iu.test(withoutScripts)) throw new Error('Static Studio has an inline handler.')
  if (/<[^>]+\s+(?:href|src)\s*=\s*["']?\s*javascript:/iu.test(withoutScripts)) {
    throw new Error('Static Studio has a javascript URL.')
  }
  return { inline, external }
}

function resolveExportedScript(source, files) {
  if (!source.startsWith('/') || source.startsWith('//') || /[?#&\\]/u.test(source) || [...source].some(character => character.charCodeAt(0) <= 32)) {
    throw new Error(`Static Studio script source is not local: ${source}`)
  }
  let decoded
  try { decoded = decodeURIComponent(source) } catch { throw new Error(`Invalid script source path: ${source}`) }
  if (decoded !== source || decoded.split('/').some(part => part === '.' || part === '..')) {
    throw new Error(`Invalid script source path: ${source}`)
  }
  if (!files.has(source.slice(1))) throw new Error(`Static Studio script source is not exported: ${source}`)
}

/** Small windows of their own: they must not carry the scripts of the Studio layout. */
const STUDIO_WINDOW_ROUTES = ['/studio/computer-use-bar', '/studio/computer-use-pip', '/studio/quick-ask']

/** Manifest is the complete allowlist consumed by the desktop static server. */
export async function buildStaticStudioManifest(outputDirectory) {
  const source = await readFile(path.join(repositoryRoot, messageContract.source), 'utf8')
  if (hash(source.replace(/\r\n/g, '\n')) !== messageContract.sourceSha256) {
    throw new Error('Regenerate the Agent message contract before building Studio.')
  }
  const files = staticStudioFiles(outputDirectory)
  const exportedFiles = new Set(files)
  if (!exportedFiles.has('studio.html')) throw new Error('Static Studio export is missing studio.html.')
  const documents = {}
  const assets = {}
  for (const file of files) {
    if (file === STATIC_STUDIO_MANIFEST_FILE) continue
    const bytes = await readFile(path.join(outputDirectory, file))
    assertNoVitrinaContent(file, bytes)
    if (file.endsWith('.html')) {
      const route = Object.keys(STATIC_APPLICATION_DOCUMENTS).find(route => STATIC_APPLICATION_DOCUMENTS[route] === file)
      if (!route) continue
      const scripts = parseStaticStudioScripts(bytes.toString('utf8'))
      for (const source of scripts.external) resolveExportedScript(source, exportedFiles)
      const scriptSrc = ["'self'", ...new Set(scripts.inline.map(body => `'sha256-${hash(body, 'base64')}'`))]
      const contentSecurityPolicy = buildCodevalancheDocumentContentSecurityPolicy({ nonce: 'STATIC' })
        .replace("'nonce-STATIC'", scriptSrc.slice(1).join(' '))
      documents[route] = { file, sha256: hash(bytes), scriptSrc, contentSecurityPolicy,
        ...(route === '/404' || route === '/internal/design-tokens' ? { status: 404 } : {}) }
    } else {
      assets[`/${file}`] = {
        file, sha256: hash(bytes),
        contentType: file.endsWith('.txt') && (exportedFiles.has(file.replace(/\.txt$/u, '.html')) || file.startsWith('_not-found') || file.includes('/__next.'))
          ? 'text/x-component; charset=utf-8'
          : contentTypes[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      }
    }
  }
  return { schemaVersion: 1, messageContractRevision: messageContract.revision, messageContractFingerprint: messageContract.wireSha256, entrypoint: '/studio.html', documents, assets }
}

function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options })
    child.on('error', reject)
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`Static Studio build exited ${code}.`)))
  })
}

/**
 * Audit 3 Dec 2026, Z10: every build moved the previous outputs into a new
 * `previous-*` folder and none was ever removed. Only folders this generator
 * made (`previous-` + mkdtemp suffix, directly under the archive) are pruned,
 * newest kept (one build moves up to four outputs: about two builds);
 * anything else in the archive is left alone.
 */
export const STATIC_STUDIO_ARCHIVE_KEEP = 8
const OWNED_ARCHIVE_ENTRY = /^previous-[A-Za-z0-9]{6}$/u

export async function pruneStaticStudioArchive(archive, keep = STATIC_STUDIO_ARCHIVE_KEEP) {
  let names
  try { names = await readdir(archive) } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const owned = []
  for (const name of names.filter(candidate => OWNED_ARCHIVE_ENTRY.test(candidate))) {
    const entry = await lstat(path.join(archive, name))
    if (entry.isDirectory() && !entry.isSymbolicLink()) owned.push({ name, at: entry.mtimeMs })
  }
  owned.sort((left, right) => right.at - left.at || right.name.localeCompare(left.name))
  const removed = owned.slice(keep).map(entry => entry.name)
  for (const name of removed) await rm(path.join(archive, name), { recursive: true, force: true })
  return removed
}

async function preserveGenerated(target) {
  try { await lstat(target) } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  const archive = path.join(repositoryRoot, '.creator/static-studio-archive')
  await mkdir(archive, { recursive: true })
  const destination = await mkdtemp(path.join(archive, 'previous-'))
  await rename(target, path.join(destination, path.basename(target)))
  await pruneStaticStudioArchive(archive)
}

export async function writeVerifiedStaticStudioManifest(root) {
  const glow = path.join(root, COMPUTER_USE_GLOW_FILE)
  await mkdir(path.dirname(glow), { recursive: true })
  await writeFile(glow, await computerUseGlowDocument(repositoryRoot))
  const manifest = await buildStaticStudioManifest(root)
  for (const route of Object.keys(STATIC_APPLICATION_DOCUMENTS)) {
    if (!manifest.documents[route]) throw new Error(`Application export is missing ${route}.`)
  }
  for (const window of STUDIO_WINDOW_ROUTES) {
    const html = await readFile(path.join(root, STATIC_APPLICATION_DOCUMENTS[window]), 'utf8')
    if (/chunks\/app\/studio\/layout-/u.test(html)) throw new Error(`${window} loads the Studio layout; see desktop/studio-static/app/(windows)/layout.tsx.`)
  }
  await writeFile(path.join(root, STATIC_STUDIO_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)
  return verifyStaticStudioExport(root)
}

// The PDF preview loads these from /vendor/pdfjs/ (CodevalancheStudioPdfPreview). They are
// git-ignored copies of node_modules/pdfjs-dist, so a fresh checkout has none until staged.
export const STATIC_STUDIO_PDF_ASSET_DIRECTORIES = ['wasm', 'cmaps', 'standard_fonts']

export async function assertStaticStudioPdfAssets(root) {
  for (const directory of STATIC_STUDIO_PDF_ASSET_DIRECTORIES) {
    const entries = await readdir(path.join(root, 'vendor/pdfjs', directory)).catch(() => [])
    if (!entries.length) throw new Error(`Application export is missing the PDF preview assets (vendor/pdfjs/${directory}).`)
  }
}

export async function buildStaticStudio({ stage = true } = {}) {
  await run(process.execPath, ['scripts/contracts/check-agent-actions.mjs'], { cwd: repositoryRoot })
  verifyPreviewInspectorAssets()
  const output = path.join(applicationRoot, 'out')
  const staticExport = path.join(applicationRoot, '.next-studio-static')
  const publicRoot = path.join(applicationRoot, 'public')
  await preserveGenerated(staticExport)
  await preserveGenerated(publicRoot)
  await run(process.execPath, [path.join(repositoryRoot, 'scripts/stage-chat-pdf-assets.mjs')], { cwd: repositoryRoot, env: process.env })
  await cp(path.join(repositoryRoot, 'public'), publicRoot, { recursive: true })
  await run(process.execPath, [path.join(repositoryRoot, 'node_modules/next/dist/bin/next'), 'build', applicationRoot, '--webpack'], {
    cwd: repositoryRoot,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
  })
  // Next 16 uses distDir as the export destination; its compilation cache stays
  // in this mini application's own .next directory. Keep the shipping path stable.
  const { manifest, evidence } = await writeVerifiedStaticStudioManifest(staticExport)
  await assertStaticStudioPdfAssets(staticExport)
  await preserveGenerated(output)
  await rename(staticExport, output)
  if (stage) {
    const target = path.join(repositoryRoot, '.next/standalone/desktop/studio-static')
    await mkdir(path.dirname(target), { recursive: true })
    await preserveGenerated(target)
    await cp(output, target, { recursive: true })
    verifyStaticStudioExport(target)
  }
  console.log(`[static-studio] ${JSON.stringify(evidence)}`)
  return manifest
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildStaticStudio({ stage: !process.argv.includes('--no-stage') })
}

import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

export const STATIC_STUDIO_MANIFEST_FILE = 'studio-static-manifest.json'
export const STATIC_APPLICATION_DOCUMENTS = Object.freeze({
  '/': 'index.html', '/studio': 'studio.html', '/account': 'account.html',
  '/studio/settings': 'studio/settings.html', '/studio/quick-ask': 'studio/quick-ask.html',
  '/studio/computer-use-pip': 'studio/computer-use-pip.html',
  // CU-PRESENCE: the screen-edge light and the Stop pill open these in their own windows.
  '/studio/computer-use-bar': 'studio/computer-use-bar.html', '/studio/computer-use-glow': 'studio/computer-use-glow.html',
  '/internal/design-tokens': 'internal/design-tokens.html', '/404': '404.html',
})
export const staticStudioHash = (value, encoding = 'hex') => createHash('sha256').update(value).digest(encoding)

// Product release notes and shared dictionaries mention the gallery by name.
// These markers identify its resources, route, fixtures, or rendered UI.
const privatePath = /(?:^|[/\\])(?:vitrina(?:[./\\]|$)|installer-ro-options(?:[.-]|$)|icon-usage\.generated\.json$)/iu
const previewSelector = /\[data-cv-motion\s*=\s*["']?reduced["']?\s*\]/iu
const privateContent = [
  /\/vitrina(?=[\s"'`<>/?#.\\]|$)/iu,
  /"vitrina"\s*,\s*(?:\[|"(?:__PAGE__|colors(?:\.json)?|workspace)")/u,
  /\b(?:data-vitrina(?:\b|-)|data-gallery-icon\b|vitrina-coverage-title\b|CodevalancheVitrina\w*|CodevalancheUiGallery\b)/u,
  /\b(?:icon-usage\.generated\.json|installer-ro-options\.png|Vitrina sections|Find a section or example)\b/u,
  previewSelector,
]
const textualAsset = /\.(?:html?|txt|rsc|json|[cm]?js|css|map|svg|xml|webmanifest)$/iu

export function assertNoVitrinaPath(file) {
  if (privatePath.test(file.replace(/%2f/giu, '/'))) {
    throw new Error(`Vitrina path in static Studio export: ${file}`)
  }
}

export function assertNoVitrinaContent(file, bytes) {
  if (!textualAsset.test(file)) return
  const source = bytes.toString('utf8')
    .replace(/\\(?:u002f|x2f|\/)|%2f/giu, '/')
    .replace(/\\+"/gu, '"')
  const marker = privateContent.map(pattern => source.match(pattern)?.[0]).find(Boolean)
  if (marker) throw new Error(`Vitrina content in static Studio export: ${file} (${marker})`)
}

export function staticStudioFiles(root, relative = '') {
  const files = []
  for (const name of readdirSync(path.join(root, relative)).sort()) {
    const entry = path.posix.join(relative, name)
    assertNoVitrinaPath(entry)
    const stat = lstatSync(path.join(root, entry))
    if (stat.isSymbolicLink()) throw new Error(`Static Studio export contains a symlink: ${entry}`)
    if (stat.isDirectory()) files.push(...staticStudioFiles(root, entry))
    else if (stat.isFile()) files.push(entry)
    else throw new Error(`Static Studio export contains a non-file: ${entry}`)
  }
  return files
}

/** Verify the copied bytes, including files absent from the serving manifest. */
export function verifyStaticStudioExport(root) {
  const files = staticStudioFiles(root)
  const manifestBytes = readFileSync(path.join(root, STATIC_STUDIO_MANIFEST_FILE))
  assertNoVitrinaContent(STATIC_STUDIO_MANIFEST_FILE, manifestBytes)
  const manifest = JSON.parse(manifestBytes.toString('utf8'))
  const missing = Object.keys(STATIC_APPLICATION_DOCUMENTS).filter(route => !manifest.documents?.[route])
  if (missing.length > 0) throw new Error(`Static Studio export lacks ${missing.join(', ')}`)
  if (manifest.schemaVersion !== 1 || manifest.entrypoint !== '/studio.html' || !manifest.assets) {
    throw new Error('Invalid static Studio manifest')
  }
  const hashes = new Map()
  for (const [route, document] of Object.entries(manifest.documents)) {
    if (STATIC_APPLICATION_DOCUMENTS[route] !== document.file) throw new Error(`Unexpected static Studio document: ${route}`)
    hashes.set(document.file, document.sha256)
  }
  const assets = Object.entries(manifest.assets)
  for (const [route, asset] of assets) {
    if (route !== `/${asset.file}` || hashes.has(asset.file)) {
      throw new Error(`Invalid static Studio asset: ${route}`)
    }
    hashes.set(asset.file, asset.sha256)
  }
  for (const file of files) {
    if (file === STATIC_STUDIO_MANIFEST_FILE) continue
    const bytes = readFileSync(path.join(root, file))
    assertNoVitrinaContent(file, bytes)
    // Next exports a second copy of its not-found HTML, served via /404.
    if (file === '_not-found.html' && !hashes.has(file)) continue
    if (hashes.get(file) !== staticStudioHash(bytes)) {
      throw new Error(`Static Studio file is missing from the manifest or has different bytes: ${file}`)
    }
    hashes.delete(file)
  }
  if (hashes.size > 0) throw new Error(`Static Studio manifest references missing files: ${[...hashes.keys()].join(', ')}`)
  return {
    manifest,
    evidence: {
      schema: 'codevalanche.static-studio-no-vitrina@1',
      manifestSha256: staticStudioHash(manifestBytes),
      filesScanned: files.length,
      documents: Object.keys(manifest.documents).length,
      assets: assets.length,
    },
  }
}

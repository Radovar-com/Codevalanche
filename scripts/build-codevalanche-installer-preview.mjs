// Compiles the Codevalanche NSIS installer template OUTSIDE the Tauri build, against a
// dummy payload, so the installer UI can be changed, compiled, run and screenshotted
// without a 20-minute Rust build and without touching the shipped product's identity.
//
// What it does:
//   1. renders the handlebars template the Tauri bundler normally renders,
//   2. extracts the two Tauri-provided includes (utils.nsh, FileAssociation.nsh) from
//      the exact CLI the lockfile pins - the same trick the template generator uses,
//   3. writes a dummy payload (a copy of a harmless system exe as the "main binary"),
//   4. invokes the NSIS that Tauri itself uses (%LOCALAPPDATA%\tauri\NSIS).
//
// SAFETY, and its limits - rewritten 2026-09-05 after a preview run DELETED the
// owner's real desktop shortcut.
//
// What IS isolated: the preview is always built with the REHEARSAL identity, so it has
// its own uninstall GUID and its own default directory and can never repoint the real
// Apps-&-Features entry at a scratch folder. The installer hooks (registry repair,
// process authority, AppContainer provider authority) are left OUT by default; pass
// --hooks to include them.
//
// What is NOT isolated by the identity, and is why the guard below exists: the template
// namespaces the desktop shortcut and the Start-menu folder by `${PRODUCTNAME}`, not by
// the uninstall GUID. `CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk"` on install and
// `Delete "$DESKTOP\${PRODUCTNAME}.lnk"` on uninstall therefore address the SHIPPED
// product's shortcut whenever the preview carries the shipped product's name. That
// happened: on 2026-09-05 a preview run repointed %USERPROFILE%\Desktop\
// Codevalanche.lnk at the rehearsal folder and the matching uninstall then deleted it.
// The default product name is now distinct, and a name that collides with the shipped
// one is refused outright.
//
// Usage:
//   node scripts/build-codevalanche-installer-preview.mjs [--out DIR] [--hooks]
//         [--product NAME] [--version X.Y.Z] [--pristine]
//
//   --locale en|ro|ar|... forces the preview language only; production follows Windows.
//   --render-only writes NSIS inputs without compiling or executing anything.
//
//   --pristine  render the UPSTREAM Tauri template (no Codevalanche UI patches), so the
//               classic MUI look can be compiled and screenshotted for comparison.

import { execFileSync } from "node:child_process"
import crypto from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { installerCatalog } from "./codevalanche-installer-localization.mjs"

import {
  CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY,
  TAURI_NSIS_CLI_BINARY,
  buildCodevalancheDesktopTauriNsisTemplate,
  extractPristineTauriNsisTemplate,
} from "./generate-codevalanche-desktop-tauri-nsis-template.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const SRC_TAURI = path.join(repoRoot, "desktop", "src-tauri")
const CLI_BINARY = TAURI_NSIS_CLI_BINARY
const NSIS_ROOT = path.join(process.env.LOCALAPPDATA || "", "tauri", "NSIS")

/** The Tauri-provided includes the template `!include`s by bare name. */
const EMBEDDED_INCLUDES = Object.freeze(["utils.nsh", "FileAssociation.nsh"])

/**
 * Both includes sit in ONE contiguous printable run inside the CLI binary,
 * each preceded by its own file name (`FileAssociation.nsh; from ...`,
 * `utils.nsh; Change shell ...`). Extracting around a probe therefore yields
 * the whole run; the file names are the only separators, so they are what the
 * split keys on. Measured 2026-09-05: the run is 11,889 bytes and holds both.
 */
export function extractEmbeddedIncludes(bytes, probe = "!macro SetContext") {
  const probeIndex = bytes.indexOf(Buffer.from(probe, "utf8"))
  if (probeIndex < 0) throw new Error(`[installer-preview] probe not found in CLI binary: ${probe}`)
  const found = new Map()
  for (const name of EMBEDDED_INCLUDES) {
    const marker = `${name};`
    const start = bytes.indexOf(Buffer.from(marker)) + name.length
    if (start < name.length) throw new Error(`[installer-preview] ${name} is missing`)
    const tail = name === "utils.nsh" ? '  Push $3' : 'System::Call "shell32::SHChangeNotify'
    const tailIndex = bytes.indexOf(Buffer.from(tail), start)
    const macroEnd = tailIndex < 0 ? -1 : bytes.indexOf(Buffer.from("!macroend"), tailIndex)
    if (macroEnd < 0) throw new Error(`[installer-preview] ${name} boundary changed`)
    let end = macroEnd + "!macroend".length
    while (bytes[end] === 10 || bytes[end] === 13) end++
    found.set(name, bytes.subarray(start, end).toString("utf8"))
  }
  return found
}

/**
 * The handlebars subset the Tauri NSIS template actually uses: `{{#if x}}`,
 * `{{#each xs}}` with `{{this}}`, and plain `{{var}}`. Every each-block this
 * preview needs is fed an empty array, so the bodies never render; the one
 * exception is `languages`, which must produce `MUI_LANGUAGE`.
 */
export function renderHandlebarsSubset(template, context) {
  // Blocks are matched with a stack, not a regex: the template nests an
  // `{{#each association.ext}}` INSIDE an `{{#each file_associations}}`, and a
  // non-greedy regex pairs the outer opener with the inner closer.
  const OPEN = /\{\{#(if|each) ([\w.]+)(?: as \|\w+\|)? ?~?\}\}\n?/u
  const CLOSE = /\{\{\/(if|each)\}\}\n?/u
  const render = (body) => {
    let out = ""
    let rest = body
    for (;;) {
      const open = OPEN.exec(rest)
      if (!open) return out + rest
      out += rest.slice(0, open.index)
      let cursor = open.index + open[0].length
      let depth = 1
      let innerStart = cursor
      let innerEnd = -1
      let afterClose = -1
      while (depth > 0) {
        const slice = rest.slice(cursor)
        const nextOpen = OPEN.exec(slice)
        const nextClose = CLOSE.exec(slice)
        if (!nextClose) throw new Error(`[installer-preview] unbalanced {{#${open[1]} ${open[2]}}} block`)
        if (nextOpen && nextOpen.index < nextClose.index) {
          depth += 1
          cursor += nextOpen.index + nextOpen[0].length
          continue
        }
        depth -= 1
        if (depth === 0) {
          innerEnd = cursor + nextClose.index
          afterClose = cursor + nextClose.index + nextClose[0].length
        } else {
          cursor += nextClose.index + nextClose[0].length
        }
      }
      const inner = rest.slice(innerStart, innerEnd)
      const value = context[open[2]]
      if (open[1] === "if") {
        out += value ? render(inner) : ""
      } else if (Array.isArray(value) && value.length > 0) {
        out += value.map((item) => render(inner).replaceAll("{{this}}", String(item))).join("")
      }
      rest = rest.slice(afterClose)
    }
  }
  let text = render(template)
  text = text.replace(/\{\{([\w.]+)\}\}/gu, (_m, name) => {
    if (!(name in context)) throw new Error(`[installer-preview] template variable not provided: ${name}`)
    return String(context[name])
  })
  const leftovers = text.match(/\{\{[^}]+\}\}/gu)
  if (leftovers) throw new Error(`[installer-preview] unrendered handlebars remain: ${[...new Set(leftovers)].join(", ")}`)
  return text
}

/**
 * Tauri's per-language `LangString` table is embedded as ONE blob holding every
 * language back to back (the run around any key is ~64KB and starts mid-Arabic).
 * Records identify their language. Match NSIS syntax because native linkers
 * may concatenate a record directly after an unrelated printable string.
 */
export function extractLangStrings(bytes, constant = "ENGLISH") {
  const token = "${LANG_" + constant + "}"
  const probe = "LangString webview2AbortError " + token
  const probeIndex = bytes.indexOf(Buffer.from(probe, "utf8"))
  if (probeIndex < 0) throw new Error(`[installer-preview] ${constant} LangString table not found in the CLI binary`)
  const printable = (code) => code >= 0x20 || code === 0x0a || code === 0x0d || code === 0x09
  let start = probeIndex
  let end = probeIndex
  while (start > 0 && printable(bytes[start - 1])) start -= 1
  while (end < bytes.length && printable(bytes[end])) end += 1
  const blob = bytes.slice(start,end).toString("utf8")
  const lines = [...blob.matchAll(/LangString \w+ \$\{LANG_\w+\} "[^\r\n]*"/gu)]
    .map(match=>match[0]).filter(line=>line.includes(token))
  if (lines.length < 20) throw new Error(`[installer-preview] only ${lines.length} ${constant} LangStrings found; refusing`)
  return `${lines.join("\n")}\n`
}

export function extractEnglishLangStrings(bytes) { return extractLangStrings(bytes, "ENGLISH") }

/**
 * The name the SHIPPED installer carries, read from the same tauri.conf.json the real
 * build reads. Every `$DESKTOP\<name>.lnk` and `$SMPROGRAMS\<name>` the template writes
 * or deletes is keyed on it, so it is exactly the name a preview must not reuse.
 */
export function shippedProductName(confPath = path.join(SRC_TAURI, "tauri.conf.json")) {
  const conf = JSON.parse(readFileSync(confPath, "utf8"))
  const name = typeof conf.productName === "string" ? conf.productName.trim() : ""
  if (!name) throw new Error(`[installer-preview] productName missing from ${confPath}`)
  return name
}

/** The preview's own product name. Distinct from the shipped one, by construction. */
export const PREVIEW_PRODUCT_NAME = "Codevalanche Preview"

/**
 * Refuses a preview whose product name collides with the shipped product's. The
 * comparison is case-insensitive because Win32 file names are.
 */
export function assertPreviewProductNameIsSafe(productName, shipped) {
  if (productName.trim().toLowerCase() === shipped.trim().toLowerCase()) {
    throw new Error(
      `[installer-preview] refusing to build a preview named "${productName}": that is the shipped `
      + "product's name, and the template keys the desktop shortcut and the Start-menu folder on it "
      + `("$DESKTOP\\${productName}.lnk"). Installing the preview would repoint the owner's real `
      + "shortcut and uninstalling it would delete it - which is what happened on 2026-09-05. "
      + `Use --product "${PREVIEW_PRODUCT_NAME}" (the default) or any other distinct name.`,
    )
  }
  return productName
}

function args() {
  const argv = process.argv.slice(2)
  const value = (flag, fallback) => {
    const index = argv.indexOf(flag)
    return index >= 0 ? argv[index + 1] : fallback
  }
  return {
    outDir: path.resolve(value("--out", path.join(os.tmpdir(), "codevalanche-installer-preview"))),
    hooks: argv.includes("--hooks"),
    renderOnly: argv.includes("--render-only"),
    locale: value("--locale", ""),
    pristine: argv.includes("--pristine"),
    productName: value("--product", PREVIEW_PRODUCT_NAME),
    version: value("--version", "0.2.0"),
    // --dpi-unaware compiles the PREVIEW ONLY as a DPI-unaware process. Windows
    // then reports 96 DPI to it and bitmap-scales its window, so on a 200% display
    // the page lays itself out exactly as it does for a user at 100% and the
    // screenshot is a faithful (if soft) 2x enlargement of that layout. It is the
    // only way to photograph the 100% rectangles on a machine whose display scale
    // an agent must not change; the SHIPPED template is never touched by it.
    dpiUnaware: argv.includes("--dpi-unaware"),
    // --force-dpi <n> compiles the PREVIEW with /DCV_FORCE_DPI=<n>. Together with
    // --dpi-unaware (which makes Windows report 96 and scale the window up) it
    // renders the page exactly as a user at n/96 display scale sees it: 120 for 125
    // percent, 144 for 150. The shipped template never defines the symbol, and a
    // test pins that.
    forceDpi: value("--force-dpi", ""),
  }
}

function writeDummyPayload(payloadDir, binaryName) {
  rmSync(payloadDir, { recursive: true, force: true })
  mkdirSync(payloadDir, { recursive: true })
  // A harmless, signed, tiny system exe stands in for the real product binary.
  // The finish page's Launch button will start THIS, so it must do nothing scary.
  const stand_in = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "charmap.exe")
  const target = path.join(payloadDir, binaryName)
  if (existsSync(stand_in)) copyFileSync(stand_in, target)
  else writeFileSync(target, "MZ dummy payload\n")
  writeFileSync(path.join(payloadDir, "README-preview.txt"), "Codevalanche installer UI preview payload.\n")
  return target
}

function main() {
  const options = args()
  assertPreviewProductNameIsSafe(options.productName, shippedProductName())
  const language = options.locale ? installerCatalog.languages.find(item => item.tag === options.locale) : null
  if (options.locale && !language) throw new Error("[installer-preview] unsupported --locale")
  if (!options.renderOnly && !existsSync(path.join(NSIS_ROOT, "Bin", "makensis.exe"))) {
    throw new Error(`[installer-preview] NSIS not found at ${NSIS_ROOT}. Tauri installs it on the first Windows bundle.`)
  }
  const identity = CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY
  const stageDir = path.join(options.outDir, "stage")
  const payloadDir = path.join(options.outDir, "payload")
  mkdirSync(stageDir, { recursive: true })

  const pristine = extractPristineTauriNsisTemplate(CLI_BINARY)
  const template = options.pristine
    ? pristine.text
    : buildCodevalancheDesktopTauriNsisTemplate(pristine.text, identity).text

  const cliBytes = readFileSync(CLI_BINARY)
  const includes = extractEmbeddedIncludes(cliBytes)
  for (const [name, body] of includes) writeFileSync(path.join(stageDir, name), body, "utf8")
  const languageFiles = installerCatalog.languages.map(item => {
    const target = path.join(stageDir, `${item.nsis}.nsh`)
    const custom = path.join(SRC_TAURI, "installer-tauri-languages", `${item.nsis}.nsh`)
    const strings = existsSync(custom) ? readFileSync(custom, "utf8") : extractLangStrings(cliBytes, item.constant)
    writeFileSync(target, strings.replaceAll("{{product_name}}", "${PRODUCTNAME}"), "utf8")
    return target
  })

  const binaryName = "CodevalanchePreview"
  const mainBinary = writeDummyPayload(payloadDir, `${binaryName}.exe`)
  // The output file name is slugged: the product name now carries a space by default and
  // a bare `${productName}-preview_...exe` made a path the shoot script had to quote.
  const slug = options.productName.replace(/[^\w.-]+/gu, "-")
  const dpiTag = options.forceDpi ? `-dpi${options.forceDpi}` : options.dpiUnaware ? "-dpi96" : ""

  const outFile = path.join(options.outDir, `${slug}${dpiTag}_${options.version}_x64-setup.exe`)

  const context = {
    compression: "zlib",
    signed_plugins_path: "",
    installer_hooks: options.hooks ? path.join(SRC_TAURI, "installer-hooks.nsh") : "",
    manufacturer: "Codevalanche Preview",
    product_name: options.productName,
    version: options.version,
    version_with_build: `${options.version}.0`,
    homepage: "https://codevalanche.com",
    install_mode: "currentUser",
    license: "",
    // ONE mark (BRAND-SPEC section 1): Setup.exe carries the same icon.ico the
    // window, the taskbar and the bundle carry; generate-codevalanche-brand-assets
    // renders it from the canonical mark and tests/codevalanche-brand-assets fails
    // on drift. The installer no longer keeps a second, hand-generated icon.
    installer_icon: path.join(SRC_TAURI, "app-icons", "icon.ico"),
    // The wizard sidebar is gone (BRAND-SPEC section 9); this slot now carries the
    // HERO, and installer-ui.nsh derives the 2x raster beside it with
    // !searchreplace, so the name has to stay installerHero.bmp.
    sidebar_image: path.join(SRC_TAURI, "installer-assets", "installerHero.bmp"),
    header_image: path.join(SRC_TAURI, "installer-assets", "installerHeader.bmp"),
    uninstaller_icon: path.join(SRC_TAURI, "app-icons", "icon.ico"),
    uninstaller_header_image: path.join(SRC_TAURI, "installer-assets", "installerHeader.bmp"),
    main_binary_name: binaryName,
    main_binary_path: mainBinary,
    bundle_id: "com.codevalanche.preview",
    copyright: "Copyright (c) 2026 Codevalanche",
    out_file: outFile,
    arch: "x64",
    additional_plugins_path: path.join(NSIS_ROOT, "Plugins", "x86-unicode", "additional"),
    allow_downgrades: "false",
    display_language_selector: "false",
    install_webview2_mode: "skip",
    webview2_installer_args: "",
    webview2_bootstrapper_path: "",
    webview2_installer_path: "",
    minimum_webview2_version: "",
    uninstaller_sign_cmd: "",
    // The preview's OWN dummy size, in KB. The shipped installer gets this from
    // Tauri's bundler, which measures the real payload directory; the installer's
    // "Estimated size" cell formats ${ESTIMATEDSIZE} and never invents a number.
    estimated_size: "1372160",
    // Both of these are namespaced by the product name on purpose: the Start-menu folder
    // and the desktop shortcut the template writes must not collide with the shipped
    // product's (see the SAFETY block at the top of this file).
    start_menu_folder: options.productName,
    languages: installerCatalog.languages.map(item => item.nsis),
    language_files: languageFiles,
    binaries: [],
    resources: [],
    resources_dirs: [],
    resources_ancestors: [],
    file_associations: [],
    deep_link_protocols: [],
  }

  let rendered = renderHandlebarsSubset(template, context)
  if (!options.hooks && !options.pristine) {
    // The preview omits transaction hooks but still compiles every translation.
    rendered = [
      'Var CvUpdReason', 'Var CvUpdTo', 'Var CvUpdFrom',
      `!include "${path.join(SRC_TAURI, "payload-path-budget.generated.nsh")}"`,
      rendered,
    ].join("\n")
  }
  if (language) rendered = rendered.replace("Function .onInit", `Function .onInit\n  ; Preview-only override; production follows Windows.\n  StrCpy $LANGUAGE ${language.lcid}`)
  if (options.dpiUnaware) {
    // Both attributes have to go: ManifestDPIAwareness PerMonitorV2 wins over
    // ManifestDPIAware on Windows 10 1607+, so leaving it would keep the process
    // per-monitor aware and the run would photograph 192 DPI again.
    const before = rendered
    rendered = rendered
      .replace(/^ManifestDPIAware true$/mu, "ManifestDPIAware false")
      .replace(/^ManifestDPIAwareness PerMonitorV2$/mu, "; ManifestDPIAwareness removed by --dpi-unaware")
    if (rendered === before) throw new Error("[installer-preview] --dpi-unaware found no DPI manifest attributes to rewrite")
  }
  const script = path.join(stageDir, `installer${dpiTag}.nsi`)
  writeFileSync(script, rendered, "utf8")
  if (options.renderOnly) {
    console.log(`[installer-preview] rendered NSIS only; compilation and screenshots NOT RUN: ${script}`)
    return
  }

  // The flag combination is checked BEFORE the previous artifact is deleted. It was
  // checked after, so a mistyped --force-dpi removed the working preview and only then
  // threw - a harness that destroys the thing it was asked to rebuild is worse than one
  // that refuses. Caught by the pass-2 verifier.
  const makensis = path.join(NSIS_ROOT, "Bin", "makensis.exe")
  const makensisArgs = ["/INPUTCHARSET", "UTF8", "/V3"] // the .nsh files are UTF-8 without a BOM; makensis would read them as ANSI
  if (options.forceDpi) {
    if (!/^[0-9]{2,4}$/u.test(options.forceDpi)) {
      throw new Error("[installer-preview] --force-dpi takes a DPI number, e.g. 120 for 125 percent")
    }
    if (!options.dpiUnaware) {
      throw new Error(
        "[installer-preview] --force-dpi only tells the truth together with --dpi-unaware: without it the "
        + "process still sits on the real screen DPI, Windows does not scale the window, and the two numbers fight.",
      )
    }
    makensisArgs.push(`/DCV_FORCE_DPI=${options.forceDpi}`)
  }

  // A previous preview still on screen holds its own .exe open, and makensis
  // then fails with a bare "Can't open output file" AFTER printing a clean
  // compile - which reads exactly like a success and is how a stale installer
  // got screenshotted on 2026-09-05. Fail here instead, with the reason.
  if (existsSync(outFile)) {
    try {
      rmSync(outFile, { force: true })
    } catch (error) {
      throw new Error(
        `[installer-preview] cannot replace ${outFile}: ${error.code || error.message}. `
        + "A previously built preview installer is probably still running - close it first.",
      )
    }
  }

  makensisArgs.push(script)
  const output = execFileSync(makensis, makensisArgs, {
    encoding: "utf8",
    env: { ...process.env, NSISDIR: NSIS_ROOT },
    maxBuffer: 16 * 1024 * 1024,
  })
  const tail = output.trim().split(/\r?\n/u).slice(-6).join("\n")
  const bytes = readFileSync(outFile)
  console.log(tail)
  console.log(`[installer-preview] rendered script: ${script}`)
  console.log(`[installer-preview] installer:       ${outFile}`)
  console.log(`[installer-preview] size:            ${bytes.length} bytes`)
  console.log(`[installer-preview] sha256:          ${crypto.createHash("sha256").update(bytes).digest("hex")}`)
  console.log(`[installer-preview] identity:        ${identity.uninstallKeyGuid} (rehearsal)`)
  console.log(`[installer-preview] hooks:           ${options.hooks ? "included" : "omitted"}`)

  const dpiNote = options.forceDpi
    ? `forced to ${options.forceDpi} (simulates ${Math.round((Number(options.forceDpi) / 96) * 100)}% scaling)`
    : options.dpiUnaware
      ? "unaware (simulates a 100% display)"
      : "per-monitor v2 (the shipped setting)"
  console.log(`[installer-preview] dpi:             ${dpiNote}`)
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  try {
    main()
  } catch (error) {
    const stdout = error && error.stdout ? String(error.stdout) : ""
    if (stdout) console.error(stdout.trim().split(/\r?\n/u).slice(-40).join("\n"))
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

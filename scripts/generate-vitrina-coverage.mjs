import { execFileSync } from "node:child_process"
import { lstatSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import postcss from "postcss"
import ts from "typescript"

const REPOSITORY = fileURLToPath(new URL("../", import.meta.url))
const ROOTS = ["app", "components", "lib", "web-remote", "desktop/studio-static", "desktop/src-tauri",
  "desktop/native/rust/codevalanche-desktop-route-domains"]
const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs", ".css"]
const CODE = /\.[cm]?[jt]sx?$/u
const TEST_SOURCE = /(?:^|\/)(?:__tests__|__fixtures__|fixtures|tests)(?:\/|$)|(?:\.(?:test|spec|stories)\.[cm]?[jt]sx?|_tests\.rs)$/u
const INTERNAL_GALLERY = /^(?:desktop\/studio-static\/)?app\/(?:vitrina|studio\/vitrina|internal\/design-tokens)\//u
const PREVIEW_ANCHORS = {
  CodevalancheComposerGallery: "composer-components",
  CodevalancheConversationGallery: "conversation-components",
  CodevalancheVitrinaConversationTools: "conversation-components",
  CodevalancheVitrinaWebRemoteAuthExample: "conversation-components",
  CodevalancheSidebarGallery: "sidebar-states",
  CodevalancheWindowGallery: "windows",
  CodevalancheVitrinaNativeAppearance: "specialized-controls",
  CodevalancheVitrinaNativeCompanion: "specialized-controls",
  CodevalancheVitrinaNativeDiagnostics: "specialized-controls",
  CodevalancheVitrinaNativeNavigation: "specialized-controls",
  CodevalancheSettingsAppExamples: "settings",
  CodevalancheSettingsGallery: "settings",
  CodevalancheSettingsProjectExamples: "settings",
  CodevalancheSettingsToolsExamples: "settings",
  CodevalancheSettingsWorkspaceExamples: "settings",
  CodevalancheVitrinaActivityGallery: "activity-panel",
  CodevalancheVitrinaBoardGallery: "workspace-cards",
  CodevalancheVitrinaFilePaneExamples: "workspace-panes",
  CodevalancheVitrinaWorkspacePanesGallery: "workspace-panes",
  CodevalancheVitrinaOnboardingGallery: "onboarding",
  CodevalancheVitrinaUpdatesGallery: "application-updates",
}
const APP_ROOT = /^(app|desktop\/studio-static\/app)\//u
const ROUTE_FILE = /^(page|layout|template|loading|error|not-found|default|global-not-found|global-error)\.[cm]?[jt]sx?$/u
const NATIVE = "desktop/src-tauri/"
const CATEGORY_NAMES = [
  "route", "dialog", "menu-popover", "pane", "composer", "feedback",
  "control", "media", "tokens", "motion", "native-window",
]

const NAMED_CATEGORIES = [
  ["dialog", /Dialog|Modal|FullscreenLayer/u],
  ["menu-popover", /Menu|Popover|Dropdown|Tooltip|Select|CommandPalette|Combobox/u],
  ["pane", /Pane|Sidebar|Drawer|Dock/u],
  ["composer", /Composer|SlashCommand|VoiceDock/u],
  ["feedback", /Banner|Toast|Notice|Notification|Status|ErrorState|Loading|Recovery|Feedback|Spinner|Progress|EmptyState/u],
  ["control", /Button|Checkbox|Input|Textarea|Select|Switch|Slider|Toggle|Picker|Tabs|ChipGroup|Radio|SegmentedControl/u],
  ["media", /Media|Image|Audio|Video|Pdf|Markdown|Mermaid|Attachment|Canvas|3D|Preview/u],
]
const NATIVE_TAG_CATEGORIES = new Map([
  ["dialog", "dialog"], ["details", "menu-popover"], ["summary", "menu-popover"],
  ["button", "control"], ["input", "control"], ["textarea", "control"], ["select", "control"],
  ["a", "control"], ["output", "feedback"], ["progress", "feedback"], ["audio", "media"], ["video", "media"],
  ["canvas", "media"], ["iframe", "media"], ["img", "media"],
])
const ROLE_CATEGORIES = new Map([
  ["dialog", "dialog"], ["alertdialog", "dialog"], ["alert", "feedback"], ["status", "feedback"],
  ["menu", "menu-popover"], ["menubar", "menu-popover"], ["tooltip", "menu-popover"],
  ["combobox", "control"], ["tab", "control"], ["switch", "control"], ["button", "control"],
])

function trackedSources(root) {
  // The index supplies the allowlist. Read the current versions of those files
  // from the checkout, including changes under review.
  return execFileSync("git", ["ls-files", "-z", "--cached", "--deduplicate", "--", ...ROOTS], {
    cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  }).split("\0").filter(file => file && !TEST_SOURCE.test(file)).sort()
}

function readTracked(root, file) {
  const absolute = path.join(root, file)
  if (!lstatSync(absolute, { throwIfNoEntry: false })?.isFile()) return null
  return readFileSync(absolute, "utf8")
}

function routeOf(file) {
  if (file === "web-remote/browserEntry.tsx") {
    return { app: "web-remote", kind: "page", segments: [], path: "Web Remote /" }
  }
  const app = APP_ROOT.exec(file)?.[1]
  if (!app) return null
  const remainder = file.slice(app.length + 1).split("/")
  const kind = ROUTE_FILE.exec(remainder.pop())?.[1]
  if (!kind || remainder.some(segment => segment.startsWith("_"))) return null
  // Route groups and parallel slots are filesystem structure, not URL segments.
  const segments = remainder.filter(segment => !/^\([^)]*\)$/u.test(segment) && !segment.startsWith("@"))
  return { app, kind, segments, path: "/" + segments.join("/") }
}

function modulePath(from, specifier, tracked) {
  const base = specifier.startsWith("@/") ? specifier.slice(2) : specifier.startsWith(".")
    ? path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier))
    : null
  if (base === null) return null
  if (tracked.has(base)) return base
  for (const extension of EXTENSIONS) {
    if (tracked.has(base + extension)) return base + extension
    if (tracked.has(base + "/index" + extension)) return base + "/index" + extension
  }
  // TypeScript may write .js import specifiers for .ts sources.
  if (/\.[cm]?jsx?$/u.test(base)) {
    const typedBase = base.replace(/\.[cm]?jsx?$/u, "")
    for (const extension of [".ts", ".tsx", ".mts", ".cts"]) {
      if (tracked.has(typedBase + extension)) return typedBase + extension
    }
  }
  return null
}

function importIsRuntime(node) {
  const clause = node.importClause
  if (!clause) return true
  if (clause.isTypeOnly) return false
  if (clause.name || !clause.namedBindings || ts.isNamespaceImport(clause.namedBindings)) return true
  return clause.namedBindings.elements.length === 0 || clause.namedBindings.elements.some(item => !item.isTypeOnly)
}

function stringAttribute(node, name) {
  const attribute = node.attributes.properties.find(item => ts.isJsxAttribute(item) && item.name.getText() === name)
  if (!attribute?.initializer) return null
  const value = ts.isJsxExpression(attribute.initializer) ? attribute.initializer.expression : attribute.initializer
  return value && ts.isStringLiteralLike(value) ? value.text : null
}

function evidenceCollector() {
  const entries = new Map()
  return {
    add(category, symbol, line, source) {
      if (!category) return
      const key = [category, symbol, source].join("\0")
      if (!entries.has(key)) entries.set(key, { category, symbol, line, source })
    },
    collect() {
      return [...entries.values()].sort((a, b) => a.line - b.line || a.category.localeCompare(b.category, "en") || a.symbol.localeCompare(b.symbol, "en"))
    },
  }
}

function namedCategories(symbol) {
  return NAMED_CATEGORIES.filter(([, pattern]) => pattern.test(symbol)).map(([category]) => category)
}

function sharedCategory(file) {
  const segments = file.slice("components/ui/".length).split("/")
  const name = segments.length > 1 ? segments[0] : path.posix.basename(file, path.posix.extname(file))
  const title = name.replace(/(^|-)([a-z])/gu, (_, _separator, initial) => initial.toUpperCase())
  return namedCategories(title)
}

function javascript(file, body, tracked) {
  const source = ts.createSourceFile(file, body, ts.ScriptTarget.Latest, true)
  const evidence = evidenceCollector()
  const imports = new Set()
  const sharedModules = new Set()
  const exportCandidates = new Map()
  const bindings = new Map()
  const importedComponents = new Map()
  const previewComponents = new Set()
  const reactFactories = new Set()
  const reactNamespaces = new Set()
  const interactions = new Set()
  const line = node => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
  const renderExports = []
  let renders = false

  function recordDependency(specifier) {
    const resolved = modulePath(file, specifier, tracked)
    if (!resolved) return null
    imports.add(resolved)
    if (resolved.startsWith("components/ui/")) sharedModules.add(resolved)
    return resolved
  }

  for (const node of source.statements) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier) && importIsRuntime(node)) {
      const dependency = recordDependency(node.moduleSpecifier.text)
      if (dependency) {
        const clause = node.importClause
        if (clause?.name) importedComponents.set(clause.name.text, dependency)
        const elements = clause?.namedBindings
        if (elements && ts.isNamespaceImport(elements)) importedComponents.set(elements.name.text, dependency)
        if (elements && ts.isNamedImports(elements)) {
          for (const item of elements.elements) {
            if (!item.isTypeOnly) importedComponents.set(item.name.text, dependency)
          }
        }
      }
      if (node.moduleSpecifier.text === "react") {
        const clause = node.importClause
        if (clause?.name) reactNamespaces.add(clause.name.text)
        if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) reactNamespaces.add(clause.namedBindings.name.text)
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const item of clause.namedBindings.elements) {
            if (!item.isTypeOnly && (item.propertyName ?? item.name).text === "createElement") reactFactories.add(item.name.text)
          }
        }
      }
      if (dependency?.startsWith("components/ui/")) {
        const all = sharedCategory(dependency)
        const clause = node.importClause
        if (clause?.name) bindings.set(clause.name.text, all)
        const elements = clause?.namedBindings
        if (elements && ts.isNamedImports(elements)) {
          for (const item of elements.elements) {
            if (!item.isTypeOnly) bindings.set(item.name.text, all)
          }
        } else if (elements && ts.isNamespaceImport(elements)) {
          bindings.set(elements.name.text, all)
        }
        for (const category of all) evidence.add(category, dependency, line(node), "shared-import")
      }
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier) &&
          (!node.exportClause || !ts.isNamedExports(node.exportClause) ||
            node.exportClause.elements.some(item => !item.isTypeOnly))) {
        recordDependency(node.moduleSpecifier.text)
      }
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const item of node.exportClause.elements) {
          if (!item.isTypeOnly) exportCandidates.set(item.name.text, line(item))
        }
      }
    }
    if (node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) exportCandidates.set(node.name.text, line(node))
      if (ts.isVariableStatement(node)) {
        for (const declaration of node.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) exportCandidates.set(declaration.name.text, line(declaration))
        }
      }
    }
  }

  function recordElement(tag, role, at, sourceKind) {
    renders = true
    const binding = tag.split(".", 1)[0]
    const component = importedComponents.get(binding)
    if (component) previewComponents.add(component)
    for (const category of new Set([
      ...namedCategories(tag), ...(bindings.get(binding) ?? []),
      NATIVE_TAG_CATEGORIES.get(tag), ROLE_CATEGORIES.get(role),
    ])) evidence.add(category, tag, at, sourceKind)
  }

  function recordInteraction(name) {
    if (/^on[A-Z]/u.test(name)) interactions.add(name)
  }

  function recordReactCall(node) {
    const callee = node.expression
    if (ts.isIdentifier(callee) ? !reactFactories.has(callee.text) :
        !ts.isPropertyAccessExpression(callee) || callee.name.text !== "createElement" ||
        !reactNamespaces.has(callee.expression.getText(source))) return
    const [element, attributes] = node.arguments
    if (!element) return
    const tag = ts.isStringLiteralLike(element) ? element.text
      : ts.isIdentifier(element) || ts.isPropertyAccessExpression(element) ? element.getText(source) : null
    let role = null
    if (attributes && ts.isObjectLiteralExpression(attributes)) {
      for (const property of attributes.properties) {
        const name = property.name
        if (!name || !ts.isIdentifier(name) && !ts.isStringLiteral(name)) continue
        if (name.text === "role" && ts.isPropertyAssignment(property) && ts.isStringLiteralLike(property.initializer)) {
          role = property.initializer.text
        }
        recordInteraction(name.text)
      }
    }
    if (tag) recordElement(tag, role, line(node), "react-call")
  }

  function visit(node) {
    if (ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === "require") &&
        node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      recordDependency(node.arguments[0].text)
    }
    if (ts.isCallExpression(node)) recordReactCall(node)
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      recordElement(node.tagName.getText(source), stringAttribute(node, "role"), line(node), "jsx")
      for (const item of node.attributes.properties) {
        if (ts.isJsxAttribute(item)) recordInteraction(item.name.getText(source))
      }
    }
    if (ts.isJsxFragment(node)) renders = true
    ts.forEachChild(node, visit)
  }

  visit(source)
  const shared = file.startsWith("components/ui/")
  const styleModel = file.startsWith("lib/ui/") && /(?:^|\/)[^/]*(?:-styles|-tokens|-motion|motion-|theme-|palette-|typography-scale)[^/]*\.[cm]?[jt]sx?$/u.test(file)
  if (renders || shared) {
    for (const [symbol, at] of exportCandidates) {
      if (!/^[A-Z][a-zA-Z0-9]*[a-z]/u.test(symbol)) continue
      renderExports.push(symbol)
      for (const category of namedCategories(symbol)) evidence.add(category, symbol, at, "export")
    }
  }
  if (styleModel) {
    if (/motion|interaction/u.test(file)) evidence.add("motion", path.posix.basename(file), 1, "export")
    if (/styles|tokens|palette|theme|typography/u.test(file)) evidence.add("tokens", path.posix.basename(file), 1, "export")
  }
  return { imports, sharedModules, evidence, interactions, renderExports, renders, shared, styleModel, previewComponents }
}

function stylesheet(file, body, tracked) {
  const evidence = evidenceCollector()
  const imports = new Set()
  const source = postcss.parse(body, { from: file })
  source.walkAtRules(node => {
    const line = node.source.start.line
    if (node.name === "import") {
      const specifier = /^(?:url\(\s*)?["']([^"']+)["']/u.exec(node.params)?.[1]
      const resolved = specifier && modulePath(file, specifier, tracked)
      if (resolved) imports.add(resolved)
    } else if (/^(?:-\w+-)?keyframes$/u.test(node.name)) {
      evidence.add("motion", "@keyframes " + node.params, line, "style")
    } else if (node.name === "media" && node.params.includes("prefers-reduced-motion")) {
      evidence.add("motion", "prefers-reduced-motion", line, "style")
    }
  })
  source.walkDecls(node => {
    const line = node.source.start.line
    if (/^(?:animation|transition)(?:-|$)/u.test(node.prop) || /^--(?:motion-|ease-|cv-(?:ease|dur|delay|spring|stagger))/u.test(node.prop)) {
      evidence.add("motion", node.prop, line, "style")
    }
    if (/^--(?:cv|ui|codevalanche)-/u.test(node.prop)) {
      // Keep token names for the owning sheets; group repeated overrides elsewhere.
      const owned = /(?:tokens|globals|motion)\.css$/u.test(file)
      evidence.add("tokens", owned ? node.prop : "custom properties", line, "style")
    }
  })
  return { evidence, imports }
}

function nativeSurface(file, body) {
  const evidence = evidenceCollector()
  if (file.startsWith(NATIVE + "shell-assets/") && /\.(?:html|css|js)$/u.test(file)) {
    evidence.add("native-window", path.posix.basename(file), 1, "native")
  } else if (/^desktop\/src-tauri\/installer-[^/]+\.(?:nsi|nsh)$/u.test(file)) {
    evidence.add("native-window", path.posix.basename(file), 1, "native")
    for (const match of body.matchAll(/^[\t ]*(?:(?:Page|UninstPage)\s+custom|!insertmacro\s+MUI_(?:UN)?PAGE)\s+([\w.]+)|^[\t ]*!insertmacro\s+(MUI_(?:UN)?PAGE_[A-Z]+)\b/gmu)) {
      const line = body.slice(0, match.index).split("\n").length
      evidence.add("native-window", match[1] ?? match[2], line, "native")
    }
  } else if (file.endsWith("/desktop_visual_frame.html")) {
    evidence.add("native-window", path.posix.basename(file), 1, "native")
    evidence.add("media", "desktop visual frame", 1, "native")
  } else if (new RegExp("^" + NATIVE + "tauri(?:\\.[^/]+)?\\.conf\\.json$", "u").test(file)) {
    const config = JSON.parse(body)
    evidence.add("native-window", "Tauri window configuration", 1, "native")
    for (const window of config.app?.windows ?? []) {
      if (typeof window.label === "string") evidence.add("native-window", window.label, 1, "native")
    }
  } else if (file.endsWith(".rs")) {
    if (file.startsWith(NATIVE + "src/commands/authorities/update_handoff")) {
      evidence.add("native-window", path.posix.basename(file), 1, "native")
    }
    if (file.startsWith(NATIVE + "src/window/")) evidence.add("native-window", "window module", 1, "native")
    if (file.startsWith(NATIVE + "src/menu/")) evidence.add("menu-popover", "native menu module", 1, "native")
    const withoutComments = body.replace(/\/\*[\s\S]*?\*\/|^[\t ]*\/\/[^\n]*/gmu, text => text.replace(/[^\n]/gu, " "))
    for (const match of withoutComments.matchAll(/\.dialog\s*\(\s*\)\s*\.\s*(file|message|confirm)\s*\(/gu)) {
      const line = body.slice(0, match.index).split("\n").length
      evidence.add("native-window", "dialog()." + match[1], line, "native")
      evidence.add("dialog", "dialog()." + match[1], line, "native")
    }
    for (const match of withoutComments.matchAll(/\b(WebviewWindowBuilder|WindowBuilder|MenuBuilder|TrayIconBuilder|MessageDialogBuilder|FileDialogBuilder)::(?:new|with_id)\s*\(/gu)) {
      const kind = match[1]
      const line = body.slice(0, match.index).split("\n").length
      evidence.add("native-window", kind, line, "native")
      if (/Menu|Tray/u.test(kind)) evidence.add("menu-popover", kind, line, "native")
      if (/Dialog/u.test(kind)) evidence.add("dialog", kind, line, "native")
    }
  }
  return evidence
}

function assignRoutes(routeEntries, graph) {
  const byFile = new Map()
  const pages = [...routeEntries].filter(([, entry]) => entry.kind === "page")
  const boundaries = [...routeEntries].filter(([, entry]) => entry.kind !== "page")
  const routes = new Map()
  for (const [file, page] of pages) {
    const found = routes.get(page.path) ?? { path: page.path, entries: [] }
    found.entries.push(file)
    routes.set(page.path, found)
    const matchingBoundaries = boundaries.filter(([, entry]) => entry.app === page.app &&
      entry.segments.every((segment, index) => page.segments[index] === segment))
    const queue = [file, ...matchingBoundaries.map(([boundary]) => boundary)]
    const visited = new Set()
    for (const next of queue) {
      if (visited.has(next)) continue
      visited.add(next)
      const fileRoutes = byFile.get(next) ?? new Set()
      fileRoutes.add(page.path)
      byFile.set(next, fileRoutes)
      for (const dependency of graph.get(next) ?? []) {
        if (!visited.has(dependency)) queue.push(dependency)
      }
    }
  }
  return { byFile, routes: [...routes.values()].sort((a, b) => a.path.localeCompare(b.path, "en")) }
}

/** Static candidates and import reachability only. No UI is launched or marked verified. */
export function buildVitrinaCoverage(root = REPOSITORY) {
  const tracked = new Set(trackedSources(root))
  const candidates = [...tracked].filter(file => !INTERNAL_GALLERY.test(file))
  /** @type {Map<string, string[]>} */
  const previewsByFile = new Map()
  for (const [gallery, anchor] of Object.entries(PREVIEW_ANCHORS)) {
    const file = `app/studio/vitrina/_components/${gallery}.tsx`
    if (!tracked.has(file)) continue
    const body = readTracked(root, file)
    if (body === null) continue
    for (const component of javascript(file, body, tracked).previewComponents) {
      const anchors = previewsByFile.get(component) ?? []
      anchors.push(anchor)
      previewsByFile.set(component, anchors)
    }
  }
  const graph = new Map()
  const routeEntries = new Map()
  const files = []
  for (const file of candidates) {
    const isNative = file.startsWith(NATIVE) || file.endsWith("/desktop_visual_frame.html")
    const isStylesheet = file.endsWith(".css")
    if (isNative && !/\.(?:rs|html|css|js|nsi|nsh|conf\.json)$/u.test(file)) continue
    if (!isNative && !isStylesheet && !CODE.test(file)) continue
    const body = readTracked(root, file)
    if (body === null) continue
    if (isNative) {
      const evidence = nativeSurface(file, body).collect()
      if (evidence.length) files.push({ path: file, kind: "native", ownership: "shell", evidence,
        sharedModules: [], interactions: [], exportedComponents: [] })
      continue
    }
    if (isStylesheet) {
      const { evidence, imports } = stylesheet(file, body, tracked)
      graph.set(file, imports)
      files.push({ path: file, kind: "style", ownership: file.startsWith("components/ui/") || file.startsWith("lib/ui/") ? "library" : "feature",
        evidence: evidence.collect(), sharedModules: [], interactions: [], exportedComponents: [] })
      continue
    }
    const info = javascript(file, body, tracked)
    graph.set(file, info.imports)
    const route = routeOf(file)
    if (route) {
      routeEntries.set(file, route)
      info.evidence.add("route", route.kind, 1, "route")
    }
    if (route || info.renders || info.shared || info.styleModel) {
      files.push({
        path: file, kind: route ? "route-entry" : info.styleModel ? "style" : info.shared ? "shared-ui" : "product-ui",
        ownership: info.shared || info.styleModel ? "library" : "feature",
        evidence: info.evidence.collect(), sharedModules: [...info.sharedModules].sort(),
        interactions: [...info.interactions].sort(), exportedComponents: info.renderExports.sort(),
      })
    }
  }
  const { byFile, routes } = assignRoutes(routeEntries, graph)
  const categoryCounts = Object.fromEntries(CATEGORY_NAMES.map(category => [category, 0]))
  let routeLinkedFiles = 0
  const linkedFiles = files.map(file => {
    const routes = [...byFile.get(file.path) ?? []].sort()
    if (routes.length) routeLinkedFiles += 1
    const categories = [...new Set(file.evidence.map(entry => entry.category))].sort()
    for (const category of categories) categoryCounts[category] += 1
    return { ...file, routes, categories, previews: previewsByFile.get(file.path) ?? [] }
  })
  return {
    schemaVersion: 1,
    scope: "static-source-inventory",
    routes,
    totals: { files: files.length, routes: routes.length, routeLinkedFiles, categories: categoryCounts },
    files: linkedFiles,
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(JSON.stringify(buildVitrinaCoverage(), null, 2) + "\n")
}

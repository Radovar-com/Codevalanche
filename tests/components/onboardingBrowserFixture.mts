import fs from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import ts from "typescript"
import postcss from "postcss"
import tailwind from "@tailwindcss/postcss"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../../lib/localization/bundles/enSettings.ts"
import { parseCodevalancheJsonText } from "../../lib/jsonText.ts"

const nodeRequire = createRequire(import.meta.url)
const root = process.cwd()

/** Small in-memory bundle of shipping components, no dev server or user profile. */
export async function onboardingBrowserBundle(entry: string, replacements: Record<string, string> = {}) {
  const messages = { ...CODEVALANCHE_STUDIO_MESSAGES_EN, ...CODEVALANCHE_SETTINGS_MESSAGES_EN }
  // Backslashes doubled: this is a template literal, and a single one was
  // eaten, so the regex matched nothing and "{provider}" reached the page.
  const localization = `
    const t = (key, values = {}) => (${JSON.stringify(messages)}[key] || key).replace(/\\{(\\w+)\\}/g, (_, name) => String(values[name] ?? ""));
    exports.translateCodevalancheStudio = t;
    exports.translateCodevalancheSettings = t;
    exports.useCodevalancheStudioLocalization = () => ({ t });
    exports.readCodevalancheStudioFormattingLocale = () => "en-US";
  `
  const stubs: Record<string, string> = {
    "@/lib/localization/codevalancheStudioLocalization.ts": localization,
    "@/lib/localization/codevalancheStudioLocalization": localization,
    "@/lib/localization/codevalancheSettingsLocalization": localization,
    ...replacements,
  }
  const modules: Record<string, string> = {}
  const runtimeFiles: Record<string, string> = {
    react: "react/cjs/react.development.js",
    "react/jsx-runtime": "react/cjs/react-jsx-runtime.development.js",
    "react-dom": "react-dom/cjs/react-dom.development.js",
    "react-dom/client": "react-dom/cjs/react-dom-client.development.js",
    scheduler: "scheduler/cjs/scheduler.development.js",
  }
  async function add(id: string, source?: string): Promise<string> {
    if (Object.hasOwn(modules, id)) return id
    modules[id] = ""
    let file = id
    if (source === undefined) {
      const alias = path.isAbsolute(id) ? "@/" + path.relative(root, id).split(path.sep).join("/") : id
      source = stubs[id] ?? (alias.startsWith("@/lib/localization/")
        ? stubs[alias] ?? stubs[alias.replace(/\.tsx?$/, "")]
        : undefined)
    }
    if (source === undefined) {
      if (runtimeFiles[id]) file = path.join(root, "node_modules", runtimeFiles[id])
      else if (!path.isAbsolute(file)) file = nodeRequire.resolve(id)
      source = await fs.readFile(file, "utf8")
      if (file.endsWith(".json")) {
        modules[id] = `module.exports = ${JSON.stringify(parseCodevalancheJsonText(source))};`
        return id
      }
    }
    let code = ts.transpileModule(source, { compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022, esModuleInterop: true,
    }, fileName: file.endsWith(".tsx") ? file : "module.tsx" }).outputText
    for (const match of [...code.matchAll(/require\(["']([^"']+)["']\)/g)]) {
      const specifier = match[1]!
      let dependency = specifier
      if (!Object.hasOwn(stubs, specifier) && (specifier.startsWith("@/") || specifier.startsWith("."))) {
        const base = specifier.startsWith("@/") ? path.join(root, specifier.slice(2)) : path.resolve(path.dirname(file), specifier)
        // 28 Nov 2026: a folder is never the module itself (reading it failed with EISDIR); its index file is.
        dependency = [`${base}.ts`, `${base}.tsx`, `${base}.js`, path.join(base, "index.ts"), path.join(base, "index.tsx"), base].find((f) => existsSync(f)) ?? base
      } else if (!Object.hasOwn(stubs, specifier) && !runtimeFiles[specifier] && path.isAbsolute(file) && file.includes(`${path.sep}node_modules${path.sep}`)) {
        // A package's own nested copy (npm overrides pin some Radix parts per
        // package, e.g. react-dialog's react-presence) resolves from that
        // package; a hoisted one keeps its bare id, so React stays one copy.
        let hoisted: string | null = null
        try { hoisted = nodeRequire.resolve(specifier) } catch { hoisted = null }
        const local = createRequire(file).resolve(specifier)
        if (local !== hoisted) dependency = local
      }
      await add(dependency)
      code = code.replaceAll(match[0], `require(${JSON.stringify(dependency)})`)
    }
    modules[id] = code
    return id
  }
  await add("entry", entry)
  return `(() => {
    const process = { env: { NODE_ENV: 'development' } };
    const factories = {${Object.entries(modules).map(([id, code]) => `${JSON.stringify(id)}: (module, exports, require) => {\n${code}\n}`).join(",\n")}};
    const cache = {};
    const require = (id) => {
      if (cache[id]) return cache[id].exports;
      if (!factories[id]) throw new Error('Missing browser fixture module: ' + id);
      const module = cache[id] = { exports: {} };
      factories[id](module, module.exports, require);
      return module.exports;
    };
    require('entry');
  })();`
}

let css: Promise<string> | undefined
export function onboardingBrowserCss() {
  return css ??= (async () => {
    const file = path.join(root, "app/globals.css")
    const result = await postcss([tailwind({ optimize: false })]).process(await fs.readFile(file, "utf8"), { from: file })
    return result.css
  })()
}

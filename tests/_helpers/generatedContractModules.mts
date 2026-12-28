import { existsSync } from "node:fs"
import path from "node:path"
import { build } from "esbuild"

const ROOT = path.join(import.meta.dirname, "..", "..")

/**
 * The hand-listed registries name each module a screen loads. The generated
 * contracts, and the record check every reader shares, come with them as they
 * are, each with its own helpers and zod inside, so a contract that is split or
 * renamed never breaks a screen's test.
 * Only what the registry's own code asks for is added; its entries win.
 */
export async function addGeneratedContractModules(modules: Record<string, string>): Promise<void> {
  const asked = new Set(Object.values(modules).flatMap(code =>
    [...code.matchAll(/require\("([^"]*(?:generated\/contracts\/[^"]+|lib\/isRecord\.ts))"\)/gu)].map(match => match[1]!)))
  await Promise.all([...asked].filter(id => !Object.hasOwn(modules, id)).map(async id => {
    const file = path.join(ROOT, "lib", id.replace(/^.*(?=generated\/contracts\/|isRecord\.ts$)/u, ""))
    const entry = [file, `${file}.ts`].find(candidate => existsSync(candidate))
    if (!entry) return
    const { outputFiles } = await build({ entryPoints: [entry], bundle: true, format: "cjs", platform: "browser", target: "es2022", charset: "utf8", write: false, logLevel: "silent" })
    modules[id] = outputFiles[0]!.text
  }))
}

/**
 * 1.1.37 ("no agent may have a limit on sending files and images"): the
 * API-key text routes (`codevalanche-ai-connections/src/text_models`) still
 * refuse a multipart prompt for Anthropic, Grok, Moonshot, Meta, DeepSeek, Z.ai
 * and OpenAI-compatible clouds. That is only acceptable while nothing sends
 * them one. Chats, Missions, automations, side chat and local chat run on the
 * agent routes (`native_plans`), which deliver every file. The text routes are
 * called only for a reply recap and for generated git text, both with a
 * plain string prompt.
 *
 * If this test fails, a new caller reaches the text routes: make the routes it
 * uses take files and pictures (image parts where the provider API has them,
 * else the path and the note) before you widen this list.
 */
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import test from "node:test"

const ROOT = path.resolve(import.meta.dirname, "../..")

function files(dir: string, extensions: readonly string[], out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "target" || name.startsWith(".")) continue
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) files(full, extensions, out)
    else if (extensions.some((extension) => name.endsWith(extension))) out.push(full)
  }
  return out
}
const relative = (file: string) => path.relative(ROOT, file).split(path.sep).join("/")

test("only the recap and git text call the API-key text routes, each with a plain prompt", () => {
  const rust = files(path.join(ROOT, "desktop"), [".rs"])
    .filter((file) => !/[\\/]tests?[\\/]|_tests?\.rs$/u.test(file))
  const callers = rust
    .filter((file) => /TextModels::new\(/u.test(readFileSync(file, "utf8")))
    .map(relative)
    .filter((file) => !file.includes("/src/text_models/"))
    .sort()
  assert.deepEqual(callers, [
    "desktop/native/rust/codevalanche-ai-connections/src/models/recap.rs",
    "desktop/src-tauri/src/native_composition/web_generation.rs",
  ])
  const recap = readFileSync(path.join(ROOT, callers[0]), "utf8")
  assert.match(recap, /fn api_call\(ctx: &Context, model_id: &str, prompt: &str/u)
  const git = readFileSync(path.join(ROOT, callers[1]), "utf8")
  assert.match(git, /"prompt": prompt, "systemInstruction": system/u)
  assert.match(git, /fn generate\([^)]*prompt: &str/u)
})

test("nothing builds multipart attachment parts for a text model", () => {
  // The only builder of image/file parts for the text routes has no caller.
  const sources = [...files(path.join(ROOT, "lib"), [".ts", ".tsx"]), ...files(path.join(ROOT, "app"), [".ts", ".tsx"])]
  const callers = sources
    .filter((file) => /resolveCodevalancheWorkspaceChatAttachmentsForRun\b/u.test(readFileSync(file, "utf8")))
    .map(relative)
    .sort()
  assert.deepEqual(callers, [
    "lib/codevalanche/workspace/workspaceChatAttachments.ts",
    "lib/codevalanche/workspace/workspaceChatAttachmentsCore.ts",
  ])
})

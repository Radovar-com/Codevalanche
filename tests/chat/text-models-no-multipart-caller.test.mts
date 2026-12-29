/**
 * 1.1.37 ("no agent may have a limit on sending files and images"): the
 * API-key text routes (`codevalanche-ai-connections/src/text_models`) still
 * refuse a multipart prompt for Anthropic, Grok, Moonshot, Meta, DeepSeek, Z.ai
 * and OpenAI-compatible clouds. That is only acceptable while nothing sends
 * them one. Chats, Missions, automations, side chat and local chat run on the
 * agent routes (`native_plans`), which deliver every file. The text routes are
 * called only for generated git text and for the words of a video's post, both
 * with a plain string prompt. A reply recap is taken from the reply's own words
 * and asks no model.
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

test("only git text and a video's post call the API-key text routes, with a plain prompt", () => {
  const rust = files(path.join(ROOT, "desktop"), [".rs"])
    .filter((file) => !/[\\/]tests?[\\/]|_tests?\.rs$/u.test(file))
  const callers = rust
    .filter((file) => /TextModels::new\(/u.test(readFileSync(file, "utf8")))
    .map(relative)
    .filter((file) => !file.includes("/src/text_models/"))
    .sort()
  assert.deepEqual(callers, [
    "desktop/src-tauri/src/commands/mix_post.rs",
    "desktop/src-tauri/src/native_composition/web_generation.rs",
  ])
  const post = readFileSync(path.join(ROOT, callers[0]), "utf8")
  assert.match(post, /text::generate\(kind, prompt,/u)
  assert.doesNotMatch(post, /image_url|inlineData|"parts"/u)
  const git = readFileSync(path.join(ROOT, callers[1]), "utf8")
  assert.match(git, /"prompt": prompt, "systemInstruction": system/u)
  assert.match(git, /fn generate\([^)]*prompt: &str/u)
  assert.match(post, /prompt: &str/u)
  assert.match(post, /selection\.options\(prompt\)/u)
})

test("nothing builds multipart attachment parts for a text model", () => {
  // The only builder of image/file parts for the text routes left with the old engine; it must not come back.
  const sources = [...files(path.join(ROOT, "lib"), [".ts", ".tsx"]), ...files(path.join(ROOT, "app"), [".ts", ".tsx"])]
  const callers = sources
    .filter((file) => /resolveCodevalancheWorkspaceChatAttachmentsForRun\b/u.test(readFileSync(file, "utf8")))
    .map(relative)
    .sort()
  assert.deepEqual(callers, [])
})

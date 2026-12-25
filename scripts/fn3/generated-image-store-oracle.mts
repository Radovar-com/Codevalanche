// #200: runs the incumbent's Codex generated-image store
// (`storeCodevalancheGeneratedImageSync`, which `keepCodexGeneratedImageOnce`
// calls for every `imageGeneration` item of a Codex run) over a scratch root
// and records each answer and the files it leaves, for
// src/runtime/generated_images.rs to replay.
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { resolveCodevalancheGeneratedImageStoreRoot, storeCodevalancheGeneratedImageSync } from "../../lib/codevalanche/workspace/workspaceProducedAttachments.ts"
import { keepCodexGeneratedImageOnce } from "../../lib/desktop/codexCliRunOutputCoalescer.ts"
assert.equal(process.version, "v24.24.0")

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fn3-images-oracle-")))
const store = path.join(root, "generated-images")
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png body")])
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jpeg")])
const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([1, 2, 3, 4]), Buffer.from("WEBPVP8 ")])
const b64 = (b: Buffer) => b.toString("base64")
const listing = () => {
  const out: string[] = []
  const walk = (dir: string) => { if (!fs.existsSync(dir)) return; for (const name of fs.readdirSync(dir).sort()) { const p = path.join(dir, name); if (fs.lstatSync(p).isDirectory()) walk(p); else out.push(`${path.relative(root, p)}:${fs.statSync(p).size}`) } }
  walk(root)
  return out
}
const cases: Array<{ name: string; base64: string; root?: string | null }> = [
  { name: "png", base64: b64(png) },
  { name: "png-again", base64: b64(png) },
  { name: "jpeg-data-url", base64: `  data:image/jpeg;base64,${b64(jpeg)}\n` },
  { name: "webp", base64: b64(webp) },
  { name: "unpadded", base64: b64(jpeg).replace(/=+$/u, "") },
  { name: "lone-char-tail", base64: `${b64(jpeg).slice(0, 8)}A=` },
  { name: "trailing-bits", base64: "/9j/4B==" },
  { name: "padding-mid-length", base64: "/9j/4A=" },
  { name: "gif-unsupported", base64: b64(Buffer.from("GIF89a....")) },
  { name: "bad-alphabet", base64: "iVBO-w0K" },
  { name: "inner-space", base64: `${b64(png).slice(0, 4)} ${b64(png).slice(4)}` },
  { name: "len-mod-1", base64: "AAAAA" },
  { name: "empty", base64: "" },
  { name: "only-padding", base64: "==" },
  { name: "data-gif-prefix-kept", base64: `data:image/gif;base64,${b64(png)}` },
  { name: "too-large", base64: "A".repeat(Math.ceil((16 * 1024 * 1024) / 3) * 4 + 4) },
  { name: "decoded-too-large", base64: "A".repeat(Math.ceil((16 * 1024 * 1024) / 3) * 4) },
  { name: "no-root", base64: b64(png), root: null },
  { name: "relative-root", base64: b64(png), root: "rel/images" },
  { name: "root-is-a-file", base64: b64(png), root: path.join(root, "afile") },
]
fs.writeFileSync(path.join(root, "afile"), "x")
const out = cases.map((item) => {
  const result = storeCodevalancheGeneratedImageSync({ base64: item.base64, root: item.root === undefined ? store : item.root })
  return { name: item.name, base64: item.base64.length > 4096 ? { repeat: item.base64[0], length: item.base64.length } : item.base64, root: item.root === undefined ? "<store>" : item.root === null ? null : item.root.replace(root, "<root>"), result, files: listing() }
})
// What the item becomes (`keepCodexGeneratedImageOnce`) for each kind of answer.
const item = (result: unknown) => ({ threadId: "t", item: { id: "ig_1", type: "imageGeneration", status: "completed", result, savedPath: "/x.png" } })
const keep = [
  { name: "kept", params: item(b64(png)), answer: storeCodevalancheGeneratedImageSync({ base64: b64(png), root: store }) },
  { name: "refused", params: item("bad"), answer: { ok: false, reason: "unreadable" } },
  { name: "not-configured", params: item(b64(png)), answer: { ok: false, reason: "not_configured" } },
  { name: "write-failed", params: item(b64(png)), answer: { ok: false, reason: "write_failed" } },
  { name: "empty-result", params: item(""), answer: { ok: false, reason: "unreadable" } },
].map((c) => ({ ...c, kept: keepCodexGeneratedImageOnce(c.params, () => c.answer as never) }))
const roots = [{ CODEVALANCHE_DESKTOP_USER_DATA_DIR: " /data/profile " }, { CODEVALANCHE_DESKTOP_USER_DATA_DIR: "rel" }, {}].map((env) => ({ env, root: resolveCodevalancheGeneratedImageStoreRoot(env) }))
fs.writeFileSync("tests/fixtures/fn3-agent-runtime/generated-image-store-node.json", JSON.stringify({ cases: out, keep, roots }, null, 1) + "\n")
console.log(JSON.stringify(out.map((c) => [c.name, c.result])))
fs.rmSync(root, { recursive: true, force: true })

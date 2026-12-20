// Writes a header-only GGUF (v3, 0 tensors, qwen2 architecture) so the registry import is instant. The model is never loaded:
// the stand-in llama-server ignores --model. L10B hunt apparatus only.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
const str = (s) => { const d = Buffer.from(s, "utf8"); return Buffer.concat([u64(d.length), d]) }
const kvStr = (k, v) => Buffer.concat([str(k), u32(8), str(v)])
const kvU32 = (k, v) => Buffer.concat([str(k), u32(4), u32(v)])
export function tinyGguf(file, arch = "qwen2") {
  const kvs = [kvStr("general.architecture", arch), kvStr("general.name", "l10b-tiny"), kvU32("qwen2.context_length", 32768), kvU32("qwen2.block_count", 24), kvU32("qwen2.embedding_length", 896), kvU32("qwen2.attention.head_count", 14), kvU32("qwen2.attention.head_count_kv", 2)]
  const header = Buffer.concat([Buffer.from("GGUF"), u32(3), u64(0), u64(kvs.length)])
  const body = Buffer.concat([header, ...kvs])
  const pad = Buffer.alloc((32 - (body.length % 32)) % 32)
  fs.writeFileSync(file, Buffer.concat([body, pad, Buffer.alloc(64)]))
}
// The planner sizes a launch from the tensor directory, so a header-only file is refused before any engine starts
// (round 2, A1). This one carries a real directory: one block, four 8-element F32 tensors, the given trained window.
// Same bytes as `tiny_tensor_gguf` in engine-control's tests/live_control_plane.rs.
export function tinyTensorGguf(file, contextLength = 32768) {
  const kvs = [kvStr("general.architecture", "qwen2"), ...[["block_count", 1], ["context_length", contextLength], ["embedding_length", 8],
    ["attention.head_count", 1], ["attention.head_count_kv", 1], ["attention.key_length", 8], ["attention.value_length", 8]]
    .map(([key, value]) => kvU32(`qwen2.${key}`, value))]
  const tensors = ["token_embd.weight", "output.weight", "output_norm.weight", "blk.0.attn_k.weight"]
    .map((name, index) => Buffer.concat([str(name), u32(1), u64(8), u32(0), u64(index * 32)]))
  const body = Buffer.concat([Buffer.from("GGUF"), u32(3), u64(tensors.length), u64(kvs.length), ...kvs, ...tensors])
  const padded = Math.ceil(body.length / 32) * 32 + 128
  fs.writeFileSync(file, Buffer.concat([body, Buffer.alloc(padded - body.length)]))
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2]) tinyGguf(process.argv[2])

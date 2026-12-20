// F6 (WO-LOCAL-RUNTIME-BUS): signs runtime-pack descriptors and the model
// index with the Codevalanche pack-signing key (ed25519 via node:crypto — no new
// supply chain; a Rust crypto crate needs the owner's explicit review and
// rides the R-series).
//
// The PRIVATE key never enters the repository. Pass its path via
// CODEVALANCHE_PACK_SIGNING_PRIVATE_KEY; the public key is committed and PINNED.
// Usage:
//   node scripts/generate-codevalanche-runtime-pack-signature.mjs --keygen <dir>
//   node scripts/generate-codevalanche-runtime-pack-signature.mjs --sign <file>
import crypto from "node:crypto"
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import path from "node:path"

const args = process.argv.slice(2)
const repoRoot = process.cwd()
const PUBLIC_KEY_PATH = path.join(repoRoot, "desktop", "runtime-packs", "codevalanche-pack-signing-public.pem")

if (args[0] === "--keygen") {
  const outDir = args[1]
  if (!outDir) { console.error("--keygen <dir>"); process.exit(1) }
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" })
  const publicPem = publicKey.export({ type: "spki", format: "pem" })
  const privatePath = path.join(outDir, "codevalanche-pack-signing-private.pem")
  writeFileSync(privatePath, privatePem)
  writeFileSync(PUBLIC_KEY_PATH, publicPem)
  console.log("private key (KEEP OUT OF GIT):", privatePath)
  console.log("public key (committed, pinned):", PUBLIC_KEY_PATH)
  process.exit(0)
}

if (args[0] === "--sign") {
  const target = args[1]
  if (!target || !existsSync(target)) { console.error("--sign <existing file>"); process.exit(1) }
  const privatePath = (process.env.CODEVALANCHE_PACK_SIGNING_PRIVATE_KEY ?? "").trim()
  if (!privatePath || !existsSync(privatePath)) {
    console.error("CODEVALANCHE_PACK_SIGNING_PRIVATE_KEY must point at the private key file")
    process.exit(1)
  }
  const privateKey = crypto.createPrivateKey(readFileSync(privatePath, "utf8"))
  // Signed over the exact bytes with normalized LF endings, so a CRLF checkout
  // does not unsign the file.
  const bytes = Buffer.from(readFileSync(target, "utf8").replace(/\r\n/g, "\n"), "utf8")
  const signature = crypto.sign(null, bytes, privateKey)
  const signaturePath = `${target}.sig`
  writeFileSync(signaturePath, signature.toString("base64") + "\n")
  console.log("signed:", signaturePath)
  process.exit(0)
}

console.error("usage: --keygen <dir> | --sign <file>")
process.exit(1)

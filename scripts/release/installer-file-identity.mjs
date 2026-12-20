import { createHash } from "node:crypto"
import { createReadStream, lstatSync, realpathSync } from "node:fs"
import path from "node:path"

export function plainFile(file) {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.size <= 0 || stat.nlink !== 1 || path.relative(file, realpathSync(file)) !== "") {
    throw new Error("candidate_invalid_file: " + file)
  }
  return stat
}

export async function installerHashes(installer) {
  const before = plainFile(installer)
  const sha256 = createHash("sha256")
  const sha512 = createHash("sha512")
  for await (const chunk of createReadStream(installer)) {
    sha256.update(chunk)
    sha512.update(chunk)
  }
  const after = plainFile(installer)
  if (!["ino", "dev", "size", "mtimeMs", "ctimeMs"].every(key => before[key] === after[key])) {
    throw new Error("candidate_installer_changed_during_hash")
  }
  return { sha256: sha256.digest("hex"), sha512: sha512.digest("base64"), sizeBytes: after.size }
}

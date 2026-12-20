// The one ELF-magic reader the Linux packaging shares: the .deb assembly and its
// unpacked-payload check (codevalanche-desktop-deb.mjs,
// build-codevalanche-desktop-tauri-linux.mjs) and the licence notices' Rust host
// directory check (release/third-party-notices/).

import { closeSync, openSync, readSync } from "node:fs"

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46])

/** True when the file starts with the ELF magic; false when it does not or cannot be read. */
export function isCodevalancheElfFile(file) {
  let handle
  try {
    handle = openSync(file, "r")
    const magic = Buffer.alloc(ELF_MAGIC.length)
    return readSync(handle, magic, 0, magic.length, 0) === magic.length && magic.equals(ELF_MAGIC)
  } catch {
    return false
  } finally {
    if (handle !== undefined) closeSync(handle)
  }
}

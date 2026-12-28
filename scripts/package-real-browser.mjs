// Build an unsigned, uploadable MV3 zip from runtime files only.
import { readdirSync, readFileSync, mkdirSync, writeFileSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { createHash } from "node:crypto"
import { crc32 } from "node:zlib"

// Uncompressed, in name order and with a fixed date (1 January 1980): the same
// source always gives the same bytes, so a package can be compared by its hash.
function storedZip(entries) {
  const local = [], central = []
  let offset = 0
  for (const [name, data] of [...entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const path = Buffer.from(name)
    const common = Buffer.alloc(26)
    common.writeUInt16LE(20, 0) // version needed; flags and method stay 0 (stored)
    common.writeUInt16LE(0x21, 8)
    common.writeUInt32LE(crc32(data), 10)
    common.writeUInt32LE(data.length, 14)
    common.writeUInt32LE(data.length, 18)
    common.writeUInt16LE(path.length, 22)
    const tail = Buffer.alloc(14)
    tail.writeUInt32LE(offset, 10)
    local.push(Buffer.from("PK\x03\x04"), common, path, data)
    central.push(Buffer.from("PK\x01\x02\x14\0"), common, tail, path)
    offset += 30 + path.length + data.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.write("PK\x05\x06")
  end.writeUInt16LE(entries.size, 8)
  end.writeUInt16LE(entries.size, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, directory, end])
}

const root = resolve(import.meta.dirname, "../browser-extension")
const manifest = JSON.parse(readFileSync(resolve(root,"manifest.json"),"utf8"))
const id = [...createHash("sha256").update(Buffer.from(manifest.key,"base64")).digest("hex").slice(0,32)]
  .map(n=>String.fromCharCode(97+parseInt(n,16))).join("")
if (id !== "ddeibnjiopllmlakfchocghemffinakg" || manifest.manifest_version !== 3) throw Error("Unexpected native origin")
const files = readdirSync(root,{recursive:true,withFileTypes:true}).filter(entry=>entry.isFile())
const assets = readFileSync(resolve(root,"../desktop/src-tauri/src/real_browser/assets.rs"),"utf8")
const allowed = new Set([...assets.matchAll(/^\s*"([^"]+)",$/gm)].map(match=>match[1]))
const entries = new Map()
for(const file of files) {
  const name = resolve(file.parentPath,file.name).slice(root.length+1).replaceAll("\\","/")
  if(!/^(?:[\w-]+\.(?:html|css|js|json|png)|_locales\/[\w-]+\/messages\.json)$/.test(name)) continue
  if (!allowed.delete(name)) throw Error("Unexpected file outside native asset list: "+name)
  entries.set(name,readFileSync(resolve(root,name)))
}
if (allowed.size) throw Error("Missing browser assets: "+[...allowed].join(", "))
for(const name of ["manifest.json",manifest.background.service_worker,manifest.action.default_popup,"_locales/en/messages.json"]) {
  if(!entries.has(name)) throw Error("Missing "+name)
}
const out = resolve(process.argv[2] || ".creator/browser-extension/codevalanche-browser.zip")
mkdirSync(dirname(out),{recursive:true})
writeFileSync(out,storedZip(entries))
console.log(id,entries.size,"files",out)

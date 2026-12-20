import assert from "node:assert/strict"
import test from "node:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"

test("PDF decoders, CMaps and standard fonts are staged byte-for-byte for local previews",()=>{
  const root = path.resolve(import.meta.dirname,"../..")
  const script = path.join(root,"scripts/stage-chat-pdf-assets.mjs")
  assert.ok(existsSync(script),"local PDF assets need a deterministic build/dev staging step")
  execFileSync(process.execPath,[script],{cwd:root})
  for(const asset of ["wasm/openjpeg.wasm","wasm/openjpeg_nowasm_fallback.js","cmaps/78-EUC-H.bcmap","standard_fonts/FoxitSerif.pfb"]){
    assert.deepEqual(readFileSync(path.join(root,"public/vendor/pdfjs",asset)),readFileSync(path.join(root,"node_modules/pdfjs-dist",asset)))
  }
})

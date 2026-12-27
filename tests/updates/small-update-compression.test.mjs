import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const committedTemplate = readFileSync("desktop/src-tauri/installer-template.nsi", "utf8").replace(/\r\n/gu, "\n")

test("files are compressed one by one only when the build asks for small updates", () => {
  const compressors = [...committedTemplate.matchAll(/^\s*(SetCompressor .*)$/gmu)].map((m) => m[1])
  assert.deepEqual(compressors, ['SetCompressor "{{compression}}"', 'SetCompressor /SOLID "{{compression}}"'])
  assert.match(
    committedTemplate,
    /!if "\$%CODEVALANCHE_INSTALLER_SEPARATE_FILES%" == "1"\n\s*SetCompressor "[^\n]*\n\s*!else\n\s*SetCompressor \/SOLID /u,
  )
})

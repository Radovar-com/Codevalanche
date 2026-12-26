import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { prepareStudioChatAttachment } from "../../app/studio/_components/containers/studioChatAttachmentModel.ts"

/** The JPEG names the engine keeps, read from its own table. */
const rust = await readFile(new URL("../../desktop/native/rust/codevalanche-conversations/src/attachments/mod.rs", import.meta.url), "utf8")
const accepted = [.../"image\/jpeg" => &\[([^\]]*)\]/u.exec(rust)![1]!.matchAll(/"(\w+)"/gu)].map(match => match[1]!)

// The two browser objects the preparation needs, over real bytes.
Object.assign(globalThis, {
  FileReader: class {
    result: string | null = null
    onload: (() => void) | null = null
    async readAsDataURL(file: Blob) {
      this.result = `data:${file.type};base64,${Buffer.from(await file.arrayBuffer()).toString("base64")}`
      this.onload?.()
    }
  },
  Image: class {
    naturalWidth = 800
    naturalHeight = 600
    onload: (() => void) | null = null
    set src(_: string) { queueMicrotask(() => this.onload?.()) }
  },
})
const jpeg = (name: string) => new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(600).fill(0)])], name, { type: "image/jpeg" })
const sentName = async (name: string) => {
  const sent = await prepareStudioChatAttachment(jpeg(name))
  assert.equal(sent.mimeType, "image/jpeg")
  return sent.fileName
}

test("a picture saved as .jfif is sent under a name the engine keeps", async () => {
  assert.ok(accepted.includes("jpg"))
  for (const name of ["poza.jfif", "POZA.JFIF", "poza.v2.pjpeg", "poza.pjp"]) {
    const sent = await sentName(name)
    assert.ok(accepted.includes(sent.split(".").at(-1)!), `${name} was sent as ${sent}`)
  }
  assert.equal(await sentName("poza.v2.jfif"), "poza.v2.jpg")
})

test("control: a .jpg and a .jpeg keep their names, and a nameless picture gets one", async () => {
  assert.equal(await sentName("poza.jpg"), "poza.jpg")
  assert.equal(await sentName("Poza.JPEG"), "Poza.JPEG")
  assert.equal(await sentName(""), "screenshot.jpg")
})

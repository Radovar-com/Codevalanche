import { writeToDescriptorSync } from "../../desktop/bridge/durable-file-io.mjs"

/**
 * Like `fs.writeFileSync` on a descriptor, through the write door: every byte, from the current position.
 * Its own module so the run lease (on the Studio page's server path) does not load the event-log
 * file helpers and their synchronous stat/truncate calls with it.
 */
export function writeAllToDescriptorSync(descriptor: number, data: string | Uint8Array) {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data
  let offset = 0
  while (offset < bytes.length) offset += writeToDescriptorSync(descriptor, bytes, offset, bytes.length - offset)
}

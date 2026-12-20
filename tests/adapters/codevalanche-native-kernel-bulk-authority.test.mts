import "../_helpers/declareTestRuntime.mts"

import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import test from "node:test"

import {
  CODEVALANCHE_KERNEL_BULK_PROTOCOL_VERSION,
  CODEVALANCHE_KERNEL_MAX_FRAME_BYTES,
  planCodevalancheKernelBulkTransfer,
  readCodevalancheKernelBulkAck,
} from "../../lib/desktop/codevalancheNativeKernelClient.ts"

test("the TypeScript client plans the Rust bulk-v2 wire format below the 1 MiB frame cap", () => {
  const payload = Buffer.alloc(2 * 1024 * 1024 + 17, 0xab)
  const frames = planCodevalancheKernelBulkTransfer("request-41", "kernel-request", payload)

  assert.equal(CODEVALANCHE_KERNEL_BULK_PROTOCOL_VERSION, 2)
  assert.equal(frames[0]?.type, "bulk_begin")
  assert.equal(frames.at(-1)?.type, "bulk_end")
  assert.ok(frames.length > 4, "the payload was not chunked")
  for (const frame of frames) {
    const bytes = Buffer.byteLength(`${JSON.stringify(frame)}\n`, "utf8")
    assert.ok(bytes <= CODEVALANCHE_KERNEL_MAX_FRAME_BYTES, `${frame.type} used ${bytes} bytes`)
  }
})

test("bulk acknowledgements are fail-closed and preserve refusal codes", () => {
  assert.deepEqual(readCodevalancheKernelBulkAck({
    type: "bulk_accepted",
    transfer: "request-7",
    chunkBytes: 393_216,
  }), {
    type: "bulk_accepted",
    transfer: "request-7",
    chunkBytes: 393_216,
  })
  assert.deepEqual(readCodevalancheKernelBulkAck({
    type: "bulk_refused",
    transfer: "request-7",
    code: "digest_mismatch",
    detail: "wrong bytes",
  }), {
    type: "bulk_refused",
    transfer: "request-7",
    code: "digest_mismatch",
    detail: "wrong bytes",
  })
  assert.equal(readCodevalancheKernelBulkAck({
    type: "bulk_progress",
    transfer: "request-7",
    seq: -1,
    receivedBytes: 1,
  }), null)
  assert.equal(readCodevalancheKernelBulkAck({
    type: "bulk_refused",
    transfer: "request-7\nforged",
    code: "digest_mismatch",
    detail: "wrong bytes",
  }), null)
})

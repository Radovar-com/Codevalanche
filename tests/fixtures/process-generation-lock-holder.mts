import fs from "node:fs"

import { withProcessGenerationLock } from "../../lib/runtime/processGenerationLock.ts"

const [lockPath, readyPath] = process.argv.slice(2)
if (!lockPath || !readyPath) throw new Error("process_generation_lock_holder_arguments_missing")

withProcessGenerationLock({ lockPath, busyCode: "process_generation_lock_busy" }, () => {
  fs.writeFileSync(readyPath, `${JSON.stringify({ pid: process.pid })}\n`, "utf8")
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_147_483_647)
})

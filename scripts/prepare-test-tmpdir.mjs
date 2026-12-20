import { mkdirSync, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"

mkdirSync(path.join(process.cwd(), "scratchpad"), { recursive: true })

if (process.platform !== "win32") {
  try {
    process.env.TMPDIR = realpathSync(os.tmpdir())
  } catch {
    // Keep the original value so the first real filesystem consumer reports the failure.
  }
}


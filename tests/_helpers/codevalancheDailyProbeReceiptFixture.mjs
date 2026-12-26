// Green daily probe receipts for publisher fixtures: the public publish refuses a release without one
// per platform (scripts/release/daily-probe-gate.mjs).
import { writeFileSync } from "node:fs"
import path from "node:path"

import { dailyProbeReceiptFileName } from "../../scripts/release/daily-probe-gate.mjs"
import { puncteDeProbat } from "../../teste/zilnic/puncte.mjs"

export function writeGreenDailyProbeReceiptFixtures(distDir, commit) {
  for (const platforma of ["win32", "linux"]) {
    writeFileSync(path.join(distDir, dailyProbeReceiptFileName(platforma)), JSON.stringify({
      schema: "codevalanche.proba-zilnica@1", platforma, commit, puncteDin: commit, arboreCurat: true, ok: true,
      puncte: puncteDeProbat(platforma).map(({ id }) => ({ id, ok: true })),
    }))
  }
}

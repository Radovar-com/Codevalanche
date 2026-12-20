// A clean Windows Defender receipt for publisher fixtures: the public publish
// refuses an installer without one (scripts/release/defender-installer-scan.mjs).
// Written next to the fixture installer, for exactly its current bytes, so the
// fixture still exercises the byte binding.
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

import { DEFENDER_SCAN_RECEIPT_FILE_NAME, DEFENDER_SCAN_RECEIPT_SCHEMA } from "../../scripts/release/defender-installer-scan.mjs"

export function writeCleanDefenderScanReceiptFixture(distDir, installerPath, { now = new Date() } = {}) {
  const bytes = readFileSync(installerPath)
  const receipt = {
    schema: DEFENDER_SCAN_RECEIPT_SCHEMA,
    installer: { fileName: path.basename(installerPath), sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
    scannedAt: now.toISOString(),
    result: "clean",
    tool: { path: "C:\\fixture\\MpCmdRun.exe", engineVersion: "fixture", signatureVersion: "fixture", signatureLastUpdated: now.toISOString(), antivirusEnabled: true },
    signatureUpdate: "updated",
    exitCode: 0,
    outputTail: ["found no threats."],
  }
  const receiptPath = path.join(distDir, DEFENDER_SCAN_RECEIPT_FILE_NAME)
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
  return receiptPath
}

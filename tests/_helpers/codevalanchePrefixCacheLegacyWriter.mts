import fs from "node:fs/promises"

type Input = {
  markerPath: string
  passedCheckPath: string
  attemptPath: string
  enterPath: string
  writePermitPath: string
  rawTargetPath: string
}

const input = JSON.parse(process.argv[2] ?? "null") as Input | null
if (!input) throw new Error("legacy writer input missing")

try {
  await fs.access(input.markerPath)
  throw new Error("legacy marker already present")
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
}
await fs.writeFile(
  input.passedCheckPath,
  `${JSON.stringify({ pid: process.pid, markerAbsent: true })}\n`,
  "utf8",
)

while (true) {
  try {
    await fs.access(input.attemptPath)
    break
  } catch {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}
await fs.writeFile(input.enterPath, `${JSON.stringify({ pid: process.pid, attempted: true })}\n`)

// A supported-old writer has already passed its last marker check. It does not
// re-check the marker or an admission fence here; the migration producer must
// contain/exit this exact process before seal rather than trusting a new count.
while (true) {
  try {
    await fs.access(input.writePermitPath)
    break
  } catch {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}
while (true) {
  try {
    await fs.writeFile(input.rawTargetPath, "legacy raw mutation\n", { flag: "wx" })
    break
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

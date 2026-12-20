import fs from "node:fs/promises"

export async function waitForFile(filePath: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await fs.access(filePath)
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  throw new Error(`timed out waiting for ${filePath}`)
}

export async function readJsonFile<T>(filePath: string): Promise<T> {
  return JSON.parse(await fs.readFile(filePath, "utf8")) as T
}

export function processExists(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function waitForProcessExit(pid: number, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processExists(pid)) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`process ${pid} did not exit`)
}

export function terminateProcess(pid: number) {
  if (!processExists(pid)) return
  process.kill(pid, "SIGKILL")
}

export async function continueNativeBoundary(root: string, phase: "after-stage" | "after-commit") {
  await fs.writeFile(`${root}/native-continue-${phase}`, "continue\n", "utf8")
}

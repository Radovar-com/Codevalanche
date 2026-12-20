import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { appendFileSync, closeSync, openSync, readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const [mode, ...args] = process.argv.slice(2)
const selfPath = fileURLToPath(import.meta.url)

function emit(stream, value) {
  stream.write(`${JSON.stringify(value)}\n`)
}

function heartbeat(markerPath, label) {
  if (markerPath) {
    appendFileSync(markerPath, `${label}:${process.pid}\n`, "utf8")
  }
  emit(process.stdout, { event: "heartbeat", label, pid: process.pid, ppid: process.ppid })
  setInterval(() => {
    if (markerPath) {
      appendFileSync(markerPath, `${label}:${process.pid}\n`, "utf8")
    }
  }, 50)
}

async function waitForFile(filePath, predicate, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let text = ""
    try {
      text = readFileSync(filePath, "utf8")
    } catch {
    }
    if (predicate(text)) return text
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(message)
}

switch (mode) {
  case "echo": {
    emit(process.stdout, {
      argv: args,
      cwd: process.cwd(),
      env: process.env.CODEVALANCHE_SUPERVISOR_TEST_ENV ?? null,
      pid: process.pid,
      ppid: process.ppid,
    })
    break
  }
  case "streams": {
    const count = Number.parseInt(args[0] ?? "1", 10)
    const payload = "x".repeat(4096)
    for (let index = 0; index < count; index += 1) {
      process.stdout.write(`OUT:${index}:${payload}\n`)
      process.stderr.write(`ERR:${index}:${payload}\n`)
    }
    break
  }
  case "exit": {
    process.exitCode = Number.parseInt(args[0] ?? "0", 10)
    break
  }
  case "marker": {
    const [markerPath, text = "created"] = args
    writeFileSync(markerPath, `${text}:${process.pid}`, "utf8")
    emit(process.stdout, { event: "marker", pid: process.pid })
    break
  }
  case "heartbeat": {
    heartbeat(args[0], args[1] ?? "root")
    await new Promise(() => {})
    break
  }
  case "tree": {
    const [markerPath, delayText = "0"] = args
    const delayMs = Number.parseInt(delayText, 10)
    heartbeat(markerPath, "root")
    setTimeout(() => {
      const child = spawn(process.execPath, [selfPath, "child", markerPath], {
        stdio: ["ignore", "inherit", "inherit"],
        windowsHide: true,
      })
      emit(process.stdout, { event: "child_spawned", pid: child.pid })
    }, delayMs)
    await new Promise(() => {})
    break
  }
  case "child": {
    const [markerPath] = args
    heartbeat(markerPath, "child")
    const grandchild = spawn(process.execPath, [selfPath, "heartbeat", markerPath, "grandchild"], {
      stdio: ["ignore", "inherit", "inherit"],
      windowsHide: true,
    })
    emit(process.stdout, { event: "grandchild_spawned", pid: grandchild.pid })
    await new Promise(() => {})
    break
  }
  case "supervisor-parent-before-authorization":
  case "supervisor-parent": {
    const [helper, cwd, target, targetStdoutPath, targetStderrPath, ...targetArgs] = args
    const nonce = randomBytes(32)
    const hash = createHash("sha256").update(nonce).digest("hex")
    const targetStdout = openSync(targetStdoutPath, "a")
    const targetStderr = openSync(targetStderrPath, "a")
    let helperChild
    try {
      helperChild = spawn(helper, [
        "--protocol", "1",
        "--parent-pid", String(process.pid),
        "--capability-sha256", hash,
        "--cwd", cwd,
        "--", target,
        ...targetArgs,
      ], {
        cwd,
        detached: true,
        stdio: ["pipe", targetStdout, targetStderr],
        windowsHide: true,
      })
    } finally {
      closeSync(targetStdout)
      closeSync(targetStderr)
    }
    emit(process.stdout, { event: "nested_helper", pid: helperChild.pid })
    helperChild.stdin.write(`CODEVALANCHE-SUPERVISOR/1 ${nonce.toString("base64")}\n`)

    const preparedBuffer = await waitForFile(
      targetStderrPath,
      (text) => text.startsWith("CODEVALANCHE-SUPERVISOR-PREPARED/1 ") && text.includes("\n"),
      "nested helper prepared frame did not arrive",
    )
    const newlineOffset = preparedBuffer.indexOf("\n")
    const preparedFrame = preparedBuffer.slice(0, newlineOffset + 1)
    if (preparedFrame.endsWith("\r\n") || Buffer.byteLength(preparedFrame, "utf8") > 8192) process.exit(88)
    const prepared = JSON.parse(preparedFrame.slice("CODEVALANCHE-SUPERVISOR-PREPARED/1 ".length, -1))
    if (prepared.state !== "prepared" || prepared.nonceHash !== hash || !Number.isSafeInteger(prepared.targetPid)) process.exit(89)
    if (mode === "supervisor-parent-before-authorization") {
      emit(process.stdout, { event: "parent_prepared", pid: helperChild.pid, targetPid: prepared.targetPid })
      process.stdin.resume()
      await new Promise((resolve) => process.stdin.once("end", resolve))
      helperChild.stdin.end()
      helperChild.unref()
      break
    }
    const preparedHash = createHash("sha256").update(Buffer.from(preparedFrame, "utf8")).digest("hex")
    helperChild.stdin.write(`CODEVALANCHE-SUPERVISOR-RESUME/1 ${hash} ${preparedHash}\n`)

    const probeBuffer = await waitForFile(
      targetStdoutPath,
      (text) => (text.match(/\"event\":\"job_probe\"/g) ?? []).length >= 3,
      "nested helper target tree did not become ready",
    )
    const targetPids = probeBuffer
      .split(/\r?\n/)
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.event === "job_probe")
      .map((entry) => entry.pid)
    emit(process.stdout, { event: "parent_ready", pid: helperChild.pid, targetPids })

    process.stdin.resume()
    await new Promise((resolve) => process.stdin.once("end", resolve))
    helperChild.stdin.end()
    helperChild.unref()
    break
  }
  default:
    process.stderr.write(`unknown fixture mode: ${String(mode)}\n`)
    process.exitCode = 64
}

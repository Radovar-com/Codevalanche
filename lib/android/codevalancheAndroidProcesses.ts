import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import net from "node:net"
import { setTimeout as delay } from "node:timers/promises"
import { terminateCodevalancheDesktopCodexCliAppServerTree } from "../desktop/codevalancheDesktopCodexCliProcessTree.ts"
import { spawnCodevalancheBackgroundProcess } from "../desktop/platform/codevalancheBackgroundProcess.ts"
import { AndroidDeviceError } from "./codevalancheAndroidContracts.ts"

type AndroidProcess = { pid: number; exited: Promise<number>; kill(): Promise<void> }
type AndroidPorts = { consolePort: number; grpcPort: number; adbPort: number }
export function androidChildEnvironment(
  source: Readonly<Record<string, string | undefined>> = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV: source.NODE_ENV as typeof process.env.NODE_ENV }
  for (const name of [
    "PATH",
    "SystemRoot",
    "SYSTEMROOT",
    "SystemDrive",
    "windir",
    "PATHEXT",
    "USERPROFILE",
    "HOME",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "APPDATA",
    "TEMP",
    "TMP",
    "JAVA_HOME",
    "LANG",
    "LC_ALL",
  ])
    if (source[name] !== undefined) env[name] = source[name]
  return env
}
type ProcessIdentity = { pid: number; started: number }
type ProcessRow = ProcessIdentity & { parent: number }
const ownedProcesses = new Map<
  number,
  { earliest: number; identity: number | null; live(): boolean; descendants: Map<number, number> }
>()
export function collectAndroidOwnedProcesses(rows: ProcessRow[], roots: ProcessIdentity[]): number[] {
  const found = new Map<number, number>()
  for (const root of roots)
    if (rows.some((row) => row.pid === root.pid && row.started === root.started)) found.set(root.pid, root.started)
  for (let round = 0; round < 10; round++) {
    const before = found.size
    for (const row of rows)
      if (found.has(row.parent) && row.started >= found.get(row.parent)!) found.set(row.pid, row.started)
    if (before === found.size) break
  }
  return [...found.keys()]
}
function spawnAndroidProcess(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  stdin = "",
): AndroidProcess {
  const earliest = Date.now()
  const child = spawnCodevalancheBackgroundProcess(executable, args, {
    env,
    detached: process.platform !== "win32",
    stdio: ["pipe", "ignore", "ignore"],
  })
  const record = {
    earliest,
    identity: null as number | null,
    live: () => child.exitCode === null && child.signalCode === null,
    descendants: new Map<number, number>(),
  }
  if (child.pid) ownedProcesses.set(child.pid, record)
  const exited = new Promise<number>((resolve) => {
    child.once("error", () => resolve(-1))
    child.once("close", (code) => resolve(code ?? -1))
  })
  child.stdin?.on("error", () => undefined)
  child.stdin?.end(stdin)
  return {
    pid: child.pid ?? 0,
    exited,
    kill: async () => {
      try {
        if (process.platform === "win32" && record.descendants.size) {
          const identities = [...record.descendants].map(([pid, started]) => `@(${pid},${started})`).join(",")
          // Open the process handle before reading StartTime. The handle pins
          // identity across the comparison and Kill even if a PID is reused.
          const script = `
$ErrorActionPreference = 'SilentlyContinue'
foreach ($row in @(${identities})) {
    $p = [Diagnostics.Process]::GetProcessById([int]$row[0])
    if ($p) {
        try {
            [void]$p.Handle
            $born = ([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
            if ($born -eq [long]$row[1]) {
                $p.Kill()
                [void]$p.WaitForExit(2000)
            }
        } finally {
            $p.Dispose()
        }
    }
}`
          await runAndroidCommand(
            "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
            ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
            env,
          ).catch(() => undefined)
        }
        if (child.pid && record.live())
          await terminateCodevalancheDesktopCodexCliAppServerTree({
            env: {},
            pid: child.pid,
            platform: process.platform,
          })
      } finally {
        if (child.pid) ownedProcesses.delete(child.pid)
      }
    },
  }
}
export async function runAndroidCommand(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  stdin = "",
  timeout = 30_000,
): Promise<string> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawnCodevalancheBackgroundProcess(executable, args, { env, stdio: ["pipe", "pipe", "pipe"] })
    let output = "",
      settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      ok ? resolve(output.trim()) : reject(new AndroidDeviceError("unavailable"))
    }
    const abort = () => {
        child.kill()
        finish(false)
      },
      timer = setTimeout(abort, timeout)
    const append = (chunk: Buffer) => {
      output += chunk.toString("utf8")
      if (output.length > 128 * 1024) abort()
    }
    child.stdout.on("data", append)
    child.stderr.on("data", append)
    child.once("error", () => finish(false))
    child.once("close", (code) => finish(code === 0))
    child.stdin.on("error", () => undefined)
    child.stdin.end(stdin)
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
  })
}
async function allocateAndroidPorts(): Promise<AndroidPorts> {
  const held: net.Server[] = []
  const take = async (port: number) => {
    const server = net.createServer()
    held.push(server)
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(port, "127.0.0.1", resolve)
    })
    const address = server.address()
    if (!address || typeof address === "string") throw new AndroidDeviceError("ports")
    return address.port
  }
  try {
    let consolePort = 0
    for (let port = 5554; port <= 5682; port += 2) {
      try {
        await take(port)
        await take(port + 1)
        consolePort = port
        break
      } catch {
        /* Try another unowned emulator pair. */
      }
    }
    if (!consolePort) throw new AndroidDeviceError("ports")
    return { consolePort, grpcPort: await take(0), adbPort: await take(0) }
  } finally {
    await Promise.all(held.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
  }
}
async function descendants(roots: number[]): Promise<number[]> {
  const output =
    process.platform === "win32"
      ? await runAndroidCommand(
          "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `
$ProgressPreference = 'SilentlyContinue'
Get-CimInstance Win32_Process |
    Where-Object { $_.CreationDate } |
    ForEach-Object {
        [pscustomobject]@{
            pid = $_.ProcessId
            parent = $_.ParentProcessId
            started = ([DateTimeOffset]$_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds()
        }
    } | ConvertTo-Json -Compress`,
          ],
          androidChildEnvironment(),
        )
      : await runAndroidCommand("/bin/ps", ["-axo", "pid=,ppid=,lstart="], {
          ...androidChildEnvironment(),
          LC_ALL: "C",
        })
  const rows: ProcessRow[] =
    process.platform === "win32"
      ? JSON.parse(output)
      : output.split("\n").map((line) => {
          const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
          return match
            ? { pid: Number(match[1]), parent: Number(match[2]), started: Date.parse(match[3]) }
            : { pid: 0, parent: 0, started: 0 }
        })
  const bound: ProcessIdentity[] = []
  for (const pid of roots) {
    const record = ownedProcesses.get(pid),
      row = rows.find((row) => row.pid === pid)
    if (!record?.live() || !row || row.started < record.earliest - (process.platform === "win32" ? 0 : 1000)) continue
    record.identity ??= row.started
    if (record.identity !== row.started) continue
    bound.push({ pid, started: row.started })
    for (const owned of collectAndroidOwnedProcesses(rows, [{ pid, started: row.started }])) {
      const identity = rows.find((row) => row.pid === owned)!
      if (owned !== pid) record.descendants.set(owned, identity.started)
    }
  }
  return collectAndroidOwnedProcesses(rows, bound)
}
async function discoverAndroidToken(
  pid: number,
  grpcPort: number,
  avd: string,
  signal?: AbortSignal,
): Promise<{ token: string; pid: number }> {
  const directory =
    process.platform === "win32"
      ? path.join(process.env.LOCALAPPDATA ?? os.tmpdir(), "Temp", "avd", "running")
      : process.platform === "darwin"
        ? path.join(os.homedir(), "Library", "Caches", "TemporaryItems", "avd", "running")
        : path.join(os.tmpdir(), "avd", "running")
  for (let attempt = 0; attempt < 120; attempt++) {
    signal?.throwIfAborted()
    for (const child of await descendants([pid])) {
      // Read only discovery records belonging to the process tree we spawned.
      const file = path.join(directory, `pid_${child}_info.ini`),
        stat = await fs.stat(file).catch(() => null)
      if (!stat || stat.size > 16_384) continue
      const content = await fs.readFile(file, "utf8"),
        fields = Object.fromEntries(
          content
            .split(/\r?\n/)
            .filter((line) => line.includes("="))
            .map((line) => {
              const index = line.indexOf("=")
              return [line.slice(0, index).trim(), line.slice(index + 1).trim()]
            }),
        )
      if (
        Number(fields["grpc.port"]) === grpcPort &&
        (fields["avd.name"] === avd || fields["avd.id"] === avd) &&
        fields["grpc.token"]
      )
        return { pid: child, token: fields["grpc.token"] }
    }
    await delay(500, undefined, { signal })
  }
  throw new AndroidDeviceError("token")
}
async function verifyAndroidListeners(pids: number[], ports: AndroidPorts): Promise<boolean> {
  const owned = await descendants(pids)
  if (process.platform === "win32") {
    const script = `
$ProgressPreference = 'SilentlyContinue'
Get-NetTCPConnection -State Listen |
    Where-Object {
        $_.OwningProcess -in @(${owned.join(",")}) -or
        $_.LocalPort -in @(${ports.consolePort},${ports.consolePort + 1},${ports.grpcPort},${ports.adbPort})
    } |
    Select-Object LocalAddress,LocalPort,OwningProcess |
    ConvertTo-Json -Compress`
    const output = await runAndroidCommand(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      androidChildEnvironment(),
    )
    const parsed = JSON.parse(output || "[]"),
      rows = (Array.isArray(parsed) ? parsed : [parsed]) as {
        LocalAddress: string
        LocalPort: number
        OwningProcess: number
      }[]
    return (
      rows.every((row) => row.LocalAddress === "127.0.0.1" && owned.includes(row.OwningProcess)) &&
      [ports.consolePort, ports.consolePort + 1, ports.grpcPort, ports.adbPort].every((port) =>
        rows.some((row) => row.LocalPort === port),
      )
    )
  }
  const output = await runAndroidCommand(
    "/usr/sbin/lsof",
    ["-nP", "-a", "-p", owned.join(","), "-iTCP", "-sTCP:LISTEN", "-Fn"],
    androidChildEnvironment(),
  )
  const sockets = output
    .split("\n")
    .filter((line) => line.startsWith("n"))
    .map((line) => line.slice(1))
  return (
    sockets.every((socket) => socket.startsWith("127.0.0.1:")) &&
    [ports.consolePort, ports.consolePort + 1, ports.grpcPort, ports.adbPort].every((port) =>
      sockets.includes(`127.0.0.1:${port}`),
    )
  )
}

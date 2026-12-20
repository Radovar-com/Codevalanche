// Shared apparatus for the local engine repair tests: drives the REAL codevalanche-engine-control + codevalanche-engine-host
// binaries (built from this worktree) over their real loopback surface, in a private user-data directory.
//
// Build once (heavy: goes through the shared semaphore):
//   $env:CARGO_TARGET_DIR=<private target on D:>
//   cargo build --offline --locked -p codevalanche-engine-control -p codevalanche-engine-host -p fake-engine   (in desktop/native/rust/engine-host)
// Every test import prepares release binaries from this exact worktree. Legacy binary overrides are deliberately ignored.
import { spawn, type ChildProcess } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { prepareRustSatellite } from "../../helpers/rustSatelliteHarness.mts"

const here = path.dirname(fileURLToPath(import.meta.url))

const controlBinaries = await prepareRustSatellite("engine-control")
const hostBinaries = await prepareRustSatellite("engine-host")
export const CONTROL_EXE = controlBinaries["codevalanche-engine-control"]!
export const HOST_EXE = hostBinaries["codevalanche-engine-host"]!
export const FAKE_ENGINE_EXE = hostBinaries["fake-engine"]!
export const BIN_DIR = path.dirname(CONTROL_EXE)
export const BACKING_SCRIPT = path.join(here, "instrumentedBackingEngine.mjs")

export function binariesPresent(): string | null {
  for (const exe of [CONTROL_EXE, HOST_EXE]) {
    if (!fs.existsSync(exe)) throw new Error(`missing ${exe} - build the owned engine binaries before running this lane`)
  }
  return null
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo
      s.close(() => resolve(port))
    })
    s.on("error", reject)
  })
}

export function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex")
}

export type CatalogEntry = {
  id: string; tag: string; label: string; repo: string; file: string; quant: string
  sizeBytes: number; sha256: string; downloadUrl: string; architectureRunnable: boolean; modelId: string
}

export function catalogEntry(over: Partial<CatalogEntry> & { tag: string }): CatalogEntry {
  const slug = over.tag.replace(/[^a-z0-9]+/gi, "-")
  return {
    id: `codevalanche-hunt-${slug}`, label: `Hunt ${over.tag}`, repo: "example/hunt", file: `${slug}.gguf`, quant: "Q4_K_M",
    sizeBytes: 4096, sha256: "a".repeat(64), downloadUrl: "http://127.0.0.1:1/unreachable", architectureRunnable: true,
    modelId: `creator-local:${over.tag}`, ...over,
  }
}

export function makeRunRoot(label: string): string {
  const base = process.env.L10A_RUN_ROOT ?? path.join(process.env.TEMP ?? os.tmpdir(), "l10a-runs")
  const root = path.join(base, `${label}-${process.pid}-${Date.now()}`)
  fs.mkdirSync(root, { recursive: true })
  return root
}

export type HttpResult = { status: number; text: string; json: any; headers: http.IncomingHttpHeaders }

export type Control = {
  root: string
  port: number
  base: string
  token: string
  child: ChildProcess
  stderr: string[]
  request(method: string, p: string, body?: unknown, opts?: { timeoutMs?: number }): Promise<HttpResult>
  open(method: string, p: string, body: unknown): Promise<{ req: http.ClientRequest; res: http.IncomingMessage; status: number }>
  stop(): Promise<void>
}

export async function startControl(input: {
  label: string
  catalog?: CatalogEntry[]
  backingExe?: string
  backingArgs?: string
  extraEnv?: Record<string, string>
}): Promise<Control> {
  const root = makeRunRoot(input.label)
  const port = await freePort()
  const hostPort = await freePort()
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "C:\\Windows", TEMP: root, TMP: root,
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: root,
    CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(root, "usage.json"),
    CODEVALANCHE_WORKSPACE_ROOT: path.join(root, "workspaces"),
    CODEVALANCHE_MANAGED_ENGINE_PORT: String(port),
    CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT: String(hostPort),
    CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE: HOST_EXE,
    CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH: path.join(root, "facade.jsonl"),
  }
  if (input.catalog) {
    const catalogPath = path.join(root, "catalog.json")
    fs.writeFileSync(catalogPath, JSON.stringify({ format: "codevalanche-engine-control-catalog/v1", entries: input.catalog }))
    env.CODEVALANCHE_ENGINE_CONTROL_CATALOG_PATH = catalogPath
  }
  if (input.backingExe) {
    env.CODEVALANCHE_ENGINE_CONTROL_BACKING_EXE = input.backingExe
    env.CODEVALANCHE_ENGINE_CONTROL_BACKING_NAME = "fake-engine"
    env.CODEVALANCHE_ENGINE_CONTROL_BACKING_VERSION = "0.0.0"
    if (input.backingArgs) env.CODEVALANCHE_ENGINE_CONTROL_BACKING_ARGS = input.backingArgs
  }
  Object.assign(env, input.extraEnv ?? {})
  const child = spawn(CONTROL_EXE, [], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
  const stderr: string[] = []
  child.stderr!.on("data", (d: Buffer) => stderr.push(d.toString()))
  const startup: any = await new Promise((resolve, reject) => {
    let buf = ""
    const timer = setTimeout(() => reject(new Error("engine-control printed no startup line; stderr=" + stderr.join("").slice(0, 400))), 20_000)
    child.stdout!.on("data", (d: Buffer) => {
      buf += d.toString()
      const i = buf.indexOf("\n")
      if (i >= 0) {
        clearTimeout(timer)
        try { resolve(JSON.parse(buf.slice(0, i))) } catch (e) { reject(e) }
      }
    })
    child.on("exit", (code) => reject(new Error(`engine-control exited ${code}; stderr=${stderr.join("").slice(0, 400)}`)))
  })
  child.stdout!.resume()
  const token: string = JSON.parse(fs.readFileSync(path.join(root, "codevalanche-engine", "engine.lock"), "utf8")).token
  const headers = (extra: Record<string, string | number> = {}) => ({ "x-codevalanche-engine-token": token, ...extra })
  const control: Control = {
    root, port, base: startup.baseUrl as string, token, child, stderr,
    request(method, p, body, opts = {}) {
      return new Promise((resolve, reject) => {
        const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
        const req = http.request(
          { host: "127.0.0.1", port, path: p, method, agent: false, headers: headers(data ? { "content-type": "application/json", "content-length": data.length } : {}) },
          (res) => {
            const chunks: Buffer[] = []
            res.on("data", (c: Buffer) => chunks.push(c))
            res.on("end", () => {
              const text = Buffer.concat(chunks).toString("utf8")
              let json: any
              try { json = JSON.parse(text) } catch { /* not json */ }
              resolve({ status: res.statusCode ?? 0, text, json, headers: res.headers })
            })
          },
        )
        req.setTimeout(opts.timeoutMs ?? 30_000, () => req.destroy(new Error(`client timeout ${method} ${p}`)))
        req.on("error", reject)
        if (data) req.write(data)
        req.end()
      })
    },
    open(method, p, body) {
      return new Promise((resolve, reject) => {
        const data = Buffer.from(JSON.stringify(body))
        const req = http.request(
          { host: "127.0.0.1", port, path: p, method, agent: false, headers: headers({ "content-type": "application/json", "content-length": data.length }) },
          (res) => resolve({ req, res, status: res.statusCode ?? 0 }),
        )
        req.on("error", reject)
        req.write(data)
        req.end()
      })
    },
    async stop() {
      try { await control.request("POST", "/shutdown", {}, { timeoutMs: 8_000 }) } catch { /* already gone */ }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve()
        const t = setTimeout(() => { try { child.kill() } catch { /* gone */ } resolve() }, 6_000)
        child.once("exit", () => { clearTimeout(t); resolve() })
      })
    },
  }
  return control
}

const shQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/**
 * A launcher so the control plane's generic backing seam (`<exe> --port {port} --model <tag> ...`) can run a Node
 * script: a .bat shim on Windows; elsewhere an executable `sh` script (the POSIX host execs its backing directly, and a
 * .bat is no executable there).
 */
export function writeNodeBackingLauncher(root: string, name: string, script: string, eventsFile: string): string {
  if (process.platform === "win32") {
    const shim = path.join(root, `${name}.bat`)
    fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" --events-file "${eventsFile}" %*\r\n`)
    return shim
  }
  const shim = path.join(root, `${name}.sh`)
  fs.writeFileSync(shim, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(script)} --events-file ${shQuote(eventsFile)} "$@"\n`)
  fs.chmodSync(shim, 0o755)
  return shim
}

/** The instrumented stand-in engine behind the generic backing seam. */
export function writeBackingShim(root: string, eventsFile: string): string {
  return writeNodeBackingLauncher(root, "instrumented-backing", BACKING_SCRIPT, eventsFile)
}

export type BackingEvent = { event: string; id?: number; t: number; [k: string]: unknown }

export function readEvents(file: string): BackingEvent[] {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as BackingEvent)
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export async function waitFor<T>(probe: () => T | null | undefined | false, timeoutMs: number, stepMs = 50): Promise<T | null> {
  const end = Date.now() + timeoutMs
  for (;;) {
    const v = probe()
    if (v) return v as T
    if (Date.now() > end) return null
    await sleep(stepMs)
  }
}

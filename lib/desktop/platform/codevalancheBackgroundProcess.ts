import * as childProcess from "node:child_process"
import type {
  ChildProcess,
  ChildProcessByStdio,
  ExecFileOptionsWithStringEncoding,
  SpawnOptions,
  SpawnOptionsWithStdioTuple,
  StdioNull,
  StdioPipe,
} from "node:child_process"
import type { Readable, Writable } from "node:stream"

type BackgroundOptions<T extends SpawnOptions> = Omit<T, "shell" | "windowsHide">

// Start a background binary with argv, without a shell or a Windows console.
// Callers still select the executable and retain their own process lifetime.
export function spawnCodevalancheBackgroundProcess(
  executable: string,
  args: readonly string[],
  options: BackgroundOptions<SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioPipe>>,
): ChildProcessByStdio<Writable, Readable, Readable>
export function spawnCodevalancheBackgroundProcess(
  executable: string,
  args: readonly string[],
  options: BackgroundOptions<SpawnOptionsWithStdioTuple<StdioNull, StdioPipe, StdioPipe>>,
): ChildProcessByStdio<null, Readable, Readable>
export function spawnCodevalancheBackgroundProcess(
  executable: string,
  args: readonly string[],
  options: BackgroundOptions<SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioNull>>,
): ChildProcessByStdio<Writable, Readable, null>
export function spawnCodevalancheBackgroundProcess(
  executable: string,
  args: readonly string[],
  options: BackgroundOptions<SpawnOptions>,
): ChildProcess
export function spawnCodevalancheBackgroundProcess(
  executable: string,
  args: readonly string[],
  options: BackgroundOptions<SpawnOptions>,
): ChildProcess {
  return childProcess.spawn(/*turbopackIgnore: true*/ executable, args, { ...options, shell: false, windowsHide: true })
}

export function readCodevalancheBackgroundProcess(
  executable: string,
  args: readonly string[],
  options: BackgroundOptions<ExecFileOptionsWithStringEncoding>,
  closeStdin = true,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = childProcess.execFile(/*turbopackIgnore: true*/ executable, args, {
      ...options, shell: false, windowsHide: true,
    }, (error, stdout, stderr) => error ? reject(Object.assign(error, { stdout, stderr })) : resolve(stdout))
    if (closeStdin) child.stdin?.end()
  })
}

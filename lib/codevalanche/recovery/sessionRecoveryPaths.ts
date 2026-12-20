import path from "node:path"

const SESSION_DIRECTORY = "session"
const CURRENT_FILE = "current.json"
const PREVIOUS_FILE = "previous.json"

export type CodevalancheSessionSnapshotPaths = {
  readonly directory: string
  readonly current: string
  readonly previous: string
  readonly lock: string
}

export function resolveCodevalancheSessionSnapshotPaths(rootDir: string): CodevalancheSessionSnapshotPaths {
  const directory = path.join(path.resolve(rootDir), SESSION_DIRECTORY)
  return {
    directory,
    current: path.join(directory, CURRENT_FILE),
    previous: path.join(directory, PREVIOUS_FILE),
    lock: path.join(directory, ".session.lock"),
  }
}

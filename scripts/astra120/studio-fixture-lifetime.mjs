import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

/**
 * @template T
 * @param {(directory: string) => T | Promise<T>} operation
 * @returns {Promise<T>}
 */
export async function withStudioFixtureDirectory(operation) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "astra120-studio-run-"))
  try {
    return await operation(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

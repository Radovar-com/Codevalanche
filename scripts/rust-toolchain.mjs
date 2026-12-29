// The one place that says which Rust the scripts start. rustup looks for rust-toolchain.toml from
// the working directory up, so a cargo or rustc started from the repository root would use the
// PC's default Rust. RUSTUP_TOOLCHAIN carries the pinned version to it instead.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { getEnvironment } from '../lib/config/environment.ts'

const PIN = 'desktop/native/rust/rust-toolchain.toml'

/** The pinned Rust version of a checkout, by default this one. */
export function rustVersion(repo = path.resolve(import.meta.dirname, '..')) {
  const version = /^channel\s*=\s*"([^"]+)"/mu.exec(readFileSync(path.join(repo, PIN), 'utf8'))?.[1]
  if (!version) throw new Error(`${PIN} names no Rust version (channel = "...").`)
  return version
}

/** A copy of the environment in which cargo and rustc are the pinned ones; an inherited choice is replaced. */
export function rustEnvironment(env = getEnvironment()) {
  return { ...env, RUSTUP_TOOLCHAIN: rustVersion() }
}

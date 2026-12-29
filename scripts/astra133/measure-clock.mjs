import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { rustVersion } from '../rust-toolchain.mjs'
const output = path.resolve(process.argv[2] ?? 'audit/ASTRA-133/clock-resources.json')
const result = spawnSync('cargo', [`+${rustVersion()}`, 'test', '--locked', '--manifest-path', 'desktop/src-tauri/Cargo.toml', '--lib', 'commands::authorities::node_residency::automation_clock_tests::measure', '--', '--ignored', '--nocapture'], {
  stdio: 'inherit', env: { ...process.env, ASTRA133_NODE: process.execPath, ASTRA133_MEASUREMENT_OUTPUT: output },
})
process.exitCode = result.status ?? 1

import { spawnSync } from 'node:child_process'
import path from 'node:path'
const output = path.resolve(process.argv[2] ?? 'audit/ASTRA-133/clock-resources.json')
const result = spawnSync('cargo', ['+1.97.1', 'test', '--locked', '--manifest-path', 'tests/rust/astra133-clock/Cargo.toml', '--test', 'measure', '--', '--ignored', '--nocapture'], {
  stdio: 'inherit', env: { ...process.env, ASTRA133_NODE: process.execPath, ASTRA133_MEASUREMENT_OUTPUT: output },
})
process.exitCode = result.status ?? 1

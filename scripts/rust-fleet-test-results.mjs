/** Cargo result parsing has no process, discovery, or toolchain side effects. */
export function parseCargoTestOutput(output) {
  const blocks = [...output.matchAll(
    /^test result: (\w+)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out/gmu,
  )]
  let passed = 0
  let failed = 0
  let ignored = 0
  let measured = 0
  let filtered = 0
  for (const block of blocks) {
    passed += Number(block[2])
    failed += Number(block[3])
    ignored += Number(block[4])
    measured += Number(block[5])
    filtered += Number(block[6])
  }
  return { blocks: blocks.length, passed, failed, ignored, measured, filtered, executed: passed + failed }
}

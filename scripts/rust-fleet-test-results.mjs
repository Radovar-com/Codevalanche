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

/** What a cargo run that was ended from outside was doing: its slow tests and the last it wrote. */
export function stoppedTestRun({ stdout, stderr, error, signal }, args) {
  const lines = text => (text ?? "").split(/\r?\n/u).filter(line => line.trim())
  const slow = lines(stdout).filter(line => /has been running for over/u.test(line)).slice(-40)
  return [`cargo ${args.slice(0, 1).concat(args.slice(-2)).join(" ")} was stopped before it ended (${error?.code ?? signal ?? "no reason given"})`,
    ...slow, ...lines(stdout).slice(-12), ...lines(stderr).filter(line => /^\s*(Running|Doc-tests) /u.test(line)).slice(-2)].join("\n")
}

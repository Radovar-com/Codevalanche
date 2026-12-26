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

/**
 * Where one cargo run spent its time: how long it built, how long its tests ran and which programs took longest.
 * Cargo names a program on stderr and the program prints its result on stdout, in the same order. A test that starts
 * its own program again for one test leaves a second result, which says the others were filtered out. When the two
 * still do not match up (a program died before its result) the times are given without names.
 */
export function cargoRunTimes({ stdout, stderr }, args) {
  const built = /Finished .* in (.+)/u.exec(stderr ?? "")?.[1] ?? "unknown"
  const names = [...(stderr ?? "").matchAll(/^\s+(?:Running (?:unittests )?(\S+)|Doc-tests (\S+))/gmu)].map(match => match[1] ?? `doc ${match[2]}`)
  const results = [...(stdout ?? "").matchAll(/^test result: .* (\d+) filtered out; finished in ([\d.]+)s/gmu)]
  const times = (args.includes("--") ? results : results.filter(match => match[1] === "0")).map(match => Number(match[2]))
  const total = times.reduce((sum, time) => sum + time, 0)
  const slowest = times.map((time, index) => ({ time, name: names.length === times.length ? names[index] : "?" }))
    .sort((left, right) => right.time - left.time).slice(0, 15)
  const passes = args.slice(1).filter((arg, index) => arg !== "--test" && args[index] !== "--test")
  return [`cargo ${args[0]} ${passes.join(" ")}: built in ${built}, ${times.length} test programs ran for ${Math.round(total)}s`,
    ...slowest.map(({ time, name }) => `  ${time.toFixed(1)}s  ${name}`)].join("\n")
}

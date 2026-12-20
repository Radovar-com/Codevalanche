// libtest prints one plan and one summary per test binary. Never join
// identically named tests across distinct executables or count a filtered run.
export function libtestReport(label: string, lines: string[], failed: boolean) {
  const args = label.trim().split(/\s+/u).slice(2)
  let harness = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (harness) {
      if (!/^(?:--test-threads=\d+|--nocapture|--no-capture)$/u.test(arg)) return null
    } else if (arg === "--") harness = true
    else if (/^(?:--manifest-path|--package|-p|--test|--bin|-j|--jobs)$/u.test(arg)) {
      if (!args[++i] || args[i].startsWith("-")) return null
    } else if (!/^(?:--(?:offline|locked|frozen|lib|tests|workspace|all-features|no-default-features)|-j\d+)$/u.test(arg)) return null
  }
  const tests = new Map<string,boolean>()
  let count = 0
  let failures = 0
  let finished = false
  for (const raw of lines) {
    const line = raw.trim()
    if (line.startsWith("running ")) {
      const plan = /^running ([1-9]\d*) tests?$/u.exec(line)
      if (!plan || count) return null
      count = Number(plan[1])
    } else if (line.startsWith("test result:")) {
      const end = /^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; 0 ignored; 0 measured; 0 filtered out; finished in \d+(?:\.\d+)?s$/u.exec(line)
      if (finished || !count || !end || (end[1] === "FAILED") !== failed || (failures > 0) !== failed
        || tests.size !== count || failures !== Number(end[3]) || count-failures !== Number(end[2])) return null
      finished = true
    } else if (line.startsWith("test ")) {
      const row = /^test ([\p{L}\p{N}_]+(?:::[\p{L}\p{N}_]+)*) \.\.\. (ok|FAILED)$/u.exec(line)
      if (!count || finished || !row || tests.has(row[1])) return null
      tests.set(row[1],row[2] === "ok")
      if (row[2] === "FAILED") failures++
    } else if ((!failed && line.startsWith("error:")) || (finished && line && !line.startsWith("error: test failed"))) {
      return null
    }
  }
  return finished ? tests : null
}

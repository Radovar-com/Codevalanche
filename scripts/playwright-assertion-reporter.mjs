import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"

/** Runtime non-vacuity receipt from Playwright's executed expect steps. */
export default class PlaywrightAssertionReporter {
  constructor() {
    this.counts = new Map()
    this.cases = []
    this.violations = []
  }

  onTestBegin(test) {
    this.counts.set(test.id, 0)
  }

  onStepEnd(test, _result, step) {
    if (step.category === "expect") {
      this.counts.set(test.id, (this.counts.get(test.id) ?? 0) + 1)
    }
  }

  onTestEnd(test, result) {
    const assertionCount = this.counts.get(test.id) ?? 0
    const entry = { id: test.id, title: test.title, retry: result.retry ?? 0, status: result.status, assertionCount }
    this.cases.push(entry)
    if (result.status === "passed" && assertionCount === 0) this.violations.push(entry)
  }

  onEnd() {
    const receipt = process.env.CODEVALANCHE_PLAYWRIGHT_ASSERTION_RECEIPT
    if (receipt) {
      mkdirSync(path.dirname(receipt), { recursive: true })
      writeFileSync(receipt, `${JSON.stringify({ cases: this.cases, violations: this.violations })}\n`)
    }
    if (this.violations.length > 0) {
      process.stderr.write(`BLOCKED: playwright_zero_assertion cases=${this.violations.map((entry) => entry.title).join(",")}\n`)
      return { status: "failed" }
    }
    return undefined
  }
}

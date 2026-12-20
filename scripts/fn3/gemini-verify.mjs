// Focused native Gemini gate, with its own process fixtures.
import { suites, withProcessFixtures } from './process-fixtures.mjs'

withProcessFixtures({ examples: [['FN3_GEMINI_FIXTURE', 'fn3_gemini_probe']] }, test => {
  test(suites(['gemini_conservation', 'gemini_child_exit', 'gemini_process']))
})

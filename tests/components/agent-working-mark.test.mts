import { readFileSync } from "node:fs"
import assert from "node:assert/strict"
import test from "node:test"
import {
  AGENT_WORKING_MOTIONS, agentWorkingTransformSignature,
  buildAgentWorkingMotionCss, buildAgentWorkingMotionCompanionCss,
  AGENT_WORKING_MOTION_CSS_BEGIN, AGENT_WORKING_MOTION_CSS_END,
  AGENT_WORKING_MOTION_COMPANION_CSS_BEGIN, AGENT_WORKING_MOTION_COMPANION_CSS_END,
} from "../../lib/ui/agent-working-motion.ts"

test("studio and companion ship the generated motion rules exactly", () => {
  for (const [file, start, end, expected] of [
    ["globals.css", AGENT_WORKING_MOTION_CSS_BEGIN, AGENT_WORKING_MOTION_CSS_END, buildAgentWorkingMotionCss()],
    ["agent-working-motion-companion.css", AGENT_WORKING_MOTION_COMPANION_CSS_BEGIN,
      AGENT_WORKING_MOTION_COMPANION_CSS_END, buildAgentWorkingMotionCompanionCss()],
  ]) {
    const css = readFileSync(new URL("../../app/" + file, import.meta.url), "utf8").replaceAll("\r\n", "\n")
    assert.equal(css.split(start).length, 2)
    assert.equal(css.split(end).length, 2)
    assert.equal(css.slice(css.indexOf(start), css.indexOf(end) + end.length), expected)
  }
})
test("consecutive keyframes have compatible transforms", () => {
  for (const { id, steps } of Object.values(AGENT_WORKING_MOTIONS)) {
    assert.ok(steps.length > 1)
    for (let i = 1; i < steps.length; i++) {
      assert.ok(steps[i].offset > steps[i - 1].offset, id)
      assert.equal(agentWorkingTransformSignature(steps[i].transform), agentWorkingTransformSignature(steps[i-1].transform), id)
    }
  }
})

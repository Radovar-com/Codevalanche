import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import * as child from "../../lib/agent/codevalancheAgentChildActivityEnvelope.ts"
import * as plan from "../../lib/agent/codevalancheAgentPlanEnvelope.ts"
import * as wire from "../../lib/generated/contracts/wire-constants/wire-constants.ts"

type Row = {
  field: "detail" | "resultPreview" | "title" | "toolName" | "target"
  ascii: number
  astral: number
  ok: boolean
}

function planWithSteps(count: number) {
  return {
    format: "codevalanche.agent_plan.v1", source: "acp_agent", planId: "plan",
    steps: Array.from({ length: count }, (_, i) => ({ id: String(i), state: "pending", title: "step" })),
    currentStepId: null, activity: { kind: "tool" }, updatedAt: "2026-01-01T00:00:00.000Z",
  }
}

test("activity readers use the generated public limits", () => {
  const limits = {
    CHILD_ACTIVITY_DETAIL_MAX: child.CHILD_ACTIVITY_DETAIL_MAX,
    CHILD_ACTIVITY_RESULT_PREVIEW_MAX: child.CHILD_ACTIVITY_RESULT_PREVIEW_MAX,
    AGENT_PLAN_STEP_TITLE_MAX: plan.AGENT_PLAN_STEP_TITLE_MAX,
    AGENT_PLAN_ACTIVITY_TARGET_MAX: plan.AGENT_PLAN_ACTIVITY_TARGET_MAX,
    AGENT_PLAN_ACTIVITY_TOOL_NAME_MAX: plan.AGENT_PLAN_ACTIVITY_TOOL_NAME_MAX,
    AGENT_PLAN_MAX_STEPS: plan.AGENT_PLAN_MAX_STEPS,
  }
  for (const name of Object.keys(limits) as Array<keyof typeof limits>) {
    assert.equal(wire[name], limits[name], name)
  }
})

test("activity readers count UTF-16 units at both sides of each boundary", () => {
  const rows: Row[] = JSON.parse(readFileSync(new URL("./agent-text-limits.json", import.meta.url), "utf8"))
  for (const row of rows) {
    const { field, ascii, astral, ok } = row
    const text = "a".repeat(ascii) + "🚀".repeat(astral)
    const context = JSON.stringify(row)
    if (field === "detail" || field === "resultPreview") {
      for (const format of ["codevalanche.child_activity.v1", "creator.child_activity.v1"]) {
        const result = child.parseCodevalancheAgentChildActivityEnvelope({
          format, source: "claude_cli", childId: "child", label: "step",
          parentChildId: null, role: null, status: "finished", [field]: text,
        })
        assert.equal(result?.status, ok ? "finished" : undefined, context)
        assert.equal(result?.[field], ok ? text : undefined, context)
      }
    } else {
      const input = planWithSteps(1)
      if (field === "title") input.steps[0]!.title = text
      else Object.assign(input.activity, { [field]: text })
      const result = plan.parseCodevalancheAgentPlanEnvelope(input)
      assert.equal(result !== null, ok, context)
      const value = field === "title" ? result?.steps[0]?.title : result?.activity?.[field]
      assert.equal(value, ok ? text : undefined, context)
    }
  }
})

test("plans count steps separately from text length", () => {
  assert.equal(plan.parseCodevalancheAgentPlanEnvelope(planWithSteps(60))?.steps.length, 60)
  assert.equal(plan.parseCodevalancheAgentPlanEnvelope(planWithSteps(61)), null)
})

// CV-021 (security audit, 17 Oct 2026): CI never runs dependency lifecycle
// scripts with plain `npm ci`, and the eval job installs its global CLIs
// before any provider key is in the environment.

import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { parse } from "yaml"

const REPO_ROOT = path.resolve(import.meta.dirname, "../..")
const WORKFLOWS = path.join(REPO_ROOT, ".github/workflows")

type Step = { name?: string; run?: string; env?: Record<string, unknown>; uses?: string }
type Job = { env?: Record<string, unknown>; steps?: Step[] }
type Workflow = { env?: Record<string, unknown>; jobs?: Record<string, Job> }

const workflowFiles = readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/u.test(name))

test("CV-021: every workflow parses and every `npm ci` runs with --ignore-scripts", () => {
  assert.ok(workflowFiles.length > 5)
  for (const name of workflowFiles) {
    const workflow = parse(readFileSync(path.join(WORKFLOWS, name), "utf8")) as Workflow
    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        for (const line of String(step.run ?? "").split(/\r?\n/u)) {
          if (!/\bnpm\s+ci\b/u.test(line)) continue
          assert.match(line, /--ignore-scripts\b/u, `${name} › ${jobId}: plain \`npm ci\` runs lifecycle scripts: ${line.trim()}`)
        }
      }
    }
  }
})

test("CV-021: no workflow exports a secret at workflow or job level next to a global npm install", () => {
  for (const name of workflowFiles) {
    const workflow = parse(readFileSync(path.join(WORKFLOWS, name), "utf8")) as Workflow
    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      const installsGlobally = (job.steps ?? []).some((step) => /\bnpm\s+(install|i)\s+[^\n]*(--global|-g)\b/u.test(String(step.run ?? "")))
      if (!installsGlobally) continue
      for (const scope of [workflow.env ?? {}, job.env ?? {}]) {
        for (const [key, value] of Object.entries(scope)) {
          assert.doesNotMatch(String(value), /secrets\./u, `${name} › ${jobId}: ${key} exposes a secret to the global install`)
        }
      }
      for (const step of job.steps ?? []) {
        if (!/\bnpm\s+(install|i)\s+[^\n]*(--global|-g)\b/u.test(String(step.run ?? ""))) continue
        for (const [key, value] of Object.entries(step.env ?? {})) {
          const text = String(value)
          if (!/secrets\./u.test(text)) continue
          assert.match(text, /^\$\{\{\s*secrets\.[A-Z0-9_]+\s*!=\s*''\s*\}\}$/u, `${name} › ${jobId}: ${key} gives the install step a secret value, not just its presence`)
        }
      }
    }
  }
})

test("CV-021: public CI uses simulated providers and no service credentials", () => {
  const workflow = parse(readFileSync(path.join(WORKFLOWS, "codevalanche-evals.yml"), "utf8")) as Workflow
  assert.deepEqual(Object.keys(workflow.jobs ?? {}), ["evals-fake"])
  for (const name of workflowFiles) {
    const source = readFileSync(path.join(WORKFLOWS, name), "utf8")
    assert.doesNotMatch(source, /secrets\s*[.\[]|--mode\s+live|--publish\b/iu, name)
  }
})

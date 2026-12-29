import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { readCreatedProject, readSampleProject, sampleProjectRequest } from "../../lib/generated/contracts/workspace-routes/project-reads.ts"
import { renderProjectReads } from "../../scripts/contracts/generate-project-reads.mjs"

const read = (file: string) => readFileSync(file, "utf8").replaceAll("\r", "")
const sample = JSON.parse(read("desktop/native/rust/codevalanche-projects/src/onboarding_sample.json"))
const path = "/home/" + sample.directory
const files = sample.files.map((file: { relativePath: string }) => file.relativePath)
const valid = { ok: true, path, created: true, writtenFiles: files }
const source = read("app/studio/_components/onboarding/codevalancheOnboardingActions.ts")
const segment = source.slice(source.indexOf("export async function registerCodevalancheOnboardingWorkspace("),
  source.indexOf("export async function readCodevalancheOnboardingImportEvidence(")).replaceAll("export ", "")
const client = new Function("readCreatedProject", "readSampleProject", "sampleProjectRequest", "studioT", "codevalancheRoutePath",
  "codevalancheWorkspaceNameFromFolder", "readCodevalancheServiceFailureKey", "describeCodevalancheOnboardingCause",
  stripTypeScriptTypes(segment) + "\nreturn { add: registerCodevalancheOnboardingWorkspace, create: createCodevalancheOnboardingSampleProject }")(
  readCreatedProject, readSampleProject, sampleProjectRequest, (key: string) => key, (url: string) => url,
  () => "sample", (code: unknown) => code === "network_folder_unsupported" ? "network" : null, () => "refused")

test("onboarding registers only a confirmed project identity, including earlier replies", async () => {
  for (const body of [{ workspace: { id: "sample" } }, { ok: true, existing: true, workspace: { id: "sample" } }]) {
    const reply = await client.add(path, async () => Response.json(body))
    assert.equal(reply.workspaceId, "sample")
  }
  for (const body of [{ ok: false, workspace: { id: "sample" } }, { workspace: { id: 2 } }, { workspace: { id: "sample", rootDir: false } }, { ok: true, workspace: { id: " " } },
    { ok: true, error: "failed", workspace: { id: "sample" } }, null]) {
    assert.equal((await client.add(path, async () => Response.json(body))).ok, false)
  }
  assert.equal((await client.add(path, async () => Response.json({ error: "network_folder_unsupported" }, { status: 400 }))).message, "network")
})
test("sample receipts distinguish files just written from a folder already in use", async () => {
  for (const body of [valid, { ...valid, path: "E:\\test\\" + sample.directory }, { ok: true, path, created: true },
    { ok: true, path, created: false, writtenFiles: [] }]) {
    const reply = await client.create(async (_url: string, request: RequestInit) => {
      assert.equal(request.method, "POST")
      assert.deepEqual(JSON.parse(String(request.body)), { action: "create_sample_project" })
      return Response.json(body)
    })
    assert.deepEqual(reply, { ok: true, path: body.path, created: body.created })
  }
})
test("sample creation rejects contradictory files, status, path and malformed success", async () => {
  for (const change of [{ created: 1 }, { created: false }, { path: "relative" }, { path: "/unrelated" }, { path: "" },
    { error: "failed" }, { reason: "write_failed" }, { writtenFiles: [] }, { writtenFiles: files.slice(1) }, { writtenFiles: [...files, "extra"] }]) {
    assert.equal((await client.create(async () => Response.json({ ...valid, ...change }))).ok, false)
  }
  assert.equal((await client.create(async () => Response.json(valid, { status: 500 }))).ok, false)
  assert.equal((await client.create(async () => new Response("{"))).ok, false)
})
test("sample writer refusals reach the existing message without filesystem details", async () => {
  for (const [reason, key] of [["parent_not_absolute", "parentUnknown"], ["path_not_a_folder", "pathTaken"], ["write_failed", "writeFailed"]]) {
    const reply = await client.create(async () => Response.json({ ok: false, reason, path, detail: "private" }, { status: 500 }))
    assert.deepEqual(reply, { ok: false, kind: "refused", message: "studio.onboarding.project.sampleFailed." + key })
  }
})
test("sample generator guards the native action, result and packaged directory", () => {
  for (const [from, to] of [['created: true', 'written: true'], ['"action"].as_str()', '"kind"].as_str()'],
    ['"path_not_a_folder"', '"not_a_folder"']]) {
    assert.throws(() => renderProjectReads((file: string) => read(file).replaceAll(from, to)))
  }
  assert.notEqual(renderProjectReads((file: string) => read(file).replace(sample.directory, "changed directory")), renderProjectReads(read))
})

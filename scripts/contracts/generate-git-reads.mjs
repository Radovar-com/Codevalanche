// Derive the Git readers from the structs serialized by the native views.
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { renderRefusal } from "./rust-zod-rows.mjs"
import { readSerdeStructFields } from "./serde-struct-fields.mjs"
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

const project = "desktop/native/rust/codevalanche-projects/src/"
export const gitOutput = "lib/generated/contracts/workspace-routes/git-reads.ts"
const need = (condition, name) => {
  if (!condition) throw Error("Git read contract: " + name)
}
const context = "Git read"
function renderType(type) {
  switch (type) {
    case "String": return "z.string()"
    case "bool": return "z.boolean()"
    case "usize": case "u64": return "z.number().int().nonnegative()"
    case "WorktreeHold": return "GitWorktreeHold"
    case "WorktreePrune": return "GitWorktreePrune"
    case "Warning": return "GitWarning"
    case "SavedCommit": return "GitSavedCommit"
    case "Vec<ChangedPath>": return "z.array(GitChangedPath)"
    case "Vec<HunkSummary>": return "z.array(GitHunkSummary)"
    case "DiffControl": case "DiffWhitespace": case "FilePatchView":
    case "ChangedFiles": case "StagedTotals": return "Git" + type
    case "TreeStatus": return "GitStatus"
    case "Vec<String>": return "z.array(z.string())"
    case "Vec<ActivityBranch>": return "z.array(GitActivityBranch)"
    case "BranchOrigin": case "TransferPhase": case "ActivityResult": return "Git" + type
    case "ActivityRemote": return "GitActivityRemote"
    case "Value": return "z.unknown()"
    case "Vec<FileLineTotals>": return "z.array(GitFileLineTotals)"
    default: {
      const optional = /^Option<(\w+)>$/u.exec(type)
      need(optional, "unsupported type " + type)
      return renderType(optional[1]) + ".nullable()"
    }
  }
}

// The open request of a branch, as GitHub and GitLab are both answered.
const forgeEnums = { ConflictState: 3, CommentKind: 2, ForgeProvider: 1 }
function renderForgeType(type) {
  const wrapped = /^(Omitted|Option|Vec)<(.+)>$/u.exec(type)
  if (wrapped) {
    const inner = renderForgeType(wrapped[2])
    return wrapped[1] === "Vec" ? "z.array(" + inner + ")" : inner + (wrapped[1] === "Option" ? ".nullable()" : ".optional()")
  }
  if (type === "Count") return "z.number().int().nonnegative()"
  if (type === "String") return "z.string()"
  if (type === "bool") return "z.boolean()"
  need(/^Forge(?:Repository|Check|Comment|Request)$/u.test(type) || Object.hasOwn(forgeEnums, type), "unsupported forge type " + type)
  return type.startsWith("Forge") ? type : "Forge" + type
}
function renderForgeActivity(read) {
  const native = file => stripRustComments(read("desktop/native/rust/codevalanche-github/src/" + file).replaceAll("\r", ""))
  // An omitted field and a null one are different answers. Only the first may be missing.
  const source = native("activity/wire.rs").replace(
    /    #\[serde\(skip_serializing_if = "Option::is_none"\)\]\n(    pub \w+: )Option</gu, "$1Omitted<")
  need(source.includes("pub type Count = Value;"), "forge numbers")
  const writers = native("activity.rs") + native("activity/gitlab.rs")
  const lines = []
  for (const [name, size] of Object.entries(forgeEnums)) {
    const members = new RegExp('#\\[serde\\(rename_all = "lowercase"\\)\\]\\npub enum ' + name + " \\{\\n((?:    [A-Z][a-z]+,\\n)+)\\}", "u").exec(source)?.[1].match(/[A-Za-z]+/gu)
    need(members?.length === size && members.every(member => writers.includes(name + "::" + member)), "forge " + name)
    lines.push("export const " + (name.startsWith("Forge") ? name : "Forge" + name) + " = z.enum(" + JSON.stringify(members.map(member => member.toLowerCase())) + ")", "")
  }
  for (const name of ["ForgeRepository", "ForgeCheck", "ForgeComment", "ForgeRequest", "ForgeAnswer"]) {
    need(new RegExp("(?<!struct )\\b" + name + " \\{", "u").test(writers), name + " writer")
    lines.push("export const " + name + " = z.object({")
    for (const [key, schema] of readSerdeStructFields(source, name, { context: "Forge activity", renderType: renderForgeType })) lines.push("  " + key + ": " + schema + ",")
    lines.push("})", "")
  }
  return lines.join("\n")
}

const gitPreferencesOutput = "lib/generated/contracts/workspace-routes/git-preferences.ts"
function preferences(read) {
  const native = file => stripRustComments(read(project + file).replaceAll("\r", ""))
  const owner = native("git/overrides.rs")
  const routes = native("git/routes.rs")
  const settings = native("git_settings.rs")
  const defaults = /fn default_settings\(\) -> Value \{\s*json!\((\{[^\n]+\})\)/u.exec(owner)
  const instructions = /String::from_utf16_lossy\(\s*&v\.as_str\(\)\s*\.unwrap_or\(""\)\s*\.replace\('\\0', ""\)\s*\.encode_utf16\(\)\s*\.take\(([1-9]\d*)\)/u.exec(owner)
  const prefix = /s\.encode_utf16\(\)\.count\(\) > ([1-9]\d*)/u.exec(owner)
  const methods = owner.match(/\["[a-z]+", "[a-z]+", "[a-z]+"\](?=\.contains\(&[a-z]+\))/gu)
  need(defaults && instructions && prefix && methods?.length === 2 && methods[0] === methods[1], "Git preference rules")
  const values = JSON.parse(defaults[1])
  const choices = JSON.parse(methods[0])
  need(Object.keys(values).length === 9 && new Set(choices).size === choices.length &&
    choices.includes(values.pullRequestMergeMethod) && typeof values.branchPrefix === "string" &&
    Object.values(values).every(v => ["boolean", "string"].includes(typeof v)), "Git preference defaults")
  need(routes.includes('Some("settings") => Ok(json!({"ok":true,"settings":read_settings()?}))') &&
    routes.includes('if body["surface"] == "git_settings"') &&
    routes.includes('settings_owner::write_settings(ctx, m, &body["patch"], read_settings)') &&
    settings.includes('Ok(json!({"ok":true,"settings":with_overrides(app, overrides)}))') &&
    settings.includes('json!({"effective":effective,"app":app,"overrides":overrides,"sources":sources})') &&
    settings.includes('sources.insert(k.clone(), json!("workspace"));') &&
    settings.includes('sources.insert(k.clone(), json!("app"));') &&
    /if v\.is_null\(\) \{\s*merged\.remove\(k\);/u.test(settings), "Git settings projections")
  // Match the complete rule, including the space literal, so changing Rust cannot silently
  // preserve a client which trims a different set of characters or admits another ref.
  const normalize = /fn normalize_prefix\(s: &str\) -> String \{[\s\S]*?\n\}/u.exec(owner)?.[0]
  const compact = text => text.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\s+/gu, token => token.trim() ? token : "")
  const normalized = compact(normalize ?? "")
  need(normalized === compact(String.raw`fn normalize_prefix(s: &str) -> String {
    let s = s.trim();
    if s.is_empty() || s.encode_utf16().count() > ${prefix[1]} || s.starts_with(['-', '/'])
      || s.contains("..") || s.contains("//") || s.contains("@{") || s.ends_with(".lock")
      || s.chars().any(|c| c <= ' ' || c == '\u{7f}' || "~^:?*[\\".contains(c))
      || s.split('/').any(|s| s.starts_with('.') || s.ends_with(".lock"))
    { String::new() } else { s.into() }
  }`), "Git prefix normalization")
  const rules = owner.replace(/\s+/gu, "")
  need(rules.includes('"branchPrefix"=>text.chars().count()<=' + prefix[1] + ",_=>text.chars().count()<=" + instructions[1] + ",") &&
    rules.includes("json!(normalize_prefix(s))") && rules.includes("json!(instructions(v))"), "Git normalization")
  need(settings.includes("app.extend(settings_object(normalize_overrides(&raw))?)") &&
    settings.includes("effective.insert(k.clone(), v.clone());"), "Git settings projections")
  return { values, choices, prefix: Number(prefix[1]), instructions: Number(instructions[1]) }
}

export function renderGitPreferences(read) {
  const { values, choices, prefix, instructions } = preferences(read)
  return [
    "// Generated by scripts/contracts/generate-git-reads.mjs. Do not edit.",
    "export const gitSettingsDefaults = " + JSON.stringify(values, null, 2) + " as const",
    "export const gitMergeMethods = " + JSON.stringify(choices) + " as const",
    "export const gitPrefixUtf16 = " + prefix,
    "export const gitInstructionsUtf16 = " + instructions,
    'export const gitSettingsSurface = "git_settings"', "",
  ].join("\n")
}

// Public pull request fields. Derive wire enums from the provider's normalization tables.
function renderPullRequestFeed(read) {
  const owner = (file, host = false) => stripRustComments(read("desktop/native/rust/codevalanche-" +
    (host ? "workspace-" : "") + "github/src/" + file + ".rs").replaceAll("\r", ""))
  const host = owner("lib", true), boundary = owner("boundary", true), model = owner("model")
  const watch = owner("watch"), life = owner("lifecycle", true)
  const owns = (source, ...keys) => { for (const key of keys) need(source.includes(key), key) }
  const values = (start, end) => {
    const part = model.split(start)[1]?.split(end)[0] ?? ""
    const names = [...new Set([...part.matchAll(/\("[A-Z_]+", "([a-z_]+)"\)/gu)].map(match => match[1]))]
    need(names.length, start)
    return names
  }
  const states = values("pub fn summary(", "let draft")
  const merges = values('out["mergeability"]', 'out["reviewDecision"]')
  const decisions = values('out["reviewDecision"]', 'for key in')
  const checks = values("pub fn check_state(", "pub fn bucket(")
  const bucket = model.split("pub fn bucket(")[1]?.split("pub fn summarize(")[0]
  need(bucket, "check bucket")
  const buckets = [...bucket.matchAll(/=> "([a-z]+)",/gu)].map(match => match[1])
  const arms = [...bucket.matchAll(/^\s*((?:"[a-z_]+"(?: \| )?)+|_) => "([a-z]+)",/gmu)]
  need(arms.length === buckets.length && arms.at(-1)?.[1] === "_", "check mapping")
  const checked = Object.fromEntries(checks.map(name => [name, arms.find(([,keys]) =>
    keys === "_" || keys.split(" | ").includes(JSON.stringify(name)))[2]]))
  const rollup = model.split("let rollup = ")[1]?.split("};")[0] ?? ""
  const order = [...rollup.matchAll(/if (\w+) > 0 \{\s*"\1"\s*\}/gu)].map(match => match[1])
  need(order.length === 3 && order.every(key => buckets.includes(key)) && /else \{\s*"none"\s*$/u.test(rollup), "check rollup")
  const expected = order.map(key => "value." + key + ' ? "' + key + '" : ').join("") + '"none"'
  const max = /fn limit\([\s\S]*?if n > ([1-9]\d*) \{/u.exec(boundary)
  const digits = /fn number\([\s\S]*?digits\(s, ([1-9]\d*)\)/u.exec(boundary)
  need(max && Number.isSafeInteger(Number(max[1])) && digits && Number(digits[1]) <= 15, "PR list bounds")
  owns(host, 'detail["reviewComments"] = comments', 'detail["reviewCommentsIncomplete"] = json!(true)')
  owns(model, '"number":number,"title":title,"state":state,"draft":draft,"url":url,"authorLogin":author,"headRefName":head,"baseRefName":base,"createdAtIso":created,"updatedAtIso":updated,"labels":labels',
    'out["baseSha"] = json!(oid(v, "baseRefOid")?)', 'out["headSha"] = json!(oid(v, "headRefOid")?)',
    'out["body"] = json!(string(v, "body", "")?)', 'for key in ["additions", "deletions", "changedFiles"]', 'out["commitCount"] = json!(array(&v["commits"], ".commits")?.len())',
    'out["checks"] = summarize(&checks(&v["statusCheckRollup"])?)', 'json!("none")',
    '"name":name,"state":state,"bucket":bucket(&state)', '"detailsUrl":optional', '"startedAtIso":optional', '"completedAtIso":if context', '"workflowName":if context',
    '"rollup":rollup,"total":rows.len(),"passing":passing,"failing":failing', '"pending":pending,"skipped":count("skipped"),"neutral":count("neutral"),"checks":v')
  owns(watch, '"workspaceId":target["workspaceId"], "number":target["number"], "active":true',
    '"lastTickAt":null,"nextTickAt":null,"lastObservation":null,"lastPlan":null',
    '"pendingFix":null,"conversationId":kept["conversationId"],"merged":null,"lastError":null',
    '"fixKey":plan["fixKey"],"cause":plan["cause"],"prompt":plan["prompt"]', '"acknowledgedAt":null',
    'status["merged"] = json!({"at":self.now(),"method":method})')
  owns(life, 'IGNORED_IN_THE_WAY => 409',
    'same_token(&body["lifecycle"]["statusToken"], &initial["statusToken"])?;', '"receiptVersion":1,"warnings":[],"authority":{"scope":"workspace.edit","approved":true',
    '"tenantId":ctx.projects.tenant_id,"userId":ctx.projects.owner_id,"workspaceId":m["id"],"requestId":',
    '"statusToken":initial["statusToken"],"stagedDigest":digest(&reviewed_patch)',
    '"branch":{"mode":mode,"name":branch,"previous":previous}', '"sha":sha,"previousHead":start_head',
    '"oid":sha,"confirmation":"command"', 'receipt["pullRequest"] = json!({"url":url})',
    '"rollback":{"status":"not_needed","localRestoration":"not_needed","remoteDisposition":"not_published","actions":[],"errors":[]}')
  const oid = /text\.len\(\) == (\d+) \|\| text\.len\(\) == (\d+)\) && text\.bytes\(\)\.all\(\|b\| b\.is_ascii_hexdigit\(\)\)/u.exec(model)
  need(oid && Number(oid[1]) > 0 && Number(oid[1]) < Number(oid[2]) && Number(oid[2]) < 1000, "PR head")
  return `export const gitPrListLimit = ${max[1]}
const feedNumber = z.number().int().positive().max(${"9".repeat(Number(digits[1]))})
const feedCount = z.number().int().nonnegative()
const feedOid = z.string().regex(/^(?:[a-f0-9]{${oid[1]}}|[a-f0-9]{${oid[2]}})$/iu)
const feedUrl = z.string().url().refine(value => /^https?:\\/\\//iu.test(value))
const feedText = z.string().min(1)
const noFailure = { error: z.never().optional(), code: z.never().optional(), errorCode: z.never().optional() }
const feedError = z.object({
  code: reviewWire.Code.shape.code.optional(), error: reviewWire.Problem.shape.error.optional().catch(undefined),
  detail: reviewWire.Refusal.shape.detail.optional().catch(undefined),
  files: reviewWire.Blocked.shape.files.refine(paths => paths.every(path => path.length > 0)).optional().catch(undefined),
})
const feedState = z.enum(${JSON.stringify(states)})
const listed = reviewWire.Page.shape.pullRequests.element.shape
const feedSummary = z.object({
  number: listed.number.pipe(feedNumber), title: listed.title.unwrap(), state: listed.state.unwrap().pipe(feedState),
  draft: listed.draft.unwrap(), url: listed.url.unwrap().pipe(feedUrl), authorLogin: listed.authorLogin.default(null),
  headRefName: listed.headRefName.unwrap().pipe(feedText), baseRefName: listed.baseRefName.unwrap().pipe(feedText),
  createdAtIso: listed.createdAtIso.default(""), updatedAtIso: listed.updatedAtIso.default(""), labels: listed.labels.default([]),
})
const feedBuckets = ${JSON.stringify(checked)}
const feedCheck = z.object({
  name: z.string(), state: z.enum(${JSON.stringify(checks)}), bucket: z.enum(${JSON.stringify(buckets)}),
  detailsUrl: z.string().nullable(), startedAtIso: z.string().nullable(), completedAtIso: z.string().nullable(), workflowName: z.string().nullable(),
}).refine(value => value.bucket === feedBuckets[value.state])
const feedChecks = z.object({
  rollup: z.enum(["passing", "pending", "failing", "none"]), total: feedCount, passing: feedCount, failing: feedCount,
  pending: feedCount, skipped: feedCount, neutral: feedCount.optional(), checks: z.array(feedCheck),
}).refine(value => value.total === value.checks.length && value.rollup === (${expected})
  && (${JSON.stringify(buckets)} as const).every(key => value.checks.filter(row => row.bucket === key).length === (value[key] ?? 0)))
const feedComment = ForgeComment.pick({ path: true, body: true }).extend({ line: ForgeComment.shape.line.unwrap().positive().nullable(), createdAt: ForgeComment.shape.createdAt.optional() })
const feedDetail = feedSummary.extend({
  baseSha: feedOid, headSha: feedOid, body: z.string(), mergeability: z.enum(${JSON.stringify(merges)}),
  reviewDecision: z.enum(${JSON.stringify([...decisions,"none"])}), additions: feedCount, deletions: feedCount,
  changedFiles: feedCount, commitCount: feedCount, checks: feedChecks,
  reviewComments: z.array(z.unknown()).optional(), reviewCommentsIncomplete: z.boolean().optional(),
})
const feedWatch = z.object({
  workspaceId: feedText.optional(), number: feedNumber.optional(), active: z.boolean(), lastTickAt: z.string().nullable(),
  lastPlan: z.object({ action: feedText, reason: z.string().optional(), method: z.string().optional() }).nullable(),
  pendingFix: z.object({ fixKey: feedText, prompt: z.string(), acknowledgedAt: z.string().nullable() }).nullable(),
  conversationId: feedText.nullish(), merged: z.object({ at: z.string(), method: feedText }).nullable(), lastError: z.string().nullable(),
})
export type GitPrWatch = z.infer<typeof feedWatch>
const feedReceipt = z.object({
  receiptVersion: z.literal(1), warnings: z.array(z.string()),
  authority: z.object({ scope: z.literal("workspace.edit"), approved: z.literal(true), workspaceId: feedText,
    tenantId: feedText, userId: feedText, requestId: feedText,
    reviewed: z.object({ statusToken: feedText, stagedDigest: feedText }).nullable() }),
  branch: z.object({ name: feedText }), commit: z.object({ sha: feedOid }).nullish(),
  push: z.object({ oid: feedOid, confirmation: z.string() }).nullish(), pullRequest: z.object({ url: feedUrl }).nullish(),
  repository: z.object({ nameWithOwner: z.string().optional(), visibility: z.string().optional() }).nullish(),
  rollback: z.object({ status: z.string(), localRestoration: z.string(), remoteDisposition: z.string(), errors: z.array(z.string()) }),
})
export type GitPrReceipt = z.infer<typeof feedReceipt>
function feedRefusal(value: unknown) {
  return { ok: false as const, ...feedError.safeParse(value).data }
}
// Older branch lookups omit the filter and count.
const listStatus = (response: Response) =>
  response.ok && (response.status === undefined || reviewHttpStatus.Page.some(status => status === response.status))
// A bad row still occupies its slot for count and incomplete reporting.
const feedPage = reviewWire.Page.partial({ state: true, count: true }).extend({
  ...noFailure, pullRequests: z.array(feedSummary.loose().nullable().catch(null)),
})
export async function readPrPage(response: Response) {
  const value: unknown = await prJson(response)
  const page = listStatus(response) && feedPage.safeParse(value).data
  if (!page) return feedRefusal(value)
  const seen = new Set<number>()
  const pullRequests: z.infer<typeof feedSummary>[] = []
  for (const item of page.pullRequests) {
    if (!item || seen.has(item.number)) continue
    seen.add(item.number)
    pullRequests.push(item)
  }
  if (!pullRequests.length && (page.pullRequests.length || page.count)) return feedRefusal(value)
  const incomplete = page.pullRequests.length !== pullRequests.length || (page.count !== undefined && page.count !== page.pullRequests.length)
  return { ok: true as const, pullRequests, count: page.count, incomplete }
}
// The conversation bar and inline comments ask for one open request on this branch.
// Older list replies contain only its number. A failed lookup must not clear the last good row.
const branchRow = feedSummary.pick({ number: true, headRefName: true }).partial({ headRefName: true }).extend({
  state: listed.state.unwrap().pipe(z.literal("open")).optional(), headSha: feedOid.optional(), headRefOid: feedOid.optional(),
}).loose()
const branchPage = feedPage.extend({ pullRequests: z.array(branchRow).max(1), state: z.literal("open").optional() })
export async function readBranchPr(response: Response | null, branch: string) {
  if (!response || !listStatus(response)) return null
  const page = branchPage.safeParse(await prJson(response)).data
  if (!page || (page.count !== undefined && page.count !== page.pullRequests.length)) return null
  const row = page.pullRequests[0]
  if (row && ((row.headRefName !== undefined && row.headRefName !== branch) ||
    (row.headSha && row.headRefOid && row.headSha !== row.headRefOid))) return null
  return { match: row ?? null }
}
const branchDetail = reviewWire.Item.extend({ ...noFailure,
  pullRequest: feedDetail.partial({
    baseSha: true, body: true, reviewDecision: true, additions: true, deletions: true,
    changedFiles: true, commitCount: true, checks: true,
  }),
})
export async function readBranchPrDetail(response: Response | null, branch: string, number: number) {
  if (!response?.ok) return null
  const row = branchDetail.safeParse(await prJson(response)).data?.pullRequest
  if (!row || row.number !== number || row.headRefName !== branch) return null
  return withReviewComments(row)
}
function withReviewComments<T extends { reviewComments?: unknown[]; reviewCommentsIncomplete?: boolean }>(row: T) {
  const reviewComments = (row.reviewComments ?? []).flatMap(item => feedComment.safeParse(item).data ?? [])
  const reviewCommentsIncomplete = !!row.reviewCommentsIncomplete || reviewComments.length !== (row.reviewComments?.length ?? 0)
  const { reviewComments: _raw, ...fields } = row
  return { ...fields, reviewComments, reviewCommentsIncomplete }
}
const feedItem = reviewWire.Item.extend({ ...noFailure, pullRequest: feedDetail })
export async function readPrItem(response: Response, number: number) {
  const value: unknown = await prJson(response)
  const row = response.ok ? feedItem.safeParse(value).data?.pullRequest : undefined
  if (!row || row.number !== number) return feedRefusal(value)
  return { ok: true as const, pullRequest: withReviewComments(row) }
}
// Status and action replies share the watch. Legacy status replies omitted settings.
const watchAnswer = reviewWire.Watched.extend({ ...noFailure, watch: feedWatch.nullable() })
const watchStatus = reviewWire.Status.omit({ settings: true }).extend({ ...noFailure, watch: feedWatch.nullable() })
export async function readPrWatch(response: Response, workspaceId: string, number: number) {
  const value: unknown = await prJson(response)
  const schema = value && typeof value === "object" && "settings" in value ? watchStatus : watchAnswer
  const reply = response.ok && schema.safeParse(value).data
  if (!reply || (reply.watch?.workspaceId !== undefined && reply.watch.workspaceId !== workspaceId)
    || (reply.watch?.number !== undefined && reply.watch.number !== number)) return feedRefusal(value)
  return reply
}
const receiptAnswer = reviewWire.Lifecycle.pick({ receipt: true }).partial()
const published = reviewWire.Created.extend({
  ...noFailure, pullRequest: reviewWire.Created.shape.pullRequest.omit({ template: true }).extend({ url: feedUrl }),
})
type PrLifecycleRequest = { statusToken: string; branchName: string; branchMode?: "create" | "attach" }
// The engine puts the saved branch prefix in front of a new branch, so its name can be longer than the one typed.
function lifecycleBranch(name: string, asked: PrLifecycleRequest) {
  return name === asked.branchName || (asked.branchMode === "create" && name.endsWith("/" + asked.branchName.replace(/^\\/+/u, "")))
}
export async function readPrReceipt(response: Response, workspaceId: string, lifecycle?: PrLifecycleRequest) {
  const value: unknown = await prJson(response)
  const parsed = receiptAnswer.safeParse(value).data
  const receipt = feedReceipt.safeParse(parsed?.receipt).data
  const refused = { ...feedRefusal(value), receipt: undefined }
  if (!parsed || (parsed.receipt !== undefined && !receipt) || (receipt && (!lifecycle || receipt.authority.workspaceId !== workspaceId
    || !lifecycleBranch(receipt.branch.name, lifecycle) || (receipt.authority.reviewed && receipt.authority.reviewed.statusToken !== lifecycle.statusToken)))) return refused
  const answer = response.ok ? published.safeParse(value).data : undefined
  if (!answer) return { ...refused, receipt: receipt?.pullRequest ? undefined : receipt }
  if (lifecycle && (!receipt?.authority.reviewed || !receipt.commit || !receipt.push
    || receipt.pullRequest?.url !== answer.pullRequest.url || receipt.commit.sha !== receipt.push.oid
    || receipt.rollback.status !== "not_needed")) return refused
  return { ...answer, receipt }
}
`
}

export function renderGitReads(read) {
  const native = file => stripRustComments(read(project + file).replaceAll("\r", ""))
  // Ownership has no effect on a serialized string. Accept only the lifetime used here.
  const source = native("git/wire.rs").replaceAll("&'a str", "String").replaceAll("<'a>", "")
  const history = native("git_history.rs")
  const routes = native("git/routes.rs")
  const activity = native("git/activity.rs")
  const kinds = /#\[serde\(rename_all = "lowercase"\)\]\npub enum BranchOrigin \{\n((?:    [A-Za-z]+,\n)+)\}/u.exec(source)
  need(kinds && native("git.rs").includes("wire::RepositoryOverview::default()") &&
    native("git.rs").includes("activity::branch_list(&models)?") &&
    activity.split("super::wire::ActivityBranch {").length === 3, "activity sources")
  const names = kinds[1].trim().split(/,\s*/u).filter(Boolean).map(name => name.toLowerCase())
  need(names.length > 0 && names.length === new Set(names).size, "activity kinds")
  const transfer = native("git/transfer.rs")
  const phases = /#\[serde\(rename_all = "snake_case"\)\]\npub enum TransferPhase \{\n((?:    [A-Za-z]+,\n)+)\}/u.exec(source)?.[1]
    .match(/[A-Za-z]+/gu).map(name => name.replace(/(?<=[a-z])[A-Z]/gu, char => "_" + char).toLowerCase())
  need(phases?.length && phases.length === new Set(phases).size, "activity phases")
  need(native("git_switching.rs").includes('answer["result"]["files"] = json!(files);'), "files named by a refusal")
  const summary = native("git_summary.rs")
  const branches = native("git/revisions.rs")
  const status = native("git/status_read.rs")
  need(status.includes('code: "app_state_already_tracked"') && status.includes("diff_totals: summary::diff_totals(root)") &&
    summary.includes("Some(super::wire::StagedTotals { staged, unstaged })") &&
    native("git_validation.rs").includes('view["agentCopyReadOnly"] = Value::Bool(super::scoped_to_agent_copy(m))'), "changes envelope")
  need(/if method == "GET" \{\s*return match q.get\("view"\)/u.test(routes), "GET dispatch")
  const views = {
    activitySummary: ["activity", '"activity":summary::activity(ctx,&root)?'],
    settings: ["settings", '"settings":read_settings()?'],
    activity: ["activity-git", '"state":activity_state(&root)?'],
    changes: ["changes", "changes: status_read::snapshot(&root)?"],
    diff: ["diff", "super::wire::FileDiffReply { ok: true, diff }"],
    count: ["changes-count", "changed_file_count: summary::changed_file_count(&root)?"],
    branches: ["branches", '"branches":branches(&root)?'],
    compare: ["branch-compare", '"compare":files'],
    branchDiff: ["branch-diff", '"diff":super::wire::PatchText { patch, binary }'],
    history: ["history", "history::answer(&root, q)"],
    commit: ["commit-files", '"commit":files'],
    commitDiff: ["commit-diff", '"diff":super::wire::PatchText { patch, binary }'],
  }
  const lines = [
    "// Generated by scripts/contracts/generate-git-reads.mjs. Do not edit.",
    'import { z } from "zod"', 'import { reviewHttpStatus, reviewWire } from "./review-replies.ts"', "",
    'export const gitReadMethod = "GET"',
    "export const gitViews = {",
  ]
  for (const [key, [name, result]] of Object.entries(views)) {
    const parts = routes.split('Some("' + name + '") =>')
    need(parts.length === 2, name)
    const arm = parts[1].split(/\n\s+Some\("/u)[0]
    need(arm.includes(result) && (["count", "changes", "diff"].includes(key) ? arm.includes("ok: true") : key === "history" || arm.includes('"ok":true')), name + " reply")
    lines.push("  " + key + ": " + JSON.stringify(name) + ",")
  }
  const external = stripRustComments(read("desktop/native/rust/codevalanche-workspace-github/src/external.rs"))
  need(routes.includes('method == "GET" && q.get("view").map(String::as_str) == Some("pull-request")') &&
    external.includes('json!({"ok":true,"pullRequest":activity::read('), "pull request envelope")
  lines.push('  pullRequest: "pull-request",')
  lines.push("} as const", "")
  const { values, choices, prefix, instructions } = preferences(read)
  lines.push("export const GitSettings = z.object({")
  for (const [key, value] of Object.entries(values)) {
    const rule = key === "pullRequestMergeMethod" ? "z.enum(" + JSON.stringify(choices) + ")"
      : typeof value === "boolean" ? "z.boolean()" : "z.string().refine(value => value.length <= " + (key === "branchPrefix" ? prefix : instructions) + ")"
    lines.push("  " + key + ": " + rule + ",")
  }
  lines.push("})", "")
  lines.push(renderForgeActivity(read))
  lines.push(renderPullRequestFeed(read))
  lines.push("const GitBranchOrigin = z.enum(" + JSON.stringify(names) + ")", "")
  lines.push("export const GitTransferPhase = z.enum(" + JSON.stringify(phases) + ")", "")
  need(history.includes('"ok":true,"history":commits,"more":more'), "history envelope")
  need(branches.includes('"branches":locals,"remoteBranches":remotes,"tags":tags,"worktrees":worktrees') &&
    branches.includes('value["checkedOutInWorktree"] = worktrees'), "branches envelope")
  for (const key of ["sha", "mergeBase", "base"]) need(routes.includes('files["' + key + '"] = json!('), key)
  for (const [name, writer] of Object.entries({
    ActivityBranch: activity, RepositoryOverview: activity,
    ActivityRemote: native("git_remote.rs"), ActivitySummary: summary,
    TransferStep: transfer, ActivityPush: transfer, ActivityResult: activity, ActivityReply: activity,
    WorktreeHold: branches, WorktreePrune: branches, Worktree: branches,
    LoggedCommit: history, FileLineTotals: summary, ChangedFiles: summary, ListedReference: branches, PatchText: routes,
    ChangedPath: status, Warning: status, StagedTotals: summary, TreeStatus: status, Changes: routes, ChangedCount: routes,
    SavedCommit: native("git/changes.rs"), CommitReply: native("git/changes.rs"),
    HunkSummary: routes, DiffControl: routes, DiffWhitespace: routes, FilePatchView: routes, FileDiffReply: routes,
  })) {
    need(writer.includes("super::wire::" + name + " {"), name + " writer")
    const fields = readSerdeStructFields(source, name, { context, renderType })
    const inner = ["ActivityBranch", "StagedTotals", "DiffWhitespace"].includes(name)
    lines.push((inner ? "" : "export ") + "const Git" + (name === "TreeStatus" ? "Status" : name) + " = z.object({")
    for (const [key, schema] of fields) lines.push("  " + key + ": " + schema + ",")
    lines.push("})", "")
  }
  need(read("desktop/native/rust/codevalanche-projects/src/http.rs").includes("let mut body = refusal(error.message);"), "refusal writer")
  lines.push("export const GitReadRefusal = " + renderRefusal(read), "")
  lines.push(renderPullRequestActions(read, native))
  lines.push(renderPrDrafts(read))
  return lines.join("\n")
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8").replaceAll("\r", "")
  for (const [file, output] of [[gitOutput, renderGitReads(read)], [gitPreferencesOutput, renderGitPreferences(read)]]) {
    if (process.argv.includes("--check")) need(read(file) === output, "stale " + file)
    else writeFileSync(new URL("../../" + file, import.meta.url), output)
  }
}

// Read only the projections needed by publication, review and the merge confirmation.
function renderPullRequestActions(read, native) {
  const github = name => stripRustComments(read("desktop/native/rust/codevalanche-workspace-github/src/" + name + ".rs").replaceAll("\r", ""))
  const host = github("lib")
  const model = stripRustComments(read("desktop/native/rust/codevalanche-github/src/model.rs").replaceAll("\r", ""))
  const { choices } = preferences(read)
  const operation = /matches!\(v\["method"\]\.as_str\(\), Some\(("[a-z]+"(?: \| "[a-z]+")+)\)\)/u.exec(github("boundary"))
  need(operation && operation[1].split(" | ").join(",") === JSON.stringify(choices).slice(1,-1), "merge methods")
  for (const call of ["line_comment", "review", "merge"]) {
    need(host.includes("transport::" + call + "("), call)
  }
  need(github("transport").includes('json!({"defaultBranch": default_branch, "synced": true})') &&
    github("transport").includes('json!({"defaultBranch": null, "synced": false,'), "local sync")
  need(model.includes('out["headSha"] = json!(oid(v, "headRefOid")?)'), "PR result")
  const oid = /text\.len\(\) == (\d+) \|\| text\.len\(\) == (\d+)\) && text\.bytes\(\)\.all\(\|b\| b\.is_ascii_hexdigit\(\)\)/u.exec(model)
  need(oid && Number(oid[1]) > 0 && Number(oid[1]) < Number(oid[2]) && Number(oid[2]) < 1000, "PR object id")
  for (const file of ["git.rs", "git/changes.rs"]) {
    need(native(file).includes("commit_reply(root, sha, message, paths)"), file + " commit")
  }
  need(native("git/changes.rs").includes("commit: super::wire::SavedCommit { sha, message, committed_paths: paths }"), "commit receipt")
  const stats = github("files")
  need(stats.includes("Ok(FileReport {") &&
    stats.includes("base: expected_base,") && stats.includes("head: expected_head,") &&
    stats.includes("expected: declared_files as u64,") && stats.includes("files: files.into_iter().map(|file| FileChanges {") &&
    stats.includes("reason: partial_reason,") && stats.includes('completeness: if partial_reason.is_some() { "partial" } else { "complete" }') &&
    stats.includes("totals: FileCounts {"), "PR statistics")
  return `const prOid = z.string().regex(/^(?:[a-f0-9]{${oid[1]}}|[a-f0-9]{${oid[2]}})$/iu)
const prSuccess = z.object({
  ok: z.literal(true), error: z.never().optional(), code: z.never().optional(), errorCode: z.never().optional(),
})
const prFailure = z.object({ code: z.string().optional(), error: z.string().optional() })
const acknowledgement = reviewWire.Acknowledged.extend(noFailure)
const mergeAnswer = reviewWire.Merged.extend({ ...noFailure,
  localSync: z.object({ defaultBranch: z.string().min(1).nullable(), synced: z.boolean() }).nullish().catch(null),
})
const detailHead = reviewWire.Item.extend({ ...noFailure, pullRequest: z.object({ number: z.number().int().positive().optional(), headSha: prOid }) })
const commitAnswer = prSuccess.extend({ commit: GitSavedCommit.pick({ sha: true }).extend({ sha: prOid }) })
const fileReport = reviewWire.Statistics.shape.statistics
const statsAnswer = reviewWire.Statistics.extend({ ...noFailure, statistics: fileReport.extend({
  repository: fileReport.shape.repository.min(1), baseSha: prOid, headSha: prOid,
  completeness: z.enum(["partial", "complete"]),
}) })

async function prJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null)
}
function prRefusal(raw: unknown) {
  return { ok: false as const, ...prFailure.safeParse(raw).data }
}
export async function readPrAcknowledgement(response: Response) {
  return response.ok && acknowledgement.safeParse(await prJson(response)).success
}
export async function readPrMerge(response: Response) {
  const reply = response.ok ? mergeAnswer.safeParse(await prJson(response)).data : undefined
  return { ok: !!reply, syncedDefaultBranch: reply?.localSync?.synced ? reply.localSync.defaultBranch : null }
}
export async function readPrHead(response: Response, number: number) {
  const detail = response.ok ? detailHead.safeParse(await prJson(response)).data?.pullRequest : undefined
  return detail && (detail.number === undefined || detail.number === number) ? detail.headSha.toLowerCase() : null
}
export async function readPrCommit(response: Response) {
  const raw = await prJson(response)
  return (response.ok && commitAnswer.safeParse(raw).data) || prRefusal(raw)
}
export async function readPrCreated(response: Response) {
  const raw = await prJson(response)
  return (response.ok && published.safeParse(raw).data) || prRefusal(raw)
}
export async function readPrStatistics(response: Response) {
  const raw = await prJson(response)
  return (response.ok && statsAnswer.safeParse(raw).data) || prRefusal(raw)
}
`
}

// Projections consumed by the PR form and the conversation bar.
export function renderPrDrafts(read) {
  const rust = name => stripRustComments(read("desktop/native/rust/codevalanche-workspace-github/src/" + name + ".rs").replaceAll("\r", ""))
  const compact = text => text.replace(/"(?:\\.|[^"\\])*"|\s+/gu, part => part.startsWith('"') ? part : "")
  const boundary = rust("boundary")
  const body = readRustConstant(boundary, "PR_BODY_UTF16").value
  const title = readRustConstant(boundary, "PR_TITLE_UTF16").value
  need([title, body].every(limit => Number.isSafeInteger(limit) && limit > 0), "PR draft limits")
  const routes = compact(rust("lib"))
  const preview = routes.split('ifreq.query("view")==Some("template"){')[1]?.split("letstate=")[0]
  need(preview?.includes("lettemplate=pull_request_template::fill_template(&root,&mutdraft)?;") &&
    routes.includes("ifboundary::generate_body(&body){returnlifecycle::generate(ctx,req,&m,&body);"), "PR draft replies")
  const source = compact(rust("pull_request_template"))
  const folders = /for\(directory,relative\)in\[([^\]]+)\]/u.exec(source)?.[1]
  const pair = /\("([\w.]+)","([\w.]*)"\),?/gu
  const names = /name\.to_ascii_lowercase\(\)\.strip_prefix\("([a-z_]+)"\)\.is_some_and\(\|s\|\[("[a-z.]*"(?:,"[a-z.]*")*)\]\.contains\(&s\)\)/u.exec(source)
  need(folders && !folders.replace(pair, "") && names, "PR template names")
  const locations = Array.from(folders.matchAll(pair), ([, directory, relative]) => [directory, relative])
  const filenames = JSON.parse("[" + names[2] + "]").map(extension => names[1] + extension)
  need(new Set(locations.map(row => row[0])).size === locations.length &&
    new Set(locations.map(row => row[1])).size === locations.length && locations.length > 0 &&
    new Set(filenames).size === filenames.length, "PR template choices")
  need(source.includes("letmuttemplate=Value::Null;letmutcontent=String::new();") &&
    source.includes("content.contains('\\0')||content.encode_utf16().count()>crate::boundary::PR_BODY_UTF16") &&
    source.includes('template=json!({"kind":"single","relativePath":relative,"name":null,"directory":directory});') &&
    source.includes('body["body"]=json!(content);Ok(template)'), "PR template body")
  const lifecycle = compact(rust("lifecycle"))
  need(lifecycle.includes("letsource_template=crate::pull_request_template::fill_template(&root,&muttemplate)?;") &&
    lifecycle.includes("title.encode_utf16().take(boundary::PR_TITLE_UTF16)") &&
    lifecycle.includes(".replace('\\0',\"\").encode_utf16().take(boundary::PR_BODY_UTF16)") &&
    lifecycle.includes("letbody=boundary::trim(&body).to_owned();iftitle.is_empty()"), "PR suggestion body")
  return String.raw`const draftFolders = ${JSON.stringify(locations)} as const
const draftFilenames: readonly string[] = ${JSON.stringify(filenames)}
const draftText = z.string().refine(value => value.length <= ${body} && !/[\0\ud800-\udfff]/u.test(value))
const draftTemplate = z.object({
  relativePath: z.string(), kind: z.literal("single").optional(), directory: z.string().optional(), name: z.null().optional(),
}).refine(value => {
  const path = value.relativePath.split("/")
  if (path.length > 2 || (path.length === 2 && !path[0])) return false
  const file = path.at(-1) ?? ""
  if (!/^[a-zA-Z_.]+$/u.test(file) || !draftFilenames.includes(file.toLowerCase())) return false
  const folder = path.length === 1 ? "" : path[0]
  const match = draftFolders.find(([, relative]) => relative === folder)
  // Older previews sent just the relative path.
  return !!match && (value.kind === undefined && value.directory === undefined && value.name === undefined ||
    value.kind === "single" && value.directory === match[0] && value.name === null)
})
const draftGuard = { ...noFailure, reason: z.never().optional(), errorInfo: z.never().optional() }
const draftPreview = reviewWire.Template.extend({ ...draftGuard,
  template: draftTemplate.nullish(), body: draftText, canGenerate: reviewWire.Template.shape.canGenerate.default(false),
}).refine(value => value.template !== null || value.body === "")
const draftSuggestion = reviewWire.Suggestion.extend({ ...draftGuard,
  suggestion: reviewWire.Suggestion.shape.suggestion.pick({ title: true, body: true, template: true }).extend({
    title: reviewWire.Suggestion.shape.suggestion.shape.title.min(1).refine(text => text.length <= ${title} && text === text.trim() && !/[\r\n\ud800-\udfff]/u.test(text)),
    body: draftText.refine(text => text === text.trim() && !text.includes("\r")), template: draftTemplate.nullish(),
  }),
})

export async function readPrTemplateReply(response: Response | null) {
  const raw = response && await prJson(response)
  return (response?.ok && draftPreview.safeParse(raw).data) || prRefusal(raw)
}

export async function readPrSuggestionReply(response: Response) {
  const raw = await prJson(response)
  return (response.ok && draftSuggestion.safeParse(raw).data) || prRefusal(raw)
}
` }

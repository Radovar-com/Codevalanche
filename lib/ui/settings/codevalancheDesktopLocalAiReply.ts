import { isRecord } from "../../isRecord.ts"
import type { CodevalancheDesktopLocalAiClientResponse } from "./codevalancheDesktopLocalAiSectionContracts.ts"

type Parts = CodevalancheDesktopLocalAiClientResponse
type TextFields<Part> = readonly (keyof Part & string)[]
type PartRow<Name extends keyof Parts> = NonNullable<Parts[Name]> extends readonly (infer Item)[] ? Item : never

/** A part is itself only with every name the screen addresses it by, and every list it walks. */
function isPart<Part>(value: unknown, text: TextFields<Part>, lists: TextFields<Part> = []): value is Part {
  return isRecord(value) && text.every(name => typeof value[name] === "string") && lists.every(name => Array.isArray(value[name]))
}
const part = <Part>(value: unknown, text: TextFields<Part>, lists: TextFields<Part> = []) => isPart<Part>(value, text, lists) ? value : undefined
/** One unreadable row hides only itself. A list with no readable row did not come: what is on screen stays. */
function rows<Item>(value: unknown, text: TextFields<Item>, lists: TextFields<Item> = []): Item[] | undefined {
  if (!Array.isArray(value)) return undefined
  const read = value.filter((row): row is Item => isPart<Item>(row, text, lists))
  return value.length && !read.length ? undefined : read
}
const flag = (value: unknown) => typeof value === "boolean" ? value : undefined

/**
 * What the engine answered about local models, to a read or to an action. Older engines leave parts out;
 * a part of another shape counts as left out. An answer without a readable `ok` has no acknowledgement.
 */
export function readCodevalancheDesktopLocalAiReply(body: unknown): Parts {
  if (!isRecord(body)) return {}
  const { firstRun, action, error, errorInfo } = body
  const starterLaunch = isRecord(firstRun) ? firstRun.starterLaunch : undefined
  return {
    ok: flag(body.ok),
    error: typeof error === "string" ? error : undefined,
    errorInfo: part<NonNullable<Parts["errorInfo"]>>(errorInfo, ["code"]),
    action: part<NonNullable<Parts["action"]>>(action, []),
    status: part<NonNullable<Parts["status"]>>(body.status, [], ["catalog", "installedModels", "installedModelIds"]),
    jobs: rows<PartRow<"jobs">>(body.jobs, ["id", "modelId", "status"]),
    job: part<NonNullable<Parts["job"]>>(body.job, ["id", "modelId", "status"]),
    availability: rows<PartRow<"availability">>(body.availability, ["modelId"]),
    availabilityPending: flag(body.availabilityPending),
    runtime: part<NonNullable<Parts["runtime"]>>(body.runtime, ["status"]),
    compatibility: rows<PartRow<"compatibility">>(body.compatibility, ["modelId", "verdict"]),
    localArtifacts: rows<PartRow<"localArtifacts">>(body.localArtifacts, ["modelId"]),
    orphanedModelDirectories: rows<PartRow<"orphanedModelDirectories">>(body.orphanedModelDirectories, ["directoryName"]),
    inferenceRuntime: part<NonNullable<Parts["inferenceRuntime"]>>(body.inferenceRuntime, ["status"]),
    storeUsage: part<NonNullable<Parts["storeUsage"]>>(body.storeUsage, ["root"]),
    legacyStores: rows<PartRow<"legacyStores">>(body.legacyStores, ["directoryName", "root"]),
    legacyStoresPending: flag(body.legacyStoresPending),
    modelContexts: rows<PartRow<"modelContexts">>(body.modelContexts, ["modelId"]),
    hardware: part<NonNullable<Parts["hardware"]>>(body.hardware, []),
    modelIndex: part<NonNullable<Parts["modelIndex"]>>(body.modelIndex, [], ["entries"]),
    importedInstallations: rows<PartRow<"importedInstallations">>(body.importedInstallations, ["tag", "modelId", "label"]),
    browseInstalls: rows<PartRow<"browseInstalls">>(body.browseInstalls, ["tag", "modelId", "label"]),
    runtimeSettings: part<NonNullable<Parts["runtimeSettings"]>>(body.runtimeSettings, []),
    modelRuntimeSettings: rows<PartRow<"modelRuntimeSettings">>(body.modelRuntimeSettings, ["tag", "label"]),
    firstRun: isPart<NonNullable<NonNullable<Parts["firstRun"]>["starterLaunch"]>>(starterLaunch, ["modelId"]) ? { starterLaunch } : undefined,
    installedLaunch: rows<PartRow<"installedLaunch">>(body.installedLaunch, ["tag", "modelId"]),
  }
}

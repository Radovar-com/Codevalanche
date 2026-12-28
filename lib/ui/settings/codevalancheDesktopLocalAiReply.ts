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
const numbers = (value: unknown, names: readonly string[]) => isRecord(value) && names.every(name => typeof value[name] === "number")
const flag = (value: unknown) => typeof value === "boolean" ? value : undefined

/** The parts the screen opens without asking again: a model, a folder size or a setting of another shape hides only its row. */
function readStatus(value: unknown): Parts["status"] {
  const status = part<NonNullable<Parts["status"]>>(value, [], ["catalog", "installedModels", "installedModelIds"])
  const catalog = rows<NonNullable<Parts["status"]>["catalog"][number]>(status?.catalog, [], ["models"])
  return status && catalog && { ...status, catalog: catalog.map(section => ({
    ...section, models: rows<(typeof section.models)[number]>(section.models, ["modelId", "label"]) ?? [],
  })) }
}
function readRuntime(value: unknown): Parts["runtime"] {
  const runtime = part<NonNullable<Parts["runtime"]>>(value, ["status"])
  return runtime && { ...runtime, error: part<NonNullable<typeof runtime.error>>(runtime.error, ["message"]) ?? null,
    recoveryReason: typeof runtime.recoveryReason === "string" ? runtime.recoveryReason : null }
}
function readInferenceRuntime(value: unknown): Parts["inferenceRuntime"] {
  const engine = part<NonNullable<Parts["inferenceRuntime"]>>(value, ["status"])
  return engine && { ...engine, installProgress: numbers(engine.installProgress, ["completedBytes", "totalBytes", "percent"]) ? engine.installProgress : null }
}
function readHardware(value: unknown): Parts["hardware"] {
  const hardware = part<NonNullable<Parts["hardware"]>>(value, [])
  return hardware && { ...hardware, agentModels: rows<NonNullable<typeof hardware.agentModels>[number]>(hardware.agentModels, ["modelId", "verdict"]) }
}
const isModelBinding = (value: unknown) => isRecord(value) && typeof value.modelId === "string" && !!value.modelId.trim()
  && value.modelId.length <= 512 && typeof value.artifactSha256 === "string" && /^[a-f0-9]{64}$/.test(value.artifactSha256)
const storeSizes = ["totalBytes", "installedArtifactBytes", "importedBlobBytes", "stagingBytes", "orphanBytes"]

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
    status: readStatus(body.status),
    jobs: rows<PartRow<"jobs">>(body.jobs, ["id", "modelId", "status"]),
    job: part<NonNullable<Parts["job"]>>(body.job, ["id", "modelId", "status"]),
    availability: rows<PartRow<"availability">>(body.availability, ["modelId"]),
    availabilityPending: flag(body.availabilityPending),
    runtime: readRuntime(body.runtime),
    compatibility: rows<PartRow<"compatibility">>(body.compatibility, ["modelId", "verdict"]),
    localArtifacts: rows<PartRow<"localArtifacts">>(body.localArtifacts, ["modelId"]),
    orphanedModelDirectories: rows<PartRow<"orphanedModelDirectories">>(body.orphanedModelDirectories, ["directoryName"]),
    inferenceRuntime: readInferenceRuntime(body.inferenceRuntime),
    storeUsage: !numbers(body.storeUsage, storeSizes) ? undefined : part<NonNullable<Parts["storeUsage"]>>(body.storeUsage, ["root"]),
    legacyStores: rows<PartRow<"legacyStores">>(body.legacyStores, ["directoryName", "root"])?.filter(row => numbers(row.usage, ["totalBytes"])),
    legacyStoresPending: flag(body.legacyStoresPending),
    modelContexts: rows<PartRow<"modelContexts">>(body.modelContexts, ["modelId"]),
    hardware: readHardware(body.hardware),
    modelIndex: part<NonNullable<Parts["modelIndex"]>>(body.modelIndex, [], ["entries"]),
    importedInstallations: rows<PartRow<"importedInstallations">>(body.importedInstallations, ["tag", "modelId", "label"]),
    browseInstalls: rows<PartRow<"browseInstalls">>(body.browseInstalls, ["tag", "modelId", "label"]),
    runtimeSettings: part<NonNullable<Parts["runtimeSettings"]>>(body.runtimeSettings, []),
    modelRuntimeSettings: rows<PartRow<"modelRuntimeSettings">>(body.modelRuntimeSettings, ["tag", "label"])
      ?.filter(row => isModelBinding(row.binding) && isRecord(row.settings)),
    firstRun: isPart<NonNullable<NonNullable<Parts["firstRun"]>["starterLaunch"]>>(starterLaunch, ["modelId"]) ? { starterLaunch } : undefined,
    installedLaunch: rows<PartRow<"installedLaunch">>(body.installedLaunch, ["tag", "modelId"]),
  }
}

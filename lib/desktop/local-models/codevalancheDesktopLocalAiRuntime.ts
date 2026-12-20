import {
  CODEVALANCHE_DESKTOP_DEFAULT_LOCAL_AI_ROLE_DEFAULTS,
  CODEVALANCHE_DESKTOP_LOCAL_AI_ROLES,
  findCodevalancheDesktopLocalAiCatalogModel,
  getCodevalancheDesktopLocalAiCatalogSections,
  type CodevalancheDesktopLocalAiCatalogModel,
  type CodevalancheDesktopLocalAiCatalogSection,
} from "../codevalancheDesktopLocalAiCatalog.ts"
import { resolveCodevalancheLocalRuntimeModel } from "../codevalancheDesktopLocalRuntimeModelResolution.ts"
import { resolveCodevalancheManagedLocalEngineBaseUrl } from "./codevalancheDesktopManagedLocalEngineConfig.ts"
import {
  normalizeCodevalancheDesktopLocalAiRoleDefaults,
  type CodevalancheDesktopLocalAiRole,
  type CodevalancheDesktopLocalAiRoleDefaults,
} from "../codevalancheDesktopSettings.ts"

export type CodevalancheDesktopLocalAiInstalledModel = {
  readonly name: string
  readonly sizeLabel: string
  readonly modifiedLabel: string
}

export type CodevalancheDesktopLocalAiRuntimeAction =
  | "install_engine"
  | "pull"
  | "update"
  | "remove"
  | "set_default"
  /**
   * Reclaims a model folder the catalog no longer claims. Distinct from
   * `remove` because it CANNOT go through a catalog model: retiring an entry is
   * exactly what leaves these folders behind, so an action keyed to a modelId
   * could never name one.
   */
  | "reclaim_orphaned_model"
  /**
   * F4 (WO-LOCAL-RUNTIME-BUS): registers a GGUF file on disk as an installed
   * model through the Rust registry writer. Additive and local — no download,
   * no consent token; the file's admission (magic, digest, header) is the
   * writer's job and its refusals surface verbatim.
   */
  | "import_model"

export type CodevalancheDesktopLocalAiActionInput = {
  readonly action: CodevalancheDesktopLocalAiRuntimeAction
  readonly modelId?: string
  readonly role?: CodevalancheDesktopLocalAiRole
  /** Store-root folder name, for `reclaim_orphaned_model` only. */
  readonly directoryName?: string
  /**
   * LAI-02 — ABSOLUTE store root the reclaim applies to. Absent means the
   * current store. Validated against the DISCOVERED roots before it gets here.
   */
  readonly storeRoot?: string
  /** Absolute path of the GGUF to register, for `import_model` only. */
  readonly sourcePath?: string
  /** Optional display label, for `import_model` only. */
  readonly label?: string
}

export type CodevalancheDesktopLocalAiActionResult = {
  readonly ok: boolean
  readonly action: CodevalancheDesktopLocalAiRuntimeAction
  readonly message: string
  readonly modelId: string | null
  readonly role: CodevalancheDesktopLocalAiRole | null
  /** Only `set_default` produces one: the default model for new conversations. */
  readonly settingsPatch?: {
    readonly defaultModelId: string
  }
  /**
   * Bytes freed by `reclaim_orphaned_model`, RAW. Not formatted here on
   * purpose: `formatCodevalancheDesktopLocalAiJobBytes` is the single place local-AI
   * sizes become text, so a second formatter in this module is exactly the
   * "one byte count shown under two conventions" it exists to prevent.
   */
  readonly reclaimedBytes?: number
}

export type CodevalancheDesktopLocalAiEngineStatus = {
  readonly id: "creator-local"
  readonly label: "Codevalanche Local AI Engine"
  readonly available: boolean
  readonly managedByCodevalanche: boolean
  readonly bundledInstallerAvailable: boolean
  readonly compatibilityRuntime: "codevalanche-local-http" | null
  readonly baseUrl: string
  readonly disclosure: {
    readonly title: string
    readonly installPath: string
    readonly dataPath: string
    readonly uninstall: string
    readonly externalPrograms: string
  }
}

export type CodevalancheDesktopLocalAiManagedEngineInfo = {
  readonly available: boolean
  readonly engineName: string
  readonly engineVersion: string
  readonly enginePath: string
  readonly modelStorePath: string
}

export type CodevalancheDesktopLocalAiStatus = {
  readonly provider: "creator-local"
  readonly available: boolean
  readonly installUrl: null
  readonly engine: CodevalancheDesktopLocalAiEngineStatus
  readonly installedModels: readonly CodevalancheDesktopLocalAiInstalledModel[]
  readonly installedModelIds: readonly string[]
  readonly defaults: CodevalancheDesktopLocalAiRoleDefaults
  readonly catalog: readonly CodevalancheDesktopLocalAiRuntimeCatalogSection[]
}

export type CodevalancheDesktopLocalAiRuntimeCatalogModel = CodevalancheDesktopLocalAiCatalogModel & {
  readonly installed: boolean
}

type CodevalancheDesktopLocalAiRuntimeCatalogSection = Omit<CodevalancheDesktopLocalAiCatalogSection, "models"> & {
  readonly models: readonly CodevalancheDesktopLocalAiRuntimeCatalogModel[]
}

export type CodevalancheDesktopLocalAiCommandRunner = (
  args: readonly string[],
  options: { readonly timeoutMs: number },
) => Promise<{
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}>

export function parseCodevalancheLocalListOutput(output: string): CodevalancheDesktopLocalAiInstalledModel[] {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  if (lines.length === 0) return []
  const body = /^name\s+id\s+size\s+modified/i.test(lines[0]) ? lines.slice(1) : lines

  return body
    .map((line) => {
      const match = line.match(/^(\S+)\s+\S+\s+(.+?)\s+((?:About\s+)?\d+.+)$/i)
      if (match) {
        return {
          name: match[1],
          sizeLabel: match[2].trim(),
          modifiedLabel: match[3].trim(),
        }
      }

      const parts = line.split(/\s{2,}/).map((part) => part.trim()).filter(Boolean)
      if (parts.length < 1) return null
      return {
        name: parts[0],
        sizeLabel: parts[2] || "",
        modifiedLabel: parts.slice(3).join(" ") || "",
      }
    })
    .filter((entry): entry is CodevalancheDesktopLocalAiInstalledModel => Boolean(entry?.name))
}

export function buildCodevalancheDesktopLocalAiStatus(input: {
  readonly engineAvailable: boolean
  readonly installedModels?: readonly CodevalancheDesktopLocalAiInstalledModel[]
  readonly defaults?: unknown
  readonly compatibilityRuntime?: CodevalancheDesktopLocalAiEngineStatus["compatibilityRuntime"]
  readonly baseUrl?: string
  readonly managedEngine?: CodevalancheDesktopLocalAiManagedEngineInfo
}): CodevalancheDesktopLocalAiStatus {
  const installedModels = input.installedModels ?? []
  const installedTagSet = new Set(installedModels.map((model) => model.name))
  const catalog = getCodevalancheDesktopLocalAiCatalogSections().map((section) => ({
    ...section,
    models: section.models.map((model) => ({
      ...model,
      installed: installedTagSet.has(model.tag),
    })),
  }))
  const normalizedDefaults = normalizeCodevalancheDesktopLocalAiRoleDefaults(input.defaults)

  return {
    provider: "creator-local",
    available: input.engineAvailable,
    installUrl: null,
    engine: {
      id: "creator-local",
      label: "Codevalanche Local AI Engine",
      available: input.engineAvailable,
      managedByCodevalanche: Boolean(input.managedEngine),
      bundledInstallerAvailable: true,
      compatibilityRuntime: input.compatibilityRuntime ?? (input.engineAvailable ? "codevalanche-local-http" : null),
      baseUrl: input.baseUrl ?? resolveCodevalancheManagedLocalEngineBaseUrl(),
      disclosure: {
        title: "Engine details",
        installPath: input.managedEngine?.enginePath ?? "Engine files will be stored under Codevalanche's userData folder.",
        dataPath: input.managedEngine?.modelStorePath ?? "Model files stay on this PC under Codevalanche's userData model store.",
        uninstall: "Use Uninstall engine to stop Codevalanche's managed engine and remove the engine metadata. Delete model removes GGUF files from the model store.",
        externalPrograms: "None installed by this action.",
      },
    },
    installedModels,
    installedModelIds: installedModels.map((model) => `creator-local:${model.name}`),
    defaults: {
      ...CODEVALANCHE_DESKTOP_DEFAULT_LOCAL_AI_ROLE_DEFAULTS,
      ...normalizedDefaults,
    },
    catalog,
  }
}

export async function executeCodevalancheDesktopLocalAiRuntimeAction(input: {
  readonly request: CodevalancheDesktopLocalAiActionInput
  readonly currentDefaults?: unknown
  readonly commandRunner: CodevalancheDesktopLocalAiCommandRunner
  /**
   * Injected rather than imported so this module stays free of `node:fs` — the
   * store owns the disk, this owns the decision. Absent means the caller is not
   * the desktop host, and the action is refused rather than silently ignored.
   */
  readonly reclaimOrphanedModelDirectory?: (directoryName: string, storeRoot: string | null) => Promise<number>
  /** F4: the Rust registry writer, injected by the desktop host like the reclaim path. */
  readonly importModelFile?: (input: { readonly sourcePath: string; readonly label?: string }) => Promise<
    | { readonly ok: true; readonly value: { readonly tag: string; readonly modelId: string; readonly label: string } }
    | { readonly ok: false; readonly code: string; readonly message: string }
  >
  /** F4: registry-installation removal through the Rust writer, by installation id. */
  readonly removeImportedModel?: (installationId: string) => Promise<
    | { readonly ok: true; readonly value: { readonly removedTag: string } }
    | { readonly ok: false; readonly code: string; readonly message: string }
  >
}): Promise<CodevalancheDesktopLocalAiActionResult> {
  const action = input.request.action
  if (action === "install_engine") {
    return buildActionError(
      action,
      "Codevalanche Local AI Engine setup must be handled by the desktop managed engine host.",
      null,
      null,
    )
  }

  if (action === "import_model") {
    const sourcePath = input.request.sourcePath
    if (typeof sourcePath !== "string" || sourcePath.trim().length === 0) {
      return buildActionError(action, "Name the GGUF file to import.", null, null)
    }
    if (!input.importModelFile) {
      return buildActionError(
        action,
        "Importing a model must be handled by the desktop managed engine host.",
        null,
        null,
      )
    }
    const outcome = await input.importModelFile({
      sourcePath: sourcePath.trim(),
      ...(typeof input.request.label === "string" && input.request.label.trim().length > 0
        ? { label: input.request.label.trim() }
        : {}),
    })
    if (!outcome.ok) {
      // The writer's refusal is the useful sentence (bad magic names the
      // actual bytes, collisions name the tag) — surfaced, not flattened.
      return buildActionError(action, outcome.message, null, null)
    }
    return {
      ok: true,
      action,
      message: `${outcome.value.label} is installed and ready to select (${outcome.value.tag}).`,
      modelId: outcome.value.modelId,
      role: null,
    }
  }

  if (action === "reclaim_orphaned_model") {
    const directoryName = input.request.directoryName
    if (typeof directoryName !== "string" || directoryName.trim().length === 0) {
      return buildActionError(action, "Name the unclaimed model folder to reclaim.", null, null)
    }
    if (!input.reclaimOrphanedModelDirectory) {
      return buildActionError(
        action,
        "Reclaiming unclaimed model folders must be handled by the desktop managed engine host.",
        null,
        null,
      )
    }
    try {
      // LAI-02 — the store root travels with the request so a previous
      // generation's root can be freed. It is validated against the DISCOVERED
      // roots by the caller that owns the filesystem view, never here.
      const reclaimedBytes = await input.reclaimOrphanedModelDirectory(
        directoryName,
        input.request.storeRoot ?? null,
      )
      return {
        ok: true,
        action,
        message: `Removed the unclaimed model folder ${directoryName}.`,
        modelId: null,
        role: null,
        reclaimedBytes,
      }
    } catch (error) {
      // The store's refusals are already user-facing sentences ("That folder is
      // not an unclaimed Codevalanche model download."), and an OS failure — the
      // engine still holding the artifact open — is more useful reported than
      // flattened into a generic message.
      return buildActionError(
        action,
        error instanceof Error ? error.message : "Reclaiming that folder failed.",
        null,
        null,
      )
    }
  }

  const model = input.request.modelId
    ? findCodevalancheDesktopLocalAiCatalogModel(input.request.modelId) ?? null
    : null
  const role = input.request.role ?? (model?.role !== "fallback" ? model?.role : undefined)

  // R2-3: "Use for new conversations". It does exactly what the confirmation
  // in Settings names — the app-wide default model for new conversations (and
  // for the commit and pull request text Codevalanche writes) — and nothing
  // else. There is no task routing, so no per-role default is written; the
  // default provider and the provider's pinned model are left alone.
  if (action === "set_default") {
    if (!model) {
      return buildActionError(action, "Choose a downloadable catalog model.", null, role ?? null)
    }
    return {
      ok: true,
      action,
      message: `${model.label} is now the default model for new conversations.`,
      modelId: model.modelId,
      role: role && CODEVALANCHE_DESKTOP_LOCAL_AI_ROLES.includes(role) ? role : null,
      settingsPatch: {
        defaultModelId: model.modelId,
      },
    }
  }

  // F4: removing a REGISTRY installation goes through the Rust writer, keyed
  // by the record the resolution layer found. This must run before the
  // downloadable gate below — an import is not downloadable by design, and
  // refusing its removal with "not available as a download" would be the
  // 24GB-orphan incident again, one layer up.
  if (action === "remove" && !model && input.request.modelId) {
    const resolution = resolveCodevalancheLocalRuntimeModel(input.request.modelId)
    if (resolution?.installation) {
      if (!input.removeImportedModel) {
        return buildActionError(
          action,
          "Removing an imported model must be handled by the desktop managed engine host.",
          resolution.model.modelId,
          null,
        )
      }
      const outcome = await input.removeImportedModel(resolution.installation.record.installationId)
      if (!outcome.ok) return buildActionError(action, outcome.message, resolution.model.modelId, null)
      return {
        ok: true,
        action,
        message: `${resolution.model.label} was removed from the local model store.`,
        modelId: resolution.model.modelId,
        role: null,
      }
    }
  }

  if (!model || !model.downloadable) {
    return buildActionError(action, "This model is tracked for strategy, but is not available as a normal local download.", model?.modelId ?? null, role ?? null)
  }

  if (action === "pull" || action === "update") {
    const result = await input.commandRunner(["pull", model.tag], { timeoutMs: 45 * 60 * 1000 })
    if (result.exitCode !== 0) {
      return buildActionError(action, result.stderr || result.stdout || "Local model download failed.", model.modelId, role ?? null)
    }
    return {
      ok: true,
      action,
      message: action === "update" ? `${model.label} was updated.` : `${model.label} was installed.`,
      modelId: model.modelId,
      role: role ?? null,
    }
  }

  if (action === "remove") {
    const result = await input.commandRunner(["rm", model.tag], { timeoutMs: 120_000 })
    if (result.exitCode !== 0) {
      return buildActionError(action, result.stderr || result.stdout || "Local model remove failed.", model.modelId, role ?? null)
    }
    return {
      ok: true,
      action,
      message: `${model.label} was removed from the local model store.`,
      modelId: model.modelId,
      role: role ?? null,
    }
  }

  return buildActionError(action, "Unsupported Local AI action.", model.modelId, role ?? null)
}

function buildActionError(
  action: CodevalancheDesktopLocalAiRuntimeAction,
  message: string,
  modelId: string | null,
  role: CodevalancheDesktopLocalAiRole | null,
): CodevalancheDesktopLocalAiActionResult {
  return {
    ok: false,
    action,
    message,
    modelId,
    role,
  }
}

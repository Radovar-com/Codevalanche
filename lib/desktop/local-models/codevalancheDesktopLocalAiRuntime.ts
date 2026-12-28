import type {
  CodevalancheDesktopLocalAiCatalogModel,
  CodevalancheDesktopLocalAiCatalogSection,
} from "../codevalancheDesktopLocalAiCatalog.ts"
import type { CodevalancheDesktopLocalAiRole, CodevalancheDesktopLocalAiRoleDefaults } from "../codevalancheDesktopSettings.ts"

type CodevalancheDesktopLocalAiInstalledModel = {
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

type CodevalancheDesktopLocalAiEngineStatus = {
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

import type {
  CodevalancheWorkspaceTier1Component,
  CodevalancheWorkspaceTier1ContentEntry,
  CodevalancheWorkspaceTier1DataContract,
  CodevalancheWorkspaceTier1DataContractField,
  CodevalancheWorkspaceTier1InteractionContract,
  CodevalancheWorkspaceTier1Report,
  CodevalancheWorkspaceTier1ValidationRule,
} from "./workspaceSchemas.ts"
import { buildWorkspaceHandoffReport } from "./workspaceHandoff.ts"
import { collectWorkspaceInventoryFiles } from "./workspaceInventory.ts"
import { isCodevalancheWorkspaceAgentReadablePath } from "./workspacePathPolicy.ts"
import type { WorkspaceReportComputationContext } from "./workspaceReportComputationContext.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"

const CONTENT_TAGS = ["h1", "h2", "h3", "p", "button", "label", "span", "a", "legend"] as const

type InventoryFile = Awaited<ReturnType<typeof collectWorkspaceInventoryFiles>>[number]
type ReadableInventoryFile = InventoryFile & { content: string }

function hasInventoryContent(file: InventoryFile): file is ReadableInventoryFile {
  return file.content !== null
}

export async function buildWorkspaceTier1Report(workspaceId: string, context?: WorkspaceReportComputationContext): Promise<CodevalancheWorkspaceTier1Report> {
  if (context && context.workspaceId !== workspaceId) {
    throw new Error(
      `Workspace report context mismatch: requested ${workspaceId}, received ${context.workspaceId}.`,
    )
  }
  const workspace = context ? await context.workspace() : await getCodevalancheWorkspace(workspaceId)
  const [inventory, handoffReport] = await Promise.all([
    context ? context.inventory() : collectWorkspaceInventoryFiles(workspace.rootDir),
    context ? context.handoffReport() : buildWorkspaceHandoffReport(workspace.id),
  ])

  const routeFileMap = new Map(
    handoffReport.routes.map((route) => [normalizePath(route.sourceFile), route.path] as const),
  )
  const readableInventory = inventory
    .filter((file) => isCodevalancheWorkspaceAgentReadablePath(file.path))
    .filter(hasInventoryContent)

  const components = collectComponents(readableInventory, routeFileMap)
  const dataContracts = collectDataContracts(readableInventory)
  const validationRules = collectValidationRules(readableInventory, routeFileMap)
  const interactionContracts = collectInteractionContracts(readableInventory, routeFileMap)
  const contentEntries = collectContentEntries(readableInventory, routeFileMap)
  const flowModel = buildFlowModel({
    workspaceId: workspace.id,
    routes: handoffReport.routes.map((route) => ({
      id: `route:${route.path}`,
      path: route.path,
      sourceFile: route.sourceFile,
    })),
    interactionContracts,
  })

  const warnings: string[] = []
  if (dataContracts.length === 0) {
    warnings.push(
      "No explicit TypeScript, Zod, or JSON data contracts were detected. Tier 1 dataContracts is currently empty.",
    )
  }
  if (validationRules.length === 0) {
    warnings.push(
      "No declarative form validation rules were detected in the current workspace code.",
    )
  }

  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    templateId: workspace.templateId,
    sourceOfTruth: "tier2_code",
    extractionVersion: "v0.2",
    summary: {
      componentCount: components.length,
      dataContractCount: dataContracts.length,
      validationRuleCount: validationRules.length,
      routeCount: handoffReport.routes.length,
      transitionCount: interactionContracts.length,
      contentEntryCount: contentEntries.length,
      interactionCount: interactionContracts.length,
      warnings,
    },
    components,
    dataContracts,
    dataContractManifest: buildDataContractManifest(dataContracts),
    validationRules,
    flowModel,
    contentModel: {
      keyFormat: "route.tag.semantic-slug.index",
      entries: contentEntries,
    },
    interactionContracts,
    platformTargets: [
      {
        platform: "web",
        status: "supported",
        notes: "Tier 2 web code is the active source of truth.",
      },
      {
        platform: "webview",
        status: "supported",
        notes: "MVP target remains web/webview-first.",
      },
      {
        platform: "native",
        status: "planned",
        notes: "Native acceleration is intentionally out of MVP scope.",
      },
    ],
    generatedAt: new Date().toISOString(),
  }
}

function buildDataContractManifest(
  dataContracts: CodevalancheWorkspaceTier1DataContract[],
): CodevalancheWorkspaceTier1Report["dataContractManifest"] {
  const schemas: CodevalancheWorkspaceTier1Report["dataContractManifest"]["schemas"] = {}
  const used = new Map<string, number>()

  for (const contract of dataContracts) {
    const baseKey = slugify(contract.contractName).replace(/-/g, "_") || "contract"
    const count = used.get(baseKey) || 0
    used.set(baseKey, count + 1)
    const key = count === 0 ? baseKey : `${baseKey}_${count + 1}`
    const properties = Object.fromEntries(
      contract.fields.map((field) => [field.name, {
        ...field.jsonSchema,
        description: `Derived from ${contract.sourceFile} field ${field.name}.`,
        "x-codevalanche": {
          rawType: field.rawType,
          sourceFile: contract.sourceFile,
          provenance: contract.provenance,
        },
      }]),
    )

    schemas[key] = {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "$id": `https://codevalanche.local/tier1/contracts/${slugify(contract.sourceFile)}/${key}.schema.json`,
      title: contract.contractName,
      type: "object",
      properties,
      required: contract.fields.filter((field) => field.required).map((field) => field.name),
      additionalProperties: contract.kind === "json_object",
      "x-codevalanche": {
        sourceFile: contract.sourceFile,
        contractName: contract.contractName,
        kind: contract.kind,
        provenance: contract.provenance,
      },
    }
  }

  return {
    format: "json-schema-2020-12",
    schemaUrl: "https://json-schema.org/draft/2020-12/schema",
    sourceOfTruth: "tier2_code",
    schemaCount: dataContracts.length,
    schemas,
  }
}

function buildFlowModel(input: {
  workspaceId: string
  routes: CodevalancheWorkspaceTier1Report["flowModel"]["routes"]
  interactionContracts: CodevalancheWorkspaceTier1InteractionContract[]
}): CodevalancheWorkspaceTier1Report["flowModel"] {
  const routeStateKeys = buildRouteStateKeyMap(input.routes)
  const transitions = input.interactionContracts.map((interaction) => ({
    id: interaction.id,
    fromRoute: interaction.sourceRoute,
    toRoute: interaction.targetRoute,
    trigger: interaction.kind,
    label: interaction.triggerLabel,
    sourceFile: interaction.sourceFile,
  }))
  const initialRoute = input.routes.some((route) => route.path === "/")
    ? "/"
    : input.routes[0]?.path ?? null
  const outgoingTransitionCounts = new Map<string, number>()
  for (const transition of transitions) {
    if (
      !transition.fromRoute ||
      !transition.toRoute ||
      !routeStateKeys.has(transition.toRoute)
    ) {
      continue
    }
    outgoingTransitionCounts.set(
      transition.fromRoute,
      (outgoingTransitionCounts.get(transition.fromRoute) || 0) + 1,
    )
  }
  const states = Object.fromEntries(
    input.routes.map((route) => {
      const stateKey = routeStateKeys.get(route.path) || buildRouteStateKey(route.path)
      const stateTransitions = input.interactionContracts
        .filter((interaction) =>
          interaction.sourceRoute === route.path &&
          interaction.targetRoute &&
          routeStateKeys.has(interaction.targetRoute)
        )
        .map((interaction) => {
          const targetRoute = interaction.targetRoute
          const targetState = targetRoute ? routeStateKeys.get(targetRoute) || stateKey : stateKey

          return {
            eventName: buildXStateEventName(interaction),
            transition: {
              target: targetState,
              actions: [`track.${interaction.kind}`],
              meta: {
                interactionId: interaction.id,
                sourceFile: interaction.sourceFile,
                sourceRoute: interaction.sourceRoute,
                targetRoute,
                trigger: interaction.kind,
                label: interaction.triggerLabel,
                method: interaction.method,
              },
            },
          }
        })

      const on = stateTransitions.reduce<Record<string, Array<(typeof stateTransitions)[number]["transition"]>>>(
        (events, item) => {
          events[item.eventName] = [...(events[item.eventName] || []), item.transition]
          return events
        },
        {},
      )
      const isFinalState =
        route.path !== initialRoute &&
        (outgoingTransitionCounts.get(route.path) || 0) === 0

      return [
        stateKey,
        {
          meta: {
            routePath: route.path,
            sourceFile: route.sourceFile,
            routeId: route.id,
          },
          type: isFinalState ? "final" : "atomic",
          on,
        },
      ] as const
    }),
  )

  return {
    routes: input.routes,
    transitions,
    initialRoute,
    xstate: {
      id: `codevalancheWorkspace.${slugify(input.workspaceId) || "workspace"}.flow`,
      initial: initialRoute ? routeStateKeys.get(initialRoute) || buildRouteStateKey(initialRoute) : null,
      predictableActionArguments: true,
      states,
    },
  }
}

function buildRouteStateKeyMap(
  routes: CodevalancheWorkspaceTier1Report["flowModel"]["routes"],
) {
  const keys = new Map<string, string>()
  const used = new Map<string, number>()

  for (const route of routes) {
    const baseKey = buildRouteStateKey(route.path)
    const count = used.get(baseKey) || 0
    used.set(baseKey, count + 1)
    keys.set(route.path, count === 0 ? baseKey : `${baseKey}_${count + 1}`)
  }

  return keys
}

function buildRouteStateKey(routePath: string) {
  if (routePath === "/") {
    return "home"
  }

  const key = slugify(routePath.replace(/^\//, "").replace(/\//g, " "))
    .replace(/-/g, "_")
  return key || "route"
}

function buildXStateEventName(interaction: CodevalancheWorkspaceTier1InteractionContract) {
  const target = interaction.targetRoute
    ? buildRouteStateKey(interaction.targetRoute).toUpperCase()
    : "CURRENT"
  const trigger = interaction.kind.toUpperCase()
  const method = interaction.method ? `_${interaction.method.toUpperCase()}` : ""
  return `${trigger}${method}_TO_${target}`
}

function collectComponents(
  files: ReadableInventoryFile[],
  routeFileMap: Map<string, string>,
): CodevalancheWorkspaceTier1Component[] {
  const components = new Map<string, CodevalancheWorkspaceTier1Component>()

  for (const file of files) {
    if (!/\.(ts|tsx)$/.test(file.path)) {
      continue
    }

    const normalizedPath = normalizePath(file.path)
    const routePath = routeFileMap.get(normalizedPath) ?? inferRoutePath(normalizedPath)
    const exportedNames = collectExportedNames(file.content)
    const defaultName = inferDefaultExportName(file.content)
    const candidateNames = new Set<string>([
      ...exportedNames,
      ...(defaultName ? [defaultName] : []),
    ])

    if (candidateNames.size === 0 && routePath) {
      candidateNames.add(routePath === "/" ? "HomePage" : toPascalCase(routePath))
    }

    for (const exportedName of candidateNames) {
      const kind = inferComponentKind(normalizedPath, routePath)
      const id = `${normalizedPath}:${exportedName}:${kind}`
      components.set(id, {
        id,
        sourceFile: normalizedPath,
        exportedName,
        kind,
        routePath: routePath ?? null,
        provenance: "derived",
      })
    }
  }

  return [...components.values()].sort((left, right) => left.id.localeCompare(right.id))
}

function collectDataContracts(files: ReadableInventoryFile[]): CodevalancheWorkspaceTier1DataContract[] {
  const contracts = new Map<string, CodevalancheWorkspaceTier1DataContract>()

  for (const file of files) {
    const normalizedPath = normalizePath(file.path)

    if (normalizedPath.endsWith(".json")) {
      if (!isJsonDataContractPath(normalizedPath)) {
        continue
      }

      try {
        const parsed = JSON.parse(file.content)
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const fields = collectJsonObjectFields(parsed as Record<string, unknown>)
          if (fields.length > 0) {
            const contractName = basenameWithoutExtension(normalizedPath, ".json")
            const id = `${normalizedPath}:${contractName}:json_object`
            contracts.set(id, {
              id,
              sourceFile: normalizedPath,
              contractName,
              kind: "json_object",
              fieldNames: fields.map((field) => field.name),
              fields,
              provenance: "derived",
            })
          }
        }
      } catch {
        // Ignore non-JSON artifact text files.
      }
    }

    if (!/\.(ts|tsx)$/.test(normalizedPath) || !isTypeDataContractPath(normalizedPath)) {
      continue
    }

    for (
      const declaration of collectBalancedObjectDeclarations(
        file.content,
        /(?:export\s+)?interface\s+([A-Za-z_][\w]*)\s*{/g,
      )
    ) {
      const contractName = declaration.name
      const fields = collectObjectFields(declaration.body)
      if (fields.length === 0) continue
      const id = `${normalizedPath}:${contractName}:interface`
      contracts.set(id, {
        id,
        sourceFile: normalizedPath,
        contractName,
        kind: "interface",
        fieldNames: fields.map((field) => field.name),
        fields,
        provenance: "derived",
      })
    }

    for (
      const declaration of collectBalancedObjectDeclarations(
        file.content,
        /(?:export\s+)?type\s+([A-Za-z_][\w]*)\s*=\s*{/g,
      )
    ) {
      const contractName = declaration.name
      const fields = collectObjectFields(declaration.body)
      if (fields.length === 0) continue
      const id = `${normalizedPath}:${contractName}:type_literal`
      contracts.set(id, {
        id,
        sourceFile: normalizedPath,
        contractName,
        kind: "type_literal",
        fieldNames: fields.map((field) => field.name),
        fields,
        provenance: "derived",
      })
    }

    for (
      const match of file.content.matchAll(
        /(?:const|export\s+const)\s+([A-Za-z_][\w]*)\s*=\s*z\.object\(\s*{([\s\S]*?)}\s*\)/g,
      )
    ) {
      const contractName = match[1]
      const fields = collectObjectFields(match[2])
      if (fields.length === 0) continue
      const id = `${normalizedPath}:${contractName}:zod_object`
      contracts.set(id, {
        id,
        sourceFile: normalizedPath,
        contractName,
        kind: "zod_object",
        fieldNames: fields.map((field) => field.name),
        fields,
        provenance: "derived",
      })
    }
  }

  return [...contracts.values()].sort((left, right) => left.id.localeCompare(right.id))
}

function collectValidationRules(
  files: ReadableInventoryFile[],
  routeFileMap: Map<string, string>,
): CodevalancheWorkspaceTier1ValidationRule[] {
  const rules = new Map<string, CodevalancheWorkspaceTier1ValidationRule>()

  for (const file of files) {
    if (!file.path.endsWith(".tsx")) {
      continue
    }

    const normalizedPath = normalizePath(file.path)
    const sourceRoute = routeFileMap.get(normalizedPath) ?? inferRoutePath(normalizedPath)
    let inputIndex = 0

    for (const element of scanOpeningTags(file.content, new Set(["input", "textarea", "select"]))) {
      inputIndex += 1
      const attrs = element.attributes
      const fieldKey = readAttribute(attrs, "name")
        || readAttribute(attrs, "id")
        || `${sourceRoute || normalizedPath}:field-${inputIndex}`

      if (hasBooleanAttribute(attrs, "required")) {
        pushValidationRule(rules, {
          id: `${normalizedPath}:${fieldKey}:required`,
          sourceFile: normalizedPath,
          fieldKey,
          rule: "required",
          value: true,
          provenance: "derived",
        })
      }

      const inputType = readAttribute(attrs, "type")
      if (inputType) {
        pushValidationRule(rules, {
          id: `${normalizedPath}:${fieldKey}:inputType`,
          sourceFile: normalizedPath,
          fieldKey,
          rule: "inputType",
          value: inputType,
          provenance: "derived",
        })
      }

      const minLength = readAttributeValue(attrs, "minLength")
      if (minLength !== null) {
        pushValidationRule(rules, {
          id: `${normalizedPath}:${fieldKey}:minLength`,
          sourceFile: normalizedPath,
          fieldKey,
          rule: "minLength",
          value: minLength,
          provenance: "derived",
        })
      }

      const maxLength = readAttributeValue(attrs, "maxLength")
      if (maxLength !== null) {
        pushValidationRule(rules, {
          id: `${normalizedPath}:${fieldKey}:maxLength`,
          sourceFile: normalizedPath,
          fieldKey,
          rule: "maxLength",
          value: maxLength,
          provenance: "derived",
        })
      }

      const pattern = readAttribute(attrs, "pattern")
      if (pattern) {
        pushValidationRule(rules, {
          id: `${normalizedPath}:${fieldKey}:pattern`,
          sourceFile: normalizedPath,
          fieldKey,
          rule: "pattern",
          value: pattern,
          provenance: "derived",
        })
      }
    }
  }

  return [...rules.values()].sort((left, right) => left.id.localeCompare(right.id))
}

function collectInteractionContracts(
  files: ReadableInventoryFile[],
  routeFileMap: Map<string, string>,
): CodevalancheWorkspaceTier1InteractionContract[] {
  const interactions = new Map<string, CodevalancheWorkspaceTier1InteractionContract>()

  for (const file of files) {
    if (!file.path.endsWith(".tsx")) {
      continue
    }

    const normalizedPath = normalizePath(file.path)
    const sourceRoute = routeFileMap.get(normalizedPath) ?? inferRoutePath(normalizedPath)
    let navigationIndex = 0
    let formIndex = 0
    let pushIndex = 0

    for (const element of scanOpeningTags(file.content, new Set(["Link", "a"]))) {
      const attrs = element.attributes
      const href = readAttribute(attrs, "href")
      if (!href) continue
      navigationIndex += 1
      const closingTag = `</${element.tagName}>`
      const closingIndex = file.content.indexOf(closingTag, element.end)
      const innerText = closingIndex >= 0
        ? file.content.slice(element.end, closingIndex)
        : ""
      const triggerLabel = normalizeText(stripTags(innerText)) || null
      const id = `${normalizedPath}:navigation:${navigationIndex}:${href}`
      interactions.set(id, {
        id,
        sourceFile: normalizedPath,
        sourceRoute: sourceRoute ?? null,
        targetRoute: normalizeRouteTarget(href),
        triggerLabel,
        kind: "navigation",
        method: null,
        provenance: "derived",
      })
    }

    for (const element of scanOpeningTags(file.content, new Set(["form"]))) {
      formIndex += 1
      const attrs = element.attributes
      const action = readAttribute(attrs, "action")
      const method = (readAttribute(attrs, "method") || "get").toUpperCase()
      const id = `${normalizedPath}:form_submit:${formIndex}:${action || "current"}`
      interactions.set(id, {
        id,
        sourceFile: normalizedPath,
        sourceRoute: sourceRoute ?? null,
        targetRoute: normalizeRouteTarget(action),
        triggerLabel: null,
        kind: "form_submit",
        method,
        provenance: "derived",
      })
    }

    for (const match of file.content.matchAll(/router\.push\(\s*["'`]([^"'`]+)["'`]\s*\)/g)) {
      pushIndex += 1
      const target = match[1]
      const id = `${normalizedPath}:router_push:${pushIndex}:${target}`
      interactions.set(id, {
        id,
        sourceFile: normalizedPath,
        sourceRoute: sourceRoute ?? null,
        targetRoute: normalizeRouteTarget(target),
        triggerLabel: null,
        kind: "router_push",
        method: null,
        provenance: "derived",
      })
    }
  }

  return [...interactions.values()].sort((left, right) => left.id.localeCompare(right.id))
}

function collectContentEntries(
  files: ReadableInventoryFile[],
  routeFileMap: Map<string, string>,
): CodevalancheWorkspaceTier1ContentEntry[] {
  const entries = new Map<string, CodevalancheWorkspaceTier1ContentEntry>()

  for (const file of files) {
    if (!file.path.endsWith(".tsx") && !file.path.endsWith(".md")) {
      continue
    }

    const normalizedPath = normalizePath(file.path)
    const sourceRoute = routeFileMap.get(normalizedPath) ?? inferRoutePath(normalizedPath)

    if (file.path.endsWith(".md")) {
      let markdownIndex = 0
      for (const line of file.content.split(/\r?\n/)) {
        const value = normalizeText(line.replace(/^#+\s*/, ""))
        if (!value) continue
        markdownIndex += 1
        const key = buildContentKey(sourceRoute, "md", value, markdownIndex)
        entries.set(`${normalizedPath}:${key}`, {
          key,
          value,
          sourceFile: normalizedPath,
          sourceRoute: sourceRoute ?? null,
          tagName: "md",
          provenance: "derived",
        })
      }
      continue
    }

    const tagPattern = CONTENT_TAGS.join("|")
    const regex = new RegExp(`<(${tagPattern})\\b[^>]*>([\\s\\S]*?)<\\/\\1>`, "gi")
    const tagCounts = new Map<string, number>()

    for (const match of file.content.matchAll(regex)) {
      const tagName = match[1].toLowerCase()
      const rawText = stripTags(match[2]).replace(/\{[^}]+\}/g, " ")
      const value = normalizeText(rawText)
      if (!value || /[<>]/.test(value)) {
        continue
      }

      const nextIndex = (tagCounts.get(tagName) || 0) + 1
      tagCounts.set(tagName, nextIndex)
      const key = buildContentKey(sourceRoute, tagName, value, nextIndex)
      entries.set(`${normalizedPath}:${key}`, {
        key,
        value,
        sourceFile: normalizedPath,
        sourceRoute: sourceRoute ?? null,
        tagName,
        provenance: "derived",
      })
    }
  }

  return [...entries.values()].sort((left, right) => left.key.localeCompare(right.key))
}

function collectExportedNames(content: string) {
  const names = new Set<string>()

  for (const match of content.matchAll(/export\s+function\s+([A-Z][A-Za-z0-9_]*)/g)) {
    names.add(match[1])
  }

  for (const match of content.matchAll(/export\s+const\s+([A-Z][A-Za-z0-9_]*)/g)) {
    names.add(match[1])
  }

  return [...names]
}

function inferDefaultExportName(content: string) {
  const namedDefault = content.match(/export\s+default\s+function\s+([A-Za-z_][A-Za-z0-9_]*)/)
  if (namedDefault?.[1]) {
    return namedDefault[1]
  }

  return null
}

function inferComponentKind(
  normalizedPath: string,
  routePath: string | null,
): CodevalancheWorkspaceTier1Component["kind"] {
  if (routePath && normalizedPath.endsWith("/page.tsx")) {
    return "route_page"
  }
  if (routePath && normalizedPath.endsWith("/layout.tsx")) {
    return "route_layout"
  }
  if (normalizedPath.startsWith("components/")) {
    return "component"
  }
  return "module"
}

function inferRoutePath(filePath: string) {
  const normalizedPath = normalizePath(filePath)
  if (!/^app\/.+\/(?:page|layout)\.tsx$|^app\/(?:page|layout)\.tsx$/.test(normalizedPath)) {
    return null
  }

  const segments = normalizedPath.split("/")
  const routeSegments = segments
    .slice(1, -1)
    .filter((segment) => segment && !segment.startsWith("(") && !segment.startsWith("@"))

  return routeSegments.length === 0 ? "/" : `/${routeSegments.join("/")}`
}

const NON_BUSINESS_JSON_CONTRACT_FILES = new Set([
  ".eslintrc.json",
  ".prettierrc.json",
  "components.json",
  "jsconfig.json",
  "metadata.json",
  "next.config.json",
  "package-lock.json",
  "package.json",
  "pnpm-lock.yaml",
  "tsconfig.json",
])

function isJsonDataContractPath(normalizedPath: string) {
  const lowerPath = normalizedPath.toLowerCase()
  const fileName = basenameFromPath(lowerPath)
  if (NON_BUSINESS_JSON_CONTRACT_FILES.has(fileName)) {
    return false
  }

  return (
    /(^|\/)(contracts?|schemas?|data)(\/|$)/.test(lowerPath) ||
    /\.(contract|contracts|schema|schemas)\.json$/.test(lowerPath)
  )
}

function isTypeDataContractPath(normalizedPath: string) {
  const lowerPath = normalizedPath.toLowerCase()
  const fileName = basenameFromPath(lowerPath)
  if (lowerPath.endsWith(".d.ts")) {
    return false
  }
  if (/^app\/.*\/(?:page|layout|loading|error|not-found)\.tsx$/.test(lowerPath)) {
    return false
  }
  if (/^components\/ds\//.test(lowerPath)) {
    return false
  }
  if (/^components\//.test(lowerPath) && !/(contract|contracts|schema|schemas|data)/.test(lowerPath)) {
    return false
  }

  return (
    /(^|\/)(contracts?|schemas?|data)(\/|$)/.test(lowerPath) ||
    /(^|\/)(contracts?|schemas?|data)\.tsx?$/.test(lowerPath) ||
    /\.(contract|contracts|schema|schemas)\.tsx?$/.test(lowerPath) ||
    /(?:contract|contracts|schema|schemas)\.tsx?$/.test(fileName)
  )
}

function basenameFromPath(normalizedPath: string) {
  return normalizedPath.split("/").pop() || normalizedPath
}

function basenameWithoutExtension(normalizedPath: string, extension: string) {
  const fileName = basenameFromPath(normalizedPath)
  return fileName.endsWith(extension) ? fileName.slice(0, -extension.length) : fileName
}

function collectObjectFields(body: string): CodevalancheWorkspaceTier1DataContractField[] {
  const fields = new Map<string, CodevalancheWorkspaceTier1DataContractField>()
  for (const match of body.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)(\?)?\s*:\s*([^,\n;]+)/gm)) {
    const name = match[1]
    const optional = Boolean(match[2])
    const rawType = normalizeTypeExpression(match[3])
    fields.set(name, {
      name,
      rawType,
      required: !optional && !/\bundefined\b/.test(rawType),
      jsonSchema: buildJsonSchemaProperty(rawType),
    })
  }
  return [...fields.values()]
}

function collectJsonObjectFields(value: Record<string, unknown>): CodevalancheWorkspaceTier1DataContractField[] {
  return Object.entries(value).map(([name, fieldValue]) => {
    const rawType = inferJsonValueType(fieldValue)
    return {
      name,
      rawType,
      required: true,
      jsonSchema: buildJsonSchemaProperty(rawType),
    }
  })
}

function normalizeTypeExpression(value: string) {
  return value
    .trim()
    .replace(/,$/, "")
    .replace(/;$/, "")
}

function inferJsonValueType(value: unknown) {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  return typeof value
}

function buildJsonSchemaProperty(rawType: string): Record<string, unknown> {
  const type = rawType.trim()
  const lower = type.toLowerCase()
  const nullable = /\bnull\b/.test(lower)
  const optional = /\bundefined\b/.test(lower)
  const baseType = type.replace(/\bnull\b|\bundefined\b/gi, "").replace(/[|]/g, " ").trim()
  const jsonSchema = inferJsonSchemaForBaseType(baseType || lower)

  if (nullable || optional) {
    const inferredType = jsonSchema.type
    if (typeof inferredType === "string") {
      return {
        ...jsonSchema,
        type: [...new Set([inferredType, nullable ? "null" : null].filter(Boolean))],
      }
    }
  }

  return jsonSchema
}

function inferJsonSchemaForBaseType(type: string): Record<string, unknown> {
  const normalized = type.trim()
  const lower = normalized.toLowerCase()
  const stringLiteralValues = [...normalized.matchAll(/"([^"]+)"|'([^']+)'/g)]
    .map((match) => match[1] || match[2])
    .filter(Boolean)
  if (stringLiteralValues.length > 0) {
    return { type: "string", enum: [...new Set(stringLiteralValues)] }
  }
  if (/z\.string\(|^string$|^string\s*\[\]\s*$/.test(lower)) {
    if (/\[\]/.test(lower)) {
      return { type: "array", items: { type: "string" } }
    }
    return { type: "string" }
  }
  if (/z\.number\(|^number$/.test(lower)) {
    return { type: "number" }
  }
  if (/z\.boolean\(|^boolean$/.test(lower)) {
    return { type: "boolean" }
  }
  if (/z\.array\(|\[\]\s*$|^array$/.test(lower)) {
    return { type: "array", items: {} }
  }
  if (/z\.record\(|z\.object\(|^record<|^object$|^\{/.test(lower)) {
    return { type: "object", additionalProperties: true }
  }
  if (/^date$|z\.date\(/.test(lower)) {
    return { type: "string", format: "date-time" }
  }
  if (/^null$/.test(lower)) {
    return { type: "null" }
  }
  if (/^boolean$/.test(lower)) {
    return { type: "boolean" }
  }
  if (/^number$/.test(lower)) {
    return { type: "number" }
  }

  return {
    description: `Type could not be fully inferred from '${normalized}'.`,
    "x-codevalanche-unresolvedType": normalized,
  }
}

function pushValidationRule(
  rules: Map<string, CodevalancheWorkspaceTier1ValidationRule>,
  rule: CodevalancheWorkspaceTier1ValidationRule,
) {
  rules.set(rule.id, rule)
}

function readAttribute(attributes: string, attributeName: string) {
  const escapedName = escapeRegExp(attributeName)
  const quoted = attributes.match(
    new RegExp(`(?:^|\\s)${escapedName}\\s*=\\s*(["'\`])([\\s\\S]*?)\\1`, "i"),
  )
  if (quoted?.[2]) {
    return quoted[2].trim()
  }

  const expression = attributes.match(
    new RegExp(`(?:^|\\s)${escapedName}\\s*=\\s*{\\s*([^}]+?)\\s*}`, "i"),
  )
  if (expression?.[1]) {
    return expression[1].trim()
  }

  return null
}

function hasBooleanAttribute(attributes: string, attributeName: string) {
  const match = attributes.match(
    new RegExp(
      `(?:^|\\s)${escapeRegExp(attributeName)}(?:\\s*=\\s*(?:(["'\`])([\\s\\S]*?)\\1|{\\s*([^}]+?)\\s*}))?(?=\\s|/|$)`,
      "i",
    ),
  )
  if (!match) return false
  const value = (match[2] || match[3] || "").trim().toLowerCase()
  return value !== "false"
}

function collectBalancedObjectDeclarations(
  source: string,
  pattern: RegExp,
): Array<{ name: string; body: string }> {
  const declarations: Array<{ name: string; body: string }> = []
  for (const match of source.matchAll(pattern)) {
    if (match.index === undefined) continue
    const openingBrace = match.index + match[0].lastIndexOf("{")
    const closingBrace = findBalancedBraceEnd(source, openingBrace)
    if (closingBrace === null) continue
    declarations.push({
      name: match[1],
      body: source.slice(openingBrace + 1, closingBrace),
    })
  }
  return declarations
}

function findBalancedBraceEnd(source: string, openingBrace: number) {
  let depth = 0
  let quote: "'" | '"' | "`" | null = null
  let escaped = false

  for (let index = openingBrace; index < source.length; index += 1) {
    const character = source[index]
    if (quote) {
      if (escaped) {
        escaped = false
      } else if (character === "\\") {
        escaped = true
      } else if (character === quote) {
        quote = null
      }
      continue
    }
    if (character === "'" || character === '"' || character === "`") {
      quote = character
      continue
    }
    if (character === "{") depth += 1
    if (character === "}") {
      depth -= 1
      if (depth === 0) return index
    }
  }

  return null
}

function scanOpeningTags(
  source: string,
  allowedTags: ReadonlySet<string>,
): Array<{ tagName: string; attributes: string; start: number; end: number }> {
  const tags: Array<{ tagName: string; attributes: string; start: number; end: number }> = []
  const openingTag = /<([A-Za-z][A-Za-z0-9.]*)\b/g

  for (const match of source.matchAll(openingTag)) {
    if (match.index === undefined || !allowedTags.has(match[1])) continue
    let quote: "'" | '"' | "`" | null = null
    let escaped = false
    let expressionDepth = 0
    for (let index = match.index + match[0].length; index < source.length; index += 1) {
      const character = source[index]
      if (quote) {
        if (escaped) {
          escaped = false
        } else if (character === "\\") {
          escaped = true
        } else if (character === quote) {
          quote = null
        }
        continue
      }
      if (character === "'" || character === '"' || character === "`") {
        quote = character
        continue
      }
      if (character === "{") {
        expressionDepth += 1
        continue
      }
      if (character === "}") {
        expressionDepth = Math.max(0, expressionDepth - 1)
        continue
      }
      if (character === ">" && expressionDepth === 0) {
        tags.push({
          tagName: match[1],
          attributes: source.slice(match.index + match[0].length, index),
          start: match.index,
          end: index + 1,
        })
        break
      }
    }
  }

  return tags
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function readAttributeValue(attributes: string, attributeName: string) {
  const raw = readAttribute(attributes, attributeName)
  if (!raw) return null
  const numberValue = Number(raw)
  return Number.isFinite(numberValue) ? numberValue : raw
}

function normalizeRouteTarget(value: string | null) {
  if (!value) return null
  if (!value.startsWith("/")) {
    return null
  }
  return value
}

function buildContentKey(
  sourceRoute: string | null,
  tagName: string,
  value: string,
  index: number,
) {
  const routeSegment = sourceRoute === "/"
    ? "home"
    : (sourceRoute || "workspace")
      .replace(/^\//, "")
      .replace(/\//g, ".")
  const semanticSlug = slugify(value).slice(0, 40) || "entry"
  return `${routeSegment}.${tagName}.${semanticSlug}.${index}`
}

function normalizeText(value: string) {
  return value.replace(/\s+/g, " ").trim()
}

function stripTags(value: string) {
  return value.replace(/<[^>]+>/g, " ")
}

function slugify(value: string) {
  return value
    .toLowerCase()
    .replace(/&[a-z]+;/g, " ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

function toPascalCase(routePath: string) {
  const cleaned = routePath
    .replace(/^\//, "")
    .split("/")
    .filter(Boolean)
    .map((segment) => segment.replace(/[^a-z0-9]+/gi, " "))
    .join(" ")

  return `${cleaned || "Home"}`
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join("")
}

function normalizePath(value: string) {
  return value.replace(/\\/g, "/")
}

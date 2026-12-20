import { z } from "zod"
import { CodevalancheWorkspaceTemplateIdSchema } from "./shared.ts"

// Tier 1 extracted contract and report schemas.
const CodevalancheWorkspaceTier1ProvenanceSchema = z.enum([
  "derived",
  "assumed",
])

const CodevalancheWorkspaceTier1ComponentKindSchema = z.enum([
  "route_page",
  "route_layout",
  "component",
  "module",
])

const CodevalancheWorkspaceTier1ComponentSchema = z.object({
  id: z.string().min(1),
  sourceFile: z.string().min(1),
  exportedName: z.string().min(1),
  kind: CodevalancheWorkspaceTier1ComponentKindSchema,
  routePath: z.string().min(1).nullable(),
  provenance: CodevalancheWorkspaceTier1ProvenanceSchema,
})



export type CodevalancheWorkspaceTier1Component = z.infer<typeof CodevalancheWorkspaceTier1ComponentSchema>



const CodevalancheWorkspaceTier1DataContractKindSchema = z.enum([
  "interface",
  "type_literal",
  "zod_object",
  "json_object",
])

const CodevalancheWorkspaceTier1JsonSchemaPropertySchema = z.record(z.string(), z.unknown().optional())



const CodevalancheWorkspaceTier1DataContractFieldSchema = z.object({
  name: z.string().min(1),
  rawType: z.string().min(1),
  required: z.boolean(),
  jsonSchema: CodevalancheWorkspaceTier1JsonSchemaPropertySchema,
})



export type CodevalancheWorkspaceTier1DataContractField = z.infer<
  typeof CodevalancheWorkspaceTier1DataContractFieldSchema
>



const CodevalancheWorkspaceTier1DataContractSchema = z.object({
  id: z.string().min(1),
  sourceFile: z.string().min(1),
  contractName: z.string().min(1),
  kind: CodevalancheWorkspaceTier1DataContractKindSchema,
  fieldNames: z.array(z.string().min(1)),
  fields: z.array(CodevalancheWorkspaceTier1DataContractFieldSchema),
  provenance: CodevalancheWorkspaceTier1ProvenanceSchema,
})



export type CodevalancheWorkspaceTier1DataContract = z.infer<typeof CodevalancheWorkspaceTier1DataContractSchema>



const CodevalancheWorkspaceTier1JsonSchemaDocumentSchema = z.object({
  "$schema": z.literal("https://json-schema.org/draft/2020-12/schema"),
  "$id": z.string().min(1),
  title: z.string().min(1),
  type: z.literal("object"),
  properties: z.record(z.string(), CodevalancheWorkspaceTier1JsonSchemaPropertySchema),
  required: z.array(z.string().min(1)),
  additionalProperties: z.boolean(),
  "x-codevalanche": z.object({
    sourceFile: z.string().min(1),
    contractName: z.string().min(1),
    kind: CodevalancheWorkspaceTier1DataContractKindSchema,
    provenance: CodevalancheWorkspaceTier1ProvenanceSchema,
  }),
})



const CodevalancheWorkspaceTier1DataContractManifestSchema = z.object({
  format: z.literal("json-schema-2020-12"),
  schemaUrl: z.literal("https://json-schema.org/draft/2020-12/schema"),
  sourceOfTruth: z.literal("tier2_code"),
  schemaCount: z.number().int().nonnegative(),
  schemas: z.record(z.string(), CodevalancheWorkspaceTier1JsonSchemaDocumentSchema),
})

const CodevalancheWorkspaceTier1ValidationRuleValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
])



const CodevalancheWorkspaceTier1ValidationRuleSchema = z.object({
  id: z.string().min(1),
  sourceFile: z.string().min(1),
  fieldKey: z.string().min(1),
  rule: z.enum(["required", "minLength", "maxLength", "pattern", "inputType"]),
  value: CodevalancheWorkspaceTier1ValidationRuleValueSchema,
  provenance: CodevalancheWorkspaceTier1ProvenanceSchema,
})



export type CodevalancheWorkspaceTier1ValidationRule = z.infer<typeof CodevalancheWorkspaceTier1ValidationRuleSchema>



const CodevalancheWorkspaceTier1FlowRouteSchema = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
  sourceFile: z.string().min(1),
})

const CodevalancheWorkspaceTier1InteractionKindSchema = z.enum([
  "navigation",
  "form_submit",
  "router_push",
])

const CodevalancheWorkspaceTier1InteractionContractSchema = z.object({
  id: z.string().min(1),
  sourceFile: z.string().min(1),
  sourceRoute: z.string().min(1).nullable(),
  targetRoute: z.string().min(1).nullable(),
  triggerLabel: z.string().min(1).nullable(),
  kind: CodevalancheWorkspaceTier1InteractionKindSchema,
  method: z.string().min(1).nullable(),
  provenance: CodevalancheWorkspaceTier1ProvenanceSchema,
})



export type CodevalancheWorkspaceTier1InteractionContract = z.infer<typeof CodevalancheWorkspaceTier1InteractionContractSchema>



const CodevalancheWorkspaceTier1FlowTransitionSchema = z.object({
  id: z.string().min(1),
  fromRoute: z.string().min(1).nullable(),
  toRoute: z.string().min(1).nullable(),
  trigger: CodevalancheWorkspaceTier1InteractionKindSchema,
  label: z.string().min(1).nullable(),
  sourceFile: z.string().min(1),
})

const CodevalancheWorkspaceTier1XStateTransitionSchema = z.object({
  target: z.string().min(1),
  actions: z.array(z.string().min(1)),
  meta: z.object({
    interactionId: z.string().min(1),
    sourceFile: z.string().min(1),
    sourceRoute: z.string().min(1).nullable(),
    targetRoute: z.string().min(1).nullable(),
    trigger: CodevalancheWorkspaceTier1InteractionKindSchema,
    label: z.string().min(1).nullable(),
    method: z.string().min(1).nullable(),
  }),
})



const CodevalancheWorkspaceTier1XStateStateSchema = z.object({
  meta: z.object({
    routePath: z.string().min(1),
    sourceFile: z.string().min(1),
    routeId: z.string().min(1),
  }),
  type: z.enum(["atomic", "final"]),
  on: z.record(z.string(), z.array(CodevalancheWorkspaceTier1XStateTransitionSchema)),
})



const CodevalancheWorkspaceTier1XStateMachineSchema = z.object({
  id: z.string().min(1),
  initial: z.string().min(1).nullable(),
  predictableActionArguments: z.literal(true),
  states: z.record(z.string(), CodevalancheWorkspaceTier1XStateStateSchema),
})



const CodevalancheWorkspaceTier1FlowModelSchema = z.object({
  routes: z.array(CodevalancheWorkspaceTier1FlowRouteSchema),
  transitions: z.array(CodevalancheWorkspaceTier1FlowTransitionSchema),
  initialRoute: z.string().min(1).nullable(),
  xstate: CodevalancheWorkspaceTier1XStateMachineSchema,
})

const CodevalancheWorkspaceTier1ContentEntrySchema = z.object({
  key: z.string().min(1),
  value: z.string().min(1),
  sourceFile: z.string().min(1),
  sourceRoute: z.string().min(1).nullable(),
  tagName: z.string().min(1),
  provenance: CodevalancheWorkspaceTier1ProvenanceSchema,
})



export type CodevalancheWorkspaceTier1ContentEntry = z.infer<typeof CodevalancheWorkspaceTier1ContentEntrySchema>



const CodevalancheWorkspaceTier1ContentModelSchema = z.object({
  keyFormat: z.string().min(1),
  entries: z.array(CodevalancheWorkspaceTier1ContentEntrySchema),
})

const CodevalancheWorkspaceTier1PlatformTargetSchema = z.object({
  platform: z.enum(["web", "webview", "native"]),
  status: z.enum(["supported", "planned"]),
  notes: z.string().min(1).nullable(),
})

export const CodevalancheWorkspaceTier1SummarySchema = z.object({
  componentCount: z.number().int().nonnegative(),
  dataContractCount: z.number().int().nonnegative(),
  validationRuleCount: z.number().int().nonnegative(),
  routeCount: z.number().int().nonnegative(),
  transitionCount: z.number().int().nonnegative(),
  contentEntryCount: z.number().int().nonnegative(),
  interactionCount: z.number().int().nonnegative(),
  warnings: z.array(z.string().min(1)),
})



export type CodevalancheWorkspaceTier1Summary = z.infer<typeof CodevalancheWorkspaceTier1SummarySchema>



const CodevalancheWorkspaceTier1ReportSchema = z.object({
  workspaceId: z.string().min(1),
  workspaceName: z.string().min(1),
  templateId: CodevalancheWorkspaceTemplateIdSchema,
  sourceOfTruth: z.literal("tier2_code"),
  extractionVersion: z.string().min(1),
  summary: CodevalancheWorkspaceTier1SummarySchema,
  components: z.array(CodevalancheWorkspaceTier1ComponentSchema),
  dataContracts: z.array(CodevalancheWorkspaceTier1DataContractSchema),
  dataContractManifest: CodevalancheWorkspaceTier1DataContractManifestSchema,
  validationRules: z.array(CodevalancheWorkspaceTier1ValidationRuleSchema),
  flowModel: CodevalancheWorkspaceTier1FlowModelSchema,
  contentModel: CodevalancheWorkspaceTier1ContentModelSchema,
  interactionContracts: z.array(CodevalancheWorkspaceTier1InteractionContractSchema),
  platformTargets: z.array(CodevalancheWorkspaceTier1PlatformTargetSchema),
  generatedAt: z.string().datetime(),
})



export type CodevalancheWorkspaceTier1Report = z.infer<typeof CodevalancheWorkspaceTier1ReportSchema>

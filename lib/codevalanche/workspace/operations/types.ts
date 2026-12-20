import { z } from "zod"

const componentSelectorPattern = /^component:[A-Za-z][A-Za-z0-9_.]*(?:\[(?:0|[1-9]\d*)])?$/
const idSelectorPattern = /^id:[^\s"'`{}<>]+$/
const nameSelectorPattern = /^name:[^\s"'`{}<>]+$/
const forSelectorPattern = /^for:[^\s"'`{}<>]+$/
const testIdSelectorPattern = /^testid:[^\r\n]+$/
const classSelectorPattern = /^class:[A-Za-z_-][A-Za-z0-9_-]*$/
const textSelectorPattern = /^text:[\s\S]{1,200}$/
const localeHintPattern = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/
const jsxLikeTextValuePattern = /<\/?[A-Za-z][A-Za-z0-9_.:-]*(?:\s|>|\/>)/

const selectorMessage = "Unsupported operation selector. Use component:Name, component:Name[0], id:value, name:value, for:value, testid:value, or class:token. text:Exact copy is only valid for EditText."
const editTextValueMessage = "EditText value cannot contain JSX or component markup. Use InsertComponent, RemoveComponent, EditProps, or AddImport for structural UI changes."

export const JsxOperationSelectorSchema = z.string().min(1).max(240).refine((value) =>
  componentSelectorPattern.test(value) ||
  idSelectorPattern.test(value) ||
  nameSelectorPattern.test(value) ||
  forSelectorPattern.test(value) ||
  testIdSelectorPattern.test(value) ||
  classSelectorPattern.test(value),
selectorMessage)

export const TextOperationSelectorSchema = z.string().min(1).max(240).refine((value) =>
  componentSelectorPattern.test(value) ||
  idSelectorPattern.test(value) ||
  nameSelectorPattern.test(value) ||
  forSelectorPattern.test(value) ||
  testIdSelectorPattern.test(value) ||
  classSelectorPattern.test(value) ||
  textSelectorPattern.test(value),
selectorMessage)

const OperationPositionSchema = z.enum(["inside-end", "before", "after"])

const OperationPrimitiveValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
])

export const CodevalancheOperationSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("EditText"),
    path: z.string().min(1),
    nodeSelector: TextOperationSelectorSchema,
    value: z.string().refine((value) => !jsxLikeTextValuePattern.test(value), editTextValueMessage),
    locale: z.string().min(2).max(35).regex(localeHintPattern).optional(),
  }).strict(),
  z.object({
    kind: z.literal("EditProps"),
    path: z.string().min(1),
    nodeSelector: JsxOperationSelectorSchema,
    props: z.record(z.string(), OperationPrimitiveValueSchema),
  }).strict(),
  z.object({
    kind: z.literal("InsertComponent"),
    path: z.string().min(1),
    anchor: z.object({
      selector: JsxOperationSelectorSchema,
      position: OperationPositionSchema.prefault("inside-end"),
    }).strict(),
    component: z.string().min(1),
  }).strict(),
  z.object({
    kind: z.literal("RemoveComponent"),
    path: z.string().min(1),
    nodeSelector: JsxOperationSelectorSchema,
  }).strict(),
  z.object({
    kind: z.literal("MoveComponent"),
    path: z.string().min(1),
    fromSelector: JsxOperationSelectorSchema,
    toSelector: JsxOperationSelectorSchema,
    position: OperationPositionSchema.prefault("inside-end"),
  }).strict(),
  z.object({
    kind: z.literal("AddImport"),
    path: z.string().min(1),
    import: z.object({
      moduleSpecifier: z.string().min(1),
      namedImports: z.array(z.string().min(1)).prefault([]),
      defaultImport: z.string().min(1).optional(),
    }).strict(),
  }).strict(),
  z.object({
    kind: z.literal("RenameSymbol"),
    path: z.string().min(1),
    from: z.string().min(1),
    to: z.string().min(1),
  }).strict(),
  z.object({
    kind: z.literal("CreateRoute"),
    route: z.string().min(1),
    component: z.string().min(1),
  }).strict(),
  z.object({
    kind: z.literal("UpdateValidationRule"),
    path: z.string().min(1),
    ruleSelector: z.string().min(1),
    value: z.string(),
  }).strict(),
  z.object({
    kind: z.literal("ScaffoldFile"),
    path: z.string().min(1),
    content: z.string(),
    overwrite: z.boolean().prefault(false),
  }).strict(),
])

export type CodevalancheOperation = z.infer<typeof CodevalancheOperationSchema>

const CodevalancheOperationInverseSchema = z.object({
  kind: z.literal("RestoreFile"),
  path: z.string().min(1),
  content: z.string().nullable(),
}).strict()

export type CodevalancheOperationInverse = z.infer<typeof CodevalancheOperationInverseSchema>

export type OperationStatus = "applied" | "rejected"

export type OperationResult = {
  id: string
  kind: CodevalancheOperation["kind"]
  path: string
  status: OperationStatus
  reason: string
}

type PreconditionReport = {
  ok: boolean
  results: OperationResult[]
}

type OperationFilePlan = {
  relativePath: string
  previousContent: string | null
  nextContent: string | null
}

type OperationPlanResult =
  | {
    ok: true
    operationRunId: string
    summary: string
    files: OperationFilePlan[]
    changedPaths: string[]
    operationResults: OperationResult[]
    inverseOperations: CodevalancheOperationInverse[]
  }
  | {
    ok: false
    operationRunId: string
    summary: string
    changedPaths: string[]
    operationResults: OperationResult[]
    inverseOperations: CodevalancheOperationInverse[]
  }

export interface OperationEngine {
  planOperations(input: {
    workspaceId: string
    operations: CodevalancheOperation[]
    operationRunId?: string
  }): Promise<OperationPlanResult>
  validatePreconditions(input: {
    workspaceId: string
    operations: CodevalancheOperation[]
  }): Promise<PreconditionReport>
  invertOperations(input: {
    files: OperationFilePlan[]
  }): CodevalancheOperationInverse[]
}

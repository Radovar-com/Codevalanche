// Project only the fields needed to identify the public view and rows.
// The owner retains all evidence and its existing interpretation.
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { readSerdeStructFields } from "./serde-struct-fields.mjs"
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"
import { oneOf, rustRows } from "./rust-ts-rows.mjs"

export const output = "lib/generated/contracts/workspace-routes/provider-displays.ts"

/** The same views as types, with the words and versions their owners write. */
function renderProviderRows(read) {
  const owner = "desktop/native/rust/codevalanche-ai-connections/src/"
  // The owner's tests stand after its code and may spell values the product never writes.
  const code = path => stripRustComments(read(owner + path).replaceAll("\r", "")).split("#[cfg(test)]\nmod ")[0]
  const words = (source, pattern) => [...new Set([...source.matchAll(pattern)].map(match => match[1]))]
  const inventory = rustRows(read(owner + "models/inventory/display.rs"), "runtime inventory", {
    PublicFields: "Settings", RuntimeInventoryAge: "InventoryAge", InventoryRow: "Row",
  })
  const only = (values, what) => {
    inventory.need(values.length === 1, what)
    return values[0]
  }
  const store = code("models/inventory.rs"), projection = code("models/projection.rs")
  const sources = [...new Set([...words(projection, /"freshness":\{"source":"(\w+)"/gu),
    ...words(store, /\bmark\([^()]*, "(\w+)"\)/gu), ...words(store, /\bsource(?:: | = )"(\w+)"/gu)])]
  inventory.need(sources.length > 1, "freshness sources")
  const age = only(words(store + projection, /"ttlMs":([\d_]+)/gu), "one lifetime").replaceAll("_", "")
  const inventorySchema = only(words(projection, /"schema":"([^"]+)"/gu), "one inventory version")
  const settings = inventory.need(/"settings":\{("source":settings\.source.+?)\}\},"providers"/u.exec(projection)?.[1], "settings writer")
  const [outer, authority] = inventory.need(/^(.+),"authority":\{(.+)$/u.exec(settings), "settings authority").slice(1)
  const keys = text => words(text, /"(\w+)":/gu)
  const qualification = rustRows(read(owner + "qualification/display.rs"), "tool qualification", { QualificationRow: "Row" })
  const reportSchema = only(words(code("qualification/provider_discovery.rs"), /"schema":"(codevalanche\.desktop\.cli-qualification@\d+)"/gu), "one report version")
  const discovery = rustRows(read("desktop/native/rust/codevalanche-cli-discovery/src/lib.rs"), "tool discovery", {
    DiscoverySource: "DiscoverySource", DiscoveryCandidate: "DiscoveryCandidate",
  })
  // The report hands on the discovery the crate made, field by field.
  const handed = code("qualification/provider_discovery.rs")
  for (const [key, field] of [["discoverySource", "source"], ["discoveryTrail", "trail"]]) {
    discovery.need(handed.includes('"' + key + '":os.discovery.' + field), key + " writer")
  }
  const found = discovery.fields("DiscoveryResult")
  const member = field => discovery.type(discovery.need(found.find(item => item.field === field), "result " + field).type)
  return [
    inventory.row("RuntimeInventoryAge", { as: "InventoryAge", exported: false, narrow: { source: oneOf(sources), ttlMs: age } }),
    "type InventorySettings = Readonly<Record<" + oneOf(keys(outer)) + ", unknown>> & {",
    "  readonly authority: Readonly<Record<" + oneOf(keys(authority)) + ", unknown>>",
    "}",
    inventory.row("InventoryRow", { exported: false }),
    inventory.row("InventoryDisplay", { as: "RuntimeInventory<Settings extends InventorySettings, Row extends InventoryRow>", narrow: { schema: JSON.stringify(inventorySchema) } }),
    qualification.row("QualificationRow", { exported: false }),
    qualification.row("QualificationDisplay", { as: "QualificationReport<Row extends QualificationRow>", narrow: { schema: JSON.stringify(reportSchema) } }),
    "/** Where a tool was looked for, in the order the crate declares. */",
    "export type DiscoverySource = " + oneOf(discovery.values("DiscoverySource")),
    discovery.row("DiscoveryCandidate", { exported: false }),
    "/** The part of a discovery that a report row carries. */",
    "export type ReportedDiscovery = {",
    "  readonly discoverySource: " + member("source"),
    "  readonly discoveryTrail: " + member("trail"),
    "}",
  ].join("\n")
}

function renderProviderDisplays(read) {
  const view = path => read("desktop/native/rust/codevalanche-ai-connections/src/" + path + "/display.rs")
    .replaceAll("\r", "").replaceAll("    #[serde(flatten)]\n    pub other: PublicFields,\n", "")
  const inventory = view("models/inventory")
  const qualification = view("qualification")
  const fields = (source, name) => readSerdeStructFields(source, name, {
    context: "provider display",
    renderType(type) {
      const field = {
        bool: "z.boolean()", String: "z.string()", InventoryFailure: "z.string()", u64: "z.number().int().nonnegative()",
        PublicFields: "z.looseObject({})", RuntimeInventoryAge: "freshness",
        "Vec<InventoryRow>": "z.array(inventoryRow)", InventoryDisplay: "inventoryDisplay",
        "Vec<QualificationRow>": "z.array(qualificationRow)", QualificationDisplay: "qualificationDisplay",
        "Option<QualificationDisplay>": "qualificationDisplay.nullable()",
      }[type]
      if (!field) throw Error("Unsupported provider display field " + type)
      return field
    },
  }).map(([key, schema]) => key + ": " + schema).join(", ")
  return `// Generated by scripts/contracts/generate-provider-displays.mjs. Do not edit.
import { z } from "zod"

${renderProviderRows(read)}

const success = { ok: z.literal(true), error: z.null().optional(), errorInfo: z.never().optional() }
export const inventoryStatus = ${readRustConstant(inventory, "INVENTORY_OK").value}
const inventoryRow = z.looseObject({ ${fields(inventory, "InventoryRow")} })
const freshness = z.looseObject({ ${fields(inventory, "RuntimeInventoryAge")} }).partial()
const inventoryDisplay = z.looseObject({ ${fields(inventory, "InventoryDisplay")} })
export const inventoryReply = z.object({ ${fields(inventory, "InventoryReply")} }).extend(success)
export const inventoryFailure = z.object({ ${fields(inventory, "RuntimeInventoryRefused")} })
  .extend({ ok: z.literal(false), inventory: z.never().nullish() })

export const qualificationStatus = ${readRustConstant(qualification, "QUALIFICATION_OK").value}
export const qualificationFailed = ${readRustConstant(qualification, "QUALIFICATION_FAILED").value}
const qualificationRow = z.looseObject({ ${fields(qualification, "QualificationRow")} })
const qualificationDisplay = z.looseObject({ ${fields(qualification, "QualificationDisplay")} })
export const qualificationReply = z.object({ ${fields(qualification, "QualificationReply")} }).extend(success)
export const qualificationFailure = z.object({ ${fields(qualification, "QualificationFailure")} })
  .extend({ ok: z.literal(false), report: z.null() })
`
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8")
  const result = renderProviderDisplays(read)
  if (process.argv.includes("--check")) {
    if (read(output).replaceAll("\r", "") !== result) throw Error("Stale " + output)
  } else writeFileSync(new URL("../../" + output, import.meta.url), result)
}

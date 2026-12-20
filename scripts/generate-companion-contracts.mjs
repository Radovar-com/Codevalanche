import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import Ajv from "ajv"
import standalone from "ajv/dist/standalone/index.js"
import { emitCompanionType } from "./companion-contract-types.mjs"
import { addCompanionJsonKeyword, projectCompanionRuntimeSchema } from "./companion-contract-json.mjs"
export { emitCompanionType }

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
const header = "// Generated from desktop/bridge/companionProtocol.schema.json; do not edit.\n"
const hash = text => createHash("sha256").update(text).digest("hex")

export function buildCompanionArtifacts(root = repositoryRoot) {
  const schemaText = readFileSync(path.join(root, "desktop/bridge/companionProtocol.schema.json"), "utf8").replace(/\r\n/g, "\n")
  const schema = JSON.parse(schemaText)
  if (JSON.parse(readFileSync(path.join(root, "node_modules/ajv/package.json"))).version !== "8.20.0") throw new Error("Ajv 8.20.0 required")
  const names = Object.keys(schema.$defs).sort()
  const ajv = new Ajv({ strict: true, strictRequired: false, strictNumbers: true, unicode: false, unicodeRegExp: false, allErrors: false, code: { source: true, esm: true, lines: false, optimize: true } })
  for (const keyword of ["companionBridgeProtocolVersion", "x-companion-capabilities", "x-wire-routes", "x-typescript-type"]) ajv.addKeyword(keyword)
  addCompanionJsonKeyword(ajv)
  ajv.addSchema(projectCompanionRuntimeSchema(schema))
  const exports = {}
  for (const name of names) {
    const id = `${schema.$id}#/$defs/${name}`
    ajv.getSchema(id)
    exports[`validate${name}`] = id
    for (const property of Object.keys(schema.$defs[name].properties || {})) {
      const fieldId = `${id}/properties/${property}`
      ajv.getSchema(fieldId)
      exports[`validate${name}${property[0].toUpperCase()}${property.slice(1)}`] = fieldId
    }
  }
  const validators = header + standalone(ajv, exports)
  // Audit the whole runtime closure. No runtime imports are necessary or allowed.
  if (/\b(?:require|import|eval|Function|process|Buffer|global|globalThis)\b|node:/.test(validators)) throw new Error("Nonportable standalone validator dependency")
  const declarations = header + names.map(name => `export type ${name} = ${emitCompanionType(schema.$defs[name], schema.$defs)};`).join("\n") + "\n"
  const validatorDeclarations = header + `import type { ${names.join(", ")} } from "./companionContracts";\n` + names.flatMap(name => [
    `export declare function validate${name}(value: unknown): value is ${name};`,
    ...Object.keys(schema.$defs[name].properties || {}).map(property => `export declare function validate${name}${property[0].toUpperCase()}${property.slice(1)}(value: unknown): value is ${name}[${JSON.stringify(property)}];`),
  ]).join("\n") + "\n"
  const protocol = { companionBridgeProtocolVersion: schema.companionBridgeProtocolVersion, ...schema["x-companion-capabilities"] }
  if (!ajv.getSchema(`${schema.$id}#/$defs/CompanionProtocolMetadata`)(protocol)) throw new Error("Invalid canonical companion capability advertisement")
  const contract = JSON.stringify(protocol, null, 2) + "\n"
  const constants = { COMPANION_BRIDGE_PROTOCOL_VERSION: schema.companionBridgeProtocolVersion, COMPANION_RECOVERY_DECISIONS: schema.$defs.CompanionRecoveryDecision.enum, COMPANION_NATIVE_PERMISSION_CONTRACT_IDS: schema.$defs.CompanionNativePermissionContractId.enum, COMPANION_NATIVE_APPROVAL_SCOPES: schema.$defs.CompanionNativeApprovalScope.enum, COMPANION_ATTACHMENT_COUNT_LIMIT: schema.$defs.CompanionRunStartInput.properties.attachmentIds.maxItems, COMPANION_MODEL_CHOICE_FIELDS: Object.keys(schema.$defs.CompanionModelChoice.properties), COMPANION_PUSH_TOKEN_PLATFORMS: schema.$defs.CompanionPushTokenPlatform.enum, COMPANION_PUSH_TOKEN_PATTERN: schema.$defs.CompanionPushToken.pattern }
  const constantsJs = header + Object.entries(constants).map(([name,value]) => `export const ${name} = ${JSON.stringify(value)};`).join("\n") + "\n"
  const constantsDts = Object.entries(constants).map(([name,value]) => `export declare const ${name}: ${Array.isArray(value) ? `readonly [${value.map(JSON.stringify).join(", ")}]` : JSON.stringify(value)};`).join("\n") + "\n"
  const recoveryType = header + `export type CodevalancheClientRecoveryDecision = ${emitCompanionType(schema.$defs.CompanionRecoveryDecision, schema.$defs)};\n`
  const files = { "companionContracts.js": constantsJs, "companionContracts.d.ts": declarations + constantsDts, "companionValidators.js": validators, "companionValidators.d.ts": validatorDeclarations, "companionProtocol.schema.json": schemaText, "companionProtocol.contract.json": contract, "companionClientRecovery.contract.d.ts": recoveryType }
  files["companionContract.manifest.json"] = JSON.stringify({ format: "codevalanche.companion-contract@1", source: "desktop/bridge/companionProtocol.schema.json", schemaSha256: hash(schemaText), ajv: "8.20.0", artifacts: Object.fromEntries(Object.entries(files).map(([name,content]) => [name, hash(content)])) }, null, 2) + "\n"
  return files
}

export function writeOrCheckCompanionArtifacts(files, outputDir, check) {
  if (!check) mkdirSync(outputDir, { recursive: true })
  for (const [name, expected] of Object.entries(files)) {
    const target = path.join(outputDir, name)
    if (check) {
      let actual
      try { actual = readFileSync(target, "utf8").replace(/\r\n/g, "\n") } catch { throw new Error(`Companion contract drift: missing ${target}`) }
      if (actual !== expected) throw new Error(`Companion contract drift: ${target}`)
    } else writeFileSync(target, expected)
  }
}

function main() {
  const args = process.argv.slice(2)
  const value = flag => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1] }
  const check = args.includes("--check")
  const files = buildCompanionArtifacts()
  const output = value("--output-dir") || path.join(repositoryRoot, "desktop/bridge/generated")
  writeOrCheckCompanionArtifacts(files, output, check)
  const desktopProtocol = path.join(repositoryRoot, "desktop/bridge/companionProtocol.contract.json")
  if (check) { if (readFileSync(desktopProtocol, "utf8").replace(/\r\n/g, "\n") !== files["companionProtocol.contract.json"]) throw new Error(`Companion contract drift: ${desktopProtocol}`) }
  else writeFileSync(desktopProtocol, files["companionProtocol.contract.json"])
  const recovery = path.join(repositoryRoot, "lib/client-runtime/companionClientRecovery.contract.d.ts")
  if (check) { if (readFileSync(recovery, "utf8").replace(/\r\n/g, "\n") !== files["companionClientRecovery.contract.d.ts"]) throw new Error(`Companion contract drift: ${recovery}`) }
  else writeFileSync(recovery, files["companionClientRecovery.contract.d.ts"])
  const mobile = value("--mobile-root")
  if (mobile) {
    writeOrCheckCompanionArtifacts(files, path.join(mobile, "src/features/transport/generated"), check)
    const target = path.join(mobile, "src/features/transport/companionProtocol.contract.json")
    if (check) { if (readFileSync(target,"utf8").replace(/\r\n/g,"\n") !== files["companionProtocol.contract.json"]) throw new Error(`Companion contract drift: ${target}`) }
    else writeFileSync(target, files["companionProtocol.contract.json"])
    const mobileRecovery = path.join(mobile, "src/features/client-runtime/companionClientRecovery.contract.d.ts")
    if (check) { if (readFileSync(mobileRecovery, "utf8").replace(/\r\n/g, "\n") !== files["companionClientRecovery.contract.d.ts"]) throw new Error(`Companion contract drift: ${mobileRecovery}`) }
    else writeFileSync(mobileRecovery, files["companionClientRecovery.contract.d.ts"])
  }
  console.log(`Companion contracts: ${check ? "checked" : "generated"} ${Object.keys(files).length} artifacts${mobile ? " in both repositories" : ""}`)
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() } catch (error) { console.error(error.message); process.exitCode = 1 }
}

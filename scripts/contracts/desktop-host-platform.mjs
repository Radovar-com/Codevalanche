// The appearance module consumes compiled receipts. Only the unrelated disabled material uses source extraction.
import { shellReply } from "./desktop-host-shell-replies.mjs"
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

const need = (condition, name) => {
  if (!condition) throw new Error("Desktop platform: " + name)
  return condition
}
const constant = (source, name) => readRustConstant(source, name).value
const native = "desktop/src-tauri/src/"

export function desktopPlatformContract(read, bridge) {
  const rust = file => stripRustComments(read(native + file + ".rs")).split("#[cfg(test)]")[0]
  const validator = rust("commands/platform")
  const producer = rust("commands/authorities/platform")
  const shim = rust("host_bridge")
  const signatures = new Map()
  for (const [command, path, call, result] of [
    ["app_icon_get", "appIcon.get", "get: () => noArgs('app_icon_get')", "{ iconId: CodevalancheAppIconId } | PlatformFailure"],
    ["app_icon_set", "appIcon.set", "set: (iconId) => call('app_icon_set', { iconId })", "DesktopIconChange | PlatformFailure"],
    ["get_build_info", "getBuildInfo", "getBuildInfo: () => noArgs('get_build_info')", "DesktopBuildInfo | BuildFailure"],
  ]) {
    need(shim.includes(command + ' => ("' + path + '", HostGroup::Platform)') && bridge.includes(call), command)
    signatures.set(command, { request: "null", result })
  }
  signatures.get("app_icon_set").request = "DesktopIconRequest"
  signatures.set("app_icon_set_badge", { request: "DesktopBadgeRequest", result: "DesktopBadgeResult" })

  // Disabled capability. Only the request has an active Rust validator.
  const materials = constant(validator, "MATERIALS")
  const material = validator.replace(/\s+/gu, " ")
  need(material.includes('"windowMaterial.set" => { let object = exact_object( request, &["material", "backgroundColor"], &[], REQUEST_INVALID, )?; enum_field(object, "material", MATERIALS, REQUEST_INVALID)?; match object.get("backgroundColor").and_then(Value::as_str) { Some(color) if is_lower_hex_color(color) => Ok(()), _ => Err(Refusal(REQUEST_INVALID)), } }'), "material fields")
  need(material.includes("fn is_lower_hex_color(value: &str) -> bool { value.len() == 7 && value.starts_with('#') && value[1..] .bytes() .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()) }"), "material color")
  need(bridge.includes("windowMaterial: false,") &&
    bridge.includes("const answer = call('window_material_set', { material, backgroundColor })") &&
    producer.includes('"windowMaterial.set" => "window_material_not_implemented"'), "inactive material")
  need(materials.length > 0 && materials.length === new Set(materials).size &&
    materials.every(value => typeof value === "string" && value.length), "material variants")
  const variants = materials.map(value => JSON.stringify(value)).join(" | ")
  // This is the native invoke result. The disabled Studio setter returns
  // undefined and never exposes this envelope to its caller.
  const invoke = need(producer.split("pub fn invoke(&self, path: &str, request: &Value) -> Value {")[1]?.split("\n    }")[0],
    "material authority")
  const arms = [...invoke.matchAll(/^ {12}(\S.*?) => /gmu)].map(match => match[1])
  const fallback = 'other => json!({ "ok": false, "error": refusal_code(other) }), }'
  const refusal = need(/"windowMaterial\.set" => "(\w+)"/u.exec(producer), "material refusal")[1]
  need(invoke.trimStart().startsWith("match path {") && invoke.includes('"windowMaterial.set" => WindowMaterial::send(Refused::new(refusal_code(path)))') &&
    arms.filter(arm => arm === '"windowMaterial.set"').length === 1 &&
    arms.length > 1 && arms.at(-1) === "other" && arms.slice(0, -1).every(arm => /^"[\w.]+"$/u.test(arm)) &&
    invoke.replace(/\s+/gu, " ").trimEnd().endsWith(fallback), "material fallback")
  const registered = stripRustComments(read(native + "commands/authorities/mod.rs"))
    .split("pub fn register_all(")[1]?.split("\n}")[0]?.replace(/\s+/gu, " ")
  need(registered?.includes("authorities.register( HostGroup::Platform, Arc::new(move |path: &str, request: &Value| platform_authority.invoke(path, request)), )") &&
    shim.includes("HostGroup::Platform => platform::dispatch(&authority, path, &request)") &&
    shim.includes('json!({ "ok": false, "error": error })') && shim.includes("return refusal(AUTHORITY_UNAVAILABLE);") &&
    rust("commands/validation").includes('serde_json::json!({ "ok": false, "error": self.0 })') &&
    material.includes("if let Err(refusal) = validate_request(path, request) { return refusal.to_value(); } " +
      "let response = authority.invoke(path, request); match validate_response(path, &response) { " +
      "Ok(()) => response, Err(refusal) => refusal.to_value(), }"), "material transport")
  signatures.set("window_material_set", {
    request: "{ material: " + variants + "; backgroundColor: string }",
    result: "WindowMaterialNativeFailure",
  })

  return { signatures, lines: [
    'import type { CodevalancheAppIconId } from "../../../ui/codevalanche-app-icon.ts"',
    'import type { DesktopIconRequest, DesktopIconChange, PlatformFailure, DesktopBuildInfo, BuildFailure, DesktopBadgeRequest, DesktopBadgeResult } from "../../../desktop/codevalancheDesktopAppearanceContract.ts"',
    'export type { DesktopBuildInfo }',
    'export { desktopAppIconSurfaces, invokeDesktopIconGet, invokeDesktopIconSet, invokeDesktopBuildInfo } from "../../../desktop/codevalancheDesktopAppearanceContract.ts"',
    "type WindowMaterialNativeFailure = PlatformFailure | " + shellReply(read, "WindowMaterial", JSON.stringify(refusal)),
  ] }
}

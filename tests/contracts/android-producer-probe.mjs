import { readRustConstant, stripRustComments } from "../../scripts/contracts/wire-constant-readers.mjs"

// Only the historical source mutation test uses this probe. It does not generate TypeScript.

function need(value, detail) {
  if (!value) throw new Error("Android status: " + detail)
  return value
}
const compact = input => input.replace(/\s+/g, " ")
const constant = (source, name) => readRustConstant(source, name).value

// Only GET without stream=1. The mutation replies and stream have different payloads.
export function inspectAndroidProducer(read) {
  const rust = file => stripRustComments(read("desktop/native/rust/codevalanche-device-preview/src/android/" + file + ".rs"))
  const shell = compact(stripRustComments(read("desktop/src-tauri/src/native_route_android_device.rs")))
  const route = compact(rust("route")), service = compact(rust("service")), sdk = rust("sdk")
  const replies = compact(stripRustComments(read("desktop/native/rust/codevalanche-device-preview/src/preview_replies.rs")))
  const source = rust("contracts"), contracts = compact(source)
  need(shell.includes('const PREFIX: &str = "/api/codevalanche/workspaces/";') &&
    shell.includes('const SUFFIX: &str = "/android-device";') && shell.includes("path.strip_prefix(PREFIX)?.strip_suffix(SUFFIX)?") &&
    shell.includes('if *request.method == Method::GET { route::get(&self.service, &call) }') &&
    route.includes('query_value(request.query, "expectedWorkspaceId")') && route.includes('query_value(request.query, "conversationId")') &&
    route.includes('match scope_for(service, request) { Ok(scope) => reply::status::<AndroidRead>(scope.status()), Err(error) => failure(&error), }') &&
    replies.includes('status: StatusData => "status"') && replies.includes('code: &\'static str => "code"'), "GET")
  const failure = need(/let status = if matches!\(code, ((?:"\w+" \| )*"\w+")\) \{ (\d+) \} else \{ (\d+) \}; android::<R>\(status, Denied \{ ok: Flag, code \}\)/.exec(replies), "refusals")
  const codes = constant(source, "ERROR_CODES"), tags = constant(sdk, "IMAGE_TAGS")
  const denied = failure[1].split(" | ").map(item => JSON.parse(item))
  need(denied.every(code => codes.includes(code)) && codes.includes("unavailable"), "codes")
  const status = need(/pub fn status\(&self\) -> Json \{ (.*?) out \}/.exec(service), "scope")[1]
  need(status.includes("self.state().progress.clone().unwrap_or_else(|| self.entry.runtime.status())") &&
    status.includes('Some(sdk) => out.set("sdkRoot", sdk.root.as_str()), None => out.remove("sdkRoot")') &&
    status.includes('out.set("images", Json::Array(sdk.images.iter().filter(|image| image.abi == abi).map(|image| image.json()).collect()));') &&
    status.includes('None => out.remove("images")') &&
    status.endsWith('out.set("agentUsing", self.agent_using()); out.set("agentSeq", self.state().agent_seq); out.set("mobileProject", self.mobile_project());') &&
    service.includes("fn agent_using(&self) -> bool") && service.includes("agent_seq: u64,") && service.includes("fn mobile_project(&self) -> bool"), "metadata")
  const arch = need(/let abi = if self.service.config.arm64 \{ "([^"]+)" \} else \{ "([^"]+)" \}/.exec(status), "architectures").slice(1)
  need(contracts.includes("pub struct Image { pub id: String, pub api: f64, pub abi: String, }") &&
    contracts.includes('Json::object().with("id", self.id.as_str()).with("api", number(self.api)).with("abi", self.abi.as_str())') &&
    sdk.includes('format!("system-images;{api};{tag};{abi}")') && sdk.includes('api[8..].parse()'), "images")
  const level = need(/let level = Regex::new\(r"([^"]+)"\)/.exec(sdk), "API level")[1]
  need(level === "^android-[0-9]+(\\.[0-9]+)?$", "API syntax")
  const steps = [...new Set([...rust("install").matchAll(/\bprogress\("(\w+)",/g)].map(match => match[1]))]
  need(steps.length && steps.every(step => ["download", "verify", "extract"].includes(step)) &&
    service.includes("Status::installing(step, downloaded, total)") && service.includes('Status::installing("download", 0, plan.download_bytes)'), "progress")
  const variants = [...contracts.matchAll(/Self\(Json::object\(\)\.with\("phase", "(\w+)"\)((?:\.with\("[^"]+", [^)]+\))*)\)/g)]
  need(variants.map(match => match[1]).join(",") === "idle,starting,running,error,installing" &&
    contracts.includes("fn installing(step: &str, downloaded: u64, total: u64)") &&
    contracts.includes("fn running(sdk_root: &str, image_id: &str, device: &str)"), "phases")
  const expressions = { idle: "", starting: 'step="device",sdkRoot=sdk_root', running: "sdkRoot=sdk_root,imageId=image_id,device=device",
    error: "error=code", installing: "step=step,downloaded=downloaded,total=total" }
  for (const [, phase, tail] of variants) {
    const fields = [...tail.matchAll(/\.with\("(\w+)", ([^)]+)\)/g)]
    need(fields.map(([, name, value]) => name + "=" + value).join(",") === expressions[phase], phase)
  }
  return JSON.stringify({ codes, tags, denied, status: failure.slice(2), steps, arch, level })
}

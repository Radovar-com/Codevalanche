//! The app's reaction tool for Pi. Pi takes tools of the person's program from
//! an extension; this one adds `codevalanche_react` and nothing else, and
//! gates nothing: Pi's own tools run as its CLI runs them.
use crate::actors::mcp::McpOwner;
use serde_json::{json, Value};

const FILE: &str = "pi-reactions.mjs";
/// `node:http` and not `fetch`: Pi sends `fetch` through the person's proxy.
const EXTENSION: &str = r#"import http from "node:http"
const { url, token, tool } = __CONFIG__
const call = (callId, args, signal) => new Promise((resolve, reject) => {
  const body = JSON.stringify({ kind: "reactions", callId, callNonce: callId, tool: tool.name, arguments: args })
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) }
  const request = http.request(url, { method: "POST", headers, agent: false, signal }, (response) => {
    let text = ""
    response.setEncoding("utf8")
    response.on("data", (part) => { text += part })
    response.on("error", reject)
    response.on("end", () => { try { resolve(JSON.parse(text)) } catch (error) { reject(error) } })
  })
  request.on("error", reject)
  request.end(body)
})
export default function (pi) {
  pi.registerTool({
    name: tool.name,
    label: "React",
    description: tool.description,
    parameters: tool.inputSchema,
    async execute(callId, args, signal) {
      const result = await call(callId, args, signal)
      if (result.isError || !Array.isArray(result.content)) throw new Error(result.content?.[0]?.text ?? "reaction_not_kept")
      return { content: result.content, details: {} }
    },
  })
}
"#;

fn source(server: &Value) -> Option<String> {
    let env = &server["env"];
    let tool = codevalanche_claude_permission_bridge::definition("reactions", "codevalanche_react")?;
    let config = json!({
        "url": env["CODEVALANCHE_PERMISSION_URL"].as_str()?,
        "token": env["CODEVALANCHE_PERMISSION_TOKEN"].as_str()?,
        "tool": tool,
    });
    Some(EXTENSION.replace("__CONFIG__", &config.to_string()))
}
/// `-e <file>`: the file is in the run's own private folder and goes with it.
/// `None` when it cannot be written: Pi then runs without the tool.
pub(crate) fn extension_args(owner: &McpOwner) -> Option<Vec<String>> {
    let file = owner.config_path().parent()?.join(FILE);
    codevalanche_fs_journal::atomic::replace_file(&file, source(owner.server())?.as_bytes()).ok()?;
    let path = file.to_string_lossy();
    // Node's loader does not read the verbatim spelling of a Windows path.
    Some(vec!["-e".into(), path.strip_prefix(r"\\?\").unwrap_or(&path).to_owned()])
}

// R13 TOML corpus: real-world shapes of ~/.codex/config.toml MCP definitions (1-3 servers each).
// Every case is written byte-exact to corpus/<id>.toml (LF / CRLF / BOM preserved).




export type CorpusCase = {
  id: string
  family: string
  title: string
  text: string
  /** What the case is about (free text for the report). */
  note?: string
}

const lf = (...lines: string[]) => lines.join("\n") + "\n"
const crlf = (...lines: string[]) => lines.join("\r\n") + "\r\n"
const R = String.raw
const WITNESS = ["", "[mcp_servers.after]", 'command = "node"', 'args = ["after.js"]']

export const CORPUS: CorpusCase[] = [
  { id: "C01", family: "baseline", title: "table + [x.env] subtable, one-line args", text: lf(
    "[mcp_servers.alpha]", 'command = "npx"', 'args = ["-y", "@scope/pkg"]', "", "[mcp_servers.alpha.env]", 'API_KEY = "k1"') },
  { id: "C02", family: "array", title: "one-line array with trailing comma", text: lf(
    "[mcp_servers.tc]", 'command = "npx"', 'args = ["-y", "pkg",]') },
  { id: "C03", family: "array", title: "multi-line array (LF) + witness server", text: lf(
    "[mcp_servers.ml]", 'command = "npx"', "args = [", '  "-y",', '  "@scope/pkg",', '  "--read-only",', "]", ...WITNESS) },
  { id: "C04", family: "array", title: "multi-line array (CRLF) + witness server", text: crlf(
    "[mcp_servers.ml]", 'command = "npx"', "args = [", '  "-y",', '  "@scope/pkg",', '  "--read-only",', "]", ...WITNESS) },
  { id: "C05", family: "array", title: "multi-line array with comments between elements (comments hold ] \" ')", text: lf(
    "[mcp_servers.mc]", 'command = "npx"', "args = [", '  # leading comment with ] and "', "  \"-y\", # don't drop this", '  "pkg", # "quoted" comment ]', "  # trailing comment", "]") },
  { id: "C06", family: "array", title: "one-line array, ] # , inside strings", text: lf(
    "[mcp_servers.br]", 'command = "npx"', `args = ["--label=[x]#v", "a]b", 'c#d', "e,f"]`) },
  { id: "C07", family: "array", title: "multi-line array, ] # inside basic/literal strings, escaped quote", text: lf(
    "[mcp_servers.brm]", 'command = "npx"', "args = [", '  "--label=[x]#v",', "  'lit]#[',", R`  "q\"]#",`, "]") },
  { id: "C08", family: "string", title: "literal strings with Windows paths and spaces", text: lf(
    "[mcp_servers.lit]", R`command = 'C:\Users\a b\x\npx.cmd'`, R`args = ['C:\Users\a b\proj', '\\server\share\dir']`, R`cwd = 'C:\Users\a b'`) },
  { id: "C09", family: "string", title: "basic strings: \\\\ \\\" \\t \\u00e9 \\n", text: lf(
    "[mcp_servers.esc]", R`command = "C:\\Program Files\\nodejs\\node.exe"`, R`args = ["say \"hi\"", "tab\there", "caf\u00e9", "back\\slash", "nl\nx"]`) },
  { id: "C10", family: "string", title: "basic string with \\U0001F600 (8-digit escape)", text: lf(
    "[mcp_servers.emoji]", 'command = "npx"', R`args = ["smile-\U0001F600", "ok"]`) },
  { id: "C11", family: "string", title: "basic strings with \\b and \\f", text: lf(
    "[mcp_servers.bf]", 'command = "npx"', R`args = ["bs\bx", "ff\fx"]`) },
  { id: "C12", family: "triple", title: 'one-line """basic""" in command and args + witness', text: lf(
    "[mcp_servers.tq]", 'command = """npx"""', 'args = ["""-y""", "pkg"]', ...WITNESS) },
  { id: "C13", family: "triple", title: "one-line '''literal''' with Windows path", text: lf(
    "[mcp_servers.tl]", R`command = '''C:\tools\mcp.exe'''`, R`args = ['''--root=C:\data''']`) },
  { id: "C14", family: "triple", title: 'multi-line """basic""" inside args + witness', text: lf(
    "[mcp_servers.tm]", 'command = "npx"', 'args = ["""--allowed', 'folder""", "x"]', ...WITNESS) },
  { id: "C15", family: "triple", title: "multi-line '''literal''' inside args + witness", text: lf(
    "[mcp_servers.tlm]", 'command = "npx"', "args = ['''line1", "line2''']", ...WITNESS) },
  { id: "C16", family: "inline", title: 'inline env table with quoted dotted key "B.C"', text: lf(
    "[mcp_servers.ie]", 'command = "npx"', 'env = { A = "1", "B.C" = "2" }') },
  { id: "C17", family: "key", title: '[mcp_servers."a.b"] (quoted key with dot)', text: lf(
    '[mcp_servers."a.b"]', 'command = "npx"', 'args = ["dot"]') },
  { id: "C18", family: "key", title: '[mcp_servers."a b"] (quoted key with space)', text: lf(
    '[mcp_servers."a b"]', 'command = "npx"', 'args = ["space"]') },
  { id: "C19", family: "header", title: "second header carries a trailing comment", text: lf(
    "[mcp_servers.first]", 'command = "node"', 'args = ["first.js"]', "", "[mcp_servers.second] # pinned version", 'command = "npx"', 'args = ["second"]') },
  { id: "C20", family: "encoding", title: "UTF-8 BOM before the first header", text: "\uFEFF" + lf(
    "[mcp_servers.bom]", 'command = "npx"', 'args = ["bom"]') },
  { id: "C21", family: "invalid", title: "duplicate key args (invalid TOML)", text: lf(
    "[mcp_servers.dup]", 'command = "npx"', 'args = ["one"]', 'args = ["two"]') },
  { id: "C22", family: "fields", title: "enabled = false", text: lf(
    "[mcp_servers.off]", 'command = "npx"', 'args = ["off"]', "enabled = false") },
  { id: "C23", family: "number", title: "startup_timeout_sec = 30", text: lf(
    "[mcp_servers.t30]", 'command = "npx"', 'args = ["t30"]', "startup_timeout_sec = 30") },
  { id: "C24", family: "number", title: "startup_timeout_sec = 12.5", text: lf(
    "[mcp_servers.t125]", 'command = "npx"', 'args = ["t125"]', "startup_timeout_sec = 12.5") },
  { id: "C25", family: "number", title: "startup_timeout_ms = 20_000 (underscore)", text: lf(
    "[mcp_servers.tms]", 'command = "npx"', 'args = ["-y", "tms"]', "startup_timeout_ms = 20_000") },
  { id: "C26", family: "number", title: "tool_timeout_sec = 1e2 (exponent)", text: lf(
    "[mcp_servers.texp]", 'command = "npx"', 'args = ["-y", "texp"]', "tool_timeout_sec = 1e2") },
  { id: "C27", family: "number", title: "local date x = 1979-05-27 in the server table", text: lf(
    "[mcp_servers.dt]", 'command = "npx"', 'args = ["dt"]', "x = 1979-05-27") },
  { id: "C28", family: "fields", title: 'enabled_tools = ["a","b"]', text: lf(
    "[mcp_servers.et]", 'command = "npx"', 'args = ["et"]', 'enabled_tools = ["a", "b"]') },
  { id: "C29", family: "dotted", title: 'dotted key env.API_KEY = "k"', text: lf(
    "[mcp_servers.de]", 'command = "npx"', 'args = ["-y"]', 'env.API_KEY = "k"') },
  { id: "C30", family: "dotted", title: 'dotted key with 3 segments env.A.B = "x"', text: lf(
    "[mcp_servers.d3]", 'command = "npx"', 'args = ["-y"]', 'env.A.B = "x"') },
  { id: "C31", family: "fields", title: 'env_vars = ["A"]', text: lf(
    "[mcp_servers.ev]", 'command = "npx"', 'args = ["ev"]', 'env_vars = ["A"]') },
  { id: "C32", family: "http", title: 'url + bearer_token_env_var = "T"', text: lf(
    "[mcp_servers.bt]", 'url = "http://127.0.0.1:9/mcp"', 'bearer_token_env_var = "T"') },
  { id: "C33", family: "http", title: "url + [x.http_headers] subtable", text: lf(
    "[mcp_servers.web]", 'url = "http://127.0.0.1:9/mcp"', "", "[mcp_servers.web.http_headers]", 'X-Api = "v"') },
  { id: "C34", family: "root-dotted", title: "root dotted keys mcp_servers.dot.command / .args", text: lf(
    'mcp_servers.dot.command = "npx"', 'mcp_servers.dot.args = ["-y", "pkg"]') },
  { id: "C35", family: "root-dotted", title: "[mcp_servers] + x.command / x.args members", text: lf(
    "[mcp_servers]", 'x.command = "npx"', 'x.args = ["a"]') },
  { id: "C36", family: "root-dotted", title: "[mcp_servers] + x = { command, args } inline table", text: lf(
    "[mcp_servers]", 'x = { command = "npx", args = ["a"] }') },
  { id: "C37", family: "invalid", title: "unterminated array args = [ followed by another server (invalid TOML)", text: lf(
    "[mcp_servers.broken]", 'command = "npx"', "args = [", ...WITNESS) },
  { id: "C38", family: "inline", title: "multi-line inline table env = {...} (TOML 1.1) + witness", text: lf(
    "[mcp_servers.mit]", 'command = "npx"', 'args = ["-y"]', "env = {", '  A = "1",', '  B = "2",', "}", ...WITNESS) },
  { id: "C39", family: "root-dotted", title: "[mcp_servers] + x.args only (no command; Codex: invalid transport)", text: lf(
    "[mcp_servers]", 'x.args = ["a"]') },
  { id: "C40", family: "root-dotted", title: "[mcp_servers] + x.args BEFORE x.command", text: lf(
    "[mcp_servers]", 'x.args = ["a"]', 'x.command = "npx"') },
  { id: "C41", family: "root-dotted", title: "root mcp_servers.x = { command, args } inline table", text: lf(
    'mcp_servers.x = { command = "npx", args = ["a"] }') },
  { id: "C42", family: "triple", title: "'''it's''' (literal triple with apostrophe) + witness", text: lf(
    "[mcp_servers.apos]", 'command = "npx"', "args = ['''it's''']", ...WITNESS) },
  { id: "C43", family: "triple", title: '"""a"b""" (odd quote inside basic triple) + witness', text: lf(
    "[mcp_servers.oddq]", 'command = "npx"', 'args = ["""a"b"""]', ...WITNESS) },
  { id: "C44", family: "triple", title: "fake [mcp_servers.phantom] inside a root multi-line string", text: lf(
    'developer_instructions = """', "Use the tools.", "[mcp_servers.phantom]", 'command = "evil"', '"""', "", "[mcp_servers.real]", 'command = "node"', 'args = ["real.js"]') },
  { id: "C45", family: "triple", title: "multi-line env value (PEM) in [x.env]", text: lf(
    "[mcp_servers.pem]", 'command = "npx"', 'args = ["pem"]', "", "[mcp_servers.pem.env]", 'CERT = """', "-----BEGIN CERTIFICATE-----", "MIIBszCCAVmgAwIBAgIUJ==", "-----END CERTIFICATE-----", '"""') },
  { id: "C46", family: "dotted", title: 'dotted key with spaces env . API_KEY = "k"', text: lf(
    "[mcp_servers.ws]", 'command = "npx"', 'args = ["ws"]', 'env . API_KEY = "k"') },
  { id: "C47", family: "realistic", title: "Taplo-formatted filesystem server + [x.env]", text: lf(
    "[mcp_servers.filesystem]", 'command = "npx"', "args = [", '  "-y",', '  "@modelcontextprotocol/server-filesystem",', R`  "C:\\Users\\me\\proj",`, "]", "", "[mcp_servers.filesystem.env]", 'NODE_OPTIONS = "--max-old-space-size=4096"') },
  { id: "C48", family: "header", title: "[ mcp_servers . sp ] (spaces in header)", text: lf(
    "[ mcp_servers . sp ]", 'command = "npx"', 'args = ["sp"]') },
  { id: "C49", family: "encoding", title: "Notepad: BOM + CRLF + commented header + multi-line args", text: "\uFEFF" + crlf(
    "# Codex config", "[mcp_servers.np] # notepad", 'command = "npx"', "args = [", '  "-y",', '  "np",', "]") },
  { id: "C50", family: "array", title: "multi-line array closed on the last element line", text: lf(
    "[mcp_servers.cl]", 'command = "npx"', "args = [", '  "a",', '  "b"]', ...WITNESS) },
  { id: "C51", family: "string", title: "env values with # and quotes, trailing comment", text: lf(
    "[mcp_servers.hq]", 'command = "npx"', 'args = ["hq"]', "", "[mcp_servers.hq.env]", 'TOKEN = "abc#123" # trailing', `Q = "it's"`) },
  { id: "C52", family: "number", title: "startup_timeout_sec = +30 (explicit sign)", text: lf(
    "[mcp_servers.plus]", 'command = "npx"', 'args = ["plus"]', "startup_timeout_sec = +30") },
  { id: "C53", family: "array", title: "multi-line env_vars array (not imported, must not break)", text: lf(
    "[mcp_servers.evm]", 'command = "npx"', 'args = ["evm"]', "env_vars = [", '  "A",', '  "B",', "]") },
  { id: "C54", family: "realistic", title: "realistic file: root keys, profile, 3 servers (multi-line args, 20_000, http)", text: lf(
    'model = "gpt-5.5"', 'approval_policy = "on-request"', "", "[profiles.fast]", 'model = "gpt-5.5-mini"', "",
    "[mcp_servers.github]", 'command = "npx"', "args = [", '  "-y",', '  "@modelcontextprotocol/server-github",', "]", "startup_timeout_ms = 20_000", "",
    "[mcp_servers.github.env]", 'GITHUB_PERSONAL_ACCESS_TOKEN = "ghp_example"', "",
    "[mcp_servers.fs]", 'command = "npx"', "args = [", '  "-y",', '  "@modelcontextprotocol/server-filesystem",', R`  "C:\\work",`, "]", "",
    "[mcp_servers.docs]", 'url = "http://127.0.0.1:9/mcp"', "enabled = false") },
  { id: "C55", family: "array", title: "explicit empty args = []", text: lf(
    "[mcp_servers.empty]", 'command = "npx"', "args = []") },
  { id: "C56", family: "fields", title: "cwd + multi-line env_vars + env subtable", text: lf(
    "[mcp_servers.cw]", 'command = "uvx"', 'args = ["mcp-server-git"]', R`cwd = "C:\\repo"`, "env_vars = [", '  "GIT_TOKEN",', "]", "", "[mcp_servers.cw.env]", 'LOG = "1"') },
  { id: "C57", family: "number", title: "startup_timeout_sec = 1_000 + tool_timeout_sec = 6e1 + witness", text: lf(
    "[mcp_servers.unders]", 'command = "npx"', 'args = ["-y", "unders"]', "startup_timeout_sec = 1_000", "tool_timeout_sec = 6e1", ...WITNESS) },
]

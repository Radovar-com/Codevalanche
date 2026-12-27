use super::reply::Template;
pub(super) fn list() -> Vec<Template> {
    vec![
        Template {
            id: "route_page".into(), label: "Route page".into(),
            description: "Minimal Next.js App Router page with no project-library assumptions.".into(),
            default_path: "app/new-flow/page.tsx".into(),
        },
        Template {
            id: "component".into(), label: "Reusable component".into(),
            description: "Named TSX component designed for developer handoff and reuse.".into(),
            default_path: "components/generated/FeatureCard.tsx".into(),
        },
        Template {
            id: "contract".into(), label: "Contract module".into(),
            description: "Extractable TypeScript contract for state, validation, or webview handoff.".into(),
            default_path: "lib/contracts/generatedFlow.ts".into(),
        },
    ]
}
fn title_case(raw: &str) -> String {
    let spaces = raw.replace(['-', '_'], " ");
    let camel = regex::Regex::new(r"([a-z])([A-Z])")
        .unwrap()
        .replace_all(&spaces, "$1 $2");
    let value = camel.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut boundary = true;
    let mut out = String::new();
    for c in value.chars() {
        if boundary && c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_uppercase());
        } else {
            out.push(c);
        }
        boundary = !c.is_ascii_alphanumeric() && c != '_';
    }
    if out.is_empty() {
        "Generated screen".into()
    } else {
        out
    }
}
fn title(path: &str) -> String {
    let segments: Vec<_> = path.split(['/', '\\']).filter(|s| !s.is_empty()).collect();
    let file = segments.last().copied().unwrap_or("");
    let filename = regex::Regex::new(r"(?i)\.(tsx|ts|jsx|js|md)$")
        .unwrap()
        .replace(file, "");
    if filename.is_empty() || filename == "page" || filename == "index" {
        title_case(
            segments
                .into_iter()
                .filter(|s| !["app", "page.tsx", "page.jsx"].contains(s))
                .last()
                .unwrap_or("Generated screen"),
        )
    } else {
        title_case(&filename)
    }
}
/// The templates are TypeScript, and two of them are JSX: a note, a style sheet
/// or a script in another language starts empty instead of holding a page.
fn fits(path: &str, kind: &str) -> bool {
    let name = path.to_ascii_lowercase();
    match name.rsplit('/').next().and_then(|file| file.rsplit_once('.')).map(|(_, extension)| extension) {
        Some("tsx") => true,
        Some("ts" | "mts" | "cts") => kind == "contract",
        Some("jsx" | "js") => kind != "contract" && kind != "component",
        _ => false,
    }
}
pub fn build(path: &str, kind: &str, given: Option<&str>) -> String {
    if !fits(path, kind) {
        return String::new();
    }
    let title = given
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| title(path));
    let file = path
        .split(['/', '\\'])
        .filter(|s| !s.is_empty())
        .last()
        .unwrap_or("Generated");
    let base = regex::Regex::new(r"(?i)\.(tsx|ts|jsx|js)$")
        .unwrap()
        .replace(file, "");
    let base = if base == "page" || base == "index" {
        self::title(path)
    } else {
        base.into_owned()
    };
    let split = regex::Regex::new(r"[^a-zA-Z0-9]+").unwrap();
    let mut symbol = split
        .split(&base)
        .filter(|s| !s.is_empty())
        .map(|s| format!("{}{}", s[..1].to_uppercase(), &s[1..]))
        .collect::<String>();
    if symbol.is_empty() {
        symbol = "Generated".into();
    }
    if symbol.starts_with(|c: char| c.is_ascii_digit()) {
        symbol = format!("Generated{symbol}");
    }
    match kind{
 "component"=>{if !symbol.ends_with("Component"){symbol.push_str("Component");}format!("import type {{ ReactNode }} from \"react\"\ntype {symbol}Props = {{\n  title?: string\n  children?: ReactNode\n}}\n\nexport function {symbol}({{ title = {}, children }}: {symbol}Props) {{\n  return (\n    <section className=\"hero-card hero-card--narrow\">\n      <p className=\"eyebrow\">Reusable component</p>\n      <h1>{{title}}</h1>\n      <p className=\"lede\">\n        This component was created as a reusable implementation artifact for developer handoff.\n      </p>\n      {{children ? <div className=\"flow-form\">{{children}}</div> : null}}\n    </section>\n  )\n}}\n",serde_json::to_string(&title).unwrap())},
 "contract"=>{if !symbol.ends_with("Contract"){symbol.push_str("Contract");}let base=symbol.trim_end_matches("Contract");format!("export const {base}States = {{\n  entry: \"entry\",\n  review: \"review\",\n  complete: \"complete\",\n}} as const\n\nexport const {base}ValidationRules = {{\n  reference: {{\n    rule: \"required\",\n    value: true,\n    message: {},\n  }},\n}} as const\n\nexport type {base}State = keyof typeof {base}States\n",serde_json::to_string(&format!("{title} requires a reference value.")).unwrap())},
 _=>format!("export default function GeneratedRoutePage() {{\n  return (\n    <main className=\"page-shell\">\n      <section className=\"hero-card hero-card--narrow\">\n        <p className=\"eyebrow\">Implementation artifact</p>\n        <h1>{}</h1>\n        <p className=\"lede\">\n          This route was created as real Tier 2 source code and can be extended by the agent or a developer.\n        </p>\n      </section>\n    </main>\n  )\n}}\n",title.replace('&',"&amp;").replace('<',"&lt;").replace('>',"&gt;"))}
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_new_file_holds_a_template_only_in_the_language_of_the_template() {
        for (path, kind) in [("docs/notes.md", "route_page"), ("main.py", "component"), ("Makefile", "contract"),
            (".env.d/app", "route_page"), ("lib/util.ts", "route_page"), ("a.css", "route_page")] {
            assert_eq!(super::build(path, kind, None), "", "{path}");
        }
        for (path, kind) in [("app/a/page.tsx", "route_page"), ("pages/a.JS", "route_page"), ("ui/Card.tsx", "component"),
            ("lib/flow.ts", "contract")] {
            assert!(super::build(path, kind, None).contains("export "), "{path}");
        }
    }
}

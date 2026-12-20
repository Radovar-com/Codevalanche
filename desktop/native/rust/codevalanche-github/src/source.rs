use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
pub(crate) fn matches(pattern: &str, text: &str) -> bool {
    Regex::new(pattern)
        .expect("static expression")
        .is_match(text)
}
pub fn valid_repository(s: &str) -> bool {
    matches(
        r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?/[A-Za-z0-9_.-]{1,100}$",
        s,
    ) && s.split('/').nth(1).is_some_and(|s| s != "." && s != "..")
}
fn shell(s: &str) -> bool {
    s.chars()
        .any(|c| crate::error::js_whitespace(c) || ";&|$`()<>\"'\\*?[]{}!^%\0\r\n".contains(c))
}
fn refuse(reason: &str, detail: &str) -> Value {
    json!({"ok":false,"reason":reason,"detail":detail})
}
pub fn parse(input: &Value) -> Value {
    let raw = crate::error::js_trim(input.as_str().unwrap_or(""));
    if raw.is_empty() {
        return refuse("empty_input", "No repository was provided.");
    }
    if crate::error::utf16_len(raw) > 512 {
        return refuse("input_too_long", "Repository input exceeds 512 characters.");
    }
    if matches(r"(?i)^(?:git@|ssh://|git\+ssh://|git://)", raw) {
        return refuse("ssh_remote_refused","SSH and git:// remotes are not supported; use owner/repo or an https://github.com URL.");
    }
    let (locator, branch) = raw
        .split_once('#')
        .map_or((raw, None), |(a, b)| (a, Some(b)));
    if shell(locator) {
        return refuse("shell_metacharacter","The repository contains characters that are not valid in a GitHub owner or repository name.");
    }
    let name = if matches(r"^[A-Za-z][A-Za-z0-9+.-]*://", locator) {
        if !locator.to_lowercase().starts_with("https://github.com/") {
            return refuse(
                "unsupported_host",
                "Only https://github.com repository URLs are supported.",
            );
        }
        let rest = locator[19..].trim_end_matches('/');
        if rest.split('/').count() != 2 {
            return refuse("unsupported_url_shape","The URL must point at a repository root, for example https://github.com/owner/repo.");
        };
        rest
    } else {
        locator.trim_end_matches('/')
    };
    if name.split('/').any(|s| s == "." || s == "..") {
        return refuse(
            "path_traversal",
            "Repository identities cannot contain . or .. segments.",
        );
    }
    let segments: Vec<_> = name.split('/').collect();
    let malformed = || {
        refuse(
            "malformed_owner_repo",
            "Expected owner/repo, for example anthropics/claude-code.",
        )
    };
    if segments.len() != 2 {
        return malformed();
    }
    let owner = segments[0];
    let rawrepo = segments[1];
    let repo = if rawrepo.to_lowercase().ends_with(".git") {
        &rawrepo[..rawrepo.len() - 4]
    } else {
        rawrepo
    };
    if !valid_repository(&format!("{owner}/{repo}")) {
        return malformed();
    }
    let branch = if let Some(b) = branch {
        let b = crate::error::js_trim(b);
        if b.split('/').any(|s| s == "." || s == "..") {
            return refuse(
                "path_traversal",
                "Branch names cannot contain . or .. segments.",
            );
        }
        if b.is_empty()
            || b.len() > 255
            || shell(b)
            || !matches(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$", b)
            || b.contains("..")
            || b.ends_with('/')
            || b.ends_with(".lock")
        {
            return refuse(
                "malformed_branch",
                "The branch name is not a valid git ref.",
            );
        };
        json!(b)
    } else {
        Value::Null
    };
    json!({"ok":true,"source":{"owner":owner,"repo":repo,"nameWithOwner":format!("{owner}/{repo}"),"branch":branch,"cloneUrl":format!("https://github.com/{owner}/{repo}.git")}})
}
pub fn import_plan(source: &Value, options: &Value) -> Value {
    let id = crate::error::js_trim(options["startRequestId"].as_str().unwrap_or(""));
    if id.is_empty() {
        return refuse(
            "missing_start_request_id",
            "An import must carry a start request id so a retry resolves to one project.",
        );
    }
    let depth = options
        .get("cloneDepth")
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or(json!(1));
    if !depth
        .as_f64()
        .is_some_and(|v| v.fract() == 0.0 && (1.0..=1000.0).contains(&v))
    {
        return refuse(
            "invalid_clone_depth",
            "Clone depth must be an integer between 1 and 1000.",
        );
    }
    let directory = crate::error::js_trim(
        options["targetDirectoryName"]
            .as_str()
            .unwrap_or(source["repo"].as_str().unwrap_or("")),
    );
    if !matches(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$", directory) || shell(directory) {
        return refuse(
            "invalid_target_directory_name",
            "The target directory must be a single safe path segment.",
        );
    }
    let depth = depth.as_f64().unwrap_or(1.0) as u32;
    let depthstr = depth.to_string();
    let branch = source["branch"].as_str();
    let mut provenance = vec![
        json!({"value":"clone","origin":"literal"}),
        json!({"value":"--depth","origin":"literal"}),
        json!({"value":depthstr,"origin":"field","field":"cloneDepthArgument"}),
        json!({"value":"--no-tags","origin":"literal"}),
        json!({"value":"--single-branch","origin":"literal"}),
    ];
    if let Some(b) = branch {
        provenance.extend([
            json!({"value":"--branch","origin":"literal"}),
            json!({"value":b,"origin":"field","field":"branch"}),
        ]);
    }
    provenance.extend([
        json!({"value":"--","origin":"literal"}),
        json!({"value":source["cloneUrl"],"origin":"field","field":"cloneUrl"}),
        json!({"value":directory,"origin":"field","field":"targetDirectoryName"}),
    ]);
    let name = source["nameWithOwner"].as_str().unwrap_or("");
    let material = [id, name, branch.unwrap_or(""), &depthstr, directory]
        .iter()
        .map(|s| format!("{}:{s}", crate::error::utf16_len(s)))
        .collect::<Vec<_>>()
        .join("|");
    let digest = format!("{:x}", Sha256::digest(material.as_bytes()));
    json!({"ok":true,"plan":{"planIdentity":format!("cgpi_{}",&digest[..32]),"startRequestId":id,"nameWithOwner":name,"owner":source["owner"],"repo":source["repo"],"branch":source["branch"],"cloneUrl":source["cloneUrl"],"cloneDepth":depth,"cloneDepthArgument":depthstr,"targetDirectoryName":directory,"door":"runCodevalancheSterileGit","sterileGitAdmission":{"verb":"clone","admitted":true},"argv":provenance.iter().map(|p|p["value"].clone()).collect::<Vec<_>>(),"argvProvenance":provenance}})
}

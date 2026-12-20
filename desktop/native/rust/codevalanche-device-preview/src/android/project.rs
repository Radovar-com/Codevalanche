//! Whether a project folder is a native mobile app, the one question that
//! decides if the Studio shows the Simulator button and if a run is offered
//! the `android_device` tool before any device exists.
//!
//! A project counts when its folder (or one folder directly inside it, for a
//! repository that keeps the app beside a server) holds one of:
//! - an `android/` folder (React Native, Flutter, Capacitor, a Gradle app);
//! - `app/build.gradle(.kts)`, or a `settings.gradle(.kts)` / `build.gradle(.kts)`
//!   that names an Android Gradle plugin (`com.android.*`);
//! - a Flutter `pubspec.yaml`;
//! - a `package.json` depending on `react-native` or `expo`;
//! - an Expo `app.json` (an `"expo"` key) or `app.config.*`.
//!
//! Only names and small text files are read: nothing is run, followed through
//! a link, or written.
use serde_json::Value;
use std::{fs, path::Path};

/// Larger manifests are not app manifests worth reading.
const MAX_TEXT: u64 = 512 * 1024;
/// Folders directly inside the root that are looked at.
const MAX_CHILDREN: usize = 64;
const SKIPPED: &[&str] = &["node_modules", "build", "dist", "out", "target", "vendor", "coverage"];

fn is_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir())
}
fn is_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file())
}
fn text(path: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_TEXT {
        return None;
    }
    fs::read(path).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

fn gradle_names_android(path: &Path) -> bool {
    text(path).is_some_and(|body| body.contains("com.android."))
}

fn package_names_mobile(path: &Path) -> bool {
    let Some(body) = text(path) else { return false };
    let Ok(package) = serde_json::from_str::<Value>(&body) else { return false };
    ["dependencies", "devDependencies", "peerDependencies"].iter().any(|field| {
        package[*field].as_object().is_some_and(|deps| deps.contains_key("react-native") || deps.contains_key("expo"))
    })
}

/// One folder, without looking inside its children.
pub fn is_mobile_folder(root: &Path) -> bool {
    if is_dir(&root.join("android")) {
        return true;
    }
    if ["build.gradle", "build.gradle.kts"].iter().any(|name| is_file(&root.join("app").join(name))) {
        return true;
    }
    if ["settings.gradle", "settings.gradle.kts", "build.gradle", "build.gradle.kts"].iter().any(|name| gradle_names_android(&root.join(name))) {
        return true;
    }
    if text(&root.join("pubspec.yaml")).is_some_and(|body| body.contains("flutter")) {
        return true;
    }
    if package_names_mobile(&root.join("package.json")) {
        return true;
    }
    if text(&root.join("app.json")).and_then(|body| serde_json::from_str::<Value>(&body).ok()).is_some_and(|app| app.get("expo").is_some()) {
        return true;
    }
    ["app.config.js", "app.config.ts", "app.config.mjs", "app.config.cjs", "app.config.json"].iter().any(|name| is_file(&root.join(name)))
}

/// `mobileProject` of the pane's status: the root or one folder directly in it.
pub fn is_mobile_project(root: &Path) -> bool {
    if is_mobile_folder(root) {
        return true;
    }
    let Ok(entries) = fs::read_dir(root) else { return false };
    let mut names: Vec<String> = entries
        .filter_map(|entry| {
            let entry = entry.ok()?;
            entry.file_type().ok()?.is_dir().then(|| entry.file_name().to_string_lossy().into_owned())
        })
        .filter(|name| !name.starts_with('.') && !SKIPPED.contains(&name.to_lowercase().as_str()))
        .collect();
    names.sort();
    names.into_iter().take(MAX_CHILDREN).any(|name| is_mobile_folder(&root.join(name)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder() -> tempfile::TempDir {
        tempfile::tempdir().expect("temp dir")
    }
    fn write(root: &Path, relative: &str, body: &str) {
        let path = root.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, body).unwrap();
    }

    #[test]
    fn an_empty_folder_or_a_web_project_is_not_a_mobile_project() {
        let dir = folder();
        assert!(!is_mobile_project(dir.path()));
        write(dir.path(), "package.json", r#"{"dependencies":{"next":"15.0.0","react":"19.0.0"}}"#);
        write(dir.path(), "index.html", "<!doctype html>");
        write(dir.path(), "settings.gradle", "rootProject.name = 'server'\n");
        write(dir.path(), "pubspec.yaml", "name: cli\nenvironment:\n  sdk: '>=3.0.0'\n");
        write(dir.path(), "app.json", r#"{"name":"not expo"}"#);
        assert!(!is_mobile_project(dir.path()));
    }

    #[test]
    fn every_native_mobile_marker_counts() {
        let cases: &[(&str, &str)] = &[
            ("android/.keep", ""),
            ("app/build.gradle", "plugins { id 'com.android.application' }"),
            ("app/build.gradle.kts", "plugins { id(\"com.android.application\") }"),
            ("settings.gradle.kts", "pluginManagement { plugins { id(\"com.android.library\") version \"8.5.0\" } }"),
            ("build.gradle", "dependencies { classpath 'com.android.tools.build:gradle:8.5.0' }"),
            ("pubspec.yaml", "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n"),
            ("package.json", r#"{"dependencies":{"react-native":"0.76.0"}}"#),
            ("package.json", r#"{"devDependencies":{"expo":"~52.0.0"}}"#),
            ("app.json", r#"{"expo":{"name":"demo"}}"#),
            ("app.config.ts", "export default {}"),
        ];
        for (relative, body) in cases {
            let dir = folder();
            write(dir.path(), relative, body);
            assert!(is_mobile_project(dir.path()), "{relative} must make a mobile project");
        }
    }

    #[test]
    fn an_app_one_folder_down_counts_but_not_deeper_or_inside_node_modules() {
        let dir = folder();
        write(dir.path(), "server/package.json", r#"{"dependencies":{"express":"4"}}"#);
        write(dir.path(), "node_modules/some-lib/package.json", r#"{"dependencies":{"react-native":"0.76.0"}}"#);
        write(dir.path(), "apps/mobile/package.json", r#"{"dependencies":{"expo":"52"}}"#);
        assert!(!is_mobile_project(dir.path()), "two folders down and node_modules are not looked at");
        write(dir.path(), "mobile/pubspec.yaml", "dependencies:\n  flutter:\n    sdk: flutter\n");
        assert!(is_mobile_project(dir.path()));
    }

    #[test]
    fn an_unreadable_or_huge_manifest_is_not_trusted() {
        let dir = folder();
        write(dir.path(), "package.json", "{ not json");
        assert!(!is_mobile_project(dir.path()));
        let huge = format!("{{\"dependencies\":{{\"react-native\":\"1\"}},\"pad\":\"{}\"}}", "x".repeat(MAX_TEXT as usize));
        write(dir.path(), "package.json", &huge);
        assert!(!is_mobile_project(dir.path()));
        assert!(!is_mobile_project(&dir.path().join("missing")));
    }
}

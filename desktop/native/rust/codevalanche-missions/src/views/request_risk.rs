//! What a request's folder and command say of its risk (split out of `views.rs`).

/// Whether `cwd` is outside the project folder (lexically, as `relative`).
pub(super) fn outside_root(root: &str, cwd: &str) -> bool {
    let normal = |p: &str| -> Vec<String> {
        let mut parts: Vec<String> = vec![];
        for part in p.split(['/', '\\']).filter(|s| !s.is_empty() && *s != ".") {
            if part == ".." {
                parts.pop();
            } else {
                parts.push(part.to_owned());
            }
        }
        parts
    };
    let (root, cwd) = (normal(root), normal(cwd));
    root.is_empty() || !cwd.starts_with(&root)
}

/// The presentation-only list of everyday commands (`readRequestView`):
/// installs, tests, builds, lints, type checks, `git status` and `git diff`.
pub(super) fn simple_command(command: &str) -> bool {
    let words: Vec<&str> = command.split(' ').collect();
    let task = |w: &str| matches!(w, "build" | "test" | "lint" | "typecheck");
    match words.as_slice() {
        ["npm", "install" | "ci" | "test"] => true,
        ["npm", "run", w] => task(w),
        ["pnpm", w] => *w == "install" || task(w),
        ["yarn"] => true,
        ["yarn", w] => *w == "install" || task(w),
        ["git", "status"] | ["git", "diff"] | ["git", "diff", "--stat"] => true,
        _ => false,
    }
}

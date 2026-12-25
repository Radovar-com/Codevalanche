//! Which files a search, and the replacement built from it, may touch.
//!
//! A folder the person excluded is never changed, however its name is typed:
//! `școală` is the folder `Școală`, and an accent written as one character or
//! as a letter plus a mark is the same accent. `Scoala` is another folder.
use codevalanche_index_core::fold::path_spelling as spelling;
use codevalanche_text_core::{
    search::{compile_glob, Glob, GlobOptions},
    TextLimits, TextResult,
};

/// Whether two spellings of a path that differ in case name one file here.
pub(super) const PATHS_IGNORE_CASE: bool = cfg!(any(windows, target_os = "macos"));

pub(super) struct Scope {
    includes: Vec<Glob>,
    excludes: Vec<Glob>,
    /// Off where `Școală` and `școală` can be two folders: naming one must not
    /// bring the other into a replacement. Excluding one still leaves out both.
    include_any_case: bool,
}

impl Scope {
    pub(super) fn compile(
        includes: &[String],
        excludes: &[String],
        include_any_case: bool,
    ) -> TextResult<Self> {
        Ok(Self {
            includes: globs(includes, include_any_case)?,
            excludes: globs(excludes, true)?,
            include_any_case,
        })
    }

    pub(super) fn admits(&self, path: &str) -> bool {
        let hit = |globs: &[Glob], any_case| {
            !globs.is_empty() && {
                let path = spelling(path, any_case);
                globs.iter().any(|glob| glob.is_match(&path))
            }
        };
        !hit(&self.excludes, true)
            && (self.includes.is_empty() || hit(&self.includes, self.include_any_case))
    }
}

fn globs(patterns: &[String], any_case: bool) -> TextResult<Vec<Glob>> {
    let options = GlobOptions {
        case_insensitive: true,
        allow_leading_dot: true,
        separator: '/',
    };
    let compile = |pattern: &str| {
        // Lowering can turn a class such as `[Z-a]` backwards; such a pattern
        // is used as it was typed.
        compile_glob(&spelling(pattern, any_case), &options, &TextLimits::DEFAULT)
            .or_else(|_| compile_glob(pattern, &options, &TextLimits::DEFAULT))
    };
    let mut out = Vec::new();
    for pattern in patterns {
        let pattern = pattern.trim_matches('/');
        out.push(compile(pattern)?);
        // A plain name is a file or everything inside a folder.
        if !pattern.contains(['*', '?', '[', '{']) {
            out.push(compile(&format!("{pattern}/**"))?);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn admitted(include: &str, exclude: &str, any_case: bool, path: &str) -> bool {
        let list = |s: &str| if s.is_empty() { vec![] } else { vec![s.to_string()] };
        Scope::compile(&list(include), &list(exclude), any_case).unwrap().admits(path)
    }

    #[test]
    fn a_folder_is_the_same_folder_in_any_case_and_accent_spelling() {
        for (typed, path) in [
            ("școală", "Școală/note.txt"),
            ("ȘCOALĂ", "Școală/note.txt"),
            ("S\u{326}coala\u{306}", "Școală/note.txt"),
            ("școală", "S\u{326}coala\u{306}/note.txt"),
            ("ĂRI", "ări/a/b.txt"),
            ("über", "ÜBER/x"),
            ("οδος", "ΟΔΟΣ/x"),
            ("ΟΔΟΣ", "οδος/x"),
            ("**/școal?/**", "a/ȘCOALĂ/x"),
            ("{școală,b}/*", "Școală/x"),
            ("[ȘT]coală/*", "școală/x"),
            ("[Z-a]lpha/**", "alpha/x"),
            ("ALPHA", "Alpha/.hidden"),
        ] {
            assert!(!admitted("", typed, false, path), "{typed} excludes {path}");
            assert!(admitted(typed, "", true, path), "{typed} includes {path}");
        }
        for (typed, path) in [("scoala", "Școală/n"), ("școală", "Scoala/n"), ("școal", "Școală/n")] {
            assert!(admitted("", typed, false, path), "{typed} is not {path}");
            assert!(!admitted(typed, "", true, path), "{typed} is not {path}");
        }
    }

    #[test]
    fn where_case_tells_two_folders_apart_naming_one_does_not_include_the_other() {
        assert!(admitted("Școală", "", false, "Școală/n"));
        assert!(!admitted("Școală", "", false, "școală/n"));
        assert!(!admitted("", "Școală", false, "școală/n"));
        assert!(admitted("SRC", "", false, "src/n"));
    }
}

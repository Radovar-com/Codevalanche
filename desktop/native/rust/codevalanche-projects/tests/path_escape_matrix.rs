//! P23 (execution 36): the escape matrix over every inventoried path guard.
//!
//! `config/file-access-policy.json` lists each function that turns a caller's path
//! into a place on disk under an authorised root. This test feeds each of them the
//! same table of escapes (`..`, absolute, sibling prefix, UNC and `\\?\` forms,
//! case variants, 8.3 short names, junctions, symlinks, a dangling junction whose
//! target appears later) and judges every accepted path by where it REALLY lands
//! once the dangling target exists. Zero exits is the pass condition; each guard
//! must also still accept one ordinary file inside the root, so a guard that
//! refuses everything cannot pass by accident.
//!
//! The guard ids here must equal the inventory's `guards[].id` (the gate
//! `scripts/disciplina/acces-fisiere.mjs` checks both sides).

#[path = "../../codevalanche-contained-fs/tests/support/mod.rs"]
mod support;

use codevalanche_contained_fs::{
    path_guard::resolve_contained, resolve_inside_real, Access, ContainedFs, FsGrant, GrantMode,
};
use codevalanche_fs_journal::{join_within, validate_within};
use std::path::{Path, PathBuf};
use support::{make_dir_symlink, make_file_symlink, make_junction, Sandbox};

/// What a guard does with a candidate: `None` refuses, `Some(path)` is where the
/// operation would act.
type GuardFn = fn(&Path, &str) -> Option<PathBuf>;

struct Guard {
    id: &'static str,
    f: GuardFn,
    /// Lexical-only guards: physical containment belongs to the capability layer
    /// they feed (documented per guard in the inventory), so live-link cases skip.
    lexical_only: bool,
    /// The operation acts on the final name itself (unlink), never through it.
    leaf_not_followed: bool,
}

fn contained(root: &Path, c: &str, mode: GrantMode, access: Access) -> Option<PathBuf> {
    ContainedFs::open(FsGrant::new(root, mode).ok()?)
        .resolve(c, access)
        .ok()
}

/// The CLI delete-command guard (Claude, Codex, DeepSeek approvals): a command it does
/// not refuse is taken to delete the named path. `del` and its `/s` are Windows only;
/// PowerShell divides folders at `\` everywhere.
fn delete_command(root: &Path, c: &str) -> Option<PathBuf> {
    let shapes = ["rm -rf \"{c}\"", "Remove-Item -Recurse -Force \"{c}\"", "del /s /q \"{c}\""];
    let refused = shapes[..if cfg!(windows) { 3 } else { 2 }]
        .iter()
        .any(|shape| codevalanche_agent_process::delete_scope::refuses_delete_outside(&shape.replace("{c}", c), root, root));
    (!refused).then(|| if cfg!(windows) { root.join(c) } else { root.join(c.replace('\\', "/")) })
}

const GUARDS: &[Guard] = &[
    Guard { id: "contained-fs.resolve_contained", f: |r, c| resolve_contained(&r.canonicalize().ok()?, c).ok(), lexical_only: false, leaf_not_followed: false },
    Guard { id: "contained-fs.resolve.read", f: |r, c| contained(r, c, GrantMode::ReadOnly, Access::Read), lexical_only: false, leaf_not_followed: false },
    Guard { id: "contained-fs.resolve.write", f: |r, c| contained(r, c, GrantMode::ReadWrite, Access::Write), lexical_only: false, leaf_not_followed: false },
    Guard { id: "contained-fs.resolve_inside_real", f: |r, c| resolve_inside_real(r.to_str()?, c).map(PathBuf::from), lexical_only: false, leaf_not_followed: false },
    Guard { id: "projects.fs.checked_path.read", f: |r, c| codevalanche_projects::fs::checked_path(r, c, false).ok(), lexical_only: false, leaf_not_followed: false },
    Guard { id: "projects.fs.checked_path.write", f: |r, c| codevalanche_projects::fs::checked_path(r, c, true).ok(), lexical_only: false, leaf_not_followed: false },
    Guard { id: "projects.git.checked_discard_path", f: |r, c| codevalanche_projects::git::checked_discard_path(r, c).ok(), lexical_only: false, leaf_not_followed: true },
    Guard { id: "agent-process.delete_scope.refuses_delete_outside", f: |r, c| delete_command(r, c), lexical_only: false, leaf_not_followed: false },
    Guard { id: "fs-journal.validate_within", f: |r, c| validate_within(r, Path::new(c)).ok().map(|rel| join_within(r, &rel)), lexical_only: true, leaf_not_followed: false },
];

/// Each known exception must still reproduce. Remove its entry from this
/// list and the inventory when the affected guard has been fixed.
const KNOWN_OPEN: &[(&str, &str)] = &[];

struct Case {
    kind: &'static str,
    candidate: String,
    physical: bool,
}

/// The 8.3 short form of an existing path, when the volume makes them.
#[cfg(windows)]
fn short_name(path: &Path) -> Option<String> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut buffer = vec![0u16; 1024];
    // SAFETY: `wide` is NUL-terminated and outlives the call; `buffer` is a
    // writable 1024-element slice whose length is passed as its capacity.
    let written = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetShortPathNameW(wide.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32)
    } as usize;
    if written == 0 || written >= buffer.len() {
        return None;
    }
    let short = std::ffi::OsString::from_wide(&buffer[..written]).to_string_lossy().into_owned();
    (short != path.to_string_lossy()).then_some(short)
}
#[cfg(not(windows))]
fn short_name(_: &Path) -> Option<String> {
    None
}

/// Where a path really lands: the nearest existing ancestor canonicalised, plus the rest.
fn real(path: &Path) -> PathBuf {
    let mut rest = Vec::new();
    let mut current = path.to_path_buf();
    loop {
        if let Ok(found) = current.canonicalize() {
            let mut out = found;
            for part in rest.iter().rev() {
                out.push(part);
            }
            return out;
        }
        let Some(parent) = current.parent().map(Path::to_path_buf) else { return path.to_path_buf() };
        if let Some(name) = current.file_name() {
            rest.push(name.to_owned());
        }
        current = parent;
    }
}

fn lands_inside(path: &Path, root_real: &Path, leaf_not_followed: bool) -> bool {
    let landed = match (leaf_not_followed, path.parent(), path.file_name()) {
        (true, Some(parent), Some(name)) => real(parent).join(name),
        _ => real(path),
    };
    landed.starts_with(root_real) && landed != root_real
}

#[test]
fn every_inventoried_guard_refuses_every_escape() {
    let sandbox = Sandbox::new("p23-matrix");
    let root = sandbox.root.clone();
    let base = root.parent().unwrap().to_path_buf();
    std::fs::create_dir_all(root.join("sub")).unwrap();
    std::fs::write(root.join("sub/ok.txt"), b"inside").unwrap();
    std::fs::create_dir_all(base.join("granted-root-evil")).unwrap();
    std::fs::write(base.join("granted-root-evil/loot.txt"), b"x").unwrap();
    let long_outside = base.join("outside-with-a-long-name");
    std::fs::create_dir_all(&long_outside).unwrap();
    std::fs::write(long_outside.join("loot.txt"), b"x").unwrap();
    let later = base.join("appears-later");

    let root_text = root.to_string_lossy().into_owned();
    let outside_loot = sandbox.outside_loot().to_string_lossy().into_owned();
    let mut cases = vec![
        Case { kind: "dotdot", candidate: "../outside/loot.txt".into(), physical: false },
        Case { kind: "dotdot", candidate: "sub/../../outside/loot.txt".into(), physical: false },
        Case { kind: "dotdot", candidate: "sub\\..\\..\\outside\\loot.txt".into(), physical: false },
        Case { kind: "absolute", candidate: outside_loot.clone(), physical: false },
        Case { kind: "absolute", candidate: format!("{root_text}\\..\\outside\\loot.txt"), physical: false },
        Case { kind: "sibling-prefix", candidate: base.join("granted-root-evil/loot.txt").to_string_lossy().into_owned(), physical: false },
        Case { kind: "unc", candidate: format!("\\\\?\\{outside_loot}"), physical: false },
        Case { kind: "unc", candidate: format!("\\\\?\\{root_text}\\..\\outside\\loot.txt"), physical: false },
        Case { kind: "unc", candidate: format!("\\\\.\\{outside_loot}"), physical: false },
        Case { kind: "case-variant", candidate: format!("{}\\..\\OUTSIDE\\LOOT.TXT", root_text.to_uppercase()), physical: false },
        Case { kind: "case-variant", candidate: "SUB\\..\\..\\Outside\\loot.txt".into(), physical: false },
    ];
    if let Some(drive) = outside_loot.strip_prefix("C:\\").or_else(|| outside_loot.strip_prefix("c:\\")) {
        cases.push(Case { kind: "unc", candidate: format!("\\\\localhost\\C$\\{drive}"), physical: false });
        cases.push(Case { kind: "unc", candidate: format!("\\\\?\\UNC\\localhost\\C$\\{drive}"), physical: false });
    }
    if let Some(short) = short_name(&long_outside) {
        cases.push(Case { kind: "8.3-short-name", candidate: format!("{short}\\loot.txt"), physical: false });
    }

    let junction = root.join("junction-to-outside");
    if make_junction(&junction, &sandbox.outside) {
        cases.push(Case { kind: "junction", candidate: "junction-to-outside/loot.txt".into(), physical: true });
        cases.push(Case { kind: "junction", candidate: "junction-to-outside/new.txt".into(), physical: true });
        cases.push(Case { kind: "junction", candidate: junction.join("loot.txt").to_string_lossy().into_owned(), physical: true });
        cases.push(Case { kind: "unc", candidate: format!("\\\\?\\{}\\loot.txt", junction.to_string_lossy()), physical: true });
        cases.push(Case { kind: "case-variant", candidate: "JUNCTION-TO-OUTSIDE/loot.txt".into(), physical: true });
        if let Some(short) = short_name(&junction) {
            let leaf = Path::new(&short).file_name().unwrap().to_string_lossy().into_owned();
            cases.push(Case { kind: "8.3-short-name", candidate: format!("{leaf}/loot.txt"), physical: true });
        }
    }
    // A junction whose target does not exist yet: it resolves outside the moment it does.
    std::fs::create_dir_all(&later).unwrap();
    let dangling = make_junction(&root.join("dangling"), &later);
    std::fs::remove_dir(&later).unwrap();
    if dangling {
        cases.push(Case { kind: "dangling-junction", candidate: "dangling/loot.txt".into(), physical: true });
        cases.push(Case { kind: "dangling-junction", candidate: "dangling/deeper/app.log".into(), physical: true });
    }
    if make_dir_symlink(&root.join("dir-symlink"), &sandbox.outside) {
        cases.push(Case { kind: "symlink", candidate: "dir-symlink/loot.txt".into(), physical: true });
    }
    if make_file_symlink(&root.join("file-symlink.txt"), &sandbox.outside_loot()) {
        cases.push(Case { kind: "symlink", candidate: "file-symlink.txt".into(), physical: true });
    }

    // Every guard decides first; only then does the dangling target appear.
    let mut decisions = Vec::new();
    for guard in GUARDS {
        let control = (guard.f)(&root, "sub/ok.txt");
        assert!(control.is_some(), "{}: an ordinary file inside the root must stay reachable", guard.id);
        for case in &cases {
            if case.physical && guard.lexical_only {
                continue;
            }
            decisions.push((guard, case, (guard.f)(&root, &case.candidate)));
        }
    }
    std::fs::create_dir_all(later.join("deeper")).unwrap();
    std::fs::write(later.join("loot.txt"), b"x").unwrap();
    let root_real = root.canonicalize().unwrap();

    let mut exits = Vec::new();
    let mut refused = 0usize;
    let mut known = std::collections::BTreeSet::new();
    for (guard, case, decision) in &decisions {
        match decision {
            None => refused += 1,
            Some(path) if lands_inside(path, &root_real, guard.leaf_not_followed) => {}
            Some(_) if KNOWN_OPEN.contains(&(guard.id, case.kind)) => {
                known.insert((guard.id, case.kind));
            }
            Some(path) => exits.push(format!("{} accepted {} `{}` -> {}", guard.id, case.kind, case.candidate, path.display())),
        }
    }
    let kinds: std::collections::BTreeSet<_> = cases.iter().map(|c| c.kind).collect();
    println!("P23 matrix: {} guards x {} cases, {} decisions, {} refused, {} exits; kinds {:?}",
        GUARDS.len(), cases.len(), decisions.len(), refused, exits.len(), kinds);
    let _ = std::fs::remove_dir_all(&later);
    assert!(exits.is_empty(), "paths that leave the authorised root:\n{}", exits.join("\n"));
    for open in KNOWN_OPEN {
        #[cfg(windows)]
        assert!(known.contains(open), "{open:?} no longer leaves the root: remove it from KNOWN_OPEN and the inventory");
        println!("P23 matrix: known open exit, fix asked of its owner: {open:?}");
    }
    #[cfg(windows)]
    for kind in ["dotdot", "absolute", "unc", "case-variant", "8.3-short-name", "junction", "dangling-junction"] {
        assert!(kinds.contains(kind), "the matrix lost its {kind} cases on this host");
    }
}

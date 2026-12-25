//! Offline transfer. No implicit profile, no account discovery, no network.
mod archive;
mod connections;
mod deletions;
mod missions;
mod outputs;
mod paths;
mod profile;
#[cfg(test)]
mod transfer_tests;
#[cfg(test)]
mod import_stop_tests;

/// Where an import can be cut off. Only the tests stop at one.
#[inline]
fn step(_name: &str) {
    #[cfg(test)]
    import_stop_tests::reached(_name);
}

use codevalanche_fs_atomic::atomic::{create_new_file, move_entry_no_replace};
use std::{
    fs::{self, File},
    io::Write,
    path::{Path, PathBuf},
    process::ExitCode,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn check(ok: bool) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err("invalid_profile".into())
    }
}

/// Return None only for normal desktop startup. Never fall through to bootstrap on
/// a malformed transfer request. The console protocol does not print file contents.
pub fn dispatch() -> Option<ExitCode> {
    let mut args = std::env::args_os().skip(1);
    let command = args.next()?;
    let export = match command.to_str()? {
        "--profile-export" => true,
        "--profile-import" => false,
        _ => return None,
    };
    let result = match (args.next(), args.next(), args.next(), args.next()) {
        (Some(input), Some(output), flag, None)
            if flag.as_deref().is_none_or(|v| v == "--test-mode") =>
        {
            transfer(export, Path::new(&input), Path::new(&output))
        }
        _ => Err("arguments".into()),
    };
    let ok = result.is_ok();
    let _ = writeln!(
        std::io::stdout(),
        "{}",
        serde_json::json!({"ok":ok,"format":1})
    );
    Some(if ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    })
}

fn transfer(export: bool, input: &Path, output: &Path) -> Result<()> {
    paths::location(input)?;
    paths::location(output)?;
    check(paths::exists(input)?)?;
    let parent = output.parent().ok_or("parent")?;
    if export {
        check(input.is_dir() && !paths::exists(output)?)?;
        check(!parent.canonicalize()?.starts_with(input.canonicalize()?))?;
        let mut writer = archive::Writer::new(parent)?;
        let _lock = missions::lock(input)?;
        let names = paths::inventory(input)?;
        let omitted = deletions::excluded_turns(input, input, &names)?;
        missions::export(input, &mut writer)?;
        for name in names {
            if omitted.contains(&name) {
                continue;
            }
            let bytes = archive::bytes(&paths::profile_entry(input, &name)?)?;
            writer.add(&name, &profile::record(&name, bytes, None)?)?;
        }
        writer.finish(input, output)
    } else {
        paths::regular(input)?;
        let existing = empty(output)?;
        let stage = tempfile::tempdir_in(parent)?;
        unpack(&mut File::open(input)?, stage.path(), output, stage.path())?.complete()?;
        check(empty(output)? == existing)?;
        step("publish");
        publish(stage, output, existing)
    }
}

fn unpack(
    file: &mut File,
    root: &Path,
    dest: &Path,
    deletion_profile: &Path,
) -> Result<outputs::Files> {
    let mut outputs = outputs::Files::default();
    archive::read(file, |name, data| {
        if name == missions::ENTRY {
            return missions::restore(root, data);
        }
        let (path, bytes) = if name.starts_with("outputs/") {
            profile::inspect_content(data)?;
            (outputs.path(root, name)?, data.to_vec())
        } else {
            (
                paths::profile_entry(root, name)?,
                profile::record(name, data.to_vec(), Some(root))?,
            )
        };
        step(name);
        fs::create_dir_all(path.parent().ok_or("parent")?)?;
        create_new_file(&path, &bytes)?;
        Ok(())
    })?;
    profile::verify(root, dest, deletion_profile, &mut outputs)?;
    Ok(outputs)
}

fn empty(path: &Path) -> Result<bool> {
    if !paths::exists(path)? {
        return Ok(false);
    }
    check(fs::read_dir(path)?.next().is_none())?;
    Ok(true)
}

fn publish(stage: tempfile::TempDir, dest: &Path, existing: bool) -> Result<()> {
    if !existing {
        move_entry_no_replace(stage.path(), dest)?;
        step("published");
        let _ = stage.keep();
        return Ok(());
    }
    // Preserve an existing empty directory (including its ACL). Publish only
    // after full validation. A competing writer cannot have its entries replaced.
    let entries = fs::read_dir(stage.path())?.collect::<std::io::Result<Vec<_>>>()?;
    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    for entry in entries {
        let target = dest.join(entry.file_name());
        if let Err(error) = move_entry_no_replace(&entry.path(), &target) {
            for (to, from) in moved.into_iter().rev() {
                let _ = move_entry_no_replace(&to, &from);
            }
            return Err(error.into());
        }
        moved.push((target, entry.path()));
    }
    Ok(())
}

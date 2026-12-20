//! `extract_archive` (`extractAndroidArchive`) is the one reader of the SDK archives the emulator pane downloads.
//! It runs on the zip crate the workspace pins, so what lands on disk and what is refused is checked here
//! against real archives: a crate upgrade that changes how names, duplicates or entry data are read fails here.
use codevalanche_device_preview::android::contracts::Failure;
use codevalanche_device_preview::android::deps::Cancel;
use codevalanche_device_preview::android::install::extract_archive;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

enum Entry<'a> {
    File(&'a str, &'a [u8], CompressionMethod),
    Dir(&'a str),
    Link(&'a str, &'a str),
}

fn archive(entries: &[Entry]) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    for entry in entries {
        match entry {
            Entry::File(name, bytes, method) => {
                writer.start_file(*name, SimpleFileOptions::default().compression_method(*method)).unwrap();
                writer.write_all(bytes).unwrap();
            }
            Entry::Dir(name) => writer.add_directory(*name, SimpleFileOptions::default()).unwrap(),
            Entry::Link(name, target) => writer.add_symlink(*name, *target, SimpleFileOptions::default()).unwrap(),
        }
    }
    writer.finish().unwrap().into_inner()
}

/// Every occurrence of `from` replaced by `to` (same length): how a name the writer refuses gets into an archive.
fn renamed(mut bytes: Vec<u8>, from: &[u8], to: &[u8]) -> Vec<u8> {
    assert_eq!(from.len(), to.len());
    let mut at = 0;
    let mut hits = 0;
    while let Some(found) = bytes[at..].windows(from.len()).position(|w| w == from) {
        bytes[at + found..at + found + to.len()].copy_from_slice(to);
        at += found + to.len();
        hits += 1;
    }
    assert_eq!(hits, 2, "a name sits in its local header and in the central directory");
    bytes
}

struct Scene {
    _dir: tempfile::TempDir,
    root: PathBuf,
    file: PathBuf,
    out: PathBuf,
}

fn scene(bytes: &[u8]) -> Scene {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let file = root.join("sdk.zip");
    std::fs::write(&file, bytes).unwrap();
    let out = root.join("unpack");
    std::fs::create_dir(&out).unwrap();
    Scene { _dir: dir, root, file, out }
}

/// Every path under `root`, relative and `/`-joined, directories with a trailing slash.
fn listing(root: &Path) -> Vec<String> {
    fn walk(base: &Path, dir: &Path, into: &mut Vec<String>) {
        for item in std::fs::read_dir(dir).unwrap() {
            let path = item.unwrap().path();
            let relative = path.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/");
            if path.is_dir() {
                into.push(format!("{relative}/"));
                walk(base, &path, into);
            } else {
                into.push(relative);
            }
        }
    }
    let mut all = vec![];
    walk(root, root, &mut all);
    all.sort();
    all
}

fn extract(scene: &Scene, max_bytes: u64) -> Result<(), Failure> {
    extract_archive(&scene.file, &scene.out, max_bytes, &Cancel::new())
}

#[test]
fn a_well_formed_archive_lands_byte_for_byte_under_the_destination() {
    // Larger than the 64 KiB copy buffer, so the read loop goes round more than once.
    let library: Vec<u8> = (0..300_000u32).map(|i| (i * 7 % 251) as u8).collect();
    let bytes = archive(&[
        Entry::Dir("platform-tools/"),
        Entry::File("platform-tools/adb", b"adb program", CompressionMethod::Stored),
        Entry::File("platform-tools/lib64/libc++.so", &library, CompressionMethod::Deflated),
        Entry::File("source.properties", b"Pkg.Revision=35.0.2\n", CompressionMethod::Deflated),
    ]);
    let scene = scene(&bytes);
    assert_eq!(extract(&scene, 10_000_000), Ok(()));
    assert_eq!(
        listing(&scene.out),
        ["platform-tools/", "platform-tools/adb", "platform-tools/lib64/", "platform-tools/lib64/libc++.so", "source.properties"]
    );
    assert_eq!(std::fs::read(scene.out.join("platform-tools/adb")).unwrap(), b"adb program");
    assert_eq!(std::fs::read(scene.out.join("platform-tools/lib64/libc++.so")).unwrap(), library);
    assert_eq!(std::fs::read(scene.out.join("source.properties")).unwrap(), b"Pkg.Revision=35.0.2\n");
}

#[test]
fn a_name_that_is_not_utf8_is_read_as_cp437_and_lands_under_that_name() {
    let bytes = renamed(archive(&[Entry::File("cafX.txt", b"menu", CompressionMethod::Stored)]), b"cafX.txt", b"caf\x82.txt");
    let scene = scene(&bytes);
    assert_eq!(extract(&scene, 1_000), Ok(()));
    assert_eq!(listing(&scene.out), ["caf\u{e9}.txt"]);
    assert_eq!(std::fs::read(scene.out.join("caf\u{e9}.txt")).unwrap(), b"menu");
}

#[test]
fn names_that_climb_out_or_are_absolute_are_refused_and_nothing_is_written() {
    for name in ["../escape.txt", "tools/../../escape.txt", "tools\\..\\..\\escape.txt", "/escape.txt", "C:/escape.txt", "c:escape.txt"] {
        let scene = scene(&archive(&[Entry::File(name, b"payload", CompressionMethod::Stored)]));
        assert_eq!(extract(&scene, 1_000), Err(Failure::Other), "{name}");
        assert_eq!(listing(&scene.root), ["sdk.zip", "unpack/"], "{name}");
    }
}

#[test]
fn a_colon_a_nul_or_a_symbolic_link_is_an_archive_error() {
    let cases = [
        archive(&[Entry::File("tools/a:b.txt", b"stream", CompressionMethod::Stored)]),
        archive(&[Entry::File("tools/a\0b.txt", b"nul", CompressionMethod::Stored)]),
        archive(&[Entry::Link("tools/link", "../../outside")]),
    ];
    for (index, bytes) in cases.iter().enumerate() {
        let scene = scene(bytes);
        assert_eq!(extract(&scene, 1_000), Err(Failure::new("archive")), "case {index}");
        assert_eq!(listing(&scene.out), Vec::<String>::new(), "case {index}");
    }
}

#[test]
fn two_entries_with_one_name_are_refused_like_nodes_second_exclusive_open() {
    let bytes = archive(&[
        Entry::File("one.txt", b"first", CompressionMethod::Stored),
        Entry::File("two.txt", b"second", CompressionMethod::Stored),
    ]);
    let scene = scene(&renamed(bytes, b"two.txt", b"one.txt"));
    assert_eq!(extract(&scene, 1_000), Err(Failure::Other));
}

#[test]
fn the_declared_sizes_are_held_to_the_allowance() {
    let bytes = archive(&[
        Entry::File("a.bin", &[1u8; 600], CompressionMethod::Stored),
        Entry::File("b.bin", &[2u8; 400], CompressionMethod::Deflated),
    ]);
    let over = scene(&bytes);
    assert_eq!(extract(&over, 999), Err(Failure::new("archive")));
    let exact = scene(&bytes);
    assert_eq!(extract(&exact, 1_000), Ok(()));
    assert_eq!(listing(&exact.out), ["a.bin", "b.bin"]);
}

#[test]
fn a_damaged_or_foreign_file_is_an_archive_error() {
    let whole = archive(&[Entry::File("a.txt", b"text", CompressionMethod::Stored)]);
    for bytes in [b"not a zip archive at all".to_vec(), whole[..whole.len() - 10].to_vec(), vec![]] {
        let scene = scene(&bytes);
        assert_eq!(extract(&scene, 1_000), Err(Failure::new("archive")));
        assert_eq!(listing(&scene.out), Vec::<String>::new());
    }
}

#[test]
fn a_cancelled_extraction_stops_with_a_plain_failure_before_writing() {
    let scene = scene(&archive(&[Entry::File("a.txt", b"text", CompressionMethod::Stored)]));
    let cancel = Cancel::new();
    cancel.abort();
    assert_eq!(extract_archive(&scene.file, &scene.out, 1_000, &cancel), Err(Failure::Other));
    assert_eq!(listing(&scene.out), Vec::<String>::new());
}

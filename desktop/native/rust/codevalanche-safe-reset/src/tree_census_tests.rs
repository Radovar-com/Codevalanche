use super::*;

fn tree(name: &str, files: usize) -> PathBuf {
    let root = std::env::temp_dir().join(format!(
        "codevalanche-safe-reset-census-{name}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos()
    ));
    // Files spread over nested folders, plus an empty folder: only the
    // files are counted, at every depth.
    fs::create_dir_all(root.join("empty")).expect("empty folder");
    for index in 0..files {
        let folder = root.join(format!("level-{}", index % 3)).join("deeper");
        fs::create_dir_all(&folder).expect("folder");
        fs::write(folder.join(format!("file-{index}.txt")), "x").expect("file");
    }
    root
}

#[test]
fn the_census_counts_every_file_at_every_depth_and_no_folder() {
    let root = tree("exact", 5);
    let mut census = TreeCensus::new(TARGET_FILE_COUNT_CAP);
    inspect_tree(&root, &mut census).expect("walk");
    assert_eq!(
        census.finish(),
        TargetFileCount {
            files: 5,
            more_than_cap: false
        }
    );
    fs::remove_dir_all(root).expect("cleanup");
}

#[test]
fn the_census_stops_at_its_cap_and_says_more_than() {
    let root = tree("cap", 5);
    for (cap, expected) in [
        (
            3,
            TargetFileCount {
                files: 3,
                more_than_cap: true,
            },
        ),
        (
            4,
            TargetFileCount {
                files: 4,
                more_than_cap: true,
            },
        ),
        (
            5,
            TargetFileCount {
                files: 5,
                more_than_cap: false,
            },
        ),
        (
            6,
            TargetFileCount {
                files: 5,
                more_than_cap: false,
            },
        ),
    ] {
        let mut census = TreeCensus::new(cap);
        inspect_tree(&root, &mut census).expect("walk");
        assert_eq!(census.finish(), expected, "cap {cap}");
    }
    fs::remove_dir_all(root).expect("cleanup");
}

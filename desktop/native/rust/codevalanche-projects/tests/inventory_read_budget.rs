use codevalanche_projects::search::inventory_entries;
use std::time::Instant;

#[cfg(windows)]
#[path = "support/read_bytes.rs"]
mod io_cost;

#[test]
fn inventory_does_not_open_files_already_classified_by_extension() {
    let dir = tempfile::tempdir().unwrap();
    let data = vec![1u8; 8192];
    for i in 0..256 {
        std::fs::write(dir.path().join(format!("asset-{i}.PNG")), &data).unwrap();
    }
    let mut samples = Vec::new();
    #[cfg(windows)]
    let before = io_cost::read_bytes();
    for _ in 0..5 {
        let start = Instant::now();
        let inventory = inventory_entries(dir.path(), None).unwrap();
        samples.push(start.elapsed().as_micros());
        assert_eq!(inventory.len(), 256);
        assert!(inventory
            .iter()
            .all(|f| f.skip == Some("binary") && f.size == 8192 && f.content.is_none()));
    }
    #[cfg(windows)]
    {
        let bytes = (io_cost::read_bytes() - before) / 5;
        eprintln!("256 known binaries: {samples:?} us, {bytes} bytes/inventory");
        assert!(
            bytes < 16 * 1024,
            "{bytes} bytes read for known binary extensions"
        );
    }
}

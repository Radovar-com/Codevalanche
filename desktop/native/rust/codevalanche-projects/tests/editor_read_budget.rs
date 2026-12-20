use codevalanche_projects::files::tree::{hash, read_at, MAX_BYTES};
use std::time::Instant;

#[cfg(windows)]
#[path = "support/read_bytes.rs"]
mod io_cost;
#[cfg(windows)]
use io_cost::read_bytes;
// Separate test binary so process-wide counters don't include concurrent tests.
#[test]
fn editor_stops_at_binary_prefix_but_status_hashes_the_entire_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("preview.dat");
    let mut data = vec![b'a'; MAX_BYTES as usize];
    data[0] = 0;
    std::fs::write(&path, &data).unwrap();
    let mut times = Vec::new();
    #[cfg(windows)]
    let before = read_bytes();
    for _ in 0..11 {
        let start = Instant::now();
        let preview = read_at(&path, false).unwrap();
        times.push(start.elapsed().as_micros());
        assert_eq!(preview["kind"], "binary");
        assert_eq!(preview["sizeBytes"], MAX_BYTES);
        assert!(preview["content"].is_null());
    }
    #[cfg(windows)]
    {
        let bytes = read_bytes() - before;
        times.sort_unstable();
        eprintln!(
            "preview: median={}us max={}us bytes/preview={}",
            times[5],
            times[10],
            bytes / 11
        );
        assert!(
            bytes <= 11 * 64 * 1024,
            "{bytes} bytes for 11 binary prefixes"
        );
    }
    let status = read_at(&path, true).unwrap();
    assert_eq!(status["kind"], "binary");
    assert_eq!(status["sha256"], hash(&data));
    data[0] = b'a';
    data[128 * 1024] = 0;
    std::fs::write(&path, &data).unwrap();
    #[cfg(windows)]
    let before = read_bytes();
    let start = Instant::now();
    assert_eq!(read_at(&path, false).unwrap()["kind"], "binary");
    eprintln!("late binary: {:?}", start.elapsed());
    #[cfg(windows)]
    {
        let bytes = read_bytes() - before;
        eprintln!("late binary: {bytes} bytes");
        assert!(bytes < 300 * 1024);
    }
    data[128 * 1024] = b'b';
    std::fs::write(&path, &data).unwrap();
    assert_eq!(
        read_at(&path, false).unwrap()["content"]
            .as_str()
            .unwrap()
            .as_bytes(),
        data
    );
    data.push(b'c');
    std::fs::write(&path, &data).unwrap();
    assert_eq!(read_at(&path, false).unwrap()["kind"], "too_large");
}

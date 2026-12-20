use super::*;
use std::cell::Cell;
use std::time::Instant;

thread_local! {
    pub(super) static BUFFER: Cell<usize> = const { Cell::new(0) };
}

#[test]
fn editor_status_streams_digests_and_validates_split_utf8() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("file.txt");
    let mut data = vec![b'a'; MAX_BYTES as usize];
    for lead in 1..=3 {
        let start = lead * 65536 - lead;
        data[start..start + 4].copy_from_slice("💡".as_bytes());
    }
    std::fs::write(&path, &data).unwrap();
    BUFFER.set(0);
    let start = Instant::now();
    let report = read_at(&path, true).unwrap();
    eprintln!(
        "5 MiB status: {:?}, {} bytes of buffer",
        start.elapsed(),
        BUFFER.get()
    );
    assert_eq!(report["kind"], "text");
    assert_eq!(report["sizeBytes"], MAX_BYTES);
    assert_eq!(report["sha256"], hash(&data));
    assert!((1..=128 * 1024).contains(&BUFFER.get()));
    for (bytes, kind) in [
        (vec![], "text"),
        (vec![0xe2, 0x82], "not_utf8"),
        (vec![0xff, 0], "binary"),
        (vec![0xe2, 0x82, 0xac], "text"),
        (vec![0xff], "not_utf8"),
    ] {
        std::fs::write(&path, &bytes).unwrap();
        let report = read_at(&path, true).unwrap();
        assert_eq!(report["kind"], kind);
        assert_eq!(report["sha256"], hash(&bytes));
        assert_eq!(report["sizeBytes"], bytes.len());
    }
    data[65536] = b'?';
    std::fs::write(&path, &data[..65544]).unwrap();
    assert_eq!(read_at(&path, true).unwrap()["kind"], "not_utf8");
    data[65542] = 0;
    std::fs::write(&path, &data[..65544]).unwrap();
    assert_eq!(read_at(&path, true).unwrap()["kind"], "binary");
    data.push(b'a');
    std::fs::write(&path, &data).unwrap();
    let large = read_at(&path, true).unwrap();
    assert_eq!(large["kind"], "too_large");
    assert!(large["sha256"].is_null());
}

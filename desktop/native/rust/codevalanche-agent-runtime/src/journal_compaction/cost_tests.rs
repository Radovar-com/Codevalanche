use super::*;
use std::cell::Cell;
use std::io::{Read, Seek, SeekFrom};
#[test]
fn m12_pre_io_guard_counts_short_transfers_and_protects_the_closing_reserve() {
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let root = temp.path().join("journal");
    std::fs::create_dir(&root).unwrap();
    let src = root.join("events.jsonl");
    std::fs::write(&src, [0; 12]).unwrap();
    let cost = Cost::begin(&root).unwrap();
    cost.run(|| {
        let mut file = codevalanche_fs_journal::io_scope::File::open(&src).unwrap();
        let mut buf = [0; 12];
        file.read_exact(&mut buf).unwrap();
        let mut state = cost.counts.lock().unwrap();
        let input = input_document(&state.intervals, "fixture", vec!["events.jsonl".into()]);
        state.set_limit(&input).unwrap();
        state.input = Some(input);
        drop(state);
        reserve_close(4, 6).unwrap();
        let written = Cell::new(0);
        let dst = root.join("candidate.tmp");
        let transfer = |phase: &str, n: usize, maximum: usize| {
            cost.transfer(phase, &dst, written.get() as u64, true, n, &mut |admitted| {
                let transferred = admitted.min(maximum);
                written.set(written.get() + transferred);
                Ok(transferred)
            })
        };
        assert!(transfer("archive", 13, 13).is_err());
        assert_eq!(written.get(), 0);
        assert_eq!(transfer("archive", 12, 4).unwrap(), 4);
        assert_eq!(transfer("archive", 8, 8).unwrap(), 8);
        assert!(transfer("archive", 1, 1).is_err());
        assert_eq!(transfer("checkpoint", 6, 6).unwrap(), 6);
        assert!(transfer("checkpoint", 1, 1).is_err());
        file.seek(SeekFrom::Start(0)).unwrap();
        file.read_exact(&mut buf).unwrap();
        file.seek(SeekFrom::Start(0)).unwrap();
        assert_eq!(file.read(&mut buf).unwrap(), 8);
        assert!(file.read(&mut buf).is_err());
        Scope::phase("recovery", || {
            let mut tail = codevalanche_fs_journal::io_scope::File::open(&src).unwrap();
            tail.seek(SeekFrom::Start(8)).unwrap();
            assert_eq!(tail.read(&mut buf).unwrap(), 4);
            assert_eq!(tail.read(&mut buf).unwrap(), 0);
        });
        let receipt = cost.receipt();
        assert_eq!(receipt["io"]["total"], json!({"readBytes":36,"writtenBytes":18}));
        assert_eq!(receipt["confirmedInput"]["uniqueBytes"], 12);
    });
}

#[test]
fn repeated_ranges_charge_physical_reads_once_per_transfer_and_credit_only_original_bytes() {
    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let root = dir.path().join("journal");
    std::fs::create_dir(&root).unwrap();
    let src = root.join("events.jsonl");
    std::fs::write(&src, [0; 12]).unwrap();
    let cost = Cost::begin(&root).unwrap();
    cost.run(|| {
        let mut file = codevalanche_fs_journal::io_scope::File::open(&src).unwrap();
        for offset in [4, 0, 4] {
            file.seek(SeekFrom::Start(offset)).unwrap();
            file.read_exact(&mut [0; 8]).unwrap();
        }
        let first = cost.receipt();
        assert_eq!(first["input"], first["confirmedInput"]);
        assert_eq!(first["input"]["uniqueBytes"], 12);
        assert_eq!(first["io"]["total"]["readBytes"], 24);
        assert_eq!(first["confirmedLimits"], json!({"readBytes":36,"writtenBytes":18}));
        let rows = &first["input"]["intervals"];
        assert_eq!(rows, &json!([{"fileId":"events.jsonl","start":0,"endExclusive":12}]));
        assert_eq!(ranges_from(rows).unwrap()["events.jsonl"], vec![(0, 12)]);
        let invalid = json!([{"fileId":"events.jsonl","start":9,"endExclusive":8}]);
        assert_eq!(ranges_from(&invalid).unwrap_err(), "archive_checkpoint_cost_invalid");
        cost.replaced(&src);
        file.seek(SeekFrom::Start(0)).unwrap();
        file.read_exact(&mut [0; 4]).unwrap();
        let last = cost.receipt();
        assert_eq!(last["input"], first["input"]);
        assert_eq!(last["io"]["byRole"]["generated"]["readBytes"], 4);
        assert_eq!(last["io"]["total"]["readBytes"], 28);
    });
}

#[test]
fn interval_credit_matches_the_byte_intersection_for_every_eight_byte_layout() {
    let layouts: Vec<_> = (0u16..=255).map(|mask| {
        let mut ranges = Ranges::new();
        for bit in (0..8).rev() {
            if mask & (1 << bit) != 0 {
                add_range(ranges.entry("file".into()).or_default(), bit, bit + 1);
            }
        }
        ranges
    }).collect();
    for (a, observed) in layouts.iter().enumerate() {
        for (b, declared) in layouts.iter().enumerate() {
            let (spans, count) = ranges::intersection(observed, declared);
            assert_eq!(spans, layouts[a & b]);
            assert_eq!(count, (a & b).count_ones() as u64);
        }
    }
}

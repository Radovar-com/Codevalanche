//! The files in `fixtures/written_by_1_1_90` came out of version 1.1.90's own
//! store, with a vault that seals nothing. An update must keep every paired PC.

use std::path::Path;

use codevalanche_remote_pc::store::{PcStoreFailure, RemotePcStore, SecretVault};
use codevalanche_remote_pc::RemotePcs;

struct Plain;

impl SecretVault for Plain {
    fn seal(&self, plaintext: &str) -> Result<Vec<u8>, PcStoreFailure> {
        Ok(plaintext.as_bytes().to_vec())
    }
    fn open(&self, sealed: &[u8]) -> Result<String, PcStoreFailure> {
        String::from_utf8(sealed.to_vec()).map_err(|_| PcStoreFailure::SecretUnreadable)
    }
}

#[test]
fn every_paired_pc_keeps_its_name_secret_and_unconfirmed_stop() {
    let from = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/written_by_1_1_90/remote-pcs");
    let profile = tempfile::tempdir().unwrap();
    let store = RemotePcStore::new(profile.path(), Box::new(Plain));
    std::fs::create_dir_all(store.dir()).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        std::fs::copy(entry.path(), store.dir().join(entry.file_name())).unwrap();
    }
    let secrets: Vec<_> = store.list().unwrap().iter().map(|pc| (pc.display_name().to_owned(), store.device_secret(&pc.device_id).unwrap())).collect();
    assert_eq!(
        secrets,
        [("Home".to_owned(), Some("01".repeat(32))), ("Office".to_owned(), Some("02".repeat(32))), ("Office".to_owned(), None)]
    );
    let client = RemotePcs::open(profile.path(), Box::new(Plain), "This PC");
    assert_eq!(client.list().len(), 3);
    let waiting = client.pending_commands("bridge_one");
    assert_eq!(waiting.len(), 1, "a Stop whose answer was lost is still told");
    assert_eq!(waiting[0].command_id, "cmd_fixture_one");
}

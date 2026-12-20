# codevalanche-fs-journal
Implementează scrierea atomică, jurnalul tranzacțional, undo și recuperarea.
Intrare publică: `desktop/native/rust/kernel/codevalanche-fs-journal/src/lib.rs`.
Manifest: `desktop/native/rust/kernel/codevalanche-fs-journal/Cargo.toml`.
Workspace: `desktop/native/rust/kernel/Cargo.toml`.
Folosit de: `codevalanche-native-host`, `codevalanche-workspace-kernel`.
Integrare: `scripts/r300-replacement-ledger.mjs`, `tests/helpers/rustSatelliteRegistry.mts`.
Dependențe locale: `codevalanche-sha256`.
Teste: 197 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/kernel/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.

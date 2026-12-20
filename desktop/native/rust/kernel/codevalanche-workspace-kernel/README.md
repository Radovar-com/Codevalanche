# codevalanche-workspace-kernel
Planifică și aplică tranzacțional modificările din workspace.
Intrare publică: `desktop/native/rust/kernel/codevalanche-workspace-kernel/src/lib.rs`.
Manifest: `desktop/native/rust/kernel/codevalanche-workspace-kernel/Cargo.toml`.
Workspace: `desktop/native/rust/kernel/Cargo.toml`.
Folosit de: `codevalanche-native-host`.
Integrare: `scripts/r300-replacement-ledger.mjs`, `tests/helpers/rustSatelliteRegistry.mts`.
Dependențe locale: `codevalanche-fs-journal`, `codevalanche-index-core`, `codevalanche-sha256`, `codevalanche-text-core`.
Teste: 171 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/kernel/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.

# codevalanche-index-core
Indexează fișierele, simbolurile și dependențele pentru căutarea workspace-ului.
Intrare publică: `desktop/native/rust/kernel/codevalanche-index-core/src/lib.rs`.
Manifest: `desktop/native/rust/kernel/codevalanche-index-core/Cargo.toml`.
Workspace: `desktop/native/rust/kernel/Cargo.toml`.
Folosit de: `codevalanche-native-host`, `codevalanche-workspace-kernel`.
Integrare: `scripts/generate-credential-path-parity-corpus.mjs`, `scripts/r300-replacement-ledger.mjs`.
Dependențe locale: `codevalanche-sha256`, `codevalanche-text-core`.
Teste: 275 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/kernel/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.

# codevalanche-downloader
Execută operațiile native de descărcare prin protocolul dedicat.
Intrare publică: `desktop/native/rust/downloader/codevalanche-downloader/src/lib.rs`, `desktop/native/rust/downloader/codevalanche-downloader/src/main.rs`.
Manifest: `desktop/native/rust/downloader/codevalanche-downloader/Cargo.toml`.
Workspace: `desktop/native/rust/downloader/Cargo.toml`.
Folosit de: consumatori externi crate-urilor Rust.
Integrare: `scripts/prepare-codevalanche-engine-host-package.mjs`, `scripts/r300-replacement-ledger.mjs`.
Dependențe locale: `codevalanche-download-protocol`, `codevalanche-sha256`.
Teste: 43 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/downloader/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.

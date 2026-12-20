# codevalanche-contained-fs
Oferă operații de fișiere limitate la rădăcinile autorizate.
Intrare publică: `desktop/native/rust/codevalanche-contained-fs/src/lib.rs`.
Manifest: `desktop/native/rust/codevalanche-contained-fs/Cargo.toml`.
Workspace: `desktop/native/rust/Cargo.toml`.
Folosit de: `codevalanche-native-host`.
Integrare: `scripts/ci/local-ci-steps.mjs`, `scripts/prepare-contained-fs-test-probe.mjs`.
Dependențe locale: niciuna.
Teste: 32 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.

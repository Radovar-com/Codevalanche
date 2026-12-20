# codevalanche-pty-host
Rulează hostul terminalului prin protocolul PTY dedicat.
Intrare publică: `desktop/native/rust/pty-host/codevalanche-pty-host/src/lib.rs`, `desktop/native/rust/pty-host/codevalanche-pty-host/src/main.rs`.
Manifest: `desktop/native/rust/pty-host/codevalanche-pty-host/Cargo.toml`.
Workspace: `desktop/native/rust/pty-host/Cargo.toml`.
Folosit de: consumatori externi crate-urilor Rust.
Integrare: `scripts/prepare-codevalanche-engine-host-package.mjs`, `scripts/soak-codevalanche-background-runs.mjs`.
Dependențe locale: `codevalanche-pty-protocol`.
Teste: 63 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/pty-host/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.

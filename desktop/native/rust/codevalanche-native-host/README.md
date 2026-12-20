# codevalanche-native-host
Expune comenzile native și operațiile kernel către cockpitul aplicației.
Intrare publică: `desktop/native/rust/codevalanche-native-host/src/main.rs`.
Manifest: `desktop/native/rust/codevalanche-native-host/Cargo.toml`.
Workspace: `desktop/native/rust/Cargo.toml`.
Folosit de: consumatori externi crate-urilor Rust.
Integrare: `scripts/ci/local-ci-steps.mjs`, `scripts/plan-20260912/lot0-lib.mjs`.
Dependențe locale: `codevalanche-cli-discovery`, `codevalanche-contained-fs`, `codevalanche-desktop-route-domains`, `codevalanche-fs-journal`, `codevalanche-host-api`, `codevalanche-host-runtime`, `codevalanche-index-core`, `codevalanche-native-protocol`, `codevalanche-process-birth`, `codevalanche-sha256`, `codevalanche-text-core`, `codevalanche-workspace-kernel`.
Teste: 115 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.

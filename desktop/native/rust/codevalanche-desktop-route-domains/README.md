# codevalanche-desktop-route-domains
Rulează domeniile rutelor HTTP desktop (cadrul vizual, sănătate, notificări terțe, feature flags, starea Studio UI) pentru hostul nativ și pentru shell.
Intrare publică: `desktop/native/rust/codevalanche-desktop-route-domains/src/lib.rs`.
Manifest: `desktop/native/rust/codevalanche-desktop-route-domains/Cargo.toml`.
Workspace: `desktop/native/rust/Cargo.toml`.
Folosit de: `codevalanche-native-host` (cu feature-ul `ryu-js`), `codevalanche-desktop-shell` (fără el; lockfile-ul shell-ului nu conține `ryu-js`).
Integrare: `tests/rust/astra129-demand/Cargo.toml`, `tests/rust/astra131-ingress/Cargo.toml`.
Dependențe locale: `codevalanche-contained-fs`, `codevalanche-fs-journal`, `codevalanche-native-protocol`.
Teste: 53 atribute Rust detectate; `cargo test --locked -p codevalanche-desktop-route-domains --manifest-path desktop/native/rust/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.

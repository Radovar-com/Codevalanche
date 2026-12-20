# Politica mediului sidecar Node

Verificat în sursă la 26 octombrie 2026. Shell-ul desktop curent este Tauri, iar politicile vechi despre fuse-uri ale shell-ului retras nu descriu această rută.

Punctele de verificare sunt [sanitizarea mediului](../../desktop/src-tauri/src/sidecar.rs) și [shell-ul nativ](../../desktop/src-tauri). Aplicația nu mai distribuie un runtime Node; Node-ul pe care îl pornește un agent este instalarea proprie a persoanei. Versiunea de Node a scripturilor de build este în [package.json](../../package.json) și [.node-version](../../.node-version).

`NODE_OPTIONS` și `NODE_EXTRA_CA_CERTS` sunt variabile de control Node: verifică politica efectivă la granița de lansare, fără a presupune că mediul unui terminal este mediul copilului. O definiție de politică nu este dovadă că un artefact instalat a aplicat-o; pentru aceasta este necesară verificarea candidatului exact.

Documentul nu modifică încrederea TLS, secretele furnizorilor sau regulile produsului. [Procedura de release](../LOCAL-RELEASE-PUBLISH.md) descrie verificarea artefactului.

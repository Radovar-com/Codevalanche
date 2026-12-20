# Toolchain și capcane de verificare

Verificat în sursă la 26 octombrie 2026. Incidentele vechi de pe o anumită mașină nu constituie instrucțiuni pentru instalarea curentă; sunt păstrate în istoricul Git.

- Versiunea Node este cea din [.node-version](../.node-version); versiunile Node și npm cerute sunt în [package.json](../package.json), la `engines`. Instalarea reproductibilă este `npm ci`.
- Interfața desktop curentă este Tauri; ruta de operare este [procedura de release](LOCAL-RELEASE-PUBLISH.md). Auditarea documentației nu cere construirea unui instalator.
- Mediul Windows este citit fără a presupune capitalizarea cheilor: [helperul de build](../scripts/codevalanche-desktop-build-env.mjs) exportă `readWindowsEnvValue`. Nu recopia cheile într-o altă capitalizare.
- [Pregătirea testelor native](../scripts/prepare-contained-fs-test-probe.mjs) cere binarele native corespunzătoare. Dacă pregătirea eșuează, suita dependentă este NERULAT, nu verde.
- Verificarea TypeScript a repository-ului este `npm run verifica:schimbarea -- --suita typecheck`; configurația sa este [tsconfig.typecheck.json](../tsconfig.typecheck.json). Nu echivala o altă invocare de compilator cu acest script.
- Aplicația nu mai distribuie un runtime Node: [verificatorul artefactului](../scripts/verify-codevalanche-desktop-tauri-artifact.mjs) respinge orice `node.exe` din payload; identitatea unui executabil nu este dovedită doar prin existența fișierului.

Pentru documentație, `npm run ci:local` rulează numai verificările lotului curent pe această bază. Runnerul complet din Astra 59 este încă pe ramura de integrare, neîmbinată aici. [Auditul](../audit/ASTRA-116.md) separă verificările executate de cele NERULAT.

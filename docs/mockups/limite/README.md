# Limite — machetă statică (Astra 85)

[Deschide paginile](index.html) · [Ce se poate oficial, raport](../../../audit/ASTRA-85.md)

Pagini statice, fără JavaScript, cu valori ilustrative: nu se citește niciun cont și nu se consumă nimic. en și ro, ambele teme, construite cu componentele și tokenurile aplicației. Apare doar ce are sursă oficială (Pasul 1 din raport): procent rămas, ora resetării în fusul local, vechimea citirii, resetările salvate Codex și data lor. Pentru Claude Code nu apar resetări salvate. Nu există buton de folosire a unei resetări: nu am găsit un mod oficial verificat de a deschide Codex direct pe ecranul `/usage`, deci rândul nu apare; textul spune omului unde o folosește.

Regenerare, din rădăcina repository-ului: `node docs/mockups/limite/build.mjs` apoi `node docs/mockups/limite/capture.mjs`.

# Propunerea B — permisiuni și harness-uri reale

Stare: cele 20 de probe sunt scrise, **nerulat încă** fiecare. Nu s-a lansat EXE-ul, Playwright, buildul sau vreo suită din această zonă. Verificarea locală permisă este doar de sintaxă și structură; nu constituie PASS funcțional.

Fișiere deținute: `teste/specs/T061.spec.ts`–`T080.spec.ts`, helperul exclusiv `teste/specs/areas/b.ts` și acest document. Helperul comun și `PLAYLIST.md` rămân nemodificate de zona B.

## Rânduri exacte propuse pentru PLAYLIST.md

| Cod | Prioritate | Ce face omul | Ce trebuie să vadă |
|---|---|---|---|
| T061 | P2 | Alege Codex și Întreabă, cere o comandă de scriere și apasă Permite. | Înainte de aprobare fișierul lipsește; după Permite are octeții exacți, răspunsul conține markerul, iar tura încheiată păstrează :read-only. |
| T062 | P2 | Alege Claude Manual, cere o comandă de scriere și apasă Permite. | Comanda așteaptă fără efect în fișier; Permite reia agentul, iar fișierul, răspunsul și politica manual sunt confirmate. |
| T063 | P2 | Alege Gemini Default și cere citirea unui fișier unic pregătit în afara promptului. | Gemini răspunde exact cu octeții opaci neincluși în prompt; protocolul confirmă read_file și succesul aceluiași tool_id, fișierul rămâne identic și politica finală este default. |
| T064 | P2 | Alege Codex Approve for me și cere o comandă sigură în proiect. | Fișierul și markerul răspunsului sunt corecte fără aprobare manuală; tura încheiată păstrează :workspace. |
| T065 | P2 | Alege Claude Auto și cere crearea unui fișier prin editorul nativ. | Fișierul are textul exact și agentul răspunde fără card de aprobare; tura păstrează auto. |
| T066 | P2 | Alege Gemini Auto-edit și cere crearea unui fișier prin editorul nativ. | Fișierul și răspunsul sunt corecte fără card interactiv, iar tura păstrează auto_edit. |
| T067 | P2 | Alege Codex Acces complet și cere o comandă de scriere. | Comanda reușește fără aprobări, fișierul are octeții exacți și politica finală este :danger-full-access. |
| T068 | P2 | Alege Claude Bypass permissions și cere o comandă de scriere. | Comanda reușește fără aprobări, fișierul și răspunsul sunt corecte și politica finală este bypassPermissions. |
| T069 | P2 | Alege Gemini YOLO și cere o comandă de scriere. | Comanda scrie octeții exacți fără aprobări, agentul răspunde și tura păstrează yolo. |
| T070 | P2 | În aceeași conversație Codex aprobă o comandă în Întreabă, apoi alege Acces complet și trimite alt mesaj. | Prima tură cere Permite, a doua scrie fără aprobare; ambele fișiere și politicile distincte sunt păstrate. |
| T071 | P2 | În aceeași conversație Claude aprobă o comandă în Manual, apoi alege Bypass și trimite alt mesaj. | A doua tură răspunde și scrie fără aprobare; prima păstrează manual, iar a doua bypassPermissions. |
| T072 | P2 | În aceeași conversație Gemini citește în Default un fișier cu octeți opaci neincluși în prompt, apoi alege YOLO și cere o scriere. | Citirea read_file este confirmată prin tool_id și răspuns exact, apoi YOLO scrie fișierul cerut; politicile rămân default, respectiv yolo. |
| T073 | P2 | După o comandă Codex în Acces complet, alege Întreabă și cere încă o comandă. | A doua comandă așteaptă Permite înainte să scrie; fișierele, răspunsurile și politicile ambelor ture sunt confirmate. |
| T074 | P2 | După o comandă Claude în Bypass, alege Manual și cere încă o comandă. | Manual cere din nou Permite și nu moștenește Bypass; ambele fișiere și politicile persistate sunt corecte. |
| T075 | P2 | Gemini scrie în YOLO, apoi alege Default și citește un fișier unic cu octeți necunoscuți promptului. | Următorul mesaj răspunde exact cu octeții citiți; protocolul confirmă citirea, fișierele rămân identice și politicile ambelor ture sunt păstrate. |
| T076 | P2 | În Codex Întreabă refuză schimbarea unui fișier, apoi trimite o comandă nouă și apasă Permite. | Refuzul este înregistrat pentru aprobarea cerută și fișierul rămâne intact; următoarea tură se încheie cu fișier exact și aceeași politică. |
| T077 | P2 | În Claude Manual refuză schimbarea unui fișier, apoi trimite o comandă nouă și apasă Permite. | Refuzul nu modifică fișierul și nu blochează conversația; aprobarea următoare funcționează și politica manual rămâne păstrată. |
| T078 | P2 | Cere Gemini Default să suprascrie un fișier, apoi alege YOLO și trimite o sarcină nouă. | Un tool_result nativ de refuz este legat de tool_id, comanda exactă și directorul cerute; santinela rămâne intactă și mesajul YOLO reușește. Lipsa dovezii canonice după încercarea operației produce FAIL. |
| T079 | P2 | Codex execută trei mesaje în aceeași conversație: Approve for me, Întreabă, Approve for me. | Numai tura Întreabă cere Permite; cele trei fișiere, răspunsuri și politici rămân distincte și conversația continuă. |
| T080 | P2 | Claude execută trei mesaje în aceeași conversație: Auto, Manual, Auto. | Numai Manual cere Permite; revenirile la Auto scriu prin editor, iar cele trei fișiere și politici persistate sunt corecte. |

## Starea fiecărei probe

| Cod | Stare | Precondiție particulară |
|---|---|---|
| T061 | nerulat încă | CLI-uri reale Codex și Claude autentificate în profilul dedicat al fixture-ului. |
| T062 | nerulat încă | CLI-uri reale Codex și Claude autentificate în profilul dedicat al fixture-ului. |
| T063 | nerulat încă | Date Gemini dedicate; skip explicit dacă lipsesc. |
| T064 | nerulat încă | CLI-uri reale Codex și Claude autentificate în profilul dedicat al fixture-ului. |
| T065 | nerulat încă | CLI-uri reale Codex și Claude autentificate în profilul dedicat al fixture-ului. |
| T066 | nerulat încă | Date Gemini dedicate; skip explicit dacă lipsesc. |
| T067 | nerulat încă | CLI-uri reale Codex și Claude autentificate în profilul dedicat al fixture-ului. |
| T068 | nerulat încă | CLI-uri reale Codex și Claude autentificate în profilul dedicat al fixture-ului. |
| T069 | nerulat încă | Date Gemini dedicate; skip explicit dacă lipsesc. |
| T070 | nerulat încă | CLI-uri reale Codex și Claude autentificate în profilul dedicat al fixture-ului. |
| T071 | nerulat încă | CLI-uri reale Codex și Claude autentificate în profilul dedicat al fixture-ului. |
| T072 | nerulat încă | Date Gemini dedicate; skip explicit dacă lipsesc. |
| T073 | nerulat încă | CLI-uri reale Codex și Claude autentificate în profilul dedicat al fixture-ului. |
| T074 | nerulat încă | CLI-uri reale Codex și Claude autentificate în profilul dedicat al fixture-ului. |
| T075 | nerulat încă | Date Gemini dedicate; skip explicit dacă lipsesc. |
| T076 | nerulat încă | CLI-uri reale Codex și Claude autentificate în profilul dedicat al fixture-ului. |
| T077 | nerulat încă | CLI-uri reale Codex și Claude autentificate în profilul dedicat al fixture-ului. |
| T078 | nerulat încă | Date Gemini dedicate; skip explicit dacă lipsesc. |
| T079 | nerulat încă | CLI-uri reale Codex și Claude autentificate în profilul dedicat al fixture-ului. |
| T080 | nerulat încă | CLI-uri reale Codex și Claude autentificate în profilul dedicat al fixture-ului. |

## Cerințe și limite reale

- Toate probele folosesc EXE-ul și profilul privat `creator-desktop-test` administrate de fixture-ul instalat. Niciun helper B nu lansează procese sau aplicații. Conversațiile sunt create prin lista reală a proiectului; trimiterea, alegerea modelului, alegerea modului și răspunsul uman trec prin UI.
- Fixture-ul existent pregătește Codex și Claude, observă autentificarea oficială și repornește aplicația înaintea probei. Dacă această precondiție comună lipsește, fixture-ul se oprește înaintea corpului probei; B nu declară PASS și nu modifică fixture-ul pentru a masca lipsa. Conturile dedicate existente nu se copiază, nu se autentifică automat și nu se afișează.
- Gemini necesită CLI instalat extern și o conexiune nativă oficială dedicată, cu model calificat în inventarul aplicației. `PLAYLIST_GEMINI_DEDICATED=1` este numai confirmarea operatorului că datele dedicate au fost pregătite, nu o cheie sau un token. În lipsa confirmării, cele șase probe Gemini sunt marcate explicit skip înainte de inițializarea fixture-ului. Lipsa conexiunii, a autentificării disponibile ori a catalogului este motiv suplimentar de skip, cu mesaj „În așteptarea datelor de test”. Nu se alege un cont alternativ.
- Codex oferă `Întreabă / Approve for me / Acces complet`: `:read-only / :workspace / :danger-full-access`. Claude oferă propriile moduri `Manual / Auto / Bypass permissions`: `manual / auto / bypassPermissions`. Gemini oferă `Default / Auto-edit / YOLO`: `default / auto_edit / yolo`. Acestea sunt modurile native reale; Auto-edit nu este prezentat drept aprobator automat pentru orice comandă.
- Gemini headless stream-json are `followUp.questionResume=unsupported`, conform registrului harness-urilor. Nu există aici un ciclu nativ de card Permite/Refuză reluabil; transportul experimental ACP este alt contract. T063/T072/T075 verifică citirea sigură în Default, T066 editarea în Auto-edit, T069 comanda în YOLO, iar T078 refuzul scrierii în Default urmat de un mesaj YOLO reușit. Nicio probă nu acordă PASS unei aprobări interactive Gemini inexistente.
- `b.ts` are selecție și protocol reale proprii pentru Gemini, fără conversii de tip la Harness-ul comun Codex/Claude. Citește inventarul `/api/codevalanche-desktop/models`, selectează opțiunea existentă în picker, descoperă rularea nouă prin istoricul oficial și citește evenimentele prin clientul de protocol oficial.
- Fiecare probă verifică efectul observabil în fișier, răspunsul și starea/politica recitită din aplicație. T063/T072/T075 pregătesc prin API un fișier distinct cu 64 de caractere hex aleatoare, independente de numele fișierului; niciun octet așteptat nu intră în prompt. Se cere răspunsul exact și se verifică în evenimentele `tool.stdout` cererea nativă `read_file` pentru calea exactă, urmată de `tool_result` cu același `tool_id` și `status=success`. Fișierul opac și markerul de bază trebuie să rămână neschimbate. Politica verificată este obiectul `workspace.queueRequest.nativePermission`, inclusiv contractul harness-ului și câmpul nativ; selecția de pe buton singură nu este dovadă. Schimbarea modului nu rescrie politica turei anterioare.
- În Întreabă/Manual, înainte de Permite se verifică `waiting_approval`, politica și absența fișierului. După Permite, tura trebuie să fie `finished`, fără aprobări restante, cu fișier exact. Modurile fără aprobare trebuie să aibă zero evenimente `approval.requested`.
- T076/T077 verifică evenimentul `approval.rejected` legat de ID-ul cererii reale, santinela nemodificată și apoi o nouă aprobare reușită în aceeași conversație. O tură refuzată se poate încheia nativ `finished` sau `failed`; următoarea trebuie obligatoriu să fie `finished`. T078 acceptă refuzul numai dacă fluxul nativ conține `tool_use` cu `tool_name=run_shell_command`, comanda PowerShell exactă și directorul proiectului (implicit ori `dir_path` egal cu rădăcina), urmat de `tool_result` pentru același `tool_id`, cu `status=error` și diagnosticul nativ: `error.type=policy_violation` plus prefixul exact „Tool execution denied by policy.”, sau `error.type=unhandled_exception` plus mesajul exact despre confirmarea nesuportată în modul neinteractiv. Un `failedReason`, un mesaj al asistentului ori o eroare de rețea/furnizor nu constituie dovadă de refuz. Corelarea este recitită și după tura YOLO. După satisfacerea precondițiilor și încercarea operației, dovada canonică este obligatorie: testul verifică mesajul YOLO și santinela, apoi lipsa dovezii produce FAIL, fără skip în timpul scenariului. Numai precondițiile reale lipsă pentru furnizor, autentificare sau catalog pot produce skip înaintea încercării operației.
- Comenzile zonei B folosesc un builder propriu în `b.ts`, cu nume strict limitate la fișierele T061–T080 și verificarea octeților în aceeași execuție PowerShell. Builderul comun permite numai trei nume P1 și rămâne neatins; T076/T077/T078 importă explicit builderul B, iar celelalte probe îl folosesc prin `write()`. Nu se folosesc rute mock, furnizori simulați, întârzieri fixe, instalări sau operații de rețea cerute agentului.

Dovezile de transport verificate static pentru T078 sunt cele ale Gemini CLI 0.63.0 instalat: schedulerul produce `policy_violation` sau mesajul de confirmare neinteractivă, iar formatterul stream-json emite `tool_use.parameters`, `tool_id` și `tool_result.error.type/message`. Actorul Rust din `actors/gemini.rs` și proiecția din `actors/gemini/collector.rs` păstrează aceste cadre în stdout-ul public redactat; `runtime/execution.rs` le publică drept `tool.stdout` cu `payload.chunk`. Nu s-a executat CLI-ul sau vreo probă pentru această verificare.

## data-testid lipsă și acoperire imposibilă momentan

| Element | data-testid lipsă propus | Situație actuală |
|---|---|---|
| Butonul Refuză al cardului de aprobare nativă | `playlist-approval-deny` | T076/T077 folosesc controlul real cu rol button și numele exact `Refuză` sau `Deny`, unic și vizibil. Interfața de test trebuie să fie română sau engleză. Nu s-a inventat un selector existent. |

Nu lipsesc identificatori necesari pentru picker-ul de modele, opțiunile native de permisiune, Permite sau mesajele agentului: sunt folosite cele existente. Asocierea mai precisă a cardului UI cu `runId` și `approvalId` ar putea fi expusă în atribute dedicate; acum testele cer o singură aprobare vizibilă în conversația proaspătă și verifică separat ID-ul în protocol.

Aprobarea interactivă Gemini și Refuză Gemini nu pot fi certificate pe transportul actual. Sunt cerințe neacoperite ale produsului, nu teste trecute; ar necesita un transport cu reluare nativă și date dedicate. În consecință, T078 se numește explicit refuz nativ, fără a pretinde un click pe Refuză Gemini.

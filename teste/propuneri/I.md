# Zona I — regresii din buguri cunoscute

**27 probe implementate: T201–T227. Toate sunt nerulat încă.** Fiecare spec are un singur `test()`, cu helper în `specs/areas/i.ts` și bibliotecile existente ale runnerului; T227 reutilizează read-only verificarea/opririle Preview din zona F. Nu am pornit EXE, Playwright, build, typecheck sau suite. Verificarea locală este doar parsare TypeScript și existența importurilor, fără executarea modulelor testate. Playlist-ul și runnerul rămân în responsabilitatea coordonatorului.

Am citit integral HANDOVER-SOL-1.1.22 §8, RECHECK-COD-1.1.24, rapoartele A/B 1.1.19, RAPORT-TESTE-PLAYLIST (inclusiv actualizarea 1.1.29), RAPORT-1.1.22/23/24/25/26 și ESECURI-16-1.1.25. Maparea de mai jos separă cauzele, simptomele repetate și golurile reale. Un scenariu fără fixture sigură nu primește spec gol, cod T rezervat sau acoperire declarată.

## Rânduri pentru integrarea în playlist

| Cod | Prioritate | Ce face omul | Ce trebuie să vadă | Stare |
|---|---|---|---|---|
| T201 | P2 | Cere lui Codex listarea folderului de test și whoami prin terminal. | Comanda verifică markerul proiectului și o identitate Windows nenulă; fișierul rezultat are octeții exacți, tura se încheie fără aprobări. | nerulat încă |
| T202 | P2 | Compune prima comandă pe Ask, schimbă pe Full, apoi trimite. | Textul rămâne, politica salvată este danger-full-access, zero aprobări și fișierul exact. | nerulat încă |
| T203 | P2 | Claude creează un fișier; apasă Undo și Redo pe jurnalul turei. | Undo îl face absent prin API, Redo restaurează exact hi, iar fișierul și jurnalul complete persistă după restart. | nerulat încă |
| T204 | P2 | După un răspuns Claude deschide side chat și trimite o cerere nouă. | Copilul are părintele și workspace-ul corecte, Send funcționează, Claude încheie și salvează răspunsul exact numai în copil. | nerulat încă |
| T205 | P2 | Redeschide aplicația și detaliile conturilor oficiale Codex și Claude. | Aceleași două conexiuni sunt autentificate, fără Out of date sau cod brut în detalii. | nerulat încă |
| T206 | P2 | Alege Claude cu Anthropic API key, apoi încearcă Save cu cheia goală. | Formularul password required oprește salvarea; inventarul conexiunilor rămâne identic inclusiv după restart. | nerulat încă |
| T207 | P2 | Apasă Add connection. | Lista API este montată în sub 300 ms măsurați în renderer de la evenimentul click; inventarul rămâne identic. | nerulat încă |
| T208 | P3 | Caută Anthropic în lista providerilor și golește căutarea. | Placeholder-ul explică AI providers; filtrarea scoate și readuce DeepSeek, fără Finish later, fake stepper sau modificări de conexiuni. | nerulat încă |
| T209 | P2 | Tastează un șir public fals cu prefix Anthropic, apoi unul nerecunoscut. | Detectarea arată Claude și permite Save numai pentru primul format; nimic nu este trimis ori salvat. | nerulat încă |
| T210 | P2 | Redeschide conexiunea dedicată Claude key deja pregătită. | Aceeași revizie și credential salvat persistă; metoda din date și UI este API key. | nerulat încă |
| T211 | P2 | Încearcă un nume de proiect de 121 caractere ASCII. | Validare locală cu limita 120, dialogul rămâne, zero POST de creare și registrul rămâne identic. | nerulat încă |
| T212 | P2 | Deschide cele două proiecte și navighează taburile cu Home, End și săgeată. | Focusul și selecția se mută împreună, există un singur tab în ordinea Tab, markerii ambelor proiecte rămân exacți. | nerulat încă |
| T213 | P2 | Alege Emoji prin ArrowRight în dialogul pictogramei și creează proiectul. | Selecția și focusul radio coincid; exact emoji-ul ales persistă în preferințele durabile după restart. | nerulat încă |
| T214 | P2 | Alege culoarea pictogramei cu End și Home și creează proiectul. | Un singur radio este în ordinea Tab; culoarea randată corespunde valorii salvate și persistă după restart. | nerulat încă |
| T215 | P2 | Deschide About și repornește aplicația. | Versiunea concretă corespunde răspunsului nativ release-history cu entries și error=null; nu apare v…. | nerulat încă |
| T216 | P2 | Redeschide Files într-un proiect care are fizic markerul de test. | Editorul, breadcrumb-ul, API-ul și octeții de pe disc indică același fișier; folderul nu devine fals gol. | nerulat încă |
| T217 | P2 | Lansează 50 de citiri concurente ale registrului nativ. | Toate sunt 200/ok și păstrează identitățile proiectelor; markerii rămân exacți. | nerulat încă |
| T218 | P2 | Trimite două mesaje Codex în aceeași conversație și repornește. | Două runId distincte sunt finished; ambele răspunsuri exacte și unice rămân salvate. | nerulat încă |
| T219 | P2 | Trimite două mesaje Claude în aceeași conversație și repornește. | Două runId distincte sunt finished; ambele răspunsuri exacte și unice rămân salvate. | nerulat încă |
| T220 | P2 | Creează un proiect fără folder și redeschide aplicația. | Coordinator devine utilizabil fără CV-UI-002; un singur proiect și aceleași conversații persistă. | nerulat încă |
| T221 | P2 | Oprește Codex după apariția unui răspuns parțial și trimite iar. | Tura este cancelled, Stop dispare, parțialul rămâne salvat și următorul răspuns exact reușește. | nerulat încă |
| T222 | P2 | Oprește Claude după apariția unui răspuns parțial și trimite iar. | Tura este cancelled, Stop dispare, parțialul rămâne salvat și următorul răspuns exact reușește. | nerulat încă |
| T223 | P2 | Creează un proiect cu obiectiv când fixture-ul refuză scrierea draftului. | Dialogul păstrează textul exact, explică eșecul, iar proiectul și Coordinator-ul creat există o singură dată. Refuzul este dovedit prin contor. | nerulat încă |
| T224 | P2 | Salvează o pictogramă când fixture-ul refuză stocarea locală, apoi reîncearcă normal. | Dialogul și alegerea rămân, preferințele nu se schimbă la refuz; după retry exact emoji-ul ales persistă după restart. | nerulat încă |
| T225 | P2 | După restart, pe Codex Ask, aprobă o comandă și refuză alta. | Politica Ask persistă; Allow scrie octeții exacți, Deny nu creează fișierul, agentul recunoaște refuzul și rezultatele persistă după încă un restart. | nerulat încă |
| T226 | P2 | După restart, pe Claude Manual, aprobă o comandă și refuză alta. | Politica Manual persistă; Allow scrie octeții exacți, Deny nu creează fișierul, agentul recunoaște refuzul și rezultatele persistă după încă un restart. | nerulat încă |
| T227 | P2 | Codex pornește Preview gestionat, răspunde încă o dată, apoi redeschide conversația după restart. | Același server răspunde după ambele ture; niciun avertisment despre ultimul mesaj nesincronizat nu apare, iar ambele perechi exacte user/assistant sunt în istoricul canonic înainte și după restart. | nerulat încă |

## Precondiții și siguranța datelor

Fixture-ul `installed` verifică identitatea EXE-ului și profilul separat `creator-desktop-test`, resetează numai cazul de test, pregătește două proiecte sintetice și deține procesul. Nicio probă nu deschide un proiect personal și nu instalează/actualizează producția. Toate probele cu agenți cer CLI-urile oficiale autentificate din baseline și disponibilitate de utilizare; lipsa lor nu poate deveni PASS. EN/RO sunt limbile suportate de selectorii acestei zone.

- T201/T202/T203/T204/T218/T219/T221/T222/T225/T226: CLI-urile reale și modele calificate disponibile. T201 execută whoami, dar verifică doar ieșire nenulă; nu cere agentului să publice numele contului. T203 permite exclusiv Undo asupra fișierului propriu de test, nu ștergere manuală.
- T210: **precondiție cu skip explicit** dacă lipsește o conexiune `kind=api_key`, `driverId=anthropic`, numită exact `Playlist dedicated Claude key`, deja pregătită în profilul test. Corpul are aserțiuni reale despre aceeași identitate/revizie/metodă/credential salvat. Nu citește valoarea cheii. Proba nu acoperă introducerea, înlocuirea sau verificarea live a cheii.
- T207 măsoară montarea unei liste în rendererul cald; nu pretinde măsurarea primei probe CLI sau a unui server lent. Nu include overhead-ul apelurilor robotului în pragul de 300 ms.
- T209 folosește numai `sk-ant-PLAYLIST_T209_NOT_A_REAL_KEY` și `PLAYLIST_T209_UNKNOWN_FORMAT`, șiruri demonstrative publice. **Nu apăsa Save și nu înlocui șirul cu o cheie reală:** trace-ul înregistrează argumentele acțiunilor.
- T211 cere respingere înaintea POST-ului. Nu slăbește limita la 160 ca să urmeze bugul vechi.
- T213/T214/T220 creează numai proiecte noi în profilul de test și verifică readback-ul autoritativ, nu doar închiderea dialogului.
- T217 este încărcare cu citiri reale, fără mock. Nu dovedește timeout-ul de 10 s la saturație artificială sau sesiuni schimbate în coadă.
- T221/T222 așteaptă conținut real și stare running înainte de Stop. Nu folosesc un sleep de 5 s ca înlocuitor pentru streaming demonstrat.
- T223/T224 injectează numai un `QuotaExceededError` sintetic în `Storage.prototype.setItem` pentru prefixul public de draft, respectiv cheia publică de pictograme. Nu citesc valori secrete, nu editează fișierele produsului, nu simulează răspunsuri HTTP și restaurează metoda în `finally`. Un contor >0 dovedește atingerea ramurii. În T223 nu se reîncearcă trimiterea obiectivului, evitând lansarea accidentală a unui Coordinator din acea cerere; textul rămâne în dialogul de recuperare până la teardown.

## Bug deschis — avertisment de sincronizare după Preview

**OPEN / nereparat / T227 nerulat încă.** Auditul vizual al capturilor finale T006/T007 din P1 qa9, rularea `20261106-061607-8537593e`, a observat toast-ul real „Your last message hasn't synced to the server yet. Codevalanche keeps a copy and retries when you reopen this chat.” Serverul și criteriile celor două ture trecuseră. **P1 13/13 rămâne rezultatul criteriilor sale existente; nu certifică noul criteriu T227.** Logurile native anterioare au avut `fn4_run_evidence_owner_missing` / `fn4_goal_evidence_owner_missing` cu503, dar cauza toast-ului și legătura cu acele503 nu sunt demonstrate.

Contractele citite: `agentChatEntryPersistence.ts` separă explicit sincronizarea outboxului de starea terminală a rulării. `studioChatLocalEntriesStorage.ts` tratează localStorage ca outbox neconfirmat, retrimis la redeschidere; POST-ul real este ruta `/workspaces/{workspaceId}/conversations/{conversationId}/messages`. Nu scriem pe această rută în locul aplicației. Verificarea citește raportul canonic real `/conversations/{conversationId}/report`, respinge `entriesTruncated` și cere exact cele două mesaje user și cele două răspunsuri agent, în ordine, fără duplicate.

T227 urmărește toast-ul pe durata ambelor ture, navigării și restartului prin MutationObserver asupra atributului real Sonner `data-sonner-toast`. Textele de comparație provin direct din bundle-urile EN/RO pentru cheia reală `studio.run.lastMessageNotSynced`. Observatorul păstrează **numai un boolean**, iar binding-ul trimite numai `true`; nu exportă text de pagină/toast, corpuri HTTP sau credentiale. Atașamentul dedicat conține doar booleeni: avertisment observat, eroare observator și confirmările canonice înainte/după restart. Observarea absentă nu permite PASS. Capturile și trace-ul standard rămân cele ale fixture-ului installed existent.

Precondiții T227: Windows, EXE cu profilul de test verificat, Codex oficial autentificat și cache-ul privat Vite8.3.6 deja pregătit. Nu se instalează dependențe, nu se folosesc proiecte personale și fixture-ul nu pornește un server. Factory-ul local `startRegressionServer(app, harness, code)` acceptă strict **T227 sau T301**, validează manifestul/cache-ul, verifică `ownedPath`, scrie prin API cu `expectedPreviousContentSha256=absent` și confirmă Preview idle înaintea cererii către agent. Markerul, conversația și proiectul provin din codul real al probei. **T301 primește astfel pregătire proprie corectă, nu un alias T141**; root deține și modifică T301. Helperul F nu este modificat, iar guardul lui de cod nu este ocolit.

T227 cere aceeași identitate PID/launchId/port/url după două ture și răspuns HTTP cu markerul propriu, apoi oprește Preview-ul gestionat înainte de restart. Bugetele sunt limitate:300s pentru scenariu, timpii existenți `finish` pentru ture și15s pentru confirmarea asincronă a istoricului. Nu există sleep sau retry al mesajului care ar ascunde warning-ul. Chiar dacă redeschiderea recuperează mesajele, un toast observat în prima sesiune lasă proba FAIL.

## Mapare sursă → test implementat

Etichetele de tip R24/About sunt localizatoare ale secțiunilor unui raport care nu are ID-uri originale, nu identificatori inventați ai aplicației. Numai F01–F13/M01–M05 sunt ID-uri originale RECHECK. Acoperirea de mai jos înseamnă **test redactat, nerulat încă**, nu bug reparat ori PASS.

| Bug / cauză distinctă din sursă | Test nou | Limita acoperirii |
|---|---|---|
| HANDOVER 8.0 schimbare Ask→Full în timpul primei compuneri; R24/Codex Ask→Full | T202 | Politica turn/start și rezultatul terminal, fără aprobări. Schimbarea în timpul unei ture este alt scenariu. |
| HANDOVER 8.4.1; A/Codex pas3 — terminal Windows nu pornește | T201 | Listare și whoami executate în același shell; fișier exact și finished. |
| HANDOVER 8.4.3; A/pas3 — Allow/Deny nu fuseseră exercitate cu mutație | T225, T226 | Fiecare harness cere două aprobări reale după restart; o comandă este aprobată și alta refuzată, cu readback după încă un restart. Nu se declară migrarea unui card deja pending la închidere. |
| HANDOVER 8.4.4; A/Claude pas5 — Undo eșuează | T203 | Undo și Redo din jurnalul turei, absență și octeți după restart. |
| HANDOVER 8.4.5; A/Claude pas6 — side chat model moștenit nevalid | T204 | Model real moștenit de copil și răspuns Claude; nu forțează artificial scoaterea modelului din catalog. |
| HANDOVER 8.1 eticheta greșită Official sign-in pentru o cheie | T210 | Conexiune dedicată preexistentă; salvarea cheii rămâne blocată separat. |
| HANDOVER 8.1 starea Out of date; B/Codex+Claude; R24/Your AIs | T205 | Conturile oficiale autentificate în profilul test sunt observate și recitite după restart. |
| HANDOVER 8.2 lipsa ofertei Claude API | T206 | Ofertă, formular și refuzul cheii goale; nu pretinde folosirea unei chei. |
| HANDOVER 8.3.1 deschiderea lentă a listei | T207 | Prag real de 300 ms la click, listă montată înainte de alte acțiuni. |
| HANDOVER 8.3.2/3/5 Finish later, fake stepper, placeholder absent | T208 | Controlul UI și filtrarea reală, inventar nemodificat. |
| HANDOVER 8.3.4 etichetare/detectare paste key și Save condițional | T209 | Format Anthropic recognoscibil și format necunoscut; fără transmitere. |
| RECHECK F01 — obiectiv pierdut la seed refuzat | T223 | Refuz real al stocării rendererului și text păstrat; nu doar invocarea unui helper. |
| RECHECK F03 — limita 160/120 | T211 | ASCII 121 și zero POST; nu pretinde acoperire Unicode completă. |
| RECHECK F05 — Save icon închide fără salvare | T224 | Dialogul real Project settings, readback durabil neschimbat la refuz, retry reușit. |
| RECHECK F12 — contract de tastatură al taburilor incomplet | T212 | Focus, aria-selected și roving tabIndex; markerii proiectelor nu se schimbă. |
| RECHECK F13 — Emoji și Color fără navigare radio | T213, T214 | Cauzele sunt păstrate ca două probe, fiecare cu selecție salvată durabil. |
| R24/About; R25/pct3 — icu_out_of_subset ascunde versiunea | T215 | Ruta nativă curentă și UI, fără fabricația unui audit instalat. |
| R24/Create landing; R24/Relaunch; R25/pct4 recuperare bootstrap | T220 | Proiect sintetic creat/redeschis și Coordinator utilizabil; nu profil personal migrat. |
| R24/Files după restart; R25/pct4 folder fals gol | T216 | Marker existent fizic înainte și după restart, API și editor. |
| R24/native_busy; R25/pct1 pool refuză citiri concurente | T217 | 50 de GET reale; timeout/sesiune în coadă rămân cazuri separate. |
| R24/Codex draft revine fără răspuns; Playlist1.1.29 al doilea mesaj Codex întrerupt | T218 | Două ture reale fără unelte, răspunsuri exacte și istoric după restart. Cauza dispose/cleanup nu este presupusă din succes. |
| R24/Claude draft revine fără răspuns | T219 | Două ture reale; nu declară acoperit returul MCP preview_start, care are altă cauză. |
| R24/Stop Codex fără stare finală demonstrată | T221 | Stop după streaming demonstrat și următoarea tură reușită. |
| R24/Stop Claude Run failed și Send/Stop simultan | T222 | Stop după streaming demonstrat, Stop retras și următoarea tură reușită. |
| Audit vizual P1 qa9 run20261106-061607-8537593e T006/T007 — lastMessageNotSynced după Preview | T227 | OPEN: server gestionat, două ture Codex și observare continuă a toast-ului; exact mesajele canonice înainte/după restart. Cauza503 nu este atribuită fără dovadă. |

## Cauze fără test nou — blocate / nescrise

**Aceste rânduri nu sunt teste automate implementate.** Nu au fișier Txxx și nu se includ în numărul 27. Toate au starea **nerulat încă — blocat, scenariu nescris**. Sunt necesare fixture-urile de mai jos înainte de a pretinde acoperire. Testele existente ale altor zone sunt menționate doar ca puncte de integrare, nu ca rezultat verificat aici.

| Sursă / cauză distinctă | Ce trebuie verificat concret | De ce este blocat / fixture sigură necesară |
|---|---|---|
| HANDOVER 8.0: schimbare mod în timpul unei ture și modul raportat de harness | Tura curentă păstrează politica inițială; numai următoarea primește selecția nouă, composerul arată modul confirmat. | Barieră de turn/start și notificare nativă de politică cu proveniență; T202 acoperă numai schimbarea înaintea primei trimiteri. |
| HANDOVER 8.0 Full: sandbox și aprobare proprie în afara proiectului | Codex și Claude scriu într-un director frate de test, rulează shell și pornesc server; zero aprobări din toate straturile. | Director frate autorizat fizic și lansare cu custodie nativă demonstrată; helperul comun `ownedPath` permite numai proiecte, deci nu îl ocolesc. T202 acoperă numai comanda din proiect. |
| HANDOVER 8.0/8.7.A: Job închide serverul la sfârșit de tură; TTL10min | Server shell pornit de fiecare harness rămâne același PID/port după 11 minute. | Fixture cu server shell, token de identitate HTTP și custodie a întregului arbore, inclusiv teardown. Preview gestionat nu este substitut pentru server arbitrar pornit de agent. |
| HANDOVER 8.7.A: evacuare LRU la conversația3/4 | Serverul primei conversații rămâne același după încă trei conversații. | Aceeași fixture de proces shell sigur; cauza LRU rămâne separată de încheierea turei și TTL. |
| HANDOVER 8.0/8.7.D: Stop, închidere proiect, app exit și orfani | Procesul deținut și toate descendentele se închid, portul nu mai răspunde. | Manifest de custodie PID+creationTime și porturi proprii; fără oprirea proceselor personale. Zona F are scenarii pentru Preview gestionat, nevalidate aici. |
| HANDOVER 8.7.B: două Vite în același folder | Preview adoptă serverul shell al agentului; niciun al doilea Vite sau nou cache concurent. | Server shell deținut, inventar proces/cwd și identitate HTTP. Un test doar cu Preview gestionat nu exercită adoptarea. |
| HANDOVER 8.7.C: readiness înaintea primului modul, reload optimizare și useLayoutEffect null | Prima pagină și primul modul real se încarcă fără App boot error; un reload automat la invalidarea deps. | Fixture Vite rece într-un folder nou fără ștergere cache și instrumentare first-module/reload. HTTP200 singur nu probează readiness. |
| HANDOVER 8.1: operație veche pending după crash; termen20s | Pending vechi este eliminat, cheia rămâne, o reverificare se încheie finit. | Profil test sintetic cu operație pending legată de un credential dedicat, instalat prin canal de setup fără trace. Nu scriu manual în vault/store. |
| HANDOVER 8.1: mesaj dublu connectionId+messageKey | Un refuz produce exact o explicație; retry pornește o operație nouă și termină. | Fixture de verificare refuzată controlat și receipt-uri de operație; T205 nu reproduce eroarea dublată. |
| HANDOVER 8.2: salvare și execuție cheie Anthropic run-only | Cheia se salvează, Claude Code răspunde, credentialul nu ajunge la alte rulări/jurnal. | Canal secret exclus din argumente trace/video și cheie dedicată. Nicio cheie reală în fill/type/evaluate. T206/T210 nu substituie această probă. |
| HANDOVER 8.3.4: formate OpenAI/DeepSeek/Z.ai | Formatele ambigue cer alegere; nu se atribuie greșit providerul. | Exemple publice de format contractual, fără chei vii. Z.ai nu are prefix distinctiv documentat în sursa curentă; nu inventez unul pentru a fabrica PASS. T209 este numai Anthropic/unknown. |
| HANDOVER 8.4.2; A/Codex pas4: Close în mijlocul streamului, Blocked/CV-RUN-001 | Parțialul exact rămâne, card Run interrupted/Continue, mesaj nou finalizat fără cod brut. | Proba sigură de oprire completă în streaming și dovada rehidratării, cu teardown bounded. T218 este restart după ture încheiate, nu acest caz. |
| HANDOVER 8.5; B/Gemma: lipsă din catalog, start engine și răspuns | Gemma și LFM2.5 în lista locală; Gemma Ready cu progres și răspuns real, fără failure la120s. | Modele dedicate preinstalate și exclusivitate verificabilă pentru portul11540, fără pornirea/oprirerea unui runtime personal. T054 din zona A este inventar, nu inferență. |
| HANDOVER 8.6: resturi Node în pachet | Pachetul și procesele aplicației nu conțin/lansează runtime Node retras. | Inventar de artefact cu autoritate asupra pachetului instalat și custodie proces. Pulsul Rust/Node singur nu dovedește absența fișierelor. |
| RECHECK F02 — retry după Coordinator eșuat creează proiect nou | Eșecul Coordinator după POST reușit; retry folosește exact același workspace și un singur Coordinator. | Punct de injectare al eșecului Coordinator în EXE; fără mock de rută ori import de helper în locul fluxului UI. T223 nu acoperă această cauză. |
| RECHECK F04 — redenumire refuzată după import GitHub | Import reușit, PATCH409; nume autoritativ și rezultat parțial, retry fără clonă nouă. | Repository de test și picker proof real într-un sandbox local, plus refuz PATCH controlabil; nu acces GitHub ori proiecte personale. |
| RECHECK F06 — upload vechi suprascrie preset nou | Upload întârziat, alegere preset, răspuns vechi; presetul nou rămâne salvat. | Fixture upload cu barieră reală de completare și imagine publică, fără a transforma uploadul într-un răspuns inventat. |
| RECHECK F07 — Apply vechi șterge căutarea nouă | Apply blocat la barieră, căutare nouă finalizată, receipt vechi nu șterge rezultatele noi; bytes corecți. | Barieră de mutație nativă și două fișiere sintetice; fără sleep sau reordonare aleatorie. |
| RECHECK F08 — refresh eșuat suprascrie succes Apply/Undo | Receipt și bytes păstrează succesul, refresh are eroare distinctă, fără reaplicare. | Injectare doar a readului de reconciliere după receipt real, atât Apply cât și Undo. |
| RECHECK F09 — pending Overview și Create fără ieșire | Overview expiră în eroare/Retry; Create permite Cancel și reconciliază rezultat neconfirmat fără duplicare. | Transport controlat care rămâne pending, respectă abort și permite readback de reconciliere. Cele două suprafețe trebuie probate separat. |
| RECHECK F10 — Artifacts error+Loading simultan | Document real selectat, citire refuzată; o singură stare terminală și retry funcțional. | Fixture document indexat și refuz de read determinist, fără a corupe fișier personal. |
| RECHECK F11a — Copy vechi atribuit fișierului B | Copy A la barieră, selectare B, finalizare A; feedbackul nu aparține lui B. | Clipboard test izolat cu barieră și două artefacte reale, evitând clipboardul personal. |
| RECHECK F11b — clipboard reject netratat | Copy contents și Copy path refuzate arată eroare tradusă și permit retry; niciun fals Copied. | Clipboard izolat cu refuz contractual, pentru ambele acțiuni. Separat de cursa F11a. |
| RECHECK M01 — carduri/banner Search preview proprii | Plan cu refuz și hunk-uri reale, wrapper comun Card/Banner fără pierderea gating-ului. | Fixture Search cu plan refuzat și identificare DOM a piesei comune; aserțiunea de import/regex nu este acoperire. |
| RECHECK M02 — aprobări/întrebări/recovery cu suprafețe proprii | Decizii reale și focus corect în piesele comune pentru fiecare stare. | Fixture de întrebare provider/browser/recovery cu proveniență și contract DOM data-slot, nu doar prezența unui Button. |
| RECHECK M03 — banner setări deteriorate propriu | Profil sintetic damaged/restored cu backup păstrat, suprafață comună și restaurare confirmată. | Generator de profil sintetic corupt; nu se corupe settings din baseline ori din profilul personal. |
| RECHECK M04 — erori conversație și import/sync proprii | O acțiune refuzată și un mesaj import/sync folosesc Banner comun și identitate corectă. | Fixture import local cu eroare controlată și contract DOM al suprafeței, fără conturi externe. |
| RECHECK M05 — onboarding context/succes/no imports proprii | Cele trei stări reale folosesc Card/Banner/BlankSlate și păstrează navigarea. | Fixture cold-profile sintetic și importuri de test; baseline-ul comun sare onboardingul. |
| R22/write_safety — prefix canonic Windows pierde baseline | Turn edit în proiect cu drive/UNC și spații: baseline, Undo și fișiere vecine protejate. | Volum/partaj UNC sintetic cu custodie. T203 este Undo obișnuit și nu pretinde regresia specifică de path. |
| R22/plugin Claude — argumente mcp/plugin cu prefix verbatim | Plugin oficial de test din cale cu spații funcționează, căile interne rămân canonice. | Fixture plugin inert semnat/deținut și observare safe a argumentelor filtrate; fără modificarea pluginurilor personale. |
| R22/Claude update — comparație separatori/UNC | Autoritatea acceptă exact executabilul propriu și refuză vecinii/lipsa; nicio actualizare personală. | Fake vendor updater într-o instalare izolată și receipt de ownership; update de producție interzis. |
| R23/fereastră — resize după copil Browser | Studio umple exact client rect după închiderea unui copil WebView2, inclusiv maximizat. | Fixture Win32/Wry cu copil deținut și geometrie din ambele containere; captură vizibilă singură nu certifică rect-ul nativ. |
| R23/fereastră — caption de la primul render | Cele trei controale funcționează înaintea Studio fără salt de poziție. | Observare nativă înaintea bootstrapului; app fixture se atașează după această etapă. |
| R23/fereastră — salt42→36→42 la boot-cover | Skeleton, covering, revealing și Studio au aceeași geometrie în două teme. | Timeline nativ al fazelor și geometrie per fază; nu se deduce din sursă. |
| R24/Terminal; R25/pct2 — gate NodeDemand înaintea PTY existent | Terminal integrat ConPTY trimite o comandă și returnează marker real, fără eroare de componentă lipsă. | Helper/PTY deținut și terminal xterm cu stdin+stdout observabile; T201 este shell-ul agentului, altă cauză. |
| R24/Vitrina recovery — restaurare proiect anterior greșit | Revenire din Vitrina și Retry păstrează proiectul sintetic selectat. | Fixture cu proiect anterior și route-recovery determinist; fără proiect real restaurat automat. |
| R24/Activity — surse indisponibile și ID brut | Toate sursele reale încărcate pentru proiectul sintetic, etichete umane și Retry finit. | Fixture cu istoric Git/agent/comenzi cunoscut și ID→nume autoritativ, fără a lua un panou gol drept PASS. |
| R24/Quit — verificarea taskurilor eșuează | Quit primește starea reală a taskurilor și închide procesul deținut fără avertisment fals. | Fixture cu task activ și read de activitate controlat; simplul app.stop nu dovedește verificarea înainte de Quit. |
| R24/Profile; R25/fus IANA — activitate nu se poate citi | Query cu Europe/Helsinki, interval la DST și date sintetice cunoscute returnează bucket-uri exacte. | Profil de utilizare sintetic fără identitate/contact și ceas de query controlat; nu schimb ceasul Windows. |
| R24/Usage proiect — citire eșuată | Consum sintetic cunoscut apare exact în proiectul corect după Refresh. | Fixture de text_usage cu contori/proveniență și fără cont real; o valoare goală nu e probă. |
| R24/sidebar model ID brut / Activity workspace ID brut | Numele uman în ambele suprafețe, identitatea internă corectă în date. | Fixture cu model/display-name și istoric Activity cunoscute; nu se declară acoperire din absența unui cod de eroare. |
| R25/tick privat — Origin/cookie greșite | Tick nativ ajunge la ownerul corect; origini ostile și duplicate refuzate. | Fixture de compoziție nativă cu antete și sesiune de test fără export cookie în trace. |
| R25/logout în coadă revocă sesiune nouă | Read/barieră, schimbare identitate, logout vechi409, sesiunea nouă funcțională. | Două sesiuni identitate sintetice și barieră a cozii; fără logout pe cont personal. |
| R25/body prea mare devine404 | Limita nativă returnează413 înainte de citirea corpului; request normal funcționează după refuz. | Transport de test al aceleiași rute și limită autoritativă, fără a încărca arbitrar corpuri mari în EXE. |
| R25/activare conexiune cere reload Node | Prima activare și reconciliere după restart au aceeași revizie/activationId, zero apeluri legacy. | Credential dedicat creat prin canal secret sigur și instrumentare a ownerului; T205 nu exercită activarea inițială. |
| R26/login restore/reconnecting și fallback Node | Login/Guest/list/switch/logout/restaurare cu owner nativ și sesiuni sintetice, fără reconnect permanent. | Identitate de test pregătită fără secrete în capturi și OIDC fixture; profilul Guest comun nu dovedește login. |
| R26/boot — replay și pornire lentă | Profil sintetic vechi cu volume cunoscute, replay complet și tamper refuzat; UI utilizabil sub prag. | Generator public de jurnal/snapshot vechi și custodie a copiei. Profilul personal nu se copiază sau modifică în această zonă. |
| Playlist1.1.29/Claude MCP — preview_start ready fără tool_result | Tool request primește matching result, tura se încheie și serverul real răspunde. | Fixture Preview gestionat cu dependențe Vite private și MCP real; root rulează/fixează P1/T007. T219 fără unelte nu substituie acest bug. |
| Playlist1.1.29/jurnal diagnostic fără tool identity | Eveniment real diagnostic păstrează tool identity și final finished. | Fixture de eroare tool diagnostic cu jurnal real de producție; un răspuns simplu nu garantează atingerea ramurii. |
| Playlist1.1.29/timestamp sub-ms | Eveniment observat cu fracție sub-ms este normalizat la limita apelului, jurnalul persistă și restartul acceptă datele. | Fixture de ceas/observator controlat; T218/T219 verifică restartul normal, nu declanșează precis această cauză. |
| Playlist1.1.29/recovery reserved_by_current pentru run rehidratat finished | Recovery acceptă vechea rezervare finished și refuză owner străin, fără pierderea datelor. | Profil sintetic cu receipt de custodie vechi; nu editare manuală a rezervării profilului. |
| Playlist1.1.29/scripturi de bootstrap alipite | Puntea aplicației și pulsul test funcționează simultan de la boot. | Fixture de boot înaintea instalării scripturilor; testul existent T018 este punctul de integrare, neexecutat aici. |

Nu transform în buguri noi: Gemini/Kimi/ZCode neautentificate în B, OpenCode/Pi absente, diferența de versiune Codex PATH/runtime, limitele reale de utilizare, erorile operatorului, quoting-ul vechi al robotului, ID-ul optimist urmărit greșit, fixtura Node nepotrivită pentru detectorul Preview, taskul nocturn care nu găsea calea, suitele istorice Node retrase, aserțiunile POSIX pe Windows, lipsa SystemRoot/directorului fixture și cele16 eșecuri de pregătire clasificate în ESECURI-16. Problemele de cotă/integritate și cursa ACP cancel din rapoartele native nu au cauză operațională suficient delimitată pentru un nou test EXE: rămân investigație cu fixture nativă, nu PASS declarat ori bug GUI inventat. Golurile de traducere pentru provider/eroare necunoscute din R23 cer și ele fixture cu identificator necunoscut real, fără a inventa o conexiune în registru.

## data-testid lipsă — numai propuneri

Nu am modificat aplicația și nu folosesc aceste nume ca și cum ar exista.

| Control/stare | ID propus | Fallback real folosit / necesar |
|---|---|---|
| Acțiuni Undo/Redo ale unui run | agent-turn-{runId}-{undo,redo} | agent-turn-journal + etichete EN/RO; T203 cere un singur jurnal. |
| Buton Deny al aprobării | playlist-approval-deny-once | Rol button cu numele real Deny/Refuză, în playlist-approval-card. |
| Search providers | ai-connection-provider-search | Placeholder tradus Search AI providers/Caută furnizori AI. |
| Oferta Claude API | ai-connection-offer-api-anthropic | Grupul real ai-connection-offer-group-api_key + nume accesibil. |
| Metoda conexiunii | ai-connection-method | Text API key din ai-connection-primary-status, plus metoda autoritativă din inventar. |
| Eroare/fază obiectiv nesalvat | new-hub-goal-save-error | Banner role=alert și new-hub-goal existent. |
| Eroare salvare pictogramă | project-icon-save-error | Banner role=alert în project-icon-dialog. |
| Grup și opțiuni culoare/emoji | project-icon-{colors,emojis}, project-icon-color-{value} | Rol radiogroup cu etichetă tradusă; radio + aria-label/checked/tabindex. |
| Meniul proiectului Home | board-project-options-{workspaceId} | Cardul real cv-board-project-card și cv-board-project-menu; meniul are project-menu-settings. |
| Versiune About | about-current-version | Textul v{currentVersion} din secțiunea existentă. |
| Run recovery card/Continue | agent-run-{runId}-recovery, agent-run-{runId}-continue | Necesare pentru selectarea fără ambiguitate a turei întrerupte. |
| Avertismentul lastMessageNotSynced | studio-last-message-not-synced | Atributul real Sonner data-sonner-toast și textul exact EN/RO din bundle-uri; numai boolean în observator. |
| Artifacts fază/copy pentru cale | artifacts-read-state, artifact-copy-{path} | Necesare fixture-urilor F10/F11; nu sunt presupuse în probele implementate. |

## Verificarea efectuată

Parsare AST cu `typescript.createSourceFile`, verificarea existenței importurilor locale și exact un apel `test()` în fiecare dintre cele27 specs: **zero erori de sintaxă / import lipsă**. Modulele nu au fost executate. Acest rezultat nu este typecheck și nu dovedește comportamentul EXE. Toate cele27 probe rămân **nerulat încă**.

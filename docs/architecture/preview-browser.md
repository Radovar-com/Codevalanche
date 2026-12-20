# Previzualizarea proiectelor și browserul Studio

ASTRA-120, 26–27 octombrie 2026. Acest document descrie traseele existente și reparațiile verificate; interfața Browser și protocolul de adnotare se păstrează.

## Descoperirea și pornirea serverelor

`CodevalancheStudioBrowserLocalServersHome.tsx` combină previzualizarea gestionată, procesele locale care ascultă și configurațiile de lansare. Observarea se face când vederea este activă. `codevalancheDesktopLocalServerProcesses.ts` normalizează inventarul sistemului de operare; un listener IPv6 primește un URL IPv6, nu un URL IPv4 presupus. Un port ascultat nu dovedește protocolul HTTP/TLS și nici disponibilitatea aplicației.

Pentru o previzualizare gestionată, `workspacePreviewProjectResolver.ts` identifică proiectul, iar `WorkspacePreviewLifecycleManager` pregătește procesul și proxy-ul. `workspacePreviewRuntimeSupport.ts` rezervă porturile pentru intervalul dintre alegere și ascultare. Fiecare pornire eliberează propriile rezervări la încheiere, inclusiv la anulare sau eșec. După ascultare, sistemul de operare deține portul. Identitatea lansării împiedică un proces vechi să modifice sesiunea unui proces nou.

Starea publică a sesiunii este adevărul citit de Studio și de instrumentele agentului. Când procesul sau proxy-ul încetează, adresa și portul publice sunt eliminate. O pornire lentă rămâne în așteptarea disponibilității, în limitele deja configurate; nu este echivalentă cu un proces care s-a încheiat.

## Cele două trasee de afișare

1. **Browserul UserBrowser nativ Windows** deschide URL-ul serverului direct într-un tab al sistemului. HTTP, HTTPS și cookie-urile proiectului urmează regulile acelui browser. Puntea desktop deține navigarea, istoricul și evaluarea scripturilor. Acesta este traseul serverelor locale independente în implementarea Windows curentă. Pe platformele non-Windows, `desktop/src-tauri/src/commands/authorities/user_browser.rs` construiește explicit un runtime indisponibil; fereastra principală Studio din WKWebView macOS și taburile UserBrowser sunt componente distincte.
2. **Previzualizarea gestionată** afișează adresa proxy-ului local într-un iframe cu origine opacă și fără credențialele Studio. `workspacePreviewProxy.ts` păstrează izolarea existentă a cookie-urilor, antetelor, metodelor și destinațiilor. Un răspuns CORS pentru `Origin: null` permite încărcarea modulelor propriei pagini. WebSocket-urile HMR trec prin upgrade-ul bidirecțional; după conectare nu au timeout de inactivitate.

Închiderea perechii WebSocket este idempotentă. RST se folosește numai după conectarea targetului, cât timp acesta nu este distrus și scrierea lui nu a fost încheiată. Înaintea conectării, după `end()` sau dacă socketul este deja distrus se folosește `destroy()`: resetarea în fereastra unui shutdown nativ poate lăsa TCPWrap înregistrat fără închidere programată în Node. Limita handshake-ului și absența timeout-ului după conectare se păstrează.

Un redirect absolut către același server țintă devine o cale relativă, păstrând query și fragment, astfel încât navigarea rămâne în proxy. Politica existentă pentru alte destinații rămâne în vigoare.

Un reset `ECONNRESET` al unei conexiuni HTTP refolosite poate apărea înaintea antetelor. Proxy-ul recuperează o singură dată pe o conexiune nouă, numai pentru GET/HEAD fără corp, cât timp consumatorul este activ. Prima încercare păstrează timeout-ul existent de inactivitate, inclusiv progresul prin antete HTTP 103; recuperarea folosește numai bugetul rămas al încercării inițiale. După antete sau anulare nu începe o altă cerere. Antetele CORS pentru originea opacă se aplică și erorilor generate de proxy, astfel încât un 502 poate fi citit de pagină și diagnosticat.

## HTML și inspector

Proxy-ul negociază HTML necomprimat, dar acceptă și gzip, Brotli sau deflate dacă serverul comprimă oricum. Decodarea este progresivă și respectă charset-ul declarat în antet; rezultatul rescris este UTF-8. Antetele de lungime, compresie și validare a corpului original nu descriu documentul modificat și sunt eliminate. Conținutul care nu este HTML se transmite în continuare direct. Răspunsurile HEAD și cele fără corp nu sunt decomprimate sau injectate.

`workspacePreviewClassicScripts.ts` recunoaște incremental scripturile clasice externe cu adresă relativă neechivocă și fără politică `crossorigin` explicită. Pentru ele adaugă `crossorigin="anonymous"`: altfel un cadru cu origine opacă primește doar mesajul browserului `Script error.`, chiar când serverul publică permisiunea CORS. Scripturile module, adresele externe, tipurile inerte și politicile scrise de proiect se păstrează.

`workspacePreviewInspector.ts` caută o limită reală în HTML, ignorând comentariile și conținutul inert. Inspectorul se instalează înaintea primului script activ, păstrând metadatele precedente. Astfel ascultă erorile sincrone de pornire. Proxy-ul ține numai prefixul necesar găsirii acestei limite, apoi transmite restul documentului progresiv, inclusiv răspunsurile SSR. Șiruri precum `"</body>"` din JavaScript nu devin puncte de inserare.

Același inspector colectează dovezi despre element: selector, text, geometrie, stil, rută, identitatea lansării și legătura sursă disponibilă. Consolele de eroare, excepțiile și respingerile Promise trec prin diagnosticele existente, cu redactare și limitarea repetărilor. Nu toate mesajele `console.log` reprezintă probleme.

Un eveniment de eroare al unui script module de pe gazda proprie a cadrului opac raportează și eșecul încărcării/inițializării. Entry-ul poate răspunde corect când o dependență a eșuat; o probă ulterioară reușită nu șterge evenimentul real. Diagnosticul păstrează sursa entry cunoscută, fără a inventa dependența sau statutul HTTP. Semnalul separat `script_blocked` rămâne rezervat refuzului CORS confirmat prin proba existentă.

## Puntea către Studio și agent

În iframe, inspectorul folosește `postMessage`; Studio verifică sursa ferestrei și forma mesajului. În tabul nativ, releul `__codevalancheInspector.post` ajunge la evenimentele desktop; mesajele gazdei ajung prin `evalScript`. `InspectorContainer` transformă selecția în chip în compozitor, cere imaginea și verifică legătura sursă. Identitatea paginii și a lansării împiedică folosirea unei selecții din alt document ca dovadă curentă. Pentru diagnosticul nativ există și un `documentKey` separat (tab, URL, epocă de încărcare): mesajele întârziate ale documentului anterior nu devin erori ale celui nou. Diagnosticele inițiale din iframe rămân compatibile fără această cheie.

Taburile native locale pot instala observatorul fără activarea selecției. Studio verifică atât URL-ul confirmat al navigării, cât și URL-ul real din pagina evaluată; o adresă locală cerută, dar neîncărcată, nu autorizează observarea vechii pagini externe. `InspectorContainer` transmite mesajele native validate către același reducer Probleme și același prompt Ask agent, fără a citi logul unei sesiuni gestionate inexistente. Instalarea este înregistrată numai după confirmare; mesajele ulterioare eșuate nu șterg o instalare deja confirmată, iar oprirea selecției rămâne posibilă la plecarea din tab.

`workspacePreviewAnnotationChips.ts` construiește promptul și marcajele, iar traseul normal al conversației trimite adnotarea agentului. Instrumentele `preview_status` și `preview_run` citesc aceeași autoritate a sesiunii; limitele argumentelor publicate și acceptate trebuie să coincidă. Erorile nu cer un furnizor AI real pentru a fi reproduse.

## Disponibilitatea serverelor din taburile native

O pagină nativă poate rămâne vizibilă din cache după oprirea procesului. `useCodevalancheStudioNativeServerReachability.ts` verifică numai originea tabului local confirmat, activ și vizibil, prin ruta desktop autentificată `browser-reachability`. Validatorul comun acceptă exclusiv origini HTTP(S) loopback; nu trimite cale, query sau credențiale. Proba TCP este limitată în timp, IPv4/IPv6, fără DNS extern și fără date trimise aplicației. Nu este o verificare HTTP, a certificatului sau a identității procesului.

Un refuz explicit al listenerului produce problema existentă „Preview unreachable”, cu explicația că pagina afișată poate fi în cache. Răspunsul pozitiv rezolvă numai acea problemă, pe aceeași lansare; alte erori JavaScript rămân în listă. Timeout-ul și erorile API sunt necunoscute, nu dovezi că serverul s-a oprit. Identitatea activării/documentului elimină răspunsurile întârziate și starea rămasă de la o activare anterioară, inclusiv revenirea la aceeași adresă. Nu se scanează procese sau taburi externe/inactive.

## Verificare reproductibilă

`npm run verifica:schimbarea -- --suita test:astra120` pregătește autoritățile native de test, instalează dependențele fixate ale fixture-urilor și rulează regresiile. `npm run test:astra120:transport` verifică cele 15 proiecte/scenarii obligatorii cu HMR real, iar `npm run test:astra120:capabilities` păstrează separat nouă servere simple fără HMR. `npm run verifica:schimbarea -- --suita test:astra120:studio` verifică aceleași 15 proiecte prin interfața completă și cererile agentului, cu răspunsurile modelului furnizate de fixture. Comanda `npm run verifica:schimbarea -- --suita test:astra120:matrix` execută pregătirea și toate cele trei verificări succesiv, cu Chromium și procese reale.

Matricea obligatorie include Vite React/Vue/Svelte, Next, Astro cu modul client procesat, Remix, HTML/JavaScript vanilla cu Vite și opt scenarii Express cu middleware Vite real. Acestea din urmă păstrează WebSocket-ul aplicației, redirecturile, cookie-urile, HTTPS, portul ocupat, pornirea lentă, căderea procesului și HTML comprimat. Vite deține graful modulelor și observarea sursei; nici proxy-ul, nici inspectorul nu produc o reîncărcare artificială pentru test. Actualizarea și restaurarea sursei trebuie să păstreze documentul și să aibă mesaje HMR reale pe WebSocket-ul traseului vizibil. Template-urile Astro au și o probă distinctă de live reload; aceasta nu înlocuiește HMR-ul modulului client.

Proiectele Astro, vanilla și Express/Vite configurează opțiunea standard `watch.awaitWriteFinish` cu stabilizare de 100 ms și verificare la 10 ms. Versiunea fixată a watcher-ului poate pierde al doilea eveniment când un modul simplu se actualizează și sursa este restaurată în mai puțin de 50 ms. Regresiile reproduc salvarea imediat după modificarea DOM observată în browser, apoi cer al doilea mesaj HMR și documentul original. Configurația de stabilizare aparține proiectelor fixture; driverul așteaptă dovezile actualizării efective.

Serverul static livrat de aplicație și variantele Express simple rămân probe suplimentare de capabilitate. Reîncărcarea lor manuală este etichetată explicit, în rezultate separate; nu contribuie la cele 15 cazuri HMR. O selecție parțială prin `--cases` este un smoke test și nu califică matricea completă.

Serverele fixture-urilor sunt pornite de harness; aceasta nu este o probă că managerul de pornire al aplicației recunoaște toate framework-urile. Disponibilitatea, alocarea porturilor și viața procesului gestionat au propriile teste de regresie. Remix, cookie-urile și HTTPS folosesc traseul nativ direct existent. Fiecare caz raportează încărcarea, HMR-ul, navigarea, diagnosticele, inspectorul, adnotarea și oprirea procesului.

În Studio, fiecare caz verifică selecția vizibilă în compozitor, egalitatea dintre promptul acceptat și cererea efectivă a agentului, apoi diagnostic → Probleme → Ask agent → o a doua cerere efectivă. Oprirea procesului real trebuie să elimine cadrul gestionat și să arate motivul eșecului sau, în tabul nativ cu document păstrat în cache, să arate indisponibilitatea listenerului. Răspunsul furnizorului este controlat de test; niciuna dintre aceste probe nu cere execuția unui model real.

Remix, cookie-urile și HTTPS folosesc contractul releului nativ în Chromium. Această probă nu este rularea aplicației Tauri pe Windows sau macOS. Rezultatele, capturile, constatări și comenzile pentru platformele reale sunt în [audit/ASTRA-120.md](../../audit/ASTRA-120.md).

## Astra 125: registrul și salvările rapide

Registrul și transportul HMR au cauze distincte. La citirea unui pointer de workspace, `resolveWorkspaceFilePath` caută cel mai apropiat strămoș existent pentru a verifica destinațiile linkurilor. Dacă rădăcina dispare după capturarea identității în memo-ul citirii, căutarea se oprește la rădăcină și păstrează `ENOENT`; nu urcă la părintele ei și nu îl etichetează greșit ca ieșire prin symlink. Cititorul pointerului aplică tratarea existentă pentru fișier absent. Descendenții inexistenți dintr-o rădăcină prezentă rămân acceptați, iar linkurile către exterior rămân refuzate.

Fixture-urile Vue și Svelte folosesc aceeași stabilizare `watch.awaitWriteFinish` de 100 ms/10 ms ca vanilla, Astro și Express/Vite. În Chokidar-ul fixat de Vite 6, două evenimente `change` emise la mai puțin de 50 ms pot pierde restaurarea, deși sistemul de fișiere a emis-o. Așteptarea stabilizării aparține watcher-ului proiectului; driverul nu întârzie artificial salvarea și nu înlocuiește HMR prin navigare. Regresia restaurează sursa imediat din observarea DOM actualizat și cere două mesaje HMR reale, păstrarea documentului și conținut corect după navigare.

Next folosește `POST /__nextjs_original-stack-frames` pentru consultarea cadrelor sursă ale erorilor din overlay-ul de dezvoltare. Proxy-ul permite exclusiv această adresă exactă pentru POST, păstrând corpul și eliminarea credențialelor. Celelalte metode/adrese interzise păstrează 405, iar POST nu participă la recuperarea prin repetarea GET/HEAD. Această cerere de diagnostic trebuie să reușească; un 405 suplimentar nu se ascunde din colectarea erorilor. Regresia așteaptă răspunsul real al serverului Next, deoarece simpla recepție a erorii de la inspector precedă consultarea asincronă a cadrelor.

Dovezile și calificarea pe două versiuni Chromium sunt în [audit/ASTRA-125.md](../../audit/ASTRA-125.md). Comanda dedicată `npm run verifica:schimbarea -- --suita test:astra125` rulează regresiile acestui lot după pregătirea nativă și instalarea fixture-urilor; comenzile generale de test rămân neschimbate.

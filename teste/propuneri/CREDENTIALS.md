# Credentiale dedicate pentru T002 și T011

Fixturile stau exclusiv în profilul fizic `creator-desktop-test`, sub `control/credentials`; resetarea `live` nu le șterge. Nu se introduc secrete în chat, repo, argumente de comandă, variabile de mediu, clipboard sau fișiere plaintext. Contul și cheia Anthropic trebuie să fie proprietatea testelor, fără date personale. Browserul Edge dedicat autentificării este separat de capturile aplicației.

O singură sesiune de pregătire umană, pornită de runner cu `PLAYLIST_AUTH_INTERACTIVE=1`, cere întâi autentificarea SSO în contul dedicat. Apoi deschide formularul real Claude (cheie API Anthropic). Operatorul introduce numai cheia dedicată în câmpul password și apasă **Tab**. Helperul citește cheia prin transport CDP brut, o protejează cu Windows DPAPI `CurrentUser`, apoi salvează prin butonul real al aplicației. Nu se cere parola sau cheia în conversație. Pregătirea nu pornește automat la importul helperului.

API importabil din `teste/specs/areas/credentials.ts` cu Node 24 (toate importurile locale au extensie; `InstalledApp` este import de tip):

- `credentialReady(profileRoot, kind: 'account' | 'claude-key'): Promise<boolean>` citește chitanța de pregătire; absența ei produce skip static „așteaptă date de test”. Metadatele invalide sau legăturile externe opresc proba.
- `signInDedicatedAccount(app): Promise<void>` intră în Guest, apasă meniul real → Sign in/Autentifică-te și așteaptă `playlist_health.loggedIn === true`. Își deține regiunea `withPrivateInput`. Dacă există dialogul de adopție, alege păstrarea proiectelor Guest. Nu citește numele sau adresa contului. În modul interactiv așteaptă maximum 10 minute, altfel 60 secunde pentru SSO deja pregătit.
- `markAccountReady(app): Promise<void>` cere confirmarea nativă `loggedIn` și scrie numai chitanța fără identitate de cont.
- `openClaudeKeyForm(app): Promise<void>` deschide Settings → providers → settings-ai-add → grupul API → oferta Claude, apoi formularul `ai-connection-wizard[data-step=connect]`; setează numai numele public `PLAYLIST dedicated Anthropic API`.
- `sealClaudeKeyFromField(app): Promise<void>` așteaptă cheia din câmpul password după **Tab**, citește prin CDP brut și scrie numai blobul DPAPI `anthropic.dpapi`. Nu închide formularul: salvarea trebuie să urmeze în aceeași regiune privată.
- `fillClaudeKeyFromFixture(app): Promise<void>` decriptează temporar prin pipe privat și completează prin CDP brut `Input.insertText`. Cheia nu ajunge în argumente Playwright.
- `saveClaudeKeyForm(app): Promise<ClaudeKeyMetadata>` apasă submit real, așteaptă pasul `verify` și metadatele publice native care confirmă salvarea. Formularul aplicației șterge parola sincron înainte de operația nativă.
- `markClaudeKeyReady(app): Promise<void>` cere cheia salvată, blobul DPAPI și scrie chitanța fără cheie.
- `claudeKeyMetadata(app, expectedConnectionId?): Promise<ClaudeKeyMetadata | null>` proiectează în Studio numai ID conexiune, revizie configurație, ID/versiune opacă de credential și boolean `saved`. Nu exportă inventarul sau etichete de cont.

Secvența runnerului de pregătire:

```ts
await signInDedicatedAccount(app)
await markAccountReady(app)
await app.withPrivateInput(async () => {
  await openClaudeKeyForm(app)
  // Interfața runnerului explică: introduce cheia dedicată în aplicație, apoi Tab.
  await sealClaudeKeyFromField(app)
  await saveClaudeKeyForm(app)
})
await markClaudeKeyReady(app)
```

**Contract de captură obligatoriu:** `InstalledApp.withPrivateInput` suspendă screenshot, video și trace înaintea callbackului. Reia captura numai după dispariția câmpurilor password populate; la eșec închide aplicația deținută înainte să arunce eroarea generică. `app.privateInputActive` trebuie să fie `true` pentru seal/fill/save. Nu se pune seal sau fill într-un callback care se termină înaintea salvării. Nu se capturează IdP.

Transportul brut cere puls nativ Studio verificat, `control/session.json` cu schema/PID/runId/profil/port/timpul procesului actual și exact un target `/json/list` de tip page cu URL identic cu pagina deținută. WebSocket-ul este numai loopback, pe portul atestat, cu `/devtools/page/<id>`. Nu sunt permise selecția unui browser personal, dump-uri CDP sau erori brute. Procesele PowerShell au cod fix `-EncodedCommand`; cheia intră numai pe stdin, rezultatul este capturat privat pe stdout; stderr este ignorat. Blobul criptat rămâne în profil, iar stringurile și buffer-ele plaintext sunt temporare în memorie.

Chitanțe: `account.ready.json` și `claude-key.ready.json`, schema `creator-playlist-credential-ready@1`, numai `kind`, profilul fix, `ready`, `dedicated` și ora. Nu reprezintă dovada unui cont personal și nu includ email, token sau cheie. Nu se copiază în rapoarte.

T002 pornește din Guest resetat, folosește Sign in real și SSO-ul dedicat deja pregătit, cere `loggedIn` nativ, apoi verifică persistența după restart. T011 adaugă prin UI o conexiune nouă Claude API cu blobul dedicat, apoi compară după restart același tuple public de conexiune/revizie/credential și `saved=true`. Nu afirmă autentificarea live la Anthropic și nu califică Claude personal, Gemini sau execuția unui model.

Verificări permise în implementare: parsare sintactică și importul helperului fără instanțiere; nu se lansează aplicația, browserul, Playwright, SSO, furnizorul sau buildul. Probele cu date reale rămân nerulate până la pregătirea umană și rularea runnerului de către proprietarul principal.

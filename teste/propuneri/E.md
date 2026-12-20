# Zona E — Missions și Automations

20 de probe noi, T121–T140: 19 P2 și o probă P3 (T137). Fiecare spec are un singur `test()` și folosește fixture-ul instalat existent. Helperul exclusiv zonei este `teste/specs/areas/e.ts`. PLAYLIST.md nu a fost modificat.

## Rânduri exacte pentru PLAYLIST.md

| Cod | Prioritate | Ce face omul | Ce trebuie să vadă |
|---|---|---|---|
| T121 | P2 | Creează o misiune cu nume unic și salvează instrucțiunile coordonatorului. | ID-urile proiectului și conversației sunt confirmate; textul exact, inclusiv diacriticele, este salvat cu o revizie mai nouă. |
| T122 | P2 | Deschide memoria misiunii și salvează indexul MEMORY.md. | Indexul apare în memoria proiectului; fișierul fizic conține exact textul cerut, iar versiunea sa este hash-ul conținutului. |
| T123 | P2 | Creează un fișier de memorie și îi editează conținutul. | Noul text și noua versiune sunt salvate; există un singur subiect cu numele ales. |
| T124 | P2 | Salvează instrucțiuni și un fișier de memorie, apoi repornește aplicația. | Aceeași misiune și aceeași conversație afișează instrucțiunile și fișierul exacte, cu versiunile păstrate. |
| T125 | P2 | Încearcă să salveze peste memoria existentă fără versiunea curentă. | Aplicația refuză conflictul de versiune și păstrează conținutul și hash-ul salvate anterior. |
| T126 | P2 | Editează instrucțiunile memoriei și închide fereastra fără salvare. | Redeschiderea afișează textul salvat; ciorna abandonată nu schimbă memoria sau revizia ei. |
| T127 | P2 | Creează prin formular o automatizare manuală cu model și permisiune explicite, apoi repornește aplicația. | Definiția nouă are ID propriu și păstrează instrucțiunile, modelul, conexiunea, agentul și permisiunea alese. |
| T128 | P2 | Editează numele, descrierea și instrucțiunile unei automatizări. | Același ID păstrează noile valori și o revizie mai mare, cu aceeași conexiune și permisiune. |
| T129 | P2 | Modifică o automatizare și apasă Anulează. | Definiția originală și revizia ei rămân intacte; nu apare nicio rulare nouă. |
| T130 | P2 | Oprește o programare viitoare, repornește aplicația și o reactivează. | Oprirea persistă și elimină următoarea rulare; reactivarea salvează starea activă și o dată viitoare validă. |
| T131 | P2 | Schimbă ora unei automatizări zilnice oprite și o activează. | Noua oră este salvată cu revizie nouă; următoarea rulare corespunde acelei ore în fusul raportat de aplicație. |
| T132 | P2 | Configurează reîncercarea exponențială și pauza după eșecuri, apoi repornește aplicația. | Patru încercări, întârzierile de două și opt minute, reîncercarea anulărilor și pauza de douăsprezece minute după trei eșecuri rămân salvate exact. |
| T133 | P2 | Creează automatizări distincte în Alfa și Beta și schimbă proiectul din selector. | Fiecare proiect afișează numai propria definiție, cu ID și conexiune proprii; ledgerele rămân separate. |
| T134 | P2 | Apasă Run now pentru o automatizare Codex care creează un fișier cu text unic. | Fișierul conține exact textul cerut; istoricul confirmă succesul, răspunsul, ID-ul rulării, livrarea nativă și definiția executată. |
| T135 | P2 | Apasă Run now pentru o automatizare Claude care creează un fișier cu text unic. | Fișierul și răspunsul sunt exacte; istoricul confirmă succesul pe conexiunea Claude și permisiunea salvate. |
| T136 | P2 | Pornește o automatizare reală, încearcă o anulare cu ID greșit și anulează rularea corectă. | ID-ul greșit este refuzat; rularea exactă devine anulată, fără reîncercare, iar dovada anulării persistă după restart. |
| T137 | P3 | Programează o automatizare pentru următorul minut real ales și lasă aplicația să o execute. | Programatorul nativ pornește singur o singură rulare pentru intervalul anunțat; fișierul, răspunsul și istoricul confirmă succesul programat. |
| T138 | P2 | Execută o automatizare și îi schimbă instrucțiunile după încheiere. | Definiția curentă primește revizie nouă; rezultatul vechi păstrează instrucțiunile, răspunsul și revizia efectiv executate. |
| T139 | P2 | Execută o automatizare și repornește aplicația după succes. | Același rezultat apare o singură dată în istoric; ID-ul, definiția, răspunsul și fișierul exact sunt păstrate. |
| T140 | P2 | Execută de două ori aceeași automatizare manuală. | Există două rulări, conversații și livrări distincte; ambele rezultate păstrează definiția și răspunsul corecte, fără pierderea primei execuții. |

## Stare

| Cod | Stare |
|---|---|
| T121 | nerulat încă |
| T122 | nerulat încă |
| T123 | nerulat încă |
| T124 | nerulat încă |
| T125 | nerulat încă |
| T126 | nerulat încă |
| T127 | nerulat încă |
| T128 | nerulat încă |
| T129 | nerulat încă |
| T130 | nerulat încă |
| T131 | nerulat încă |
| T132 | nerulat încă |
| T133 | nerulat încă |
| T134 | nerulat încă |
| T135 | nerulat încă |
| T136 | nerulat încă |
| T137 | nerulat încă |
| T138 | nerulat încă |
| T139 | nerulat încă |
| T140 | nerulat încă |

## Precondiții și limite

- Se aplică fixture-ul existent: exclusiv EXE instalat pe profilul separat `creator-desktop-test`, Guest, bara nouă, baseline Alfa/Beta, conexiunile oficiale Codex și Claude deja autentificate. Probele nu inițiază autentificări și nu citesc secrete.
- T121–T126 creează prin formularul real Missions/New un proiect și un coordonator noi pentru fiecare probă. Sunt verificate ID-ul și `coordinatorIntent.admittedRunId === null`, nu se fabrică o misiune configurată sau un rezultat de agent. Memoria este o facilitate reală disponibilă înaintea primei ture a coordonatorului.
- T127–T133 creează definițiile necesare prin POST-ul public Automations, cu model calificat ales din inventarul real și legare exactă la conexiune, harness și permisiune. T127 creează suplimentar o definiție prin formularul real New. Alegerea modelului din formular folosește numele complet al opțiunii selectate, observat în lista reală la editarea definiției de pregătire, și cere o singură opțiune cu acel nume în profilul dedicat.
- T121–T133 nu trimit mesaje modelelor și nu apasă Run now. Programările active din T130/T131 sunt alese la circa șase ore în viitor, după ceasul real și fusul raportat de aplicație; astfel nu devin execuții de provider în timpul probei. Datele rămân în profilul resetat de fixture.
- T134–T140 rulează normal în `-Set Tot`, fără opt-in-uri suplimentare sau skip-uri artificiale. Fixture-ul instalat cere deja conexiunile Codex și Claude reale și autentificate; acesta este contractul comun de pregătire al probelor, confirmat în P1. Lipsa unei precondiții reale sau o eroare de provider rămâne eșec observabil al fixture-ului ori probei, fără fallback, mock sau fabricarea istoricului.
- T137 rulează și ea normal în `-Set Tot`: creează numai automatizarea proprie în proiectul profilului izolat și are deja timeout de 480 de secunde pentru intervalul real și rezultat. Cere programator nativ activ și aplicația deschisă până la intervalul real; verifică aceste condiții prin răspunsurile existente ale aplicației. Citește `nextRunAt`, așteaptă observabil rularea `triggerFired: schedule` și verifică `scheduledFor` identic cu ora anunțată. Nu modifică ceasul, nu apelează POST tick și nu creează ori schimbă joburi Windows Task Scheduler. După rezultat oprește doar definiția proprie prin PATCH-ul public. Nu este necesară o precondiție de siguranță suplimentară față de fixture-ul izolat și protecțiile existente de cale.
- T136 folosește un răspuns lung, întreruptibil, fără comenzi sau fișiere, pentru a observa anularea unei rulări aflate efectiv în progres. Dacă providerul termină înaintea anulării, testul nu pretinde că a demonstrat anularea. Refuzul ID-ului greșit, marcajele de anulare și restaurarea rezultatului trebuie confirmate de backend.
- Probele de succes cer rezultatul `success`, textul unic, fișierul fizic exact în proiectul profilului de test, `agentRunId`, `conversationId`, livrarea și autoritatea native, plus definiția capturată. Un simplu badge sau un HTTP 200 nu este suficient. Rezultatele și definițiile proprii sunt atașate ca dovezi JSON; fixture-ul existent colectează capturile și jurnalul.
- Sunt folosite numai rutele și DTO-urile existente din `native_route_extensions/missions.rs`, `codevalanche-missions/src/memory.rs`, `desktop/domains/automations/src/routes.rs`, `model.rs`, `runtime.rs` și componentele reale Missions/Automations. Nu sunt scrise istorice, rezultate sau ceasuri artificiale.
- Selecțiile semantice de formular acceptă etichetele reale EN/RO. Alte limbi cer ID-urile lipsă de mai jos. Nu s-au modificat aplicația, runnerul, fixture-urile, bibliotecile comune sau teste existente.

## ID-uri de test lipsă și fallback-uri

- Formularul Automations nu are un container propriu cu ID; Name/Description/Instructions, modelul, programarea, ora și politicile nu au `data-testid`. Probele folosesc etichetele asociate și rolurile reale, în interiorul `board-automations`.
- Opțiunile modelului Automations nu expun un ID stabil cu model și connectionId. T127 citește numele complet al opțiunii selectate în formularul existent și cere unicitatea opțiunii cu același nume, apoi verifică modelId/connectionId/harnessId persistate. Ar fi util `automation-model-option-<connectionId>-<modelId>`.
- Selectorul Runs in/Rulează în și opțiunile proiectelor nu au ID stabil. Este folosit `combobox` etichetat și numele unic real al proiectului; identitatea se verifică prin `workspaceId` și `workspaceRoot` din API.
- Cardul Automations nu expune `automationId` pe container. Helperul îl identifică prin `automation-status-<id>` existent și urcă la primul container real `data-slot="card"`. Edit/Save/Create/Cancel și Switch nu au ID propriu; sunt folosite rolurile și etichetele reale, în cardul exact.
- Istoricul are deja ID-uri pentru grup, rezultat, model și setări, însă rezumatul și Open thread nu au ID propriu. Rezumatul exact este verificat în `automation-run-group-<rootRunId>`; fișierul și DTO-ul confirmă rezultatul independent.
- Memory/More actions în antetul coordonatorului nu au ID propriu; sunt folosite antetul existent `coordinator-chat-header-row`, butonul său unic și menuitem Memory/Memorie.
- Fereastra Memory, acțiunile Save/Close/New memory file și inputul numelui nu au ID-uri stabile. Sunt folosite rolul dialog, etichetele reale și ID-urile HTML existente `projects-instructions` / `projects-memory-file`; probele verifică separat conținutul, revizia și versiunea prin API și fișierul fizic.

## Verificare permisă

Control static executat: 21 de fișiere TypeScript, zero diagnostice de sintaxă, exact un apel `test()` în fiecare dintre cele 20 de spec-uri, 20 de stări „nerulat încă” în propunere. Importurile nu au fost executate. `git diff --cached --check` pentru fișierele proprii nu a raportat probleme. Nu s-au pornit EXE, Playwright, build-uri, suite mari sau typecheck complet. Toate probele rămân **nerulat încă** până la rularea autorizată pe aplicația instalată.

## Mapare pentru instrumentare după P1 — numai documentare

Maparea de mai jos provine din citirea sursei existente. Numele noi sunt **propuneri**, nu ID-uri prezente în buildul curent. Nu s-au modificat aplicația, componentele comune, helperul sau spec-urile. Niciun rând nu cere un control nou, un handler nou sau schimbarea comportamentului produsului: toate țintele sunt elemente deja randate. Câmpurile condiționale și acțiunile disponibile doar în anumite stări trebuie să rămână condiționale. Prefixele dinamice folosesc ID-urile reale existente; se poate folosi `encodeURIComponent` pentru porțiunile opace.

### Automations — formular

Toate rândurile acestei secțiuni sunt în fișierul exact `app/studio/_components/codevalancheStudioAutomationForm.tsx`, componenta `CodevalancheStudioAutomationForm`. `Card`, `Input`, `Textarea`, `SelectTrigger`, `SelectItem` și `Button` transmit deja atributele DOM primite; nu este necesară modificarea componentelor comune.

| `data-testid` propus, lipsă | Elementul sau prop-ul exact pe piesa existentă | Tipul intervenției |
|---|---|---|
| `automation-form` | `<Card variant="inset" className="space-y-3">`, rădăcina formularului; opțional `data-automation-id={input.form.editingId ?? undefined}` pentru diferențierea editării | Atribut pe container existent; fără control nou. |
| `automation-form-name` | `<Input value={input.form.name}>` | Atribut pe input existent. |
| `automation-form-description` | `<Input value={input.form.description}>` | Atribut pe input existent. |
| `automation-form-instructions` | `<Textarea value={input.form.instructions}>` | Atribut pe textarea existentă. |
| `automation-form-schedule` | `<SelectTrigger aria-label={studioT("studio.remaining.schedule")}>` al `<Select value={input.form.preset}>` | Atribut pe trigger existent. |
| `automation-form-schedule-option-<preset>` | Cele cinci `<SelectItem value="manual"/"hourly"/"daily"/"weekdays"/"weekly">`; `<preset>` este valoarea existentă a fiecărui item | Atribut pe fiecare opțiune existentă. |
| `automation-form-hourly-minute` | `<Input type="number" ... value={input.form.hourlyMinute}>` | Atribut pe input existent, numai la preset hourly. |
| `automation-form-time` | `<Input type="time" value={input.form.time}>` | Atribut pe input existent, numai daily/weekdays/weekly. |
| `automation-form-weekday` | `<SelectTrigger aria-label={studioT("studio.remaining.weekday")}>` al `<Select value={input.form.weekday}>` | Atribut pe trigger existent, numai weekly. |
| `automation-form-weekday-option-<value>` | `<SelectItem key={day.value} value={day.value}>` în `weekdays.map` | Atribut pe opțiune existentă; valoarea vine din `day.value`. |
| `automation-form-model` | `<SelectTrigger aria-label={studioT("studio.remaining.model")}>` al `<Select value={input.form.modelId}>` | Atribut pe trigger existent; păstrează ramura separată no-model. |
| `automation-model-option-<connectionId>-<modelId>` | `<SelectItem key={option.model.id} value={option.model.id}>` în `modelOptions.map`; ID-urile provin din `option.model.modelChoice?.connectionId` și `option.model.id`. Se pot expune separat `data-model-id={option.model.id}` și `data-connection-id={option.model.modelChoice?.connectionId}` | Atribute pe opțiunea existentă; conexiunea absentă nu se inventează. Nu se adaugă selector de conexiune. |
| `automation-form-model-unavailable` | `<SelectItem value={input.form.modelId}>` din ramura `storedModelIsUnavailable` | Atribut pe opțiunea existentă, numai când modelul salvat este indisponibil. |
| `automation-form-harness` | `<SelectTrigger aria-label={studioT("studio.remaining.automation.aiApp")}>` al `<Select value={input.form.harnessId}>` | Atribut pe trigger existent. |
| `automation-form-harness-option-<harnessId>` | `<SelectItem key={harness.harnessId} value={harness.harnessId}>` în `harnesses.map` | Atribut pe opțiune existentă; ID-ul vine din `harness.harnessId`. |
| `automation-form-reasoning` | `<SelectTrigger aria-label={studioT("studio.remaining.reasoning")}>` | Atribut pe trigger existent, numai când există niveluri disponibile. |
| `automation-form-reasoning-option-<effort>` | Itemul cu `value={AUTOMATION_FORM_HARNESS_DEFAULT_EFFORT}` și itemii `value={effort}` din `reasoningEfforts.map` | Atribut pe opțiunile existente; sentinelul Default existent rămâne neschimbat. |
| `automation-form-retry-policy` | `<SelectTrigger aria-label={studioT("studio.remaining.retryPolicy")}>` al `<Select value={input.form.retryStrategy}>` | Atribut pe trigger existent. |
| `automation-form-retry-option-<strategy>` | `<SelectItem value="none"/"fixed"/"exponential">` | Atribut pe cele trei opțiuni existente. |
| `automation-form-retry-attempts` | `<Input ... value={input.form.retryMaxAttempts}>` | Atribut pe input existent, numai dacă strategia nu este none. |
| `automation-form-retry-base-delay` | `<Input ... value={input.form.retryBaseDelayMinutes}>` | Atribut pe input existent. |
| `automation-form-retry-max-delay` | `<Input ... value={input.form.retryMaxDelayMinutes}>` | Atribut pe input existent, numai pentru exponential. |
| `automation-form-retry-canceled` | `<input type="checkbox" checked={input.form.retryCanceled}>` | Atribut pe checkbox existent. |
| `automation-form-misfire-policy` | `<SelectTrigger aria-label={studioT("studio.remaining.missedRuns")}>` al `<Select value={input.form.misfirePolicy}>` | Atribut pe trigger existent, numai pentru programări. |
| `automation-form-misfire-option-<policy>` | `<SelectItem value="skip"/"run_once">` | Atribut pe cele două opțiuni existente. |
| `automation-form-cooldown-enabled` | `<input type="checkbox" checked={input.form.cooldownEnabled}>` | Atribut pe checkbox existent. |
| `automation-form-cooldown-failures` | `<Input ... value={input.form.cooldownAfterFailures}>` | Atribut pe input existent, numai dacă pauza este activată. |
| `automation-form-cooldown-minutes` | `<Input ... value={input.form.cooldownMinutes}>` | Atribut pe input existent, numai dacă pauza este activată. |
| `automation-form-cancel` | `<Button ... onClick={() => input.setForm(null)}>` cu `studio.core.cancel`, la finalul formularului | Atribut pe buton existent; rămâne ascuns la salvare. |
| `automation-form-save` | Același `<Button ... onClick={input.onSave}>` care afișează condițional Save changes/Create automation. Opțional `data-mode={input.form.editingId ? "edit" : "create"}` | Un atribut stabil pe butonul existent; nu se separă în două controale. Păstrează `permissionValid` și `isSaving`. |

Permisiunile au deja instrumentare: `CodevalancheStudioNativePermissionPicker`, în fișierul exact `app/studio/_components/CodevalancheStudioNativePermissionPicker.tsx`, pune `codevalanche-native-permission-picker` pe trigger și `PLAYLIST_TEST_IDS.permissionOption(row.id)` pe opțiunile existente. Este suficientă delimitarea prin viitorul container `automation-form`; nu este necesar un picker nou. Sunt deja prezente și `codevalanche-automation-form-status`, `codevalanche-automation-form-no-model`, `codevalanche-automation-approval-note`.

### Automations — proiect, carduri, acțiuni și rezultate

| `data-testid` propus sau existent | Fișier exact / componentă | Elementul sau prop-ul exact | Tipul intervenției |
|---|---|---|---|
| `automation-project-scope` — lipsă | `app/studio/_components/CodevalancheStudioAutomationsDialog.tsx` / `AutomationsDialogBody` | `<SelectTrigger aria-label={studioT("studio.remaining.automation.runsIn")}>` al selectorului `value={activeScope?.workspaceId || ""}` | Atribut pe trigger existent. |
| `automation-project-option-<workspaceId>` — lipsă | `app/studio/_components/CodevalancheStudioAutomationsDialog.tsx` / `AutomationsDialogBody` | `<SelectItem key={option.workspaceId} value={option.workspaceId}>` în `scopes.options.map`; opțional `data-workspace-id={option.workspaceId}` | Atribute pe opțiune existentă. |
| `automation-project-scope-locked` — lipsă | `app/studio/_components/CodevalancheStudioAutomationsDialog.tsx` / `AutomationsDialogBody` | Ramura `form?.editingId ? <span ...>{selectedScopeLabel}</span>`; opțional `data-workspace-id={activeScope?.workspaceId}` | Atribut pe textul existent; nu se adaugă un selector în timpul editării. |
| `automation-new` — lipsă doar în dialogul vechi | `app/studio/_components/CodevalancheStudioAutomationsDialog.tsx` / `AutomationsDialogBody` | `<Button ... onClick={() => editForm({ ...EMPTY_AUTOMATION_FORM })}>` condiționat de `!board && workspaceRoot && form === null` | Atribut pe buton existent. Board-ul folosește deja `board-new` prin `BoardNew` din `CodevalancheStudioHomeBoards.tsx`. |
| `automation-card-<automationId>` — lipsă | `app/studio/_components/codevalancheStudioAutomationList.tsx` / `CodevalancheStudioAutomationList` | `<Card key={automation.id}>` din `input.items.map`; opțional `data-automation-id={automation.id}` | Atribute pe container existent; înlocuiește ascensiunea XPath a helperului. |
| `automation-edit-<automationId>` — lipsă | `app/studio/_components/codevalancheStudioAutomationList.tsx` / `CodevalancheStudioAutomationList` | `<Button ... onClick={() => input.onEdit(item)}>` cu `studio.remaining.edit` | Atribut pe buton existent. |
| `automation-enabled-<automationId>` — lipsă | `app/studio/_components/codevalancheStudioAutomationList.tsx` / `CodevalancheStudioAutomationList` | `<Switch checked={automation.enabled} ... onCheckedChange={...}>` | Atribut pe switch existent; prop-urile sunt transmise de `components/ui/switch.tsx`. Nu se expune în timpul unei rulări. |
| `automation-run-now-<automationId>` — **existent** | `app/studio/_components/codevalancheStudioAutomationList.tsx` / `CodevalancheStudioAutomationList` | Butonul `onClick={() => input.onRunNow(item)}` și `<span role="status">` în starea pending | Nicio adăugare necesară; păstrează același ID pe reprezentările existente. |
| `automation-cancel-<automationId>` — **existent** | `app/studio/_components/codevalancheStudioAutomationList.tsx` / `CodevalancheStudioAutomationList` | Butonul `onClick={() => input.onCancelRun(item)}` și statusul care afișează oprirea | Nicio adăugare necesară. Nu se inventează Cancel când nu există `runningRunId`. |
| `automation-status-<automationId>` — **existent** | `app/studio/_components/codevalancheStudioAutomationList.tsx` / `CodevalancheStudioAutomationList` | Cele trei ramuri `StatusPill` running / lastRun / never | Nicio adăugare necesară. |
| `automation-toggle-runs` — **existent**, repetat în carduri | `app/studio/_components/codevalancheStudioAutomationList.tsx` / `CodevalancheStudioAutomationList` | Butonul `onClick={() => input.onToggleRuns(automation.id)}` cu `aria-controls={runsPanelId}` | Se delimitează prin cardul exact; nu cere schimbarea ID-ului existent. |
| `automation-run-row-<runId>` — lipsă | `app/studio/_components/codevalancheStudioAutomationList.tsx` / `CodevalancheStudioAutomationList` | `<div key={run.runId} className="flex min-w-0 flex-wrap items-center gap-2 py-1">` din `group.attempts.map` | Atribut pe rândul existent al unei încercări. |
| `automation-run-summary-<runId>` — lipsă | `app/studio/_components/codevalancheStudioAutomationList.tsx` / `CodevalancheStudioAutomationList` | `<span className="min-w-0 flex-1 truncate ...">` condiționat de `run.summary || run.deliveryResolution` | Atribut pe rezumatul existent; păstrează textele speciale `deliveryResolution`. |
| `automation-run-open-thread-<runId>` — lipsă | `app/studio/_components/codevalancheStudioAutomationList.tsx` / `CodevalancheStudioAutomationList` | `<Button ... onClick={() => input.onOpenRun(run)}>` cu `studio.remaining.openThread` | Atribut pe buton existent, numai dacă există `conversationId` și rezultatul nu este skipped. |

Istoricul are deja `automation-run-group-<rootRunId>`, `automation-run-trigger-<runId>`, `automation-run-outcome-<runId>`, `automation-run-model-<runId>`, `automation-run-settings-<runId>` și ID-urile Retry. Nu este necesară o rută, o listă sau un control suplimentar pentru rezultate.

### Missions — accesul la Memory și acțiunile existente

| `data-testid` propus, lipsă | Fișier exact / componentă | Elementul sau prop-ul exact | Tipul intervenției |
|---|---|---|---|
| `coordinator-more-actions` | `app/studio/_components/CodevalancheStudioCoordinatorChatHeader.tsx` / `CodevalancheStudioCoordinatorChatHeader` | `<Button variant="ghost" size="icon" aria-label={t("studio.coordinator.moreActions")}>` copil al `DropdownMenuTrigger asChild` | Atribut pe buton existent. |
| `coordinator-memory-action` | `app/studio/_components/CodevalancheStudioCoordinatorChatHeader.tsx` / `CodevalancheStudioCoordinatorChatHeader` | `<DropdownMenuItem onSelect={() => surface.onSettings("memory")}>` | Atribut pe item existent. |
| `projects-settings-dialog` | `app/studio/_components/CodevalancheStudioProjectsSettingsDialog.tsx` / `CodevalancheStudioProjectsSettingsDialog` | `<DialogContent showCloseButton={false} ...>` | Atribut pe fereastra existentă; nu se creează o fereastră separată Memory. |
| `projects-settings-tab-memory` | `app/studio/_components/CodevalancheStudioProjectsSettingsDialog.tsx` / `CodevalancheStudioProjectsSettingsDialog` | Butonul `role="tab"` din `.map(value => ...)` când `value === "memory"`; de exemplu atribut dinamic `projects-settings-tab-${value}` | Atribut pe tab existent. |
| `projects-settings-close` | `app/studio/_components/CodevalancheStudioProjectsSettingsDialog.tsx` / `CodevalancheStudioProjectsSettingsDialog` | `<Button ... aria-label={studioT("studio.core.close")}>` copil al `DialogClose asChild` | Atribut pe buton existent; închide aceeași fereastră. |
| `projects-memory` | `app/studio/_components/CodevalancheStudioProjectsMemory.tsx` / `CodevalancheStudioProjectsMemory` | Rădăcina normală `<div className="min-w-0 space-y-4">`; opțional `data-workspace-id={input.workspaceId}`, `data-conversation-id={input.conversationId}` | Atribute pe container existent; nu se transformă skeleton/error în memorie încărcată. |
| `projects-memory-instructions` | `app/studio/_components/CodevalancheStudioProjectsMemory.tsx` / `CodevalancheStudioProjectsMemory` | `<Textarea id="projects-instructions" ... value={instructions}>` | Atribut pe textarea existentă; `id` și legătura label rămân. |
| `projects-memory-instructions-save` | `app/studio/_components/CodevalancheStudioProjectsMemory.tsx` / `CodevalancheStudioProjectsMemory` | Butonul Save cu `mutate({ action: "instructions", ... expectedRevision: data.instructions.revision, text: instructions })` | Atribut pe buton existent, numai când textul este modificat și nu există pending. |
| `projects-memory-index-open` | `app/studio/_components/CodevalancheStudioProjectsMemory.tsx` / `CodevalancheStudioProjectsMemory` | Butonul `onClick={() => void loadFile(data.index, "MEMORY.md")}` | Atribut pe butonul existent MEMORY.md. |
| `projects-memory-topic-open-<name>` | `app/studio/_components/CodevalancheStudioProjectsMemory.tsx` / `CodevalancheStudioProjectsMemory` | `<Button key={topic.name} ... onClick={() => void loadFile(topic)}>` din `data.topics.map`; opțional `data-memory-name={topic.name}` | Atribut pe buton existent; numele este cel real al fișierului. |
| `projects-memory-topic-new` | `app/studio/_components/CodevalancheStudioProjectsMemory.tsx` / `CodevalancheStudioProjectsMemory` | Butonul `onClick={() => void loadFile(null, "notes.md")}` cu `studio.projects.configuration.newTopic` | Atribut pe buton existent; păstrează limita de intrări. |
| `projects-memory-topic-name` | `app/studio/_components/CodevalancheStudioProjectsMemory.tsx` / `CodevalancheStudioProjectsMemory` | `<Input ... value={name} onChange={event => setName(event.target.value)}>` din ramura `!file` | Atribut pe input existent, numai pentru fișier nou; nu se inventează Rename pentru un fișier salvat. |
| `projects-memory-file-content` | `app/studio/_components/CodevalancheStudioProjectsMemory.tsx` / `CodevalancheStudioProjectsMemory` | `<Textarea id="projects-memory-file" ... value={content}>` | Atribut pe textarea existentă; `id` și label rămân. |
| `projects-memory-file-save` | `app/studio/_components/CodevalancheStudioProjectsMemory.tsx` / `CodevalancheStudioProjectsMemory` | Butonul Save care capturează `const saved = content` și cheamă `mutate({ action: "memory_file", name, content: saved, expectedVersion: file?.version ?? "absent" }, ...)` | Atribut pe buton existent; păstrează validarea numelui, limitei și modificării conținutului. |
| `projects-memory-file-delete` — opțional, nefolosit de T121–T140 | `app/studio/_components/CodevalancheStudioProjectsMemory.tsx` / `CodevalancheStudioProjectsMemory` | Butonul `onClick={() => setConfirmDelete(true)}` condiționat de `!pending && file` | Atribut pe buton existent; nu adaugă test de ștergere în zona E. |
| `projects-memory-delete` și `projects-memory-delete-confirm` — opțional | `app/studio/_components/CodevalancheStudioProjectsMemory.tsx` / apelul `ConfirmDialog` cu `open={confirmDelete}` | Se completează **prop-ul existent** `testId="projects-memory-delete"` al `ConfirmDialog`; `components/ui/confirm-dialog.tsx` / `ConfirmDialog` generează deja containerul și ID-ul `${input.testId}-confirm` pe acțiune/status | Doar prop existent la callsite; nu necesită editarea componentei comune pentru aceste două ID-uri. |
| `projects-memory-delete-cancel` — opțional | `components/ui/confirm-dialog.tsx` / `ConfirmDialog`, instanța Memory identificată prin `input.testId` de mai sus | `<AlertDialogCancel>` existent nu are ID derivat; poate primi atributul condițional `${input.testId}-cancel`, folosind același prop `testId` deja disponibil | Atribut pe buton existent într-o componentă comună; separat de instrumentarea locală. Nu cere prop/control nou și nu trebuie făcut în buildul înghețat. |
| `projects-memory-edit-in-chat` | `app/studio/_components/CodevalancheStudioProjectsMemory.tsx` / `CodevalancheStudioProjectsMemory` | Linkul `<a href={buildStudioConversationHref(input.workspaceId, input.conversationId)}>` din `<Button asChild>` | Atribut pe link existent. |
| `projects-memory-retry` | `app/studio/_components/CodevalancheStudioProjectsMemory.tsx` / `CodevalancheStudioProjectsMemory` | Butonul din ramura `!memory.data && memory.failed`, cu `onClick={() => void memory.reload()}` | Atribut pe butonul Retry existent, numai după eroare de încărcare. |

Memoria **nu are în prezent un buton dedicat Cancel pentru ciorna din textarea**; T126 folosește Close-ul existent al ferestrei. Un `projects-memory-cancel` separat ar presupune un control nou și **nu este propus**. La fel, în timpul editării unei automatizări proiectul este text blocat, nu selector, iar fișierul Memory deja salvat nu are câmp de redenumire. Instrumentarea nu trebuie să inventeze aceste operații.

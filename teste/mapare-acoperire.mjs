// Each mapping names a reviewed test, an operation in its body and a concrete
// assertion. Scope describes exactly the behavior credited in the report.
const proof = (path, test, exercise, witness, scope) => ({ path, test, exercise, witness, scope })
const playlist = (id, test, exercise, witness, scope) => ({
  ...proof('teste/specs/' + id + '.spec.ts', test, exercise, witness, scope),
  playlistId: id,
})
const tool = (test, exercise, witness, scope) => proof(
  'desktop/native/rust/codevalanche-missions/src/engine_tests.rs', test, exercise, witness, scope,
)
const routeContract = (test, exercise, witness, scope) => proof(
  'teste/contracte/routes.test.mjs', test, exercise, witness, scope,
)
const settingsPanel = 'app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx'
const ai = 'app/studio/settings/_components/AiConnectionsSettings.tsx'
const missionRoutes = 'desktop/src-tauri/src/native_route_extensions/missions.rs'
const missionPath = '/api/codevalanche/workspaces/:param/projects'
const missionLevel1 = (test, exercise, witness, scope) => proof(
  'desktop/native/rust/codevalanche-missions/src/engine_level1_tests.rs', test, exercise, witness, scope,
)
const attentionDiscovery = witness => proof(
  'desktop/native/rust/codevalanche-missions/src/views.rs',
  'attention_discovery_uses_the_canonical_studio_path_and_scoped_query',
  'let urls = discovery(&project, &[])', witness, 'Locatorul nativ folosește ID-ul proiectului și interogarea canonică Studio.',
)
const favorites = playlist('T046', 'T046 @P2 — Adăugarea unui favorit persistă după restart',
  'await addFavorite(app)', 'expect(await favorites(app)).toEqual(saved)', 'Favoritul rămâne în profil după restart.')
const missions = playlist('T089', 'T089 @P2 — Missions caută și redeschide coordonatorul proiectului creat',
  "await group.getByTestId('board-mission').click()", "await expect.poll(() => new URL(app.page.url()).searchParams.get('conversationId')).toBe(conversationId)",
  'Căutarea și deschiderea păstrează identitatea coordonatorului.')
const automations = playlist('T090', 'T090 @P2 — Automations schimbă ledgerul afișat fără a schimba proiectul curent',
  'const loaded = await response', 'expect(payload.items).toEqual(beforeBeta.items)',
  'GET, schimbarea proiectului din panou cere lista corectă și păstrează proiectul Studio.')
const conversations = playlist('T087', 'T087 @P2 — Tasks redeschide taskul nefolosit fără conversații duplicate',
  'const before = (await api(app, route)).conversations', 'expect(matches[0].projectlessTaskBinding.workspaceId).toBe(workspaceId)',
  'GET, forma listei și legătura cu proiectul pentru taskul redeschis.')

const browserPreview = playlist('T148', 'T148 @P2 — Închiderea tabului Browser permite redeschiderea aceluiași server',
  "await app.page.getByTestId('codevalanche-browser-new-tab-menu-preview').click()", 'await expect(browserTab(app, server)).toHaveCount(1)',
  'Închiderea și redeschiderea panoului păstrează lansarea Preview și afișează un singur tab.')
const archive = proof('tests/settings/codevalanche-app-archive.test.mts',
  'permanent archive deletion sends a project scope and preserves failed refs including transport refusal',
  'await deleteCodevalancheAppArchiveEntries(', 'assert.deepEqual(result, { deleted: [refs[0]], failed: [refs[1]] })',
  'DELETE, clientul trimite domeniul proiectului și păstrează intrările eșuate.')

export default {
  screens: [
    { id: 'Studio / Coordonator', path: 'app/studio/_components/CodevalancheStudioCoordinatorPane.tsx', anchor: 'export function CodevalancheStudioCoordinatorPane' },
  ],
  settings: [
    { id: 'providers / Modele favorite', path: settingsPanel, anchor: 'favorites={<AiProviderModelFavoritesSection' },
    { id: 'providers / Calificare CLI', path: ai, anchor: 'fetchCodevalancheDesktopCliQualification(fetch' },
    { id: 'providers / Usage', path: ai, anchor: 'limitsContent={entry => <AiConnectionsSubscriptionUsage' },
  ],
  routeFiles: [
    'desktop/domains/api/src/routes.rs',
    'desktop/native/rust/browser-data/src/routes.rs',
    'desktop/native/rust/codevalanche-agent-runtime/src/http/bindings.rs',
    'desktop/native/rust/codevalanche-ai-connections/src/routes.rs',
    'desktop/native/rust/codevalanche-conversations/src/routes.rs',
    'desktop/native/rust/codevalanche-projects/src/http.rs',
    'desktop/native/rust/codevalanche-workspace-preview/src/lib.rs',
    'desktop/native/rust/codevalanche-workspace-publishing/src/lib.rs',
    'desktop/native/rust/codevalanche-workspace-web/src/ingress.rs',
    'desktop/src-tauri/src/proxy/http_ingress/routes.rs',
    'desktop/src-tauri/src/native_route_extensions/acp_connections.rs',
    'desktop/src-tauri/src/native_route_extensions/acp_registry.rs',
    'desktop/src-tauri/src/native_route_rust_domains.rs',
    'desktop/src-tauri/src/native_route_fn7.rs',
    'desktop/src-tauri/src/native_route_fn8.rs',
    'desktop/src-tauri/src/native_fn4_routes.rs',
    'desktop/src-tauri/src/fn6_native_routes.rs',
    'desktop/src-tauri/src/native_route_terminal.rs',
    'desktop/src-tauri/src/native_route_web_remote.rs',
    'desktop/src-tauri/src/native_route_disk_cleanup.rs',
    'desktop/src-tauri/src/native_route_archive_conversations.rs',
    'desktop/src-tauri/src/native_route_android_device.rs',
  ],
  composedRoutes: [
    {
      id: '/api/codevalanche/workspaces/:param/ios-preview',
      rust: { path: 'desktop/src-tauri/src/native_route_excluded.rs', anchor: '"ios-preview" => Some(Pane::Ios)' },
    },
    { id: missionPath, rust: { path: missionRoutes, anchor: '"projects" => Kind::Projects' } },
    { id: missionPath + '/attention', rust: { path: missionRoutes, anchor: '"projects/attention" => Kind::Attention' } },
    { id: missionPath + '/approvals', rust: { path: missionRoutes, anchor: '"projects/approvals" => Kind::Approvals' } },
    { id: missionPath + '/owner-cards', rust: { path: missionRoutes, anchor: '"projects/owner-cards" => Kind::OwnerCards' } },
    {
      id: '/api/codevalanche/workspaces/:param/android-device',
      rust: { path: 'desktop/src-tauri/src/native_route_android_device.rs', anchor: 'const SUFFIX: &str = "/android-device";' },
    },
    {
      id: missionPath + '/attention/stream',
      rust: { path: missionRoutes, anchor: '"projects/attention/stream" => Kind::Stream' },
      renderer: { path: 'app/studio/_components/codevalancheStudioProjectsAttentionStore.ts', anchor: 'requestCodevalancheRoute(descriptor.streamUrl,' },
    },
  ],
  evidence: {
    screens: {
      '/studio': [playlist('T001', 'T001 @P1 — Acasă este utilizabilă în mai puțin de 5 secunde',
        'await journey(info,', 'expect(nativeMs).toBeLessThan(5000)', 'Pornirea ajunge la o suprafață utilizabilă în sub cinci secunde.')],
      'Studio / Panou / projects': [playlist('T081', 'T081 @P2 — Home deschide o singură identitate Alfa cu fișierul său exact',
        "const board = app.page.getByTestId('board-projects')", "await expect(board.getByRole('button', { name: alfa!.name, exact: true })).toHaveCount(1)",
        'Proiectele sunt afișate o singură dată. Deschiderea Alfa confirmă fișierul proiectului.')],
      'Studio / Panou / conversations': [conversations],
      'Studio / Panou / open': [playlist('T100', 'T100 @P2 — Plus filtrează conversațiile și Enter deschide identitatea Beta exactă',
        "await board.getByTestId('board-search').press('Enter')", "await expect.poll(() => new URL(app.page.url()).searchParams.get('conversationId')).toBe(beta!.conversationId)",
        'Filtrarea și Enter deschid exact conversația Beta.')],
      'Studio / Panou / missions': [missions],
      'Studio / Panou / automations': [automations],
      'Studio / Coordonator': [playlist('T121', 'T121 @P2 — Missions salvează instrucțiunile coordonatorului nou',
        'await saveInstructions(app, workspace, text)', 'expect(result.after.instructions.text).toBe(text)',
        'Salvarea păstrează textul exact al instrucțiunilor coordonatorului.')],
      'Studio / Panou lateral / browser': [browserPreview],
      'Studio / Panou lateral / files': [playlist('T038', 'T038 @P2 — Schimbarea proiectului folosește carduri, taburi și Files reale',
        'await switchProjectTab(page, alfa!, beta!)', 'expect(elapsed).toBeLessThanOrEqual(5000)',
        'Helperul verifică identitatea proiectului, fișierul exact și absența fișierului celuilalt proiect.')],
      'Studio / Panou lateral / chat': [playlist('T101', 'T101 @P2 — Side chat copiază mesajele și păstrează sursa reală',
        'await openSide(app, w)', 'expect(content(copied)).toEqual(content(entries))', 'Copia păstrează istoricul și lasă conversația sursă intactă.')],
    },
    settings: {
      archive: [archive],
      appearance: [playlist('T178', 'T178 @P2 — Tema întunecată rămâne identică în profil și după restartul EXE',
        "await chooseDark(app, 'en')", "await expect(app.page.locator('html')).toHaveAttribute('data-theme-variant', 'dark')",
        'Tema întunecată și preferința durabilă sunt identice după restart.')],
      providers: [favorites],
      'providers / Modele favorite': [favorites],
    },
    routes: {
      '/api/codevalanche-desktop/archive/conversations/delete': [archive],
      '/api/codevalanche-desktop/agent/runs/:param/run/stream': [proof(
        'desktop/native/rust/codevalanche-agent-runtime/tests/http_runs_execution.rs',
        'execution_stream_body_and_route_edges_match_the_retained_wrapper', '.dispatch_stream(&ctx, &req,',
        'assert_eq!(body(&invalid)["error"], "Invalid request body")', 'POST, Rust verifică forma cererii și erorile HTTP ale fluxului.')],
      '/api/codevalanche-desktop/settings': [playlist('T305', 'T305 @P2 — Profilul QA nou are setări oficiale editabile',
        "await api(app, '/api/codevalanche-desktop/settings')", "expect(result.settings.schemaVersion).toBe('1.0.0')",
        'GET, răspunsul are schema, autoritatea și starea editabilă ale profilului.')],
      '/api/codevalanche-desktop/agent/runs': [routeContract('pornirea reconstruiește DTO-ul închis către ruta nativă',
        'resolveBrowserOperation(start(), policy)', 'assert.deepEqual(result.body,', 'POST, adaptorul verifică metoda și câmpurile trimise spre Rust.')],
      '/api/codevalanche-desktop/agent/runs/:param/input': [routeContract('mesajul agentului păstrează identitatea și textul exact',
        'resolveBrowserOperation({', 'assert.deepEqual(result.body, payload)', 'POST, adaptorul păstrează identitatea și textul exact.')],
      '/api/codevalanche-desktop/agent/runs/:param/approve': [routeContract('schema refuză granturi inventate și câmpuri suplimentare',
        'resolveBrowserOperation({', 'assert.equal(result.status, 400)', 'POST, adaptorul refuză granturi necunoscute și câmpuri suplimentare.')],
      '/api/codevalanche-desktop/agent/runs/:param/run': [proof(
        'desktop/native/rust/codevalanche-agent-runtime/tests/http_runs_execution.rs',
        'plain_run_refuses_unknown_runs_and_finishes_on_request', '.dispatch(&ctx, &request("POST"',
        'assert_eq!(missing.status, 404)', 'POST, Rust verifică erorile pentru rulare absentă și corp invalid.')],
      '/api/codevalanche-desktop/automations': [automations],
      '/api/codevalanche/workspaces/:param/conversations': [conversations],
      [missionPath]: [playlist('T121', 'T121 @P2 — Missions salvează instrucțiunile coordonatorului nou',
        'await saveInstructions(app, workspace, text)', 'expect(result.after.instructions.text).toBe(text)',
        'POST și GET, salvarea și recitirea instrucțiunilor prin fluxul coordonatorului.'),
      missionLevel1('overview_library_attention_usage_and_revisioned_actions_follow_the_ui_contract',
        'views::settings_json(&next)', 'assert_eq!(views::settings_json(&next)["revision"], 1)',
        'Motorul validează revizia de Setări și contractul de proiecție.')],
      [missionPath + '/attention']: [attentionDiscovery('assert_eq!(urls["readUrl"]'),
        missionLevel1('overview_library_attention_usage_and_revisioned_actions_follow_the_ui_contract',
          'views::attention(', 'assert_eq!(block["conversationId"], "cwc_coord")',
          'Blocul materializat păstrează conversația coordonatorului.')],
      [missionPath + '/attention/stream']: [attentionDiscovery('assert_eq!(urls["streamUrl"]')],
    },
    tools: {
      missions_start_agents: [tool('start_agents_starts_every_agent_and_is_idempotent_per_call',
        'tools::call(&missions, WS, "c2", "missions_start_agents"', 'assert_eq!(again["agents"], answer["agents"])',
        'Toți agenții pornesc, idempotența apelului și lista vidă refuzată.'),
      proof('desktop/native/rust/codevalanche-missions/src/n10_nativ_limita_tests.rs',
        'n10_nativ_a_project_starts_every_agent_without_a_limit',
        'start_in(&missions, WS, "call_many_b", 4)', 'assert_eq!(working(&missions, WS), 9',
        'Fără limită de agenți pe proiect: toți nouă pornesc odată.')],
      missions_message_agent: [tool('messages_queue_steer_and_reopen',
        'tools::call(&missions, WS, "c", "missions_message_agent"', 'assert_eq!(answer["delivery"], "steered into its running turn"',
        'Livrare imediată, coadă, redeschidere și agent necunoscut.'),
      missionLevel1('an_owner_can_reopen_an_agent_the_watchdog_stopped',
        '.task_action(', 'assert_eq!(start.display_prompt, note)',
        'Redeschiderea după paznic trimite nota proprietarului neschimbată.')],
      missions_list_agents: [tool('list_and_remember',
        'tools::call(&missions, WS, "c", "missions_list_agents"', 'assert_eq!(listed["agents"].as_array().unwrap().len(), 2)',
        'Numărul și titlul agenților din proiect.')],
      missions_stop_agent: [tool('stop_frees_a_slot_and_the_owner_stop_is_reported',
        'tools::call(&missions, WS, "c", "missions_stop_agent"', 'assert_eq!(stopped["agent"]["state"], "cancelled")',
        'Oprirea anulează agentul și eliberează locul în coadă.')],
      missions_remember: [tool('list_and_remember',
        'tools::call(&missions, WS, "c", "missions_remember"', 'assert_eq!(kept["file"], "docs/project-memory/MEMORY.md")',
        'Scrie în memorie și refuză nume de fișiere nesigure.')],
    },
  },
}

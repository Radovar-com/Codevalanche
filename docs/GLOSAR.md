# Glosar: cuvintele din aplicație și numele din cod

Agenții greșesc când un cuvânt din aplicație are alt nume în cod sau când un nume din cod înseamnă două lucruri. Tabelul de mai jos spune unde să cauți. Harta interactivă: `docs/codemap/codemap.html`.

| Cuvântul din aplicație | Numele din cod | Atenție |
|---|---|---|
| **Task / Tasks** | `conversation`, `chat`, `thread`; ecran `CodevalancheStudioIndividualTasksSidebar`, `CodevalancheStudioNewTaskPlace`; cheia `studio.boards.conversations` = „Tasks” | În cod nu există un tip „Task”. Un Task e o conversație. |
| **Project / Projects** (dosar cu taskuri și misiuni) | `hub` (`CodevalancheStudioNewHubDialog`, cheile `studio.hub.new.*`), `workspace` (`workspaceId` când pornește un agent), `projectTabs` | `projects` în cod înseamnă de obicei altceva, vezi ultimul rând. |
| **Mission / Missions** | crate `desktop/native/rust/codevalanche-missions` (descris în cod ca „Missions v2 (Projects)”), `native_composition/missions.rs`, `CodevalancheStudioMissionBoardRow` | În motorul de misiuni tipul se numește `Project`. |
| **Coordinator** | conversația coordonatorului din `missions.rs` (`coordinator_conversation`), crate-ul vechi `codevalanche-projects-lead` („Projects / Lead”), cheile `studio.coordinator.*` | Butonul „New task” al coordonatorului are cheia `studio.coordinator.newTask`. |
| **Your AIs** | două chei pentru același titlu: `settings.providers.*` și `settings.aiConnections.*`; crate `codevalanche-ai-connections`, `codevalanche-harness-registry`; în cod și `provider`, `harness`, `acp`, `connections` | Cinci nume pentru același lucru. |
| (vechiul „Projects” multi-agent) | `lib/projects`, crate `codevalanche-projects`, `claudeCliProjects*`, `codexCliProjects*`, `CodevalancheStudioProjects*` | Înseamnă coordonarea agenților (precursorul Misiunilor), NU proiectul utilizatorului. |

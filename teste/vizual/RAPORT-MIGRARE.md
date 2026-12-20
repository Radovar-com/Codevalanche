# Raport migrare `components/ui`

Generat automat de `teste/vizual/raport-migrare.mjs`. Total: **86.8%** migrat (250/288 fișiere cu interfață).

„Migrat” = folosește biblioteca și nu are nici controale făcute local, nici culori scrise de mână. „Amestec” = folosește biblioteca, dar mai are piese locale. „Deloc” = nu folosește biblioteca deloc. Fișierele fără controale și fără culori nu intră în procent.

| Zonă | Migrat % | Migrat | Amestec | Deloc | Controale locale | Culori de mână |
|---|---|---|---|---|---|---|
| Acasă | 100% | 1 | 0 | 0 | 0 | 0 |
| Altele | 82.4% | 61 | 9 | 4 | 21 | 10 |
| Automatizări | 80% | 4 | 1 | 0 | 2 | 0 |
| Browser și previzualizare | 69.2% | 9 | 3 | 1 | 2 | 6 |
| Caută | 100% | 3 | 0 | 0 | 0 | 0 |
| Chat | 92.7% | 38 | 3 | 0 | 2 | 1 |
| Favorite | 100% | 3 | 0 | 0 | 0 | 0 |
| Misiuni | 100% | 11 | 0 | 0 | 0 | 0 |
| Nou | 100% | 3 | 0 | 0 | 0 | 0 |
| Proiecte | 94.3% | 33 | 2 | 0 | 2 | 1 |
| Setări | 83.1% | 64 | 12 | 1 | 16 | 12 |
| Sidebar și bara Figma | 88.9% | 16 | 1 | 1 | 0 | 9 |
| Taskuri | 100% | 2 | 0 | 0 | 0 | 0 |
| Vitrina | 100% | 2 | 0 | 0 | 0 | 0 |

## Reguli de gust (F4)

Acordeoane: 8 · Butoane dezactivate: 0. Garda pică la orice creștere față de linia de bază.

- `app/studio/_components/CodevalancheStudioAgentActivityLedger.tsx`: 1 acordeoane, 0 butoane dezactivate
- `app/studio/_components/CodevalancheStudioChangedFilesCard.tsx`: 2 acordeoane, 0 butoane dezactivate
- `app/studio/_components/CodevalancheStudioCoordinatorActivity.tsx`: 1 acordeoane, 0 butoane dezactivate
- `app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx`: 1 acordeoane, 0 butoane dezactivate
- `app/studio/settings/_components/CodevalancheDesktopSettingsAtoms.tsx`: 2 acordeoane, 0 butoane dezactivate
- `app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx`: 1 acordeoane, 0 butoane dezactivate

## Ce a rămas, fișier cu fișier

| Fișier | Zonă | Stare | Controale locale | Culori de mână |
|---|---|---|---|---|
| `app/studio/_components/CodevalancheStudioModelPicker.tsx` | Altele | amestec | 6 (button) | 0 |
| `app/studio/settings/_components/CodevalancheDesktopPluginIcons.tsx` | Setări | deloc | 0 | 6 |
| `app/studio/_components/CodevalancheFigmaLogo.tsx` | Sidebar și bara Figma | deloc | 0 | 5 |
| `app/studio/_components/CodevalancheStudioBrowserPanelView.tsx` | Browser și previzualizare | amestec | 1 (input) | 4 |
| `app/studio/_components/CodevalancheWorkingVerb.tsx` | Altele | deloc | 0 | 5 |
| `app/studio/_components/CodevalancheStudioBarDevTools.tsx` | Sidebar și bara Figma | amestec | 0 | 4 |
| `app/studio/_components/CodevalancheStudioCompanionGames.tsx` | Altele | amestec | 4 (button) | 0 |
| `app/studio/_components/CodevalancheStudioUiStatePicker.tsx` | Altele | deloc | 4 (button) | 0 |
| `app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx` | Setări | amestec | 4 (button, input) | 0 |
| `app/studio/_components/CodevalancheStudioPromptTimeline.tsx` | Altele | deloc | 1 (button) | 2 |
| `app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx` | Setări | amestec | 3 (input) | 0 |
| `app/studio/_components/codevalancheStudioAutomationForm.tsx` | Automatizări | amestec | 2 (input) | 0 |
| `app/studio/_components/CodevalancheStudioCompanionGallery.tsx` | Altele | deloc | 1 (button) | 1 |
| `app/studio/_components/onboarding/CodevalancheOnboardingCards.tsx` | Proiecte | amestec | 2 (input) | 0 |
| `app/studio/settings/_components/CodevalancheDesktopLocalAiLibraryRow.tsx` | Setări | amestec | 0 | 2 |
| `app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx` | Setări | amestec | 0 | 2 |
| `app/studio/settings/_components/CodevalancheDesktopSettingsBrowserHistoryPage.tsx` | Setări | amestec | 2 (input) | 0 |
| `app/studio/settings/_components/CodevalancheDesktopSettingsLimitsSection.tsx` | Setări | amestec | 0 | 2 |
| `app/studio/settings/_components/CodevalancheProfileSettingsPanel.tsx` | Setări | amestec | 2 (button, input) | 0 |
| `app/_components/PillSegmentControl.tsx` | Altele | amestec | 1 (button) | 0 |
| `app/studio/_components/CodevalancheGuestAdoptionDialog.tsx` | Altele | amestec | 1 (input) | 0 |
| `app/studio/_components/CodevalancheStudioAssistantVideoFilePlayer.tsx` | Chat | amestec | 1 (input) | 0 |
| `app/studio/_components/CodevalancheStudioBrowserAgentMark.tsx` | Browser și previzualizare | amestec | 0 | 1 |
| `app/studio/_components/CodevalancheStudioChatComposerAttachments.tsx` | Chat | amestec | 1 (button) | 0 |
| `app/studio/_components/CodevalancheStudioCommandPalette.tsx` | Altele | amestec | 1 (button) | 0 |
| `app/studio/_components/CodevalancheStudioCompanionPet.tsx` | Altele | amestec | 1 (button) | 0 |
| `app/studio/_components/CodevalancheStudioCompanionPreview.tsx` | Browser și previzualizare | deloc | 0 | 1 |
| `app/studio/_components/CodevalancheStudioComposerEditorRowView.tsx` | Chat | amestec | 0 | 1 |
| `app/studio/_components/CodevalancheStudioEffortPicker.tsx` | Altele | amestec | 1 (input) | 0 |
| `app/studio/_components/CodevalancheStudioProjectIconDialog.tsx` | Proiecte | amestec | 0 | 1 |
| `app/studio/_components/CodevalancheStudioSlashCommandMenu.tsx` | Browser și previzualizare | amestec | 1 (button) | 0 |
| `app/studio/_components/CodevalancheStudioVisualPicker.tsx` | Altele | amestec | 0 | 1 |
| `app/studio/computer-use-pip/page.tsx` | Altele | amestec | 0 | 1 |
| `app/studio/settings/_components/CodevalancheAppArchiveSection.tsx` | Setări | amestec | 1 (input) | 0 |
| `app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx` | Setări | amestec | 1 (input) | 0 |
| `app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx` | Setări | amestec | 1 (input) | 0 |
| `app/studio/settings/_components/feedback/CodevalancheProvideFeedbackPanel.tsx` | Setări | amestec | 1 (input) | 0 |
| `app/studio/settings/_components/ProviderSubscriptionShared.tsx` | Setări | amestec | 1 (input) | 0 |

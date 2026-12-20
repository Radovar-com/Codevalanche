# Ghidul de configurare

Verificat față de sursa din 26 octombrie 2026. Descrierea inițială cu nouă pași este depășită: catalogul curent separă ecranele de verificările de configurare.

## Surse și comportament

[Catalogul](../lib/desktop/onboarding/codevalancheOnboardingSteps.ts) definește verificările `privacy`, `providers`, `local_ai`, `project`, `first_task`, `companion` și ecranele din `CODEVALANCHE_ONBOARDING_SLIDES`. Pentru numărul și ordinea ecranelor se citește acest catalog; lista de verificări nu este lista ecranelor. Nivelul de permisiune aparține selectorului din composer, nu unei verificări de onboarding.

[Verificările](../lib/desktop/onboarding/codevalancheOnboardingChecks.ts) proiectează dovezile curente, iar [mașina de navigare](../lib/desktop/onboarding/codevalancheOnboardingMachine.ts) decide tranzițiile. [Progresul](../lib/desktop/onboarding/codevalancheOnboardingProgress.ts) și [starea înregistrării](../lib/desktop/onboarding/codevalancheOnboardingRecordStatus.ts) gestionează înregistrările persistate; [lansarea](../lib/desktop/onboarding/codevalancheOnboardingLaunch.ts) decide dacă se arată ghidul. [Țintele](../lib/desktop/onboarding/codevalancheOnboardingTargets.ts) stabilesc destinațiile butoanelor.

[Interfața](../app/studio/_components/onboarding) folosește aceste module. [Testul pașilor](../tests/localization/codevalanche-onboarding-steps.test.mts), [testul navigării](../tests/shared/codevalanche-onboarding-machine.test.mts) și [testul lansării](../tests/shared/codevalanche-onboarding-launch.test.mts) sunt verificările relevante; existența lor nu certifică o rulare pe o aplicație instalată.

Modelele locale și sursele de proiect sunt funcții ale produsului, nu limitări ale acestui audit. Documentul nu introduce reguli noi în aplicație.

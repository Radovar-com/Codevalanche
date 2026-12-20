# Misiuni concurente: T404, T411

Din 15 noiembrie (decizia 3A) nu mai există limită de agenți pe proiect: toți agenții delegați pornesc odată. T412 (reducerea limitei) a fost șters, fiindcă limita nu mai există.

## Fixture pentru EXE

T404 este deja în b2cdb9821. Păstrează bariera comună release-workers și poarta separată release-coordinator. Pentru T411 se reutilizează chitanțele t404-witness-<pid>.jsonl și schema existentă, cu scenarioId al probei și sloturi 1–8. Un fișier obișnuit, gol, release-worker-<slot>, creat exclusiv în directorul de scenariu al rulării, eliberează numai workerul acelui slot. Fixture-ul produce QA_<cod>_RESULT_<slot> și chitanțele ready/completed cu același PID și turnId. T411 folosește delegate normal. T404 rămâne singurul caz cu delegate_hold.

Probele EXE nu impun timestampuri identice la creare; regresia motorului cu timestamp egal este separată. Până la admiterea codului în runner, aplicarea deltei de fixture și rularea pe un EXE QA, starea de produs rămâne nerulată.

## Probă separată cu agenți reali

Folosește un profil QA separat cu o conexiune reală de test și un proiect nou cu Git HEAD și useWorktrees. Înainte de a porni, verifică modelul și furnizorul real din fiecare run și absența modului de CLI simulat. Coordonatorul apelează missions_start_agents o singură dată, cu o listă ordonată de agenți numerotați. Instruiește fiecare worker să scrie în propriul checkout un rezultat text unic, cu numărul lui și nonce-ul rulării. Cere să aștepte mai întâi o poartă de citire, cu termen limită și confirmare READY, fără acces la alte proiecte sau conturi.

O poartă comună este posibilă numai dacă fiecare worker are drept de citire în directorul QA al acelei rulări și există dovadă că a deschis poarta corectă. Dacă permisiunile izolează checkout-urile, operatorul poate crea câte o poartă goală în fiecare checkout atestat. În ambele variante, scrie porțile din afara agenților și păstrează calea canonică în proiectul QA. Folosește READY plus starea native running înainte de eliberare. O așteptare fixă nu atestă admiterea.

- T404 real. Pornește cinci workeri. Coordonatorul își ține propria tură ocupată într-o așteptare controlată pe poarta lui din proiectul QA. Eliberează workerii numai când toate cele șase ture sunt confirmate active. Atestă din evenimentele native că cei cinci au terminat într-un interval sub 1.000 ms, iar coordonatorul era încă activ. După apariția celor cinci rezultate, eliberează coordonatorul. Cere o singură tură nouă cu fiecare marker o dată în promptul nativ. Dacă latența reală nu produce intervalul cerut, marchează stimulul neobținut și păstrează măsurătorile.
- T411 real. Verifică opt ture native active odată și nicio alocare fără run. Eliberează o poartă odată până la opt rezultate. Un marker repetat în chat fără un run nativ separat nu atestă un worker.

Salvează runId, assignmentId, conversationId, modelul real, timestampurile native, ordinea porților și hashurile rezultatelor, fără credențiale sau prompturi brute. Cazul real este separat de rezultatul fixture-ului. Absența unei porți sigure ori a semnalului READY lasă cazul real nerulat.

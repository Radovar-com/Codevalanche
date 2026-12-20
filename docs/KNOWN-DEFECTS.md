# Registrul problemelor cunoscute

Revizie documentară: 26 octombrie 2026. Registrul precedent amesteca incidente din august, module șterse și rezultate măsurate pe alte commit-uri; acele afirmații nu mai sunt prezentate drept defecte reproduse azi. Versiunile anterioare rămân în istoricul Git al acestui fișier.

## Probleme reproduse în verificarea documentației

| Problemă | Dovadă | Stare |
| --- | --- | --- |
| Documentația trimitea la fișiere și comenzi eliminate. | Inventarul și ciclurile RED/GREEN din [ASTRA-116](../audit/ASTRA-116.md). | Corectat în documentele actuale; referințele istorice rămân explicit inventariate în arhivă. |
| Pregătirea suitei principale necesită dependențe native care nu sunt disponibile offline în mediul auditului. | `npm run verifica:schimbarea -- --suita test` se oprește la pregătirea binarelor Rust; mesajul exact este în [audit](../audit/ASTRA-116.md). | Limitare de mediu; testele dependente sunt NERULAT. |

## Ce necesită o reproducere nouă

KD-11, despre cache-ul workspace-tier, și vechile constatări de durabilitate sunt **BĂNUIALĂ** până la o reproducere pe commit-ul curent. [Testul cache-ului](../tests/limits/workspace-tier-result-cache-wiring.test.mts) păstrează contextul, iar [testele de replay](../tests/agents/codevalanche-durable-runstate-replay-reducer-semantics.test.mts) și [de resume](../tests/agents/codevalanche-durable-runstate-replay-resume-repair.test.mts) descriu comportamentele verificate. Nu am modificat produsul sau aceste teste în auditul documentației.

O constatare nouă trebuie să lege sursa, intrarea care o reproduce, rezultatul observat și testul executat; un număr de teste dintr-o predare veche nu dovedește starea curentă.

# Spec: Projects cu Coordonatorul și AI-urile tale (test 1.1.10)

Document de produs pentru sesiunile de test din cloud. Spune ce s-a construit, ce a cerut Maintainer și ce trebuie să iasă din reparații. Nu e o listă de reguli pentru cod.

**Cum citești stările:**
- **Aprobat** = cerut sau acceptat de Maintainer.
- **Raportat gata** = un fir de lucru a spus că e gata. Nimeni nu a dovedit încă în aplicația reală, deci nu îl lua drept adevărat.
- **Neclar** = de stabilit din cod. Dacă nu reiese, scrii asta în raport.

## 1. De ce există acest document

Maintainer, 2 nov 2026, după ce a încercat aplicația: partea de UI și UX arată acum mai aranjat, dar în spate „pare totul mort”, iar „AI-urile tale” pare foarte slab.

Testul de bază nu este „ecranul se desenează”. Testul este: **o cerere reală trece prin backend, schimbă starea reală, iar ecranul arată acea stare**. Un ecran frumos cu date care nu se mișcă înseamnă bug.

Comparația lui Maintainer este proiectul din claude.ai: un coordonator care răspunde scurt, pornește agenți vizibili, îi urmărește și te anunță singur când ceva te așteaptă.

## 2. Modelul de produs (aprobat)

| Noțiune | Ce înseamnă |
| --- | --- |
| Folder | Baza: un loc pe disc. Poate avea conversații obișnuite, un proiect, sau pe amândouă. |
| Conversație individuală | Un task simplu, cu un singur agent. |
| Proiect | Agregator de conversații, cu un coordonator. Conține conversații active și rezolvate (marcate de user sau automat). |
| Coordonator | Conversația cu care vorbește userul. Împarte munca, urmărește agenții, raportează. Un singur coordonator pe proiect. |
| Agent | Conversație pornită de coordonator. Lucrează efectiv. Are planul și pașii lui vizibili. |

Reguli de interfață aprobate:
- În bara din stânga **nu** apar agenții ca rânduri, ca să nu devină o listă interminabilă. Coordonatorul are un singur rând cu un semn de stare. Userul intră pe el și de acolo vede agenții.
- Proiectul se distinge clar de o conversație. Nu e doar un rând mic cu altă iconiță.
- Pe Acasă, în stânga stau doar Favorite. Panourile Proiecte, Conversații, Misiuni și Automatizări acoperă tot spațiul de lucru.
- Numele din produs este Misiuni și Coordonator. Comenzile Pauză, Reia și Oprește de la coordonator au fost scoase.

## 3. Ce s-a construit pentru Coordonator

Toate sunt **raportat gata** și ar trebui să fie în 1.1.10. Verifică fiecare în cod și în aplicație.

| # | Comportament cerut | Ce trebuie să se vadă |
| --- | --- | --- |
| C1 | Overview doar pe grupuri | Așteaptă după tine, Lucrează, Gata. Fără promptul ciudat deasupra. |
| C2 | Chat curat la coordonator | Fără rânduri „Used 5 tools” sau „ran 2 commands”. Rămân textul, cardurile și o linie de tip „A lucrat 3 min”. |
| C3 | Setare pentru vizibilitate | „Arată pașii coordonatorului”, oprită implicit, tradusă în toate limbile. |
| C4 | Card de agent în răspuns | Fiecare agent pornit apare ca un card. Apeși pe card și ajungi la acel agent. Cardul are stare live, cu rotiță cât timp lucrează. |
| C5 | Numele agentului e link viu | La hover: starea, pași din plan („4 din 8”), ultima activitate, pasul curent. |
| C6 | Cuvintele userului ajung exact | Agentul primește textul userului neschimbat, plus atașamentele. Răspunde în limba userului. Promptul afișat la agent e curat, fără JSON. Atenție: pe 30 oct capturile încă nu ajungeau la agent. |
| C7 | Agentul se vede în timp ce lucrează | Plan bifat live, ce face acum, ce a modificat, răspunsul lui. Bug original: agentul scrisese răspunsul, dar ecranul nu l-a încărcat. |
| C8 | Efort fix la coordonator | Efort mic, fără selector. Efortul se alege doar la agenți. |
| C9 | Trezire la aprobări | Când un agent cere aprobare sau pune o întrebare, coordonatorul se trezește singur și scrie un singur rând: ce agent (cu link), ce vrea, dacă pare sigur. O singură dată pe cerere. Aprobarea o dă userul în chatul agentului. |
| C10 | Usage pe proiect | Setări proiect › Usage: totaluri, cache, modificări de cod, partea coordonatorului, consum pe modele, toate conversațiile cu model, ultima activitate și procent. |
| C11 | Fereastra mică de consum | Lângă coordonator: limitele abonamentului, conversațiile care consumă cel mai mult, „Vezi tot consumul proiectului”. |
| C12 | Benzi peste composerul agentului | PR (număr, ramură, stare, culoare după stare), fișiere produse cu „actualizat acum X”, închidere cu X, „Arată încă N”. |
| C13 | Rotația coordonatorului | Când contextul trece de un prag, un coordonator nou preia în spate, cu memoria proiectului, scopul, lista agenților și un rezumat. Userul nu vede schimbarea. Maintainer a fost întrebat dacă o facem acum sau după 1.1.1. **Neclar** dacă e activă în 1.1.10. |

## 4. Mesageria dintre agenți (aprobat ca model)

Înainte existau două sisteme:
1. Coordonator ↔ agenți, cu un protocol foarte greu: agentul confirma bucăți de context, iar coordonatorul confirma fiecare rezultat. De aici porneau cele aproximativ 9 minute și JSON-ul vizibil.
2. Mesageria dintre conversații, unde mesajul aștepta până când destinatarul se uita singur în inbox. Nu îl trezea și nu apărea în chat.

Ținta aprobată: **un singur fel de mesaj**. Destinatarul e trezit imediat, iar mesajul apare ca rând vizibil în ambele conversații („Coordonator → Repară sliderul: …”). Fiecare conversație are un ID sau link care se poate copia și da altui agent. Rezultatul agentului apare direct în chatul coordonatorului.

Raportat gata: unirea sistemelor, confirmările lente scoase, „Copiază linkul conversației”. O confirmare rămâne intenționat, cea care garantează că niciun rezultat nu se pierde.

## 5. Ce trebuie să iasă din reparații: traseul complet

Acesta e criteriul principal. Fiecare pas se verifică prin API și în interfață. Pentru fiecare treaptă raportezi: trece, pică (cu dovadă), sau nu s-a putut rula (cu motiv).

1. Userul creează un proiect pe un folder sau transformă un folder simplu. Rândul proiectului apare în stânga, iar coordonatorul e gata de scris.
2. Userul scrie o cerere. Coordonatorul răspunde scurt și pornește cel puțin un agent, în timp util, fără JSON.
3. Agentul pornește cu adevărat: proces sau rulare reală, stare „Lucrează”. Nu doar un card desenat.
4. Cardul din chat, rândul din stânga și Overview arată aceeași stare, fără refresh manual.
5. Clic pe card deschide agentul. Se văd cererea exactă, planul, pașii și răspunsul pe măsură ce vin.
6. Agentul cere aprobare. Starea devine „Așteaptă după tine” peste tot, iar coordonatorul scrie un singur rând.
7. Userul aprobă sau refuză în chatul agentului. Agentul continuă sau se oprește corect.
8. Agentul termină. Rezultatul ajunge la coordonator, se afișează în chatul lui, starea devine „Gata”.
9. Userul trimite o continuare la coordonator. Acesta o dă aceluiași agent sau pornește altul.
10. Doi agenți în paralel nu se încurcă. Fiecare își păstrează starea și rezultatul.
11. Două conversații își pot trimite mesaj. Destinatarul e trezit și mesajul se vede în ambele.
12. Repornire server sau aplicație la mijloc: nimic nu se pierde, nimic nu rămâne agățat pe „Lucrează”, nimic nu se execută de două ori.
13. Eșec: provider indisponibil, limită atinsă, proces mort. Userul vede un mesaj omenesc, iar coordonatorul nu rămâne blocat. Când limita se resetează, munca continuă singură.
14. Usage arată cifre reale din rulările de mai sus, iar suma pe conversații se potrivește cu totalul.

## 6. AI-urile tale: ce s-a construit

Reclamațiile lui Maintainer: prea aglomerat, nu se înțelege nimic, englezește amestecat cu româna, mesaje tehnice brute, stări contradictorii (cheia e salvată, dar scrie „Nu este conectat”), lista care apare și dispare.

Aprobat și raportat gata:

| # | Comportament | Ce trebuie să fie adevărat |
| --- | --- | --- |
| A1 | Lista | Grupată pe AI, un rând pe cont, un singur punct de stare, fără filtre. Nu se golește la o citire eșuată: rămâne ultima listă și reîncearcă singură. |
| A2 | Pagina unui AI | Stare + o singură acțiune, limite ca bare cu ora de resetare, modele. Restul sub „Mai mult”. |
| A3 | Mai multe conturi | 2 sau 3 conturi Codex, abonament sau cheie API. Fiecare rând arată tipul și limitele lui. |
| A4 | Nume personalizat | ✎ lângă nume (de ex. „Codex Mama”). Numele apare în meniul de modele și la limite. |
| A5 | „Conectat” doar când e dovedit | O cheie neverificată apare „Salvat”. Fără „Verified for the reported check”, fără blocurile Connection și Advanced. |
| A6 | Limite | Stau în pagina fiecărui AI, nu într-o secțiune separată. Se potrivesc cu cercul din dreapta jos. „De la ultima folosire, acum 11 ore” în loc de „Checked 11h ago”. |
| A7 | Codex nou | Codex scrie câmpuri noi în fișierul de logare. Câmpurile necunoscute nu trebuie să îl facă indisponibil, nici în Node, nici în Rust. |
| A8 | Adaugă | 4 grupe. **Cu contul tău:** Codex, Claude, Gemini, Grok Build, Kimi, Z.ai Coding Plan. **Cu cheie API:** OpenAI, Anthropic, Google, DeepSeek, xAI Grok, Z.ai, Moonshot, Meta Muse, OpenRouter, Groq, orice serviciu compatibil. **Pe PC:** modele locale, LM Studio. **Catalogul ACP:** listă publică, căutare, instalare, agent propriu. |
| A9 | Prima conectare | Doar AI-urile găsite pe PC, plus 4 sugestii populare. |
| A10 | Lipire cheie | Lipești orice cheie, aplicația recunoaște furnizorul. |
| A11 | Favorite models | Rămâne pe rândul lui, cu carduri, tragere, adăugare, ștergere. Stelele din paginile AI-urilor au fost scoase la cererea lui Maintainer. |
| A12 | Codex pe Windows | Configurarea sandbox-ului stă sub „Mai mult” pe pagina Codex. E nevoie de ea în modul „Ask”. |

Scoase intenționat: raportul pentru suport, butonul de logare cu cod (apare doar dacă browserul nu se deschide), setările de programator din T3 (arguments, compact idle threads, binary path).

### Ce trebuie să iasă pe backend

Pentru fiecare tip de conexiune din A8, verifică firul complet:
1. Conexiunea se salvează și rezistă la repornire. Cheia nu apare nicăieri în clar: nici în răspunsuri, nici în jurnale, nici în fișiere de stare.
2. Starea afișată vine dintr-o verificare reală. O cheie greșită nu poate arăta „Conectat”.
3. Lista de modele vine din conexiune, iar modelele conectate apar în meniul de modele din composer.
4. Un model ales chiar rulează o cerere prin backend și răspunsul se întoarce în chat.
5. Limitele și consumul se scriu pe contul corect, inclusiv când există două conturi ale aceluiași AI.
6. Eliminarea unui cont îl scoate peste tot, fără urme și fără să rupă conversațiile existente.
7. Dacă o citire eșuează sau serverul nativ e ocupat, ecranul spune ce se întâmplă, nu golește lista.

Întrebarea de la Maintainer la care trebuie răspuns: **de ce pare slab?** Raportul spune concret ce lipsește față de T3 Code, Claude și Codex, nu doar ce bug-uri există. Propunerile merg în raport, nu direct în cod.

## 7. Cum se testează fără conturi reale

Sesiunea din cloud nu are conturile lui Maintainer și nu cere chei. Ca să treacă totuși prin backendul real:
- Pune în aceeași mașină un furnizor fals: un mic server compatibil OpenAI pe `127.0.0.1`, adăugat ca serviciu compatibil, sau un CLI fals în `PATH` pentru harness-uri.
- Serverul fals trimite răspunsuri, unelte, cereri de aprobare, erori și limite, după scenariu.
- Fișierele acestea stau în sesiune. Nu se adaugă în produs.
- Ce depinde de un cont real rămâne marcat „nu s-a putut rula în cloud”, cu pașii exacți pentru PC.

Un test care ocolește backendul cu date simulate nu dovedește nimic din secțiunile 5 și 6.

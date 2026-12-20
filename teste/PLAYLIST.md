# Playlist de teste Codevalanche

Codul unui test nu se schimbă și nu se reutilizează. P1 rulează după instalarea fiecărui build; Tot include și P2/P3. O probă lipsită de condițiile necesare nu este trecută.

| Cod | Prioritate | Ce face omul | Ce trebuie să vadă |
|---|---|---|---|
| T001 | P1 | Pornește aplicația instalată pe profilul de test. | Acasă este utilizabilă în mai puțin de 5 secunde, fără eroare. |
| T002 | P1 | Se conectează cu un cont real dedicat testelor. | Contul este conectat și sesiunea este confirmată de aplicație. |
| T003 | P1 | Creează un proiect de probă cu un nume nou. | Proiectul apare o singură dată și se deschide. |
| T004 | P1 | Îi cere lui Codex să creeze a.txt cu textul fix al probei. | Codex răspunde, fișierul conține exact textul cerut și tura se încheie. |
| T005 | P1 | Îi cere lui Claude să creeze b.txt cu textul fix al probei. | Claude răspunde, fișierul conține exact textul cerut și tura se încheie. |
| T006 | P1 | Îi cere lui Codex un server de probă, apoi trimite încă un mesaj. | Serverul răspunde după încheierea ambelor ture și se vede în Preview. |
| T007 | P1 | Îi cere lui Claude un server de probă, apoi trimite încă un mesaj. | Serverul răspunde după încheierea ambelor ture și se vede în Preview. |
| T008 | P1 | Alege Acces complet și cere o operație mică fiecărui agent. | Operația reușește fără niciun card de aprobare. |
| T009 | P1 | Alege Întreabă, cere o comandă și apasă Permite. | Apare aprobarea reală, iar agentul continuă după răspuns. |
| T010 | P1 | Schimbă din Întreabă în Acces complet în aceeași conversație. | Mesajul trimis după schimbare folosește imediat modul nou. |
| T011 | P1 | Salvează cheia Claude dedicată testelor în AI-urile tale. | Salvarea este confirmată, iar conexiunea rămâne configurată după redeschidere. |
| T012 | P1 | Închide complet și redeschide aplicația după o conversație. | Conversația, mesajele și proiectul ales sunt păstrate. |
| T013 | P1 | Apasă Close din dreapta sus. | Fereastra dispare stabil în mai puțin de 0,3 secunde, iar salvarea se termină fără pierderi. |
| T014 | P1 | Schimbă între cele două proiecte de probă. | Proiectul cerut și fișierele sale apar fără blocare sau întoarcere la cel anterior. |
| T015 | P1 | Verifică pulsul aplicației și deschide un proiect. | Backendul Rust este activ, serviciul Node retras nu este pornit, iar proiectul este funcțional. |
| T016 | P2 | Oprește forțat numai instanța de test, apoi o recuperează. | Robotul semnalează oprirea anormală și nu o confundă cu un Close reușit; aplicația se poate redeschide. |
| T017 | P2 | Pornește o a doua instanță pe profilul de test în timpul suitei. | Prima instanță rămâne funcțională; a doua este refuzată fără să modifice profilul ori fereastra personală. |
| T018 | P2 | Deschide aplicația cu puntea normală și modul de test active împreună. | Interfața și pulsul nativ funcționează simultan, fără eroare la inițializarea paginii. |
| T019 | P2 | Întrerupe robotul după încheierea unei probe. | Raportul păstrează probele încheiate și dovezile lor, iar rularea incompletă nu autorizează livrarea. |
| T020 | P2 | Pornește aceeași intrare din Desktop sau Task Scheduler, cu alt director curent. | Robotul găsește aceleași date și probe din checkout, fără să depindă de directorul din care a fost pornit. |
| T021 | P2 | Pregătește conexiunile de test din răspunsul real al listei de modele. | Robotul acceptă contractul real al listei de modele, care nu folosește câmpul ok al rutelor de proiecte. |
| T022 | P2 | Codex real creează fișierul și își încheie răspunsul. | Jurnalul acceptă evenimentele reale și păstrează verdictul reușit; nu transformă tura în eșec după crearea fișierului. |
| T023 | P2 | O tură de agent se încheie cu eroare. | Rezumatul românesc spune ce s-a întâmplat, fără mesaje brute, chei sau date de cont. |
| T024 | P2 | Acasă conține regiunea goală pentru anunțuri de accesibilitate. | Robotul nu o confundă cu o eroare afișată; un mesaj real de eroare rămâne detectat. |
| T025 | P2 | Pregătește două probe independente cu agenți diferiți. | Fiecare probă primește o conversație reală nouă; numai mesajele aceleiași probe împart conversația. |
| T026 | P2 | Deschide formularul web care creează un proiect cu nume. | Robotul urmează comanda reală de creare și găsește formularul, fără să confunde alegerea unui folder Windows cu acest formular. |
| T027 | P2 | Codex încheie o tură, apoi alege Claude în aceeași conversație. | Claude poate răspunde fără eroare de oprire a procesului anterior. |
| T028 | P2 | Redeschide aplicația după o tură reală de agent. | Recuperarea sesiunii acceptă timestampurile rulării și încarcă interfața, fără blocarea pornirii. |
| T029 | P2 | Închide normal aplicația după o tură încheiată și o redeschide. | Recuperarea tratează corect rezervarea vechii rulări, fără să preia o rezervare străină și fără să blocheze interfața. |
| T030 | P2 | Redeschide o conversație restaurată direct în interfață, fără redirect în URL. | Robotul verifică proiectul, identitatea mesajelor și conținutul restaurat, fără să ceară parametri URL pe care aplicația nu îi promite. |
| T031 | P2 | Pregătește proiectul minimal al probei de server, înainte de a cere agentului să îl pornească. | Fișierele de probă sunt deterministe și nu pornesc singure serverul; numai agentul pornește proiectul prin fluxul gestionat al aplicației. |
| T032 | P2 | Rulează probe independente una după alta. | Fiecare probă pornește din profilul curat; procesele și datele temporare ale probei precedente nu devin precondiții ascunse. |
| T033 | P2 | Trimite al doilea mesaj după pornirea serverului. | Identitatea serverului gestionat rămâne aceeași după ambele ture, fără oprire și repornire ascunsă. |
| T034 | P2 | Pornește intrarea comună prin Windows PowerShell 5.1, ca Desktop și Task Scheduler. | Calea fizică a profilului este rezolvată corect și se poate genera raport, fără eroarea de ghilimele a unui script Node inline. |
| T035 | P2 | Citește metadatele conversației existente prin lista folosită de aplicație. | Robotul confirmă ID-ul, proiectul și titlul din contractul public real, fără să inventeze un GET individual care nu există. |
| T036 | P2 | Execută comanda fixă folosită de proba de aprobare pe Windows. | Comanda este validă în PowerShell 5.1 și 7, scrie exact octeții de probă și îi verifică în aceeași execuție, fără quoting de tip JSON interpretat ca shell. |
| T037 | P2 | Compară răspunsul păstrat după restart cu răspunsul afișat înainte de închidere. | Robotul nu confundă ID-ul optimist temporar al mesajului cu identitatea conversației; răspunsul exact și unic trebuie păstrat. |
| T038 | P2 | Schimbă proiectul prin taburile aplicației și deschide Files. | Proba urmează controalele reale și verifică fișierele proiectului cerut în limita de timp, fără reload de pagină folosit ca substitut pentru click. |
| T039 | P2 | Trimite încă un mesaj după o tură Codex reușită în aceeași conversație. | Runtime-ul păstrează conversația funcțională și nu întrerupe al doilea mesaj înainte de răspunsul furnizorului. |
| T040 | P2 | Agentul a deschis deja tabul Preview înaintea verificării robotului. | Robotul verifică pagina existentă și URL-ul ei canonic, fără să ceară artificial rândul de pe Home sau să închidă/deschidă alt tab. |
| T041 | P2 | Deschide succesiv conturile Codex și Claude din Your AIs și repornește | Paginile arată numele contului și id-ul conexiunii corecte; cele două identități persistă. |
| T042 | P2 | Caută Gemini în Add AI | Grupul API conține exact oferta Google Gemini; inventarul conexiunilor nu se schimbă. |
| T043 | P2 | Completează numele Gemini fără cheie și revino cu Înapoi | Wizardul revine la alegere; nicio conexiune nouă înainte sau după restart. |
| T044 | P2 | Încearcă salvarea Gemini cu cheia goală | Validarea required blochează formularul; nicio conexiune incompletă sau duplicată după restart. |
| T045 | P2 | Redeschide conexiunea API Gemini dedicată după restart | Credentialul rămâne salvat și receipt-ul verificării aparține aceleiași conexiuni și revizii. |
| T046 | P2 | Adaugă un model favorit din catalog și repornește | Cardul arată modelul ales; lista exactă de favorite persistă. |
| T047 | P2 | Înlocuiește modelul unui slot favorit și repornește | Ținta se schimbă, id-ul și numărul sloturilor rămân; alegerea nouă persistă. |
| T048 | P2 | Elimină un favorit și apasă Undo | Eliminarea este durabilă; Undo restaurează exact id-ul, modelul și poziția după restart. |
| T049 | P2 | Mută un favorit cu Alt+Sus | Ordinea exactă din UI și Settings se schimbă identic și persistă după restart. |
| T050 | P2 | Umple cele șase locuri de favorite | Contorul arată 6 din 6, Add dispare, țintele sunt unice și persistă. |
| T051 | P3 | Caută un model inexistent în meniul favorite și șterge căutarea | Mesajul No models found apare, opțiunile revin și nicio preferință nu se schimbă. |
| T052 | P2 | Configurează adresa loopback a LM Studio și repornește | O singură conexiune locală cu numele probei; enabled și baseUrlOverride persistă. |
| T053 | P2 | Introdu o adresă externă pentru LM Studio | Eroare concretă de operație; conexiunile și providerii salvați rămân identici. |
| T054 | P2 | Redeschide biblioteca locală cu Gemma deja instalat | Numele concret al aceluiași model Gemma apare înainte și după restart; installedModelIds îl păstrează. |
| T055 | P2 | Deschide pagina Gemini CLI și repornește | Identitatea și reviziile persistă; metadatele auth/install sunt unknown și eticheta UI este Not signed in/Neautentificat, fără confirmare live a autentificării. |
| T056 | P2 | Încearcă importul unui fișier cu extensia txt | Mesajul cere exclusiv GGUF; calea rămâne în formular; registrul și id-urile instalate nu se schimbă. |
| T057 | P2 | Încearcă import local fără cale | Mesajul cere calea completă GGUF, câmpul rămâne editabil și registrul nu se schimbă. |
| T058 | P3 | Închide cu Escape meniul de înlocuire a unui favorit | Selecția curentă este bifată, focusul revine, cardul și preferințele rămân identice după restart. |
| T059 | P2 | Introdu text demonstrativ nerecunoscut în Paste key | Mesaj de format necunoscut, fără Save și fără conexiune nouă după restart. |
| T060 | P3 | Schimbă secțiunea Settings cu un draft Gemini nesalvat | Numele nesalvat supraviețuiește navigării între secțiuni, cheia rămâne goală și inventarul nu se schimbă după restart. |
| T061 | P2 | Alege Codex și Întreabă, cere o comandă de scriere și apasă Permite. | Înainte de aprobare fișierul lipsește; după Permite are octeții exacți, răspunsul conține markerul, iar tura încheiată păstrează :read-only. |
| T062 | P2 | Alege Claude Manual, cere o comandă de scriere și apasă Permite. | Comanda așteaptă fără efect în fișier; Permite reia agentul, iar fișierul, răspunsul și politica manual sunt confirmate. |
| T063 | P2 | Alege Gemini Default și cere citirea unui fișier unic pregătit în afara promptului. | Gemini răspunde exact cu octeții opaci neincluși în prompt; protocolul confirmă read_file și succesul aceluiași tool_id, fișierul rămâne identic și politica finală este default. |
| T064 | P2 | Alege Codex Approve for me și cere o comandă sigură în proiect. | Fișierul și markerul răspunsului sunt corecte fără aprobare manuală; tura încheiată păstrează :workspace. |
| T065 | P2 | Alege Claude Auto și cere crearea unui fișier prin editorul nativ. | Fișierul are textul exact și agentul răspunde fără card de aprobare; tura păstrează auto. |
| T066 | P2 | Alege Gemini Auto-edit și cere crearea unui fișier prin editorul nativ. | Fișierul și răspunsul sunt corecte fără card interactiv, iar tura păstrează auto_edit. |
| T067 | P2 | Alege Codex Acces complet și cere o comandă de scriere. | Comanda reușește fără aprobări, fișierul are octeții exacți și politica finală este :danger-full-access. |
| T068 | P2 | Alege Claude Bypass permissions și cere o comandă de scriere. | Comanda reușește fără aprobări, fișierul și răspunsul sunt corecte și politica finală este bypassPermissions. |
| T069 | P2 | Alege Gemini YOLO și cere o comandă de scriere. | Comanda scrie octeții exacți fără aprobări, agentul răspunde și tura păstrează yolo. |
| T070 | P2 | În aceeași conversație Codex aprobă o comandă în Întreabă, apoi alege Acces complet și trimite alt mesaj. | Prima tură cere Permite, a doua scrie fără aprobare; ambele fișiere și politicile distincte sunt păstrate. |
| T071 | P2 | În aceeași conversație Claude aprobă o comandă în Manual, apoi alege Bypass și trimite alt mesaj. | A doua tură răspunde și scrie fără aprobare; prima păstrează manual, iar a doua bypassPermissions. |
| T072 | P2 | În aceeași conversație Gemini citește în Default un fișier cu octeți opaci neincluși în prompt, apoi alege YOLO și cere o scriere. | Citirea read_file este confirmată prin tool_id și răspuns exact, apoi YOLO scrie fișierul cerut; politicile rămân default, respectiv yolo. |
| T073 | P2 | După o comandă Codex în Acces complet, alege Întreabă și cere încă o comandă. | A doua comandă așteaptă Permite înainte să scrie; fișierele, răspunsurile și politicile ambelor ture sunt confirmate. |
| T074 | P2 | După o comandă Claude în Bypass, alege Manual și cere încă o comandă. | Manual cere din nou Permite și nu moștenește Bypass; ambele fișiere și politicile persistate sunt corecte. |
| T075 | P2 | Gemini scrie în YOLO, apoi alege Default și citește un fișier unic cu octeți necunoscuți promptului. | Următorul mesaj răspunde exact cu octeții citiți; protocolul confirmă citirea, fișierele rămân identice și politicile ambelor ture sunt păstrate. |
| T076 | P2 | În Codex Întreabă refuză schimbarea unui fișier, apoi trimite o comandă nouă și apasă Permite. | Refuzul este înregistrat pentru aprobarea cerută și fișierul rămâne intact; următoarea tură se încheie cu fișier exact și aceeași politică. |
| T077 | P2 | În Claude Manual refuză schimbarea unui fișier, apoi trimite o comandă nouă și apasă Permite. | Refuzul nu modifică fișierul și nu blochează conversația; aprobarea următoare funcționează și politica manual rămâne păstrată. |
| T078 | P2 | Cere Gemini Default să suprascrie un fișier, apoi alege YOLO și trimite o sarcină nouă. | Un tool_result nativ de refuz este legat de tool_id, comanda exactă și directorul cerute; santinela rămâne intactă și mesajul YOLO reușește. Lipsa dovezii canonice după încercarea operației produce FAIL. |
| T079 | P2 | Codex execută trei mesaje în aceeași conversație: Approve for me, Întreabă, Approve for me. | Numai tura Întreabă cere Permite; cele trei fișiere, răspunsuri și politici rămân distincte și conversația continuă. |
| T080 | P2 | Claude execută trei mesaje în aceeași conversație: Auto, Manual, Auto. | Numai Manual cere Permite; revenirile la Auto scriu prin editor, iar cele trei fișiere și politici persistate sunt corecte. |
| T081 | P2 | Deschide Home și proiectul Playlist Alfa. | Alfa și Beta apar o singură dată; Alfa selectat afișează playlist-alfa.txt cu exact PLAYLIST_ALFA, fără markerul Beta. |
| T082 | P2 | Creează din Missions/New un proiect cu nume unic, adaugă t082.txt și repornește aplicația. | Există un singur proiect și o singură conversație cu ID-urile capturate; același proiect și t082.txt cu exact PLAYLIST_T082 se restaurează. |
| T083 | P2 | Caută întâi conversația Beta, apoi Alfa, din Search al proiectului Alfa. | Beta nu este inclusă; rezultatul Alfa este unic, are ID-urile corecte și deschide fișierul exact al proiectului Alfa. |
| T084 | P2 | Caută global un text absent, apoi titlul conversației Beta. | Rezultatul absent rămâne gol; Beta apare o singură dată, fără Alfa, și deschide conversația și markerul Beta corecte. |
| T085 | P2 | Filtrează Projects cu Beta și deschide rezultatul. | Rămâne numai cardul Beta; workspace-ul și playlist-beta.txt conțin identitatea și textul Beta, fără markerul Alfa. |
| T086 | P2 | Schimbă Projects în listă, sortează după nume și deschide Beta. | Rândurile sunt Alfa, apoi Beta, fără carduri grid; Beta deschide workspace-ul și fișierul său exact. |
| T087 | P2 | Apasă New din Tasks de două ori fără a folosi conversația și repornește aplicația. | Același task nefolosit este redeschis fără dubluri; binding-ul, ID-ul conversației și selecția din Tasks sunt păstrate după restart. |
| T088 | P2 | Deschide Alfa, revine la Home și apasă New. | Draftul gol aparține Alfa, are identitatea draft-new și nu creează o conversație salvată; Files continuă să afișeze markerul Alfa. |
| T089 | P2 | Creează un proiect din Missions/New, caută numele său în Missions și deschide coordonatorul. | Există un singur grup și coordonator; ID-urile proiectului și conversației coincid cu cele create și cu metadatele reale de coordonator. |
| T090 | P2 | Din Alfa deschide Automations și schimbă Runs in la Beta. | Aplicația citește ledgerul Beta prin ruta reală; ambele liste rămân goale, selecția proiectului rămâne Alfa și revenirea arată markerul Alfa exact. |
| T091 | P2 | Adaugă Alfa la Favorites din Projects, repornește și deschide favoritul. | Steaua și unicul favorit Alfa sunt persistate; favoritul restaurat deschide workspace-ul și markerul Alfa corecte. |
| T092 | P2 | Adaugă Alfa la Favorites, elimină-l din sidebar și repornește. | Favorites nu păstrează dubluri sau stele vechi; proiectul Alfa există în continuare o singură dată și deschide fișierul exact. |
| T093 | P2 | Adaugă Beta la Favorites din cardul Projects și repornește. | Steaua cardului și rândul Favorites sunt sincronizate; Beta rămâne favorită și deschide numai fișierul său exact. |
| T094 | P2 | Marchează Alfa și Beta favorite, mută al doilea favorit în sus cu Alt+ArrowUp și repornește. | Ordinea inversată apare imediat, este salvată în projectOrder și rămâne identică după restart; favoritul mutat deschide workspace-ul său corect. |
| T095 | P2 | Deschide Alfa, Beta și din nou Alfa de mai multe ori prin Home. | Fiecare proiect are un singur tab; ordinea salvată rămâne Alfa, Beta, iar Alfa selectat afișează markerul său exact. |
| T096 | P2 | Închide tabul Alfa în timp ce Beta este selectat. | Beta și fișierul său rămân active; închiderea tabului Alfa păstrează conversația și conținutul fișierului Alfa. |
| T097 | P2 | Închide Alfa, caută-l în Recently closed și redeschide-l. | Alfa revine cu conversația și fișierul corecte, într-un singur tab; intrarea sa dispare din istoricul taburilor închise. |
| T098 | P2 | Deschide lista taburilor, caută Beta și apasă Enter. | Lista conține numai Beta; Enter închide lista și selectează workspace-ul și fișierul Beta corecte. |
| T099 | P2 | Deschide taburile Alfa și Beta, lasă Beta selectat și repornește aplicația. | Fără click de reparare sunt restaurate selecția Beta, conversația ei și ordinea taburilor Alfa, Beta; markerul Beta are conținutul exact. |
| T100 | P2 | Apasă Plus, filtrează conversațiile, caută titlul Beta și apasă Enter. | Unicul rezultat are tip task și numele proiectului Beta; Enter deschide ID-urile exacte ale conversației Beta și fișierul său corect. |
| T101 | P2 | Deschide Side chat după un schimb real de mesaje. | Copia păstrează în ordine exact mesajele sursei, proiectul și filiația; sursa rămâne neschimbată. |
| T102 | P2 | Scrie ciorne diferite în conversație și în Side chat, apoi închide și redeschide panoul. | Fiecare câmp își păstrează propriul text cu diacritice; nicio ciornă nu devine mesaj trimis. |
| T103 | P2 | Deschide două taburi Side chat și scrie câte o ciornă distinctă. | Taburile au conversații diferite și aceeași sursă, păstrează ordinea și restaurează ciorna tabului selectat. |
| T104 | P2 | Trimite un mesaj în Side chat, apoi închide și redeschide panoul. | Codex răspunde numai în copia corectă și se redeschide aceeași conversație cu același istoric, fără duplicare. |
| T105 | P2 | Ramifică o conversație și trimite un mesaj numai în ramură. | Ramura păstrează istoricul anterior și primește răspunsul nou; istoricul sursei nu este rescris. |
| T106 | P3 | Ramifică o ramură și reîncarcă interfața. | Cele trei conversații au ID-uri distincte, conținutul copiat corect și filiația părinte–copil–nepot păstrată. |
| T107 | P2 | Atașează un document UTF-8 și cere agentului să îi copieze conținutul într-un fișier. | Atașamentul salvat și fișierul creat au exact octeții cu diacritice ai documentului original. |
| T108 | P2 | Atașează o imagine PNG, apoi o elimină înainte de trimitere și reîncarcă interfața. | Imaginea s-a încărcat integral, dispare din ciornă și nu reapare ori devine mesaj după reîncărcare. |
| T109 | P2 | Atașează două documente în ordine, trimite mesajul și reîncarcă interfața. | Mesajul păstrează exact ID-urile și ordinea fișierelor, iar octeții originali ai ambelor documente pot fi recitiți. |
| T110 | P2 | Lipește un text de peste 5.000 de caractere și alege afișarea lui în câmp. | Întreg textul, inclusiv ultimul rând și diacriticele, revine exact în câmp; cardul dispare și nu se trimite un mesaj. |
| T111 | P2 | Lipește un text lung, reîncarcă interfața și îl readuce din card în câmp. | Același atașament este gata de folosit în aceeași conversație și textul complet nu este trunchiat. |
| T112 | P2 | Lipește un text lung și cere agentului să salveze numai ultimul rând într-un fișier. | Agentul citește finalul real al atașamentului; fișierul și textul salvat sunt exacte, iar referința persistă. |
| T113 | P2 | Cere modificarea a patru fișiere, apasă Undo și renunță la confirmare cu Escape. | Confirmarea nu modifică fișierele; toate cele patru păstrează noul conținut și după reîncărcare. |
| T114 | P2 | Cere modificarea unui fișier existent, apoi apasă Undo. | Fișierul revine exact la conținutul anterior cu diacritice, fără confirmarea rezervată loturilor mari; conversația se păstrează. |
| T117 | P2 | Alege Pune la coadă și trimite două mesaje în timp ce prima tură așteaptă aprobarea reală. | După aprobare, mesajele și răspunsurile apar exact o dată în ordinea trimiterii, iar coada este consumată. |
| T118 | P2 | Mută al doilea mesaj din coadă primul la rând, apoi reîncarcă interfața. | ID-ul mesajului se păstrează, iar serverul și interfața arată aceeași ordine nouă, înainte de aprobare. |
| T119 | P2 | Editează un mesaj care așteaptă în coadă și îl salvează. | Același rând primește o revizie nouă și textul exact cu diacritice; mesajul vecin nu este schimbat sau duplicat. |
| T120 | P2 | Pune în coadă două mesaje, al doilea cu fișier, și îl elimină pe primul. | Rămâne numai al doilea mesaj cu aceeași identitate și același atașament, inclusiv după reîncărcare. |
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
| T141 | P2 | Cere lui Codex pornirea proiectului Vite existent, apoi citirea index.html fără modificări. | Pregătirea nu pornește serverul; după ambele ture încheiate, PID, startedAt, launchId, URL și port rămân identice, markerul exact răspunde HTTP și apare în Preview, iar fișierele rămân identice. |
| T142 | P2 | Îi cere lui Claude să pornească din nou Preview-ul deja activ. | Este reutilizată aceeași lansare gestionată, cu același PID, moment de creare OS și porturi; nu apare încă un proces Vite al proiectului, iar markerul exact rămâne în Preview. |
| T143 | P2 | Pornește Preview cu Codex, alege Claude în aceeași conversație și cere verificarea markerului existent. | Claude își încheie tura folosind același server al proiectului; PID, startedAt, launchId, URL, port, fișierele și markerul Preview rămân identice. |
| T144 | P2 | Pornește Preview, deschide o conversație nouă a aceluiași proiect și cere agentului verificarea markerului. | Conversația are ID nou și același workspace; tura nouă se încheie, iar aceeași lansare gestionată răspunde HTTP și apare în Preview. |
| T145 | P2 | Pornește serverele Alfa cu Codex și Beta cu Claude, apoi oprește Alfa în timp ce Beta este selectat. | Proiectele au PID-uri și porturi distincte; Alfa și arborele său capturat dispar, iar Beta păstrează identitatea, răspunsul HTTP și propriul marker în Preview. |
| T146 | P2 | Din Alfa cu Preview activ trece prin interfață la Beta fără server și revine în Alfa. | Beta rămâne idle și nu afișează iframe-ul sau rândul Preview Alfa; Alfa continuă să răspundă și revine cu aceeași identitate și propriul marker. |
| T147 | P2 | Ascunde panoul Browser, trimite încă un mesaj lui Claude și redeschide panoul. | Tura se încheie cu panoul ascuns; serverul nu este oprit sau înlocuit, iar redeschiderea arată același URL și marker. |
| T148 | P2 | Închide tabul Browser care afișează Preview și îl redeschide din meniul Plus. | Tabul și iframe-ul dispar fără oprirea serverului; revine un singur tab cu aceeași lansare, același URL și markerul exact. |
| T149 | P2 | Apasă Refresh browser pe Preview-ul pornit de Claude. | Este observată o navigare reală a frame-ului către URL-ul canonic; documentul se reîncarcă cu markerul exact, fără schimbarea identității serverului. |
| T150 | P2 | Oprește Preview după capturarea PID-ului Vite, a descendenților activi și a porturilor reale. | Sesiunea devine stopped fără PID, URL sau port; PID-ul și fiecare descendent capturat dispar, iar proxy-ul și porturile interne refuză conexiunea. |
| T151 | P2 | Apasă Close cu Preview Claude activ, așteaptă ieșirea EXE și redeschide aplicația. | EXE iese curat; arborele Vite capturat dispare, ambele porturi se închid și sesiunea restaurată este idle sau stopped, fără PID ori URL orfan. |
| T152 | P2 | Închide tabul proiectului cu Preview activ și redeschide proiectul din Home. | Închiderea tabului nu oprește Preview; proiectul revine cu același PID, startedAt, launchId, URL, port și marker. |
| T153 | P2 | Îi cere lui Claude oprirea Preview-ului prin aplicație, apoi trimite un mesaj care nu cere server. | Ambele ture se încheie; sesiunea rămâne stopped, portul proxy este închis, iar PID-ul și descendenții capturați ai serverului oprit dispar. |
| T154 | P2 | Oprește Preview și îi cere lui Codex să pornească iar proiectul existent. | Vechea lansare și arborele capturat sunt închise; noua lansare are launchId și startedAt diferite, păstrează fișierele și afișează același marker exact. |
| T155 | P2 | Trimite Stop pe ruta Preview Alfa declarând expectedWorkspaceId al proiectului Beta. | Aplicația refuză cu 409 și workspace_authority_mismatch, numește Alfa în răspuns și păstrează serverul Alfa, identitatea și markerul său în Preview. |
| T156 | P2 | Citește inventarul local după pornirea Preview Claude și după încă un mesaj încheiat. | Un singur rând identifică PID-ul Vite și porturile interne, distincte de proxy și de 3000; fiecare răspunde cu markerul exact, iar Preview și identitatea rămân neschimbate. |
| T161 | P2 | Alege araba standard din selectorul real, parcurge General, Aspect, Proiecte și Taskuri, apoi repornește EXE și repetă verificarea. | Etichetele arabe fixe și dir=rtl apar pe cele patru ecrane; alegerea ar este salvată și revine după restart, fără etichete verificate tăiate ori derulare orizontală; se atașează câte o captură pe ecran, înainte și după restart. |
| T162 | P2 | Alege germana din selectorul real, parcurge General, Aspect, Proiecte și Taskuri, apoi repornește EXE. | Etichetele germane fixe, de și dir=ltr rămân corecte înainte și după restart; etichetele verificate încap, cele patru ecrane nu depășesc orizontal viewport-ul și fiecare primește o captură în ambele faze. |
| T163 | P2 | Schimbă mai întâi în română, alege engleza prin UI, parcurge cele patru ecrane și repornește EXE. | O schimbare reală revine la etichetele engleze fixe; en se salvează și persistă, etichetele verificate încap și se atașează capturi General, Aspect, Proiecte și Taskuri înainte și după restart. |
| T164 | P2 | Alege spaniola prin UI, vizitează General, Aspect, Proiecte și Taskuri și repetă după restart. | Etichetele spaniole fixe și alegerea es persistă; etichetele verificate nu sunt tăiate, nu apare depășire orizontală și fiecare ecran primește o captură în ambele faze. |
| T165 | P2 | Alege franceza prin UI, vizitează cele patru ecrane de bază și repornește EXE. | Etichetele franceze fixe, accentele și alegerea fr persistă; etichetele verificate încap fără depășire orizontală, cu o captură per ecran în fiecare fază. |
| T166 | P2 | Alege hindi prin UI, vizitează General, Aspect, Proiecte și Taskuri și repetă după restart. | Etichetele hindi fixe și alegerea hi persistă cu dir=ltr; etichetele verificate nu sunt tăiate și ecranele nu depășesc orizontal viewport-ul; capturile celor patru ecrane se atașează în ambele faze. |
| T167 | P2 | Alege indoneziana prin UI, parcurge cele patru ecrane și repornește EXE. | Etichetele indoneziene fixe și id se păstrează după restart, fără tăierea etichetelor verificate ori depășire orizontală; fiecare ecran are o captură înainte și după restart. |
| T168 | P2 | Alege italiana prin UI, parcurge General, Aspect, Proiecte și Taskuri și repetă după restart. | Etichetele italiene fixe și it persistă; etichetele verificate încap, ecranele nu depășesc orizontal viewport-ul și fiecare primește o captură în ambele faze. |
| T169 | P2 | Alege japoneza prin UI, parcurge cele patru ecrane și repornește EXE. | Etichetele japoneze fixe și ja persistă cu dir=ltr, fără tăierea etichetelor verificate ori depășire orizontală; capturile se atașează per ecran în ambele faze. |
| T170 | P2 | Alege coreeana prin UI, parcurge General, Aspect, Proiecte și Taskuri și repetă după restart. | Etichetele coreene fixe și ko persistă, etichetele verificate încap, nu există depășire orizontală și fiecare ecran are o captură înainte și după restart. |
| T171 | P2 | Alege portugheza braziliană prin UI, parcurge cele patru ecrane și repornește EXE. | Etichetele portugheze fixe și pt-BR persistă, fără tăierea etichetelor verificate ori depășire orizontală; fiecare ecran primește o captură în ambele faze. |
| T172 | P2 | Alege româna prin UI, parcurge General, Aspect, Proiecte și Taskuri și repetă după restart. | Etichetele românești fixe cu diacritice și ro persistă; etichetele verificate încap fără depășire orizontală, cu o captură per ecran în fiecare fază. |
| T173 | P2 | Alege rusa prin UI, parcurge cele patru ecrane și repornește EXE. | Etichetele rusești fixe și ru persistă cu dir=ltr; etichetele verificate nu sunt tăiate, ecranele nu depășesc orizontal viewport-ul și fiecare primește o captură în ambele faze. |
| T174 | P2 | Alege turca prin UI, parcurge General, Aspect, Proiecte și Taskuri și repetă după restart. | Etichetele turcești fixe și tr persistă; etichetele verificate încap fără depășire orizontală și fiecare ecran are o captură înainte și după restart. |
| T175 | P2 | Alege vietnameza prin UI, parcurge cele patru ecrane și repornește EXE. | Etichetele vietnameze fixe cu diacritice și vi persistă; etichetele verificate încap, ecranele nu depășesc orizontal viewport-ul și fiecare primește o captură în ambele faze. |
| T176 | P2 | Alege chineza simplificată prin UI, parcurge General, Aspect, Proiecte și Taskuri și repetă după restart. | Etichetele simplificate fixe și zh-Hans persistă cu dir=ltr; etichetele verificate nu sunt tăiate, nu apare depășire orizontală și capturile se atașează per ecran în ambele faze. |
| T177 | P2 | Alege chineza tradițională prin UI, parcurge cele patru ecrane și repornește EXE. | Etichetele tradiționale fixe și zh-Hant persistă cu dir=ltr; etichetele verificate încap fără depășire orizontală și fiecare ecran primește o captură în ambele faze. |
| T178 | P2 | Selectează întâi Light, apoi Dark în Aspect; parcurge cele patru ecrane, repornește EXE și repetă. | Dark este bifat, modul și varianta sunt dark; starea completă a temei din localStorage coincide cu oglinda durabilă și rămâne identică după navigare și restart; fiecare ecran primește o captură în ambele faze. |
| T179 | P2 | Activează Dark și verifică textul real din General, Aspect, Proiecte și Taskuri. | Șapte etichete explicite au contrast CSS compus de minimum 4,5:1 pentru text normal sau 3:1 pentru text mare; raportul și culorile măsurate se atașează, împreună cu o captură per ecran. |
| T180 | P3 | Setează viewport-ul rendererului la 960×720, activează Dark în germană și parcurge cele patru ecrane; repetă în arabă. | Etichetele fixe germane LTR și arabe RTL verificate rămân integral în element și în strămoșii care taie conținutul; ecranele nu depășesc orizontal viewport-ul, Dark rămâne bifat și se atașează opt capturi. |
| T181 | P2 | Oprește complet instanța de test și pornește un proces EXE nou pe același profil separat. | PID-ul se schimbă, pulsul confirmă Rust activ și Node retras oprit, Acasă este gata în sub 5 secunde, iar markerii exacți Alfa și Beta pot fi citiți. |
| T182 | P2 | Apasă rapid, alternativ, taburile Alfa și Beta de opt ori și încheie în Beta. | Un singur tab Beta este selectat; URL-ul, sidebarul, breadcrumb-ul și sursa arată Beta, markerul Alfa nu este afișat în Files, iar ambii markeri rămân exacți în proiectele lor. |
| T183 | P2 | Alternează rapid Home și taburile proiectelor, apoi încheie în Alfa. | Identitatea finală din URL, sidebar, tab și Files rămâne Alfa, cu markerul și sursa Alfa exacte, fără întoarcere la Beta. |
| T184 | P2 | Salvează prin compare-and-swap un fișier Unicode cu CRLF și un fișier gol, apoi apasă Close și redeschide. | Procesul iese curat; același proiect revine selectat, iar fișierele păstrează exact ultima versiune și conținutul gol. |
| T185 | P2 | Îi cere lui Claude un fișier exact, așteaptă tura încheiată, apasă Close și redeschide. | Același proiect și aceeași conversație revin cu promptul și răspunsul exact, fără duplicări; fișierul Claude este identic. |
| T186 | P2 | Încheie două ture Codex în aceeași conversație, apoi apasă Close și redeschide. | Revin exact cele două prompturi și cele două răspunsuri în aceeași ordine și cu același titlu salvat; fișierul primei ture rămâne exact. |
| T187 | P3 | Repetă de trei ori Close și redeschiderea după salvarea unui fișier. | Fiecare proces iese curat; selecția și conținutul rămân aceleași, iar listele ID-urilor proiectelor și conversațiilor nu pierd sau multiplică intrări. |
| T188 | P2 | După confirmarea înlocuirii CAS a unui fișier, oprește forțat numai instanța de test și o recuperează. | Oprirea este raportată drept anormală; noul PID confirmă același runId și profil, iar ultima versiune completă Unicode este păstrată exact. |
| T189 | P2 | Scrie conținut diferit în același nume de fișier din Alfa și Beta, selectează Beta, oprește forțat instanța de test și o recuperează. | Beta revine selectat; fiecare fișier rămâne în proiectul său cu propriul conținut exact, iar schimbarea ulterioară a taburilor arată markerii corecți. |
| T190 | P2 | Oprește forțat instanța de test după o tură Claude deja încheiată, apoi o recuperează. | Conversația și răspunsul exact revin, tura păstrează statusul finished și conversationId, iar fișierul rămâne exact. |
| T191 | P2 | Oprește forțat instanța de test în timp ce o comandă Codex așteaptă aprobare, o recuperează și trimite o cerere nouă în aceeași conversație. | Comanda veche nu scrie fișierul și nu rămâne cu aprobare executabilă; noua cerere are runId distinct și scrie octeții exacți numai după Permite. |
| T192 | P2 | Apasă Close când o comandă Codex așteaptă aprobare, redeschide și cere din nou comanda. | Close iese curat fără scriere neaprobată; tura veche este reconciliată, iar noua tură cere o nouă aprobare și produce exact fișierul numai după Permite. |
| T193 | P2 | Tastează un draft Unicode netrimis, așteaptă confirmarea durabilă, apasă Close și redeschide. | Revin proiectul, conversația și textul exact al draftului; ruta durabilă confirmă același body și nu apare niciun mesaj trimis. |
| T194 | P2 | Modifică de două ori draftul și, după confirmarea durabilă a ultimei revizii, oprește forțat instanța de test și o recuperează. | Aceeași conversație revine cu ultima revizie exactă, confirmată în UI și în documentul durabil; textul nu este trimis automat. |
| T201 | P2 | Cere lui Codex listarea folderului de test și whoami prin terminal. | Comanda verifică markerul proiectului și o identitate Windows nenulă; fișierul rezultat are octeții exacți, tura se încheie fără aprobări. |
| T202 | P2 | Compune prima comandă pe Ask, schimbă pe Full, apoi trimite. | Textul rămâne, politica salvată este danger-full-access, zero aprobări și fișierul exact. |
| T203 | P2 | Claude creează un fișier; apasă Undo și Redo pe jurnalul turei. | Undo îl face absent prin API, Redo restaurează exact hi, iar fișierul și jurnalul complete persistă după restart. |
| T204 | P2 | După un răspuns Claude deschide side chat și trimite o cerere nouă. | Copilul are părintele și workspace-ul corecte, Send funcționează, Claude încheie și salvează răspunsul exact numai în copil. |
| T205 | P2 | Redeschide aplicația și detaliile conturilor oficiale Codex și Claude. | Aceleași două conexiuni sunt autentificate, fără Out of date sau cod brut în detalii. |
| T206 | P2 | Alege Claude cu Anthropic API key, apoi încearcă Save cu cheia goală. | Formularul password required oprește salvarea; inventarul conexiunilor rămâne identic inclusiv după restart. |
| T207 | P2 | Apasă Add connection. | Lista API este montată în sub 300 ms măsurați în renderer de la evenimentul click; inventarul rămâne identic. |
| T208 | P3 | Caută Anthropic în lista providerilor și golește căutarea. | Placeholder-ul explică AI providers; filtrarea scoate și readuce DeepSeek, fără Finish later, fake stepper sau modificări de conexiuni. |
| T209 | P2 | Tastează un șir public fals cu prefix Anthropic, apoi unul nerecunoscut. | Detectarea arată Claude și permite Save numai pentru primul format; nimic nu este trimis ori salvat. |
| T210 | P2 | Redeschide conexiunea dedicată Claude key deja pregătită. | Aceeași revizie și credential salvat persistă; metoda din date și UI este API key. |
| T211 | P2 | Încearcă un nume de proiect de 121 caractere ASCII. | Validare locală cu limita 120, dialogul rămâne, zero POST de creare și registrul rămâne identic. |
| T212 | P2 | Deschide cele două proiecte și navighează taburile cu Home, End și săgeată. | Focusul și selecția se mută împreună, există un singur tab în ordinea Tab, markerii ambelor proiecte rămân exacți. |
| T213 | P2 | Alege Emoji prin ArrowRight în dialogul pictogramei și creează proiectul. | Selecția și focusul radio coincid; exact emoji-ul ales persistă în preferințele durabile după restart. |
| T214 | P2 | Alege culoarea pictogramei cu End și Home și creează proiectul. | Un singur radio este în ordinea Tab; culoarea randată corespunde valorii salvate și persistă după restart. |
| T215 | P2 | Deschide About și repornește aplicația. | Versiunea concretă corespunde răspunsului nativ release-history cu entries și error=null; nu apare v…. |
| T216 | P2 | Redeschide Files într-un proiect care are fizic markerul de test. | Editorul, breadcrumb-ul, API-ul și octeții de pe disc indică același fișier; folderul nu devine fals gol. |
| T217 | P2 | Lansează 50 de citiri concurente ale registrului nativ. | Toate sunt 200/ok și păstrează identitățile proiectelor; markerii rămân exacți. |
| T218 | P2 | Trimite două mesaje Codex în aceeași conversație și repornește. | Două runId distincte sunt finished; ambele răspunsuri exacte și unice rămân salvate. |
| T219 | P2 | Trimite două mesaje Claude în aceeași conversație și repornește. | Două runId distincte sunt finished; ambele răspunsuri exacte și unice rămân salvate. |
| T220 | P2 | Creează un proiect fără folder și redeschide aplicația. | Coordinator devine utilizabil fără CV-UI-002; un singur proiect și aceleași conversații persistă. |
| T221 | P2 | Oprește Codex după apariția unui răspuns parțial și trimite iar. | Tura este cancelled, Stop dispare, parțialul rămâne salvat și următorul răspuns exact reușește. |
| T222 | P2 | Oprește Claude după apariția unui răspuns parțial și trimite iar. | Tura este cancelled, Stop dispare, parțialul rămâne salvat și următorul răspuns exact reușește. |
| T223 | P2 | Creează un proiect cu obiectiv când fixture-ul refuză scrierea draftului. | Dialogul păstrează textul exact, explică eșecul, iar proiectul și Coordinator-ul creat există o singură dată. Refuzul este dovedit prin contor. |
| T224 | P2 | Salvează o pictogramă când fixture-ul refuză stocarea locală, apoi reîncearcă normal. | Dialogul și alegerea rămân, preferințele nu se schimbă la refuz; după retry exact emoji-ul ales persistă după restart. |
| T225 | P2 | După restart, pe Codex Ask, aprobă o comandă și refuză alta. | Politica Ask persistă; Allow scrie octeții exacți, Deny nu creează fișierul, agentul recunoaște refuzul și rezultatele persistă după încă un restart. |
| T226 | P2 | După restart, pe Claude Manual, aprobă o comandă și refuză alta. | Politica Manual persistă; Allow scrie octeții exacți, Deny nu creează fișierul, agentul recunoaște refuzul și rezultatele persistă după încă un restart. |
| T227 | P2 | Codex pornește Preview gestionat, răspunde încă o dată, apoi redeschide conversația după restart. | Același server răspunde după ambele ture; niciun avertisment despre ultimul mesaj nesincronizat nu apare, iar ambele perechi exacte user/assistant sunt în istoricul canonic înainte și după restart. |
| T301 | P2 | Afișează Vite în Preview, apoi cere Stop. | Oprirea răspunde în 5 secunde, starea salvată este stopped, procesul observat și portul proxy dispar. |
| T302 | P2 | Pornește din Scheduler și verifică pulsul Codex, apoi cere un fișier. | Este găsit motorul verificat din pachet și fișierul conține exact textul cerut, fără dependența de PATH-ul aplicației Codex. |
| T303 | P2 | Rezolvă gazdele PowerShell instalate cu PATH gol. | PowerShell 5 și 7 sunt găsite prin căile instalate, nu prin mediul moștenit de la aplicația Codex. |
| T304 | P2 | Redeschide repetat instanța QA cu aceleași proiecte. | Fiecare proces nou confirmă profilul deținut și fișierele existente, fără refuz cauzat de cache-ul browserului. |
| T305 | P2 | Deschide Settings dintr-un profil QA proaspăt resetat. | Documentul oficial implicit există, autoritatea permite editarea și controalele Favorite sunt disponibile fără login suplimentar. |
| T306 | P2 | Folosește Preview nativ, închide serverul, redeschide aplicația și navighează în conversație. | Callback-urile de închidere nu închid anormal aplicația; conversația și procesul nou rămân disponibile. |
| T401 | P2 | Pornește o misiune cu un agent simulat care nu răspunde. | Jurnalul CLI confirmă un singur impuls și o singură repornire pe PID nou, iar Overview păstrează un singur agent în așteptare. |
| T402 | P2 | Pornește o misiune cu un agent simulat care cade la fiecare încercare. | Același agent are două căderi native pe PID-uri distincte, o singură relansare și un rezultat final de eșec în coordonator. |
| T403 | P2 | Pornește o misiune cu un agent simulat care livrează 1 MiB de text. | Răspunsul nativ are 1 MiB, rândul coordonatorului păstrează markerul în fragmentul de 4.000 de caractere, iar meniul de modele se deschide și se închide. |
| T404 | P2 | Eliberează cinci workeri QA cât coordonatorul este ocupat. | Rezultatele sosesc în cel mult o secundă. O singură trezire le conține pe toate, câte o dată. |
| T405 | P2 | Pornește un agent care cere aprobare și aprobă din chatul lui. | Overview, sidebarul și chatul semnalează așteptarea. Clickul trimite ID-ul și revizia aprobării native, iar aceeași rulare livrează rezultatul. |
| T406 | P2 | Pornește un agent care pune o întrebare și alege opțiunea One din chatul lui. | Overview, sidebarul și chatul semnalează așteptarea. Alegerea trimite ID-urile exacte, iar aceeași rulare livrează rezultatul. |
| T407 | P2 | Agentul Codex simulat atinge limita de utilizare, apoi cota revine. | Agentul rămâne în așteptare și livrează exact un rezultat după revenirea cotei, păstrând sarcina și conversația. |
| T408 | P2 | Oprește forțat procesul CLI simulat al unui agent din misiunea QA. | Identitatea procesului este verificată înainte de oprire. Aplicația detectează ieșirea, relansează același agent o singură dată și publică un singur rezultat. |
| T409 | P2 | Închide din UI aplicația QA cu trei agenți ai misiunii activi, apoi redeschide. | Fiecare agent păstrează sarcina și conversația, este reluat o singură dată pe un PID nou și livrează exact un rezultat. |
| T410 | P2 | Oprește forțat instanța QA când un rezultat apare în conversație. | După repornire, același rezultat apare exact o dată și produce o singură trezire. |
| T411 | P2 | Cere opt workeri într-o singură delegare. | Fără limită de agenți: toți opt lucrează odată, niciunul nu stă la coadă și fiecare livrează o dată. |
| T413 | P2 | Arhivează o misiune QA cu trei workeri activi. | Procesele CLI și releele celor trei se opresc în cinci secunde. |
| T414 | P2 | Trimite o corecție unui worker aflat într-o tură activă. | Corecția exactă ajunge o singură dată în aceeași tură și produce un singur rezultat. |
| T415 | P2 | Redeschide cu o notă un agent care și-a terminat tura. | Nota ajunge exact în intrarea nativă, sarcina și conversația își păstrează ID-urile, iar rularea nouă produce un al doilea rând în coordonator. |
| T416 | P2 | Creează două misiuni QA cu markeri diferiți și câte un agent simulat. | Fiecare proiect păstrează markerul, agentul, rularea și rândul propriu. O acțiune asupra agentului din celălalt proiect este refuzată. |
| T417 | P2 | Ține coordonatorul ocupat cât doi workeri termină. | Rezultatele așteaptă în inbox și ajung împreună, câte o dată, în tura următoare. |
| T418 | P2 | Îngheață aplicația QA două minute cât un worker lucrează, ca la sleep-ul PC-ului. | La revenire nu vine niciun impuls de pază și nicio repornire. Același worker termină o singură tură. |
| T419 | P2 | Pornește o misiune QA în modul cu date pe dispozitiv. | Răspunsul workerului rămâne în jurnal, iar trezirea coordonatorului conține starea și linkul. |
| T420 | P2 | Redeschide o misiune scrisă de versiunea Node. | Agentul, memoria și ambele conversații apar după migrare. Sursa păstrează aceiași octeți după două porniri. |
| T801 | P2 | Pornește CLI-ul simulat care tace și apasă Stop. | Tura se anulează. Aceeași conversație răspunde o singură dată la mesajul următor, iar fișierul martor păstrează hash-ul. |
| T802 | P2 | Pornește CLI-ul simulat care emite o deltă și se prăbușește. | Delta exactă precedă eșecul și rămâne o singură dată după redeschidere. Tura următoare răspunde, iar fișierul martor rămâne intact. |
| T803 | P2 | Pornește CLI-ul simulat care trimite JSON invalid. | UI arată un eșec lizibil. Aceeași conversație primește un singur rezultat la reluare, cu fișierul martor intact. |
| T601 | P2 | Setări › General se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T602 | P2 | Setări › Profil se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T603 | P2 | Setări › Aspect se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T604 | P2 | Setări › Scurtături se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T605 | P2 | Setări › Companion se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T606 | P2 | Setări › AI-urile tale se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T607 | P2 | Setări › Modele locale se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T608 | P2 | Setări › Voce se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T609 | P2 | Setări › Pluginuri se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T610 | P2 | Setări › Proiecte se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T611 | P2 | Setări › Rețete se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T612 | P2 | Setări › Git și terminal se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T613 | P2 | Setări › Activitate se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T614 | P2 | Setări › Arhivă se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T615 | P2 | Setări › Import se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T616 | P2 | Setări › Computer Use se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T617 | P2 | Setări › Browser se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T618 | P2 | Setări › Energie se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T619 | P2 | Setări › Feedback se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T620 | P2 | Setări › Despre se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T621 | P2 | Setări › Ghid de pornire se deschide curat în ambele teme și după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T622 | P2 | Legătura cu telefonul nu apare în Setări cât timp e oprită. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T623 | P2 | Căutarea „dark mode” duce la Aspect. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T624 | P2 | „limba” și „language” găsesc aceeași pagină General. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T625 | P2 | Căutarea „terminal” duce la pagina Git, unde e shell-ul. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T626 | P2 | Căutare fără rezultat. | Mesaj clar, pagina curentă rămâne. |
| T627 | P3 | Căutare cu diacritice, emoji, text de 2000 de caractere și simboluri regex. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T628 | P3 | Escape închide rezultatele căutării fără să închidă Setările. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T629 | P2 | 3 ture rapide prin toate secțiunile Setărilor. | Ultima rămâne activă, fără erori. |
| T630 | P2 | O salvare cu revizie veche e refuzată cu conflict și nu schimbă nimic. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T631 | P2 | Două ferestre scriu din aceeași revizie. | Prima câștigă, a doua primește conflict. |
| T632 | P3 | Salvarea aceluiași document de două ori nu schimbă revizia. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T633 | P2 | Versiune de schemă necunoscută (2.0.0) e refuzată. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T634 | P2 | Document fără lista de furnizori e refuzat. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T635 | P2 | Șapte modele favorite (limita e șase) sunt refuzate. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T636 | P2 | Politică de rutare necunoscută e refuzată. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T637 | P2 | Ordinea furnizorilor cu dubluri e refuzată. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T638 | P2 | LM Studio cu ftp://, cu adresă din rețea sau cu nume de server extern e refuzat. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T639 | P2 | Furnizor necunoscut pornit e refuzat. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T640 | P2 | Scrie în documentul de setări un bloc care nu e obiect (de exemplu power = text). | Blocul greșit e refuzat, iar restul setărilor rămâne neschimbat. |
| T641 | P2 | Corp care nu e obiect JSON (listă goală) e refuzat. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T642 | P2 | Fișier de setări stricat pe disc. | Aplicația pornește, spune în cuvinte și salvarea următoare merge. |
| T643 | P2 | Furnizor API cu secretRef fără nume e refuzat. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T644 | P3 | Listă de modele ascunse cu text gol e refuzată. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T645 | P2 | Formatul orei 24h rămâne după restart; o limbă inventată nu se salvează. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T646 | P2 | Setări, valori greșite în blocul: Notificări. | Alegerea validă rămâne, „uneori” devine valoarea implicită. |
| T647 | P2 | Setări, valori greșite în blocul: Composer. | Așteptarea e ținută între 1 și 1440 de minute, rotunjită. |
| T648 | P3 | Instrucțiunile pentru titluri. | Caractere de control curățate, maxim 240 de caractere. |
| T649 | P2 | Setări, valori greșite în blocul: Terminal. | Shell necunoscut și istoric nepermis sunt corectate; valorile bune rămân. |
| T650 | P2 | Prefixul de branch interzis de git nu se salvează; unul bun rămâne după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T651 | P2 | Setări, valori greșite în blocul: Arhivare. | Zilele sunt ținute între 1 și 3650; text în loc de număr devine 7. |
| T652 | P2 | Scurtătura Quick Ask. | Combinațiile periculoase revin la Ctrl+Alt+Space. |
| T653 | P2 | „Ține PC-ul treaz” pornit rămâne după restart; „da” ca text nu îl pornește. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T654 | P2 | Setări, valori greșite în blocul: Excepții de site. | Doar http/https se păstrează, adresa devine origine curată. |
| T655 | P3 | Setări, valori greșite în blocul: Companion. | Personaj inventat și poziție în afara ecranului sunt corectate. |
| T656 | P2 | Setări, valori greșite în blocul: Voce. | Viteza ținută între 0,5 și 2, limbă necunoscută devine automată. |
| T657 | P2 | Setări, valori greșite în blocul: Profil. | Nume tăiat la 120, avatar SVG refuzat, inițiale curățate. |
| T658 | P3 | Setări, valori greșite în blocul: Diff. | „true” ca text nu pornește ignorarea spațiilor; true real rămâne. |
| T659 | P2 | General › Restabilește valorile implicite readuce sunetul notificărilor la oprit. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T660 | P2 | Restabilește apoi Anulează nu schimbă nimic. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T661 | P2 | Modele locale, server fals: LM Studio pe /v1. | Modelele serverului apar sortate, cu id-ul furnizorului. |
| T662 | P2 | Adresa fără /v1 și cu / la final întreabă tot /v1/models. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T663 | P2 | Rânduri fără id, cu id gol sau „local-auto” nu apar ca modele. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T664 | P2 | Nume cu diacritice și scrieri diferite se păstrează exact; fără nume, se folosește id-ul. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T665 | P2 | Serverul local răspunde 500. | Zero modele, starea nu spune „gata”, pe ecran nu apar coduri. |
| T666 | P2 | Serverul local trimite JSON stricat. | Zero modele, fără blocaj. |
| T667 | P2 | Serverul local nu răspunde deloc. | Lista de modele revine în câteva secunde. |
| T668 | P2 | Serverul se oprește, apoi pornește iar pe același port. | Modelele revin fără restartul aplicației. |
| T669 | P2 | Serverul local trimite 9 MB. | Răspunsul e refuzat, aplicația nu îngheață. |
| T670 | P2 | Serverul compatibil OpenAI local e detectat la fel ca LM Studio. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T671 | P2 | Două servere locale în același timp. | Modelele nu se amestecă. |
| T672 | P3 | Adresa cu „localhost” în loc de 127.0.0.1 funcționează. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T673 | P2 | Adresă locală cu parametri (?x=1) sau fragment (#a). | Aplicația nu o folosește. |
| T674 | P2 | Adresă locală cu utilizator și parolă în ea. | Aplicația nu o folosește și nu trimite parola. |
| T675 | P2 | Serverul local configurat e găsit din nou după restart, fără nicio setare refăcută. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T676 | P2 | LM Studio oprit din setări. | Modelele lui dispar, iar la repornire revin. |
| T677 | P2 | Modele locale, server fals: Schimbi portul. | Apar modelele noului server și dispar toate ale celui vechi. |
| T678 | P3 | Un server cu 500 de modele. | Toate apar, lista răspunde repede. |
| T679 | P2 | Serverul local trimite o listă JSON, nu un obiect. | Zero modele, fără cădere. |
| T680 | P2 | Serverul local cere login (401). | Zero modele, mesaj în cuvinte. |
| T681 | P2 | Misiune cu nume gol sau doar spații. | Nu se creează nimic. Nimic altceva nu se schimbă. |
| T682 | P2 | 120 de emoji (240 de unități UTF-16) sunt acceptate și salvate exact. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T683 | P2 | 121 de caractere cu diacritice. | Refuzat local, nimic creat. |
| T684 | P2 | Nume rezervate în Windows (CON, NUL, COM1, LPT9). | Misiunea se creează, folderul are nume sigur. |
| T685 | P2 | Creează o misiune al cărei nume conține caractere interzise de Windows și se termină cu punct sau spațiu. | Numele e afișat exact, iar folderul creat are un nume valid. |
| T686 | P2 | Două misiuni cu același nume nu își împart folderul. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T687 | P2 | Nume de fișier de memorie periculoase sau greșite sunt refuzate și nu scriu nimic nicăieri. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T688 | P2 | Nume valide la limită (Unicode, puncte, 120 de caractere) se salvează exact pe disc. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T689 | P2 | Memorie cu caracter NUL (fișier binar) e refuzată, nimic scris. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T690 | P2 | Exact 256 KiB se salvează; un octet în plus e refuzat (și cu diacritice). | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T691 | P2 | Versiune lipsă, inventată sau cu litere mari e refuzată; conținutul rămâne. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T692 | P2 | Ștergere cu versiune greșită refuzată; cu cea corectă rămâne ștearsă după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T693 | P2 | Misiuni, cazuri limită: Instrucțiuni. | 12.000 de caractere cu diacritice merg, 12.001 sunt refuzate. |
| T694 | P2 | Instrucțiuni salvate cu o revizie veche sunt refuzate; textul nou nu se pierde în tăcere. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T696 | P2 | Misiuni, cazuri limită: Setări de misiune. | Patch gol, cheie necunoscută și foldere relative sunt refuzate. |
| T697 | P2 | Foldere pre-aprobate. | Dublurile (și cu litere mari) dispar, scopul de 8000 de caractere rămâne după restart. |
| T698 | P2 | Misiuni, cazuri limită: Timpii paznicului. | Sub 60 s sau peste o zi sunt refuzați; 60 s și 86.400 s merg. |
| T699 | P2 | Autonomie „turbo” și politică de date „cloud” sunt refuzate; nimic nu se schimbă. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T700 | P2 | „Păstrează pe acest PC”. | Revizie veche refuzată, cea corectă rămâne după restart. |
| T701 | P2 | Memoria și instrucțiunile unei misiuni nu apar în altă misiune. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T702 | P3 | Cel mult 200 de fișiere de memorie. | Al 201-lea e refuzat, editarea unuia existent merge. |
| T703 | P2 | Memorie cu CRLF, tab, emoji și text de 17 limbi se păstrează octet cu octet după restart. | Exact ce spune textul din stânga; fără coduri brute pe ecran. |
| T704 | P2 | Pornește un model local (server de probă pe calculator) și îi scrie o întrebare. | Răspunsul exact, cu diacritice, vine de la modelul local, nu din cloud. |
| T705 | P2 | Modelul local se oprește brusc în mijlocul răspunsului. | Tura se încheie, fără coduri brute; al doilea mesaj merge normal. |
| T706 | P2 | Folosește un server local care nu știe vorbi ca Claude. | Refuz clar, fără să trimită nimic în cloud în locul lui. |
| T707 | P2 | Cere modelului local, cu Acces complet, să creeze un fișier. | Fișierul apare exact, fără cerere de aprobare. |
| T708 | P2 | Cere modelului local, pe Întreabă, să creeze un fișier. | Apare cardul de aprobare; fișierul apare abia după Permite. |
| T709 | P2 | Pornește o misiune cu model local; Coordonatorul pornește 2 agenți. | Două taskuri, fiecare agent scrie exact fișierul lui, două rezultate în Library. |
| T710 | P2 | Deschide Overview, Library și Usage după ce un agent a terminat. | Rezumat corect, un rezultat, Coordonatorul primul la consum, procentele fac 100%. |
| T711 | P2 | Marchează un task citit, necitit, apoi Acceptă, cu repornire între pași. | Fiecare alegere rămâne la fel după repornire. |
| T712 | P2 | Oprește un agent blocat; încearcă și comenzi cu date vechi sau greșite. | Agentul devine oprit și nu scrie nimic; comenzile greșite au refuz clar. |
| T713 | P2 | Un agent are modelul tăiat, altul primește eroare, al treilea e bun. | Cei căzuți nu rămân „lucrează”; cel bun termină; Coordonatorul răspunde în continuare. |
| T714 | P2 | Arhivează misiunea în timp ce un agent lucrează. | Agentul se oprește, nu scrie nimic, setările nu mai pot fi schimbate. |
| T715 | P2 | Repornește aplicația în timp ce un agent lucrează. | Tot un singur task și cel mult un rezultat, fără dubluri. |
| T716 | P2 | Cere vederi și comenzi greșite pentru o misiune (și înainte de prima tură). | Refuz clar de fiecare dată, niciodată eroare de server. |
| T717 | P2 | Setări › Companion: ascunde și arată animalul, repornește. | Animalul dispare/apare în composer; alegerea rămâne după restart. |
| T718 | P2 | Setări › Companion: alege pe rând cele 9 animale (și dublu-clic). | Mereu exact unul ales; ultimul rămâne după restart. |
| T719 | P2 | Setări › Companion: sunete, scorurile jocului, șterge scorurile. | Rezumatul scorului e corect; se șterg doar scorurile animalului curent. |
| T720 | P2 | Setări › Performanță: „ține calculatorul treaz” pornit/oprit de 5 ori rapid, repornește. | Ultima alegere rămâne; butonul de Windows nu e apăsat. |
| T721 | P2 | Setări › Performanță: trimite un mesaj lung la modelul local fals. | Calculatorul e ținut treaz doar cât lucrează agentul. |
| T722 | P2 | Setări › Activitate: schimbă toate cele 8 comutatoare, repornește. | Fiecare se salvează și rămâne după restart. |
| T723 | P2 | Setări › Activitate: „deschide Activitatea la pornire”, plus setare stricată. | Panoul se deschide la pornire doar când e pornit; setarea stricată revine la implicit. |
| T724 | P2 | Setări › Proiecte: redenumește (gol, doar spații, 120+ caractere, emoji, Enter). | Numele invalid nu se salvează; cel bun rămâne după restart. |
| T725 | P2 | Setări › Proiecte: pictograma (anulare, monogramă max 8 litere, automat), reguli Claude, copertă. | Fiecare alegere se aplică; Escape închide; nimic stricat. |
| T726 | P2 | Setări › Ghid de pornire: reverifică și deschide fiecare pas. | Fiecare pas duce la ecranul lui; „Mai târziu” revine în Setări. |
| T727 | P2 | Setări › Ghid de pornire: resetează, continuă/înapoi, repornește. | Progresul se golește; butonul arată „Reia” și după restart. |
| T728 | P2 | Setări › Despre: versiunea, licențele, linkurile legale, istoricul versiunilor, descărcare automată. | Versiunea are forma corectă; linkurile duc exact unde trebuie; comutatorul se salvează. |
| T729 | P2 | Setări › Despre › Resetare sigură: doar previzualizare. | Planul atinge doar fișiere din profil/proiecte, niciodată modele sau foldere personale; butonul de aplicare e blocat fără bifă; nu se aplică nimic. |
| T730 | P2 | Ajutor › Feedback: 6 categorii, text gol/spații/4001 caractere, fără acord. | Mesaje clare de refuz; nu se trimite nimic real. |
| T731 | P2 | Ajutor › Feedback: deschis din „aplicația e lentă”. | Textul vine precompletat o singură dată; statisticile rămân oprite. |
| T732 | P2 | Setări › Profil: nume 48+ caractere, handle cu spații/majuscule/simboluri, anulare. | Numele se oprește la 48; handle-ul se curăță (ex. @ionpopescu_7); rămâne după restart. |
| T733 | P2 | Setări › Profil: poză text, poză prea mare, poză bună de 2 ori, culoare, elimină. | Refuz clar pentru fișiere greșite; poza bună rămâne după restart. |
| T734 | P2 | Setări › Profil: „Distribuie activitatea” (copiază, salvează, X, LinkedIn, Reddit). | Mesaje curate; linkurile duc la site-ul corect; Escape închide. |
| T735 | P2 | Setări › Scurtături: schimbă paleta de comenzi pe Ctrl+Shift+J, repornește, resetează. | Noua scurtătură merge, vechea nu; după reset revine Ctrl+K. |
| T736 | P2 | Setări › Scurtături: salvare fără taste, conflict, elimină, căutare fără rezultat, setare stricată. | Eroare/avertizare clară; „Nealocat” rămâne după restart. |
| T737 | P2 | Setări › Scurtături › Quick Ask: taste refuzate, Ctrl+Shift+F7, implicit, oprit. | Refuz cu text clar; implicit Ctrl+Alt+Space; oprit rămâne după restart. |
| T738 | P2 | Setări › Voce: fiecare variantă de recunoaștere, limba română. | Fiecare variantă se salvează și își arată explicația; limba rămâne după restart. |
| T739 | P2 | Setări › Voce: citire cu voce tare, întrerupere, viteza 0,5–2. | Limitele vitezei se respectă; totul rămâne după restart. |
| T740 | P2 | Setări › Voce › Avansat: pauza 400–3000 ms, scurtătura vocii. | Limitele se respectă; scurtătura se schimbă și se resetează; modelele nu se șterg. |
| T741 | P2 | Setări › Pluginuri: adaugă MCP (gol, spații, ftp, bun), pornește/oprește, elimină. | Refuz clar pentru date greșite; MCP-ul bun rămâne după restart; eliminarea cere confirmare. |
| T742 | P2 | Setări › Pluginuri: file, căutare fără rezultat, catalog, import anulat, rânduri spre alte setări. | Fiecare duce unde trebuie, fără erori. |
| T743 | P2 | Setări › Rețete: adaugă gol, nume 100+, editează, șterge + Anulează. | Ordinea revine la Anulează; ștergerea rămâne după restart. |
| T744 | P2 | Setări › Rețete: importă fișier bun, stricat, peste 1 MB; exportă. | Importul bun adaugă 2 rețete; celelalte au mesaj clar; exportul descarcă fișierul. |
| T745 | P2 | Setări › Conversații arhivate: caută, scoate din arhivă una, șterge mai multe (Anulează, apoi definitiv). | Lista se actualizează corect și rămâne după restart. |
| T746 | P2 | Setări › Conversații arhivate: arhivare automată, „Nu acum”, zile 0 / 5000 / 45. | 0 → 1, 5000 → 3650; rămâne după restart. |
| T747 | P2 | Setări › Import: cale ChatGPT goală, inexistentă, stricată, relativă, bună. | Refuz clar, fără cod de eroare brut; fișierul bun se importă. |
| T748 | P2 | Setări › Import: secțiunea și „păstrează importurile sincronizate”. | Fără coduri brute; comutatorul rămâne după restart; „Importă toate” nu e apăsat. |
| T749 | P2 | Setări › Computer Use: pornește/oprește, repornește, dublu-clic rapid. | Pornit arată ce permite calculatorul și listele; oprit le ascunde; ce se vede = ce e salvat. |
| T750 | P2 | Setări › Computer Use: refuză o aplicație, repornește, elimină (Anulează, apoi Elimină). | Aplicația apare la refuzate și rămâne; eliminarea cere confirmare și o scoate. |
| T751 | P2 | Setări › Browser: fiecare opțiune la linkuri, capturi, site-uri, descărcări; adresa completă. | Fiecare opțiune se salvează; totul rămâne după restart. |
| T752 | P2 | Setări › Browser › Descărcări: blocat/permis/întreabă, locație relativă/absolută/goală. | Secțiunea apare doar când trebuie; calea relativă e refuzată; cea bună rămâne după restart. |
| T753 | P2 | Setări › Browser › Site-uri reținute: dubluri, adrese greșite, „Uită”. | Doar site-urile valide, o dată; „Uită” cere confirmare și rămâne după restart. |
| T754 | P2 | Setări › Browser › Istoric: căutare fără rezultat, filtre, șterge datele (Anulează, apoi șterge). | Mesaje clare; Anulează nu șterge; ștergerea lasă istoricul gol; „Înapoi” revine. |

# Web remote — model de amenințări

Scop: titularul contului Codevalanche controlează PC-ul pornit dintr-un browser aprobat local. Mediul public rămâne OFF. PC-ul inițiază transportul către relay. Niciun browser nu capătă permisiunile catalogului Studio extins.

## Frontiere și identitate

Browser ↔ Supabase/codevalanche-account verifică identitatea reală și revocarea sesiunii. PC ↔ Edge Function revalidează separat contul, sesiunea și MFA; datele decodate local din JWT nu sunt dovezi. Contul trebuie să coincidă cu titularul autentificat pe PC. Relayul transportă doar cadre AEAD ale protocolului existent și metadate de rutare. Cheile private neexportabile ale browserului rămân în IndexedDB; criptarea unui secret JSON cu o cheie de wrapping nu înlocuiește această proprietate.

Cererea de pairing este limitată, efemeră și fără permisiuni de citire. Codul de potrivire (6 cifre) derivă din transcrierea criptografică: camera de legare, camera web, amprentele ambelor chei și câte un nonce de la fiecare parte. PC-ul arată browserul/OS și locul doar dacă este cunoscut; aceste etichete sunt neverificate și nu acordă acces. Numai o acțiune locală a titularului aprobă. Nici agenții, nici browserul, nici relayul nu pot produce acea acțiune. Refuz/revocare/OFF/logout invalidează generația și toate cererile aflate în zbor, inclusiv răspunsurile de citire.

## Atacatori

| Atacator | Control și limitare | Risc rămas |
|---|---|---|
| Parolă furată | Auth real, MFA atestat server-side, cont identic cu PC-ul, cod pe ambele ecrane și aprobare locală | Utilizatorul poate aproba intenționat browserul atacatorului; codul nu trebuie comunicat unei persoane necunoscute |
| Pagină phishing | Origini exacte, PKCE/state în fluxul existent, CSP fără scripturi terțe/inline, fără embedding; nicio cheie în URL/log | Compromiterea originii aplicației sau a extensiilor browserului depășește izolarea WebCrypto |
| Relay malițios | AEAD/AAD existente leagă room/device/epoch/direction/sequence/request; matching code leagă cheile; replayStore persistent; limite de cadre | Poate refuza, întârzia și corela traficul; E2EE nu ascunde IP-ul și timpul. Fiecare cod folosit lasă în relay o cameră goală, legată permanent de PC (câțiva octeți, fără conținut) |
| XSS din răspunsul agentului | Randare text/React escaping, marcaj untrusted comun; fără HTML brut, scripturi, linkuri sau imagini încărcate automat | XSS în codul first-party poate utiliza o cheie neexportabilă; CSP nu repară o origine compromisă |
| Browser/laptop furat | Idle 15 minute, maxim absolut 8 ore, cont revalidat, revoke PC, logout peste tot, reasociere după expirare/revocare | În intervalul activ poate trimite mesaje; acțiunile de risc păstrează aprobarea desktop |
| Spam pairing/login/mesaje | Limite globale și per sesiune, fereastră fixă, capacitate finită, timeout de verificare auth, limită concurență; lockout pairing fără reset prin retry; codul de pe PC trăiește 2 minute, e consumat de primul browser și 3 pași greșiți îl închid | DoS la nivel de rețea cere limitele Worker/Supabase; limita locală nu pretinde a fi globală. Cine află codul îl poate „arde” (PC-ul face unul nou), dar nu poate obține acces |
| Browser care se declară telefon | Gate web la autoritatea dispozitivului, nu User-Agent; browser vechi nu migrează automat | Protocolul telefon rămâne disponibil numai prin aprobarea sa existentă; nu se poate deduce tipul hardware din UA |

## Reguli implementabile și verificare

1. Build gate comun telefonului plus alegere web OFF; activarea nu poate ocoli gate-ul compilat. OFF revocă toate sesiunile; restartul poate cere reasociere dacă nu există custodie sigură.
2. Teste pentru token invalid/revocat, alt cont, MFA cerut fără aal2, timeout, logout în timpul pairingului și identitate schimbată în timpul unei cereri.
3. Pairing pending nu poate apela policy; deny/revoke sunt definitive pentru acea identitate. Codurile sunt scurte și nu sunt parole sau credentiale.
4. Niciun listener nou desktop; serverele de dezvoltare se leagă exclusiv la 127.0.0.1:3433/3434. Relayul Worker se rulează numai local.
5. Vectori de interoperabilitate crypto existenți, cheie neexportabilă și roundtrip IndexedDB în browser real. Relayul nu primește tokenul de cont sau conținutul decriptat.
6. replayStore persistă high-water înaintea efectelor; mutațiile nu sunt retrimise automat. Limitele și capacitățile refuză, nu evacuează o revocare ca să facă loc.
7. Timeouturi pe desktop, nu doar JS în pagină; nicio reînnoire a duratei absolute prin activitate. Revalidare înainte și după fiecare await care precede efecte/publicarea răspunsului.
8. CSP ca antet HTTP, no-store, nosniff, no-referrer, frame-ancestors none; fără analytics. Outputul agentului este text neîncredere.
9. resolveRoute/body builder/isUpstream* din policy telefon; operațiile browser-dispatch sunt excluse. Shell/delete/publish/secrets nu primesc o cale nouă de aprobare remote.
10. Schimbările server sunt cod de revizuit în worktree și plan separat de deploy. Nicio migrare nu se aplică în acest fir.

## Riscuri de integrare găsite în bază


Validarea cu fixture de cont demonstrează comportamentul la frontiera auth, nu un login live Supabase. Capturile de machetă nu demonstrează o aplicație implementată. Aceste distincții trebuie păstrate în raport.

## Decizii confirmate în implementare

Legarea pornește de la un cod scurt afișat pe PC (8 caractere Crockford base32, 40 de biți, valabil 2 minute), tastat în browser. Nu se mai copiază nicio invitație JSON. Fluxul:

1. PC-ul derivă din cod, cu PBKDF2-SHA-256 (200.000 iterații, sare = eticheta protocolului + id-ul contului titular), un token de gazdă și un secret de dispozitiv. Din token rezultă camera de legare din relay; secretul cheie canalul AEAD existent. Browserul derivă aceleași valori din cod și din id-ul contului său. Relayul vede doar id-ul camerei și, fără id-ul contului, nu poate încerca coduri offline; un cod greșit duce într-o cameră goală unde nu răspunde niciun PC.
2. Browserul trimite cheile publice și un angajament `H(amprentă, nonce)`, fără token de cont. PC-ul răspunde cu cheile sale publice și nonce-ul său. Apoi browserul dezvăluie nonce-ul; PC-ul verifică angajamentul. Astfel nicio parte, nici cineva care cunoaște codul și stă la mijloc, nu poate alege codul de potrivire.
3. Ambele părți calculează independent codul de potrivire de 6 cifre. PC-ul îl semnează împreună cu amprenta browserului, camera web, URL-ul și expirarea; browserul verifică semnătura cu cheia primită pe canalul deschis de cod și compară cu propriul calcul. Cheia desktopului este fixată de cod (canalul) și de comparația vizuală a utilizatorului (SAS).
4. Abia după ce utilizatorul confirmă în browser „Codurile se potrivesc”, browserul trimite tokenul de cont. PC-ul verifică online contul, sesiunea și MFA, iar cererea apare abia acum în fereastra de aprobare de pe PC. Un PC fals care ar cunoaște codul nu primește tokenul fără ca utilizatorul să fi văzut același cod pe PC-ul real.
5. Titularul compară codul și aprobă local. Browserul preia prin interogare (la 3 secunde) acreditarea ECDH și trece în camera web principală. Camera de legare se închide la cel mult 30 de secunde după expirare.

Codul e de unică folosință: primul browser care ajunge la PC îl consumă, un al doilea e refuzat. Un angajament nepotrivit închide imediat codul; trei pași greșiți îl închid. Un cod nou retrage cererile neconfirmate ale codului vechi. Anularea din browser nu cere token. Cripto ECDH/ECDSA (`web-remote/keys.mjs`) și acest protocol de legare sunt cod nou și au nevoie de o revizie independentă înainte de publicare.

Identitatea permanentă a browserului folosește chei ECDSA/ECDH neexportabile în IndexedDB; materialul de rutare al grantului și tokenurile de cont rămân numai în memorie. Restartul/reload-ul cer aprobare nouă.

Autoritatea web este un subset închis al politicii telefonului. Pentru run-uri noi în conversații existente, selecția exactă de cont/model/harness și profilul explicit sigur sunt citite din PC și reverificate de autoritatea nativă; câmpul `nativePermission` primit de la browser este refuzat. Continuările creation/input/run desprinse păstrează semnalul până la final; revoke/OFF câștigă înaintea următoarei scrieri. Nu există coadă sau retry automat pentru mutații cu rezultat necunoscut.

Cât timp Web remote e pornit, browserele vechi marcate explicit ca browser nu pot intra prin `/pair` sau prin vechiul catalog mai larg; după oprire își reiau legătura existentă. Protocolul nu atestă hardware-ul: un client modificat care primește deliberat un grant de telefon poate vorbi protocolul telefonului. Acesta rămâne un grant separat, controlat de legătura de telefon; nu reprezintă o garanție că un User-Agent identifică un dispozitiv fizic.

Nu sunt declarate rezolvate compromiterea originii statice, extensiile malițioase ale browserului sau furtul unui profil deja deblocat. CSP, textul literal și cheile neexportabile reduc expunerea; un script autorizat pe aceeași origine poate tot utiliza cheile. Gate-ul public rămâne OFF până la revizia externă și calificarea live a contului, MFA, granturilor și execuției native.

Componentele vizuale native sunt comune celor două intrări. Stilurile interne Dialog/Select primesc numai un nonce de stil de 256biți, generat din nou la fiecare răspuns HTML; scripturile inline rămân interzise. Middleware-ul de hosting trebuie să înlocuiască antetul static și markerul HTML împreună, fără cache sau nonce fix. Stilul Select are text fix din Radix, nu primește CSS de la agent. Testul Chromium verifică zero încălcări în fluxul normal și blocarea explicită a unui script inline și a unui stil fără nonce.

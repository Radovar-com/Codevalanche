# codevalanche-agent-durable-writer

Bibliotecă de stocare pentru evenimente deja admise de kernel. Intrarea publică este `src/lib.rs`: `Journal::open`, `open_with_key`, `append`; `WriterClient` execută scrierile pe un fir propriu și întoarce `Admission` și `Ticket`. Nu este legată de rute în acest lot.

Jurnalul păstrează formatul JSONL semnat v2: manifest, cheia locală sau externă, lanțul HMAC, head, ancora externă și intenția tranzacției. Un receipt este emis după sincronizarea fișierelor și publicarea ancorei. La redeschidere verifică lanțul și recuperează tranzacția. Lease-urile păstrează protocolul de preluare explicită a unui proprietar expirat; lock-urile abandonate folosesc aceeași revendicare pe token ca implementarea TypeScript.

Coada admite cel mult 256 evenimente și 1 MiB cumulat. Evenimentul de intrare este limitat la 1 MiB; copia mascată are o limită separată de 8 MiB, verificată înaintea scrierii, deoarece tag-urile pot mări textul. Numai câmpurile de output prevăzute de politica existentă sunt mascate. Domeniul admiterii kernelului, grant-urile și politica de proiect aparțin apelantului.

Dependențe locale: `codevalanche-fs-journal` pentru publicarea atomică durabilă, `codevalanche-contained-fs` pentru verificarea hard-link-urilor și `codevalanche-process-birth` pentru generația procesului Windows. Nu descoperă profile sau proiecte și nu citește variabile de mediu pentru alegerea rădăcinii jurnalului.

`worker_leases::WorkerLeases` oferă separat claim, refresh și release pentru `worker-leases/*.worker.json`. API-ul este legat de procesul curent și fingerprint-ul său canonic; păstrează TTL-ul de 2.000 ms, comparația tokenului și clasificarea missing/live/dead/unknown. Funcția `command` păstrează codurile și rezultatele comenzilor de lease ale workerului existent. Apelantul programează heartbeat-ul de 500 ms; nici constructorul, nici Drop nu creează un timer implicit. Testul extern `fn3a-durable-leases.rs` compară validarea și mutațiile cu TypeScript pe aceleași fișiere.

Harnessul extern Rust este declarat explicit în Cargo și locuiește în `tests/agents/fn3a-durable-writer.rs`. Harnessul Node `tests/agents/fn3a-durable-writer.test.mts` invocă exemplul `journal-probe` și codul TypeScript neschimbat pentru citire, semnături, continuare, mascarea secretelor și recuperare. Exemplul este o probă de test, nu un worker conectat la produs.

```powershell
cargo +1.100.1 test --locked --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-agent-durable-writer
cargo +1.100.1 build --locked --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-agent-durable-writer --example journal-probe
node --test tests/agents/fn3a-durable-writer.test.mts
```

Apelantul setează directorul Cargo de test și folosește Node 24.24.0. Testele creează și șterg propriile directoare temporare.

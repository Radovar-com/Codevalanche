import type { CodevalancheLocaleBundle } from "../codevalancheLocaleBundleContract.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_IT } from "./itSettings.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_IT } from "./itStudio.ts"
/**
 * Italian. Complete static resources authored against the English 2.0.0 inventory.
 *
 * Every other bundle is authored against these strings, and every key the
 * inventory declares must exist here — a missing English string is not a
 * translation gap, it is a missing product decision.
 */
export const CODEVALANCHE_LOCALE_BUNDLE_IT: CodevalancheLocaleBundle = {
  locale: "it",
  version: "2.0.3",
  provenance:
    "Scritto con l'interfaccia Codevalanche; Risorse della superficie delle impostazioni completate per il pacchetto sorgente in inglese.",
  messages: {
    "browserRemote.pcSettingUnavailable": "Apri le impostazioni sul PC. Questa impostazione è disponibile solo sul PC. [CV-BROWSER-001]",
    "browserRemote.configError": "Ricarica questa pagina. Non è stato possibile caricare le impostazioni di connessione del browser. [CV-BROWSER-002]",
    "browserRemote.configReading": "Lettura della configurazione del browser…",
    "browserRemote.configRequired": "Chiedi a chi gestisce questa pagina di completare la configurazione. L’accesso dal browser non è configurato. [CV-BROWSER-003]",
    "browserRemote.openingStudio": "Apertura di Codevalanche…",
    "browserRemote.openingSettings": "Apertura delle impostazioni…",
    "browserRemote.pairThisBrowser": "Associa questo browser",
    "browserRemote.pairingData": "Dati di associazione dal PC",
    "browserRemote.pairingApprove": "Approva questo browser tramite il processo di associazione esistente sul PC.",
    "browserRemote.pairingFailed": "Ottieni nuovi dati di associazione dal PC e riprova. L’associazione non è riuscita. [CV-BROWSER-004]",
    "browserRemote.pairBrowser": "Associa browser",
    "browserRemote.deviceLabel": "Browser Chrome",
    "browserRemote.connection": "Connessione",
    "browserRemote.connected": "Connesso",
    "browserRemote.reconnecting": "Riconnessione",
    "browserRemote.connecting": "Connessione in corso",
    "browserRemote.revoked": "Accesso revocato",
    "browserRemote.unavailable": "Connessione non disponibile",
    "browserRemote.disconnected": "Disconnesso",
    "browserRemote.pcIdentityUnavailable": "Identità del PC non disponibile",
    "browserRemote.revokedHelp": "Associa di nuovo il browser sul PC. L’accesso di questo browser è stato rimosso. [CV-BROWSER-005]",
    "browserRemote.pairingIncomplete": "Scegli Associa questo browser per ricominciare. L’associazione non è stata completata. [CV-BROWSER-006]",
    "browserRemote.noSavedPairing": "Associa il browser al PC. Questo browser non ha un’associazione salvata. [CV-BROWSER-007]",
    "browserRemote.connectFailed": "Verifica che Codevalanche sia aperto sul PC e che entrambi i dispositivi siano online, poi riprova. Impossibile connettersi al PC. [CV-BROWSER-008]",
    "browserRemote.revokeFailed": "Verifica la connessione al PC e riprova. Impossibile rimuovere l’accesso di questo browser. [CV-BROWSER-009]",
    "browserRemote.disconnect": "Disconnetti",
    "browserRemote.connect": "Connetti",
    "browserRemote.revokeThisBrowser": "Revoca l’accesso del browser",
    "browserRemote.revokeHelp": "Questo browser richiederà una nuova associazione approvata sul PC.",
    "browserRemote.revokeAccess": "Revoca accesso",
    "browserRemote.browserConnection": "Connessione del browser",
    "browserRemote.connectedToPc": "Connesso al PC.",
    "browserRemote.readingStudio": "Lettura di Codevalanche dal PC…",
    "browserRemote.accessRevoked": "Associa di nuovo il browser sul PC. L’accesso di questo browser è stato rimosso. [CV-BROWSER-010]",
    "browserRemote.pcUnavailable": "Apri Codevalanche sul PC, verifica che entrambi i dispositivi siano online e connettiti di nuovo. La connessione al PC non è disponibile. [CV-BROWSER-011]",
    "browserRemote.closeConnection": "Chiudi connessione",
    "browserRemote.retryPcRead": "Riprova la lettura dal PC",
    "browserRemote.forgetPc": "Dimentica questo PC",
    "browserRemote.forgetPcFailed": "Verifica quale PC è connesso e riprova. Impossibile dimenticare questo PC. [CV-BROWSER-012]",
    "browserRemote.forgetPcConfirm": "Dimenticare questo PC?",
    "browserRemote.forgetPcHelp": "Rimuovi l’associazione e le bozze locali di questo browser. Il PC resta collegato al suo account.",
    "browserRemote.thisBrowser": "Questo browser",
    "browserRemote.pcName": "PC: {pcName}",
    "browserRemote.composerUnavailable": "Verifica la connessione al PC, poi riapri le impostazioni. Le preferenze dei messaggi del PC non sono disponibili. [CV-BROWSER-013]",
    "browserRemote.viewerPreferencesSaveFailed": "Verifica i permessi per i dati di questo sito e lo spazio libero nelle impostazioni del browser, poi riprova. Non è stato possibile salvare le preferenze del browser. [CV-BROWSER-015]",
    "browserRemote.viewerPreferencesReadFailed": "Verifica i permessi per i dati di questo sito nelle impostazioni del browser, poi ricarica la pagina. Non è stato possibile leggere le preferenze del browser. [CV-BROWSER-014]",
    "browserRemote.modelUnavailable": "Preferenze dei modelli del PC non disponibili",

    "common.close": "Chiudi",
    "common.clearSearch": "Cancella ricerca",
    ...CODEVALANCHE_SETTINGS_MESSAGES_IT,
    ...CODEVALANCHE_STUDIO_MESSAGES_IT,
    "common.reset": "Reimposta",
    "common.tryAgain": "Riprova",

    "settings.languageAndTime.title": "Lingua e orario",
    "settings.languageAndTime.unavailable":
      "Codevalanche non è riuscito ad aprire l'archivio delle impostazioni sicure, quindi queste scelte non possono ancora essere salvate.",

    "settings.language.label": "Lingua dell'interfaccia",
    "settings.language.option.system": "Lingua del sistema",

    "settings.language.resolved.systemExact": "Lingua del sistema: {language}.",
    "settings.language.resolved.systemRegional":
      "Lingua del sistema: {language} — usando {resolved}.",
    "settings.language.resolved.systemUnsupported":
      "Lingua del sistema: {language} — usando {resolved}.",
    "settings.language.resolved.explicit": "{language} è completamente tradotto.",
    "settings.language.resolved.explicitFallback":
      "{language} non è ancora tradotto, quindi Codevalanche mostra {fallback}.",

    "settings.timeFormat.label": "Formato dell'ora",
    "settings.timeFormat.option.system": "Predefinito di sistema",
    "settings.timeFormat.option.12h": "12 ore",
    "settings.timeFormat.option.24h": "24 ore",
    "settings.timeFormat.preview": "Per esempio: {example}",

    "time.relative.now": "Proprio ora",
    "time.relative.minutesAgo": {
      one: "{count} minuto fa",
      other: "{count} minuti fa",
    },
    "time.relative.hoursAgo": {
      one: "{count} ora fa",
      other: "{count} ore fa",
    },
    "time.relative.daysAgo": {
      one: "{count} giorno fa",
      other: "{count} giorni fa",
    },

    "settings.archive.autoArchive.label": "Archiviazione automatica",
    "settings.archive.autoArchive.description":
      "Archivia una conversazione una volta che non è stato scritto nulla al suo interno per il numero di giorni scelto. Attività significa un messaggio, un'esecuzione o un risultato salvato — aprire una conversazione per leggerla non riavvia il conteggio.",
    "settings.archive.after.label": "Archivia dopo",
    "settings.archive.after.option.days": {
      one: "{count} giorno",
      other: "{count} giorni",
    },
    "settings.archive.after.option.custom": "Personalizzato",
    "settings.archive.custom.label": "Giorni di inattività",
    "settings.archive.custom.error.empty": "Inserisci un numero di giorni.",
    "settings.archive.custom.error.notWholeDays": "Inserisci un numero intero di giorni, senza decimali.",
    "settings.archive.custom.error.outOfRange": "Scegli tra {min} e {max} giorni.",
    "settings.archive.autoArchive.saveFailed": "Codevalanche non è riuscito a salvare l'impostazione di auto-archiviazione.",

    "archive.confirm.title": "Vuoi iniziare l'archiviazione ora?",
    "archive.confirm.count": {
      one: "La conversazione {count} è idonea in questo momento.",
      other: "Le conversazioni {count} sono idonee in questo momento.",
    },
    "archive.confirm.threshold": {
      one: "Ognuno non ha avuto attività salvata per almeno {count} giorno.",
      other: "Ognuno non ha avuto attività salvata per almeno {count} giorni.",
    },
    "archive.confirm.projects": {
      one: "Sono nel progetto {count}.",
      other: "Sono distribuiti su {count} progetti.",
    },
    "archive.confirm.nothingEligible": {
      one: "Nulla è stato inattivo per {count} giorno, quindi nulla sarà archiviato ora.",
      other: "Nulla è stato inattivo per {count} giorni, quindi nulla sarà archiviato ora.",
    },
    "archive.confirm.reversible":
      "Puoi ripristinare qualsiasi di essi da Chat archiviate. Nulla è eliminato e nessun file è spostato.",
    "archive.confirm.confirm": "Archiviali",
    "archive.confirm.cancel": "Non ora",
    "archive.sweep.summary": {
      one: "Conversazione inattiva {count} archiviata.",
      other: "Conversazioni inattive {count} archiviate.",
    },
    "archive.sweep.failures": {
      one: "La conversazione {count} è cambiata mentre questo avveniva ed è stata lasciata invariata.",
      other: "Le conversazioni {count} sono cambiate mentre questo avveniva ed è state lasciate invariate.",
    },
    "archive.sweep.undo": "Annulla",

    "archive.reason.autoInactive": {
      one: "Archiviato automaticamente dopo {count} giorno inattivo",
      other: "Archiviato automaticamente dopo {count} giorni inattivi",
    },
    "archive.reason.autoInactiveUnknownDays":
      "Archiviato automaticamente per inattività. La soglia al momento non è stata registrata.",
    "archive.reason.manual": "Archiviato da te",
    "archive.reason.unrecorded": "Archiviato prima che Codevalanche registrasse i motivi, quindi questo è sconosciuto.",

    "archive.list.search.label": "Cerca conversazioni archiviate",
    "archive.list.search.placeholder": "Titolo, progetto, testo o file",
    "archive.list.filter.label": "Progetto",
    "archive.list.filter.all": "Tutti i progetti",
    "archive.list.sort.label": "Ordina",
    "archive.list.sort.newest": "Più recenti",
    "archive.list.sort.oldest": "Più vecchi",
    "archive.list.sort.title": "Titolo",
    "archive.list.group.projectless": "Attività senza progetto",
    "archive.list.group.count": {
      one: "Conversazione {count}",
      other: "Conversazioni {count}",
    },
    "archive.list.group.collapse": "Comprimi o espandi {group}",
    "archive.list.row.projectUnavailable": "Progetto non disponibile",
    "archive.list.row.createdAt": "Creata il {time}",
    "archive.list.row.archivedAt": "Archiviato {time}",
    "archive.list.row.lastChangedAt": "Ultima modifica {time}",
    "archive.list.empty": "Non ci sono elementi archiviati.",
    "archive.list.emptySearch": "Nessuna conversazione archiviata corrisponde alla tua ricerca.",
    "archive.list.selected": {
      one: "{count} selezionato",
      other: "{count} selezionato",
    },
    "archive.list.unarchiveSelected": "Ripristina selezionati",
    "archive.list.unarchive": "Estrai dal archivio",
    "archive.list.unarchiving": "Ripristino in corso…",
    "archive.list.refused": {
      one: "{count} non può essere ripristinato perché il suo progetto è mancante.",
      other: "{count} non possono essere ripristinati perché i loro progetti sono mancanti.",
    },
    "archive.list.loadFailed": "Codevalanche non è riuscito a leggere l'archivio.",
    "archive.list.partialLoad": {
      one: "Il progetto {count} non può essere letto. Tutto il resto è elencato qui sotto.",
      other: "I progetti {count} non possono essere letti. Tutto il resto è elencato qui sotto.",
    },
    "archive.list.loading": "Lettura dell'archivio in corso…",

    "settings.updates.automaticDownload.label": "Aggiorna automaticamente",
    "settings.updates.automaticDownload.descriptionOneClick":
      "Scarica in background gli aggiornamenti verificati di Codevalanche. L’aggiornamento pronto si installa solo quando riavvii Codevalanche dall’avviso di aggiornamento.",
    "settings.updates.delivery.unavailable": "La consegna automatica degli aggiornamenti non è disponibile in questa versione.",
    "settings.updates.delivery.checking": "Controllo della consegna automatica degli aggiornamenti in corso…",
    "settings.updates.delivery.failed": "Codevalanche non ha potuto controllare la consegna automatica degli aggiornamenti.",

    "language.name.ar": "Arabo (Standard Moderno)",
    "language.name.de": "Tedesco",
    "language.name.en": "Inglese",
    "language.name.es": "Spagnolo",
    "language.name.fr": "Francese",
    "language.name.hi": "Hindi",
    "language.name.id": "Indonesiano",
    "language.name.it": "Italiano",
    "language.name.ja": "Giapponese",
    "language.name.ko": "Coreano",
    "language.name.pt-BR": "Portoghese (Brasile)",
    "language.name.ro": "Rumeno",
    "language.name.ru": "Russo",
    "language.name.tr": "Turco",
    "language.name.vi": "Vietnamita",
    "language.name.zh-Hans": "Cinese (semplificato)",
    "language.name.zh-Hant": "Cinese (tradizionale)",
  },
}

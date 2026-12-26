import type { CodevalancheLocaleBundle } from "../codevalancheLocaleBundleContract.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_RO } from "./roSettings.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "./roStudio.ts"
/**
 * Romanian. A complete, human-authored bundle.
 *
 * It exists to prove the pipeline end to end against a language English does
 * not resemble: three plural categories rather than two, diacritics outside
 * ASCII, and names that sort into a different order than the English ones.
 *
 * NOTE ON PLURALS. `one` deliberately drops `{count}` ("acum un minut", not
 * "acum 1 minut") because that is how the sentence is written in Romanian. The
 * bundle check compares the UNION of placeholders across a message's forms for
 * exactly this reason: requiring every form to carry every placeholder would
 * force a translator to write a sentence no speaker would.
 */
export const CODEVALANCHE_LOCALE_BUNDLE_RO: CodevalancheLocaleBundle = {
  locale: "ro",
  version: "2.0.3",
  provenance:
    "Authored and reviewed against the complete English Settings source bundle, including Romanian diacritics and interface terminology.",
  messages: {
    "browserRemote.pcSettingUnavailable": "Deschide Setările pe PC. Această opțiune este disponibilă doar pe PC. [CV-BROWSER-001]",
    "browserRemote.configError": "Reîncarcă această pagină. Setările conexiunii browserului nu au putut fi încărcate. [CV-BROWSER-002]",
    "browserRemote.configReading": "Se citește configurația browserului…",
    "browserRemote.configRequired": "Cere persoanei care administrează această pagină să încheie configurarea. Accesul din browser nu este configurat. [CV-BROWSER-003]",
    "browserRemote.openingStudio": "Se deschide Codevalanche…",
    "browserRemote.openingSettings": "Se deschid Setările…",
    "browserRemote.pairThisBrowser": "Asociază acest browser",
    "browserRemote.pairingData": "Date de asociere de pe PC",
    "browserRemote.pairingApprove": "Aprobă acest browser prin fluxul de asociere existent pe PC.",
    "browserRemote.pairingFailed": "Ia date noi de asociere de pe PC și încearcă din nou. Asocierea a eșuat. [CV-BROWSER-004]",
    "browserRemote.pairBrowser": "Asociază browserul",
    "browserRemote.deviceLabel": "Browser Chrome",
    "browserRemote.connection": "Conexiune",
    "browserRemote.connected": "Conectat",
    "browserRemote.reconnecting": "Se reconectează",
    "browserRemote.connecting": "Se conectează",
    "browserRemote.revoked": "Acces revocat",
    "browserRemote.unavailable": "Conexiune indisponibilă",
    "browserRemote.disconnected": "Deconectat",
    "browserRemote.pcIdentityUnavailable": "Identitatea PC-ului este indisponibilă",
    "browserRemote.revokedHelp": "Asociază din nou browserul pe PC. Accesul acestui browser a fost eliminat. [CV-BROWSER-005]",
    "browserRemote.pairingIncomplete": "Alege Asociază acest browser pentru a începe din nou. Asocierea nu a fost finalizată. [CV-BROWSER-006]",
    "browserRemote.noSavedPairing": "Asociază browserul cu PC-ul. Acest browser nu are o asociere salvată. [CV-BROWSER-007]",
    "browserRemote.connectFailed": "Verifică dacă Codevalanche este deschis pe PC și ambele dispozitive sunt online, apoi încearcă din nou. Conectarea la PC a eșuat. [CV-BROWSER-008]",
    "browserRemote.revokeFailed": "Verifică conexiunea cu PC-ul și încearcă din nou. Accesul acestui browser nu a putut fi eliminat. [CV-BROWSER-009]",
    "browserRemote.disconnect": "Deconectează",
    "browserRemote.connect": "Conectează",
    "browserRemote.revokeThisBrowser": "Revocă accesul browserului",
    "browserRemote.revokeHelp": "Acest browser va necesita o nouă asociere aprobată pe PC.",
    "browserRemote.revokeAccess": "Revocă accesul",
    "browserRemote.browserConnection": "Conexiunea browserului",
    "browserRemote.connectedToPc": "Conectat la PC.",
    "browserRemote.readingStudio": "Se citește Codevalanche de pe PC…",
    "browserRemote.accessRevoked": "Asociază din nou browserul pe PC. Accesul acestui browser a fost eliminat. [CV-BROWSER-010]",
    "browserRemote.pcUnavailable": "Deschide Codevalanche pe PC, verifică dacă ambele dispozitive sunt online și conectează-te din nou. Conexiunea cu PC-ul este indisponibilă. [CV-BROWSER-011]",
    "browserRemote.closeConnection": "Închide conexiunea",
    "browserRemote.retryPcRead": "Reîncearcă citirea de pe PC",
    "browserRemote.forgetPc": "Uită acest PC",
    "browserRemote.forgetPcFailed": "Verifică ce PC este conectat și încearcă din nou. Acest PC nu a putut fi uitat. [CV-BROWSER-012]",
    "browserRemote.forgetPcConfirm": "Uiți acest PC?",
    "browserRemote.forgetPcHelp": "Șterge asocierea acestui browser și ciornele locale. PC-ul rămâne autentificat.",
    "browserRemote.thisBrowser": "Acest browser",
    "browserRemote.pcName": "PC: {pcName}",
    "browserRemote.composerUnavailable": "Verifică conexiunea cu PC-ul, apoi redeschide Setările. Preferințele pentru mesaje de pe PC sunt indisponibile. [CV-BROWSER-013]",
    "browserRemote.viewerPreferencesSaveFailed": "Verifică permisiunile pentru datele acestui site și spațiul liber în setările browserului, apoi încearcă din nou. Preferințele browserului nu au putut fi salvate. [CV-BROWSER-015]",
    "browserRemote.viewerPreferencesReadFailed": "Verifică permisiunile pentru datele acestui site în setările browserului, apoi reîncarcă pagina. Preferințele browserului nu au putut fi citite. [CV-BROWSER-014]",
    "browserRemote.modelUnavailable": "Preferințele modelelor de pe PC sunt indisponibile",

    "common.close": "Închide",
    "common.clearSearch": "Șterge căutarea",
    ...CODEVALANCHE_SETTINGS_MESSAGES_RO,
    ...CODEVALANCHE_STUDIO_MESSAGES_RO,
    "common.reset": "Resetează",
    "common.tryAgain": "Încearcă din nou",

    "settings.languageAndTime.title": "Limbă și oră",
    "settings.languageAndTime.unavailable":
      "Codevalanche nu a putut deschide stocarea securizată a setărilor, așa că aceste alegeri nu pot fi salvate încă.",

    "settings.language.label": "Limba interfeței",
    "settings.language.option.system": "Limba sistemului",

    "settings.language.resolved.systemExact": "Limba sistemului: {language}.",
    "settings.language.resolved.systemRegional":
      "Limba sistemului: {language} — se folosește {resolved}.",
    "settings.language.resolved.systemUnsupported":
      "Limba sistemului: {language} — se folosește {resolved}.",
    "settings.language.resolved.explicit": "{language} este tradusă complet.",
    "settings.language.resolved.explicitFallback":
      "{language} nu este încă tradusă, așa că Codevalanche afișează {fallback}.",

    "settings.timeFormat.label": "Formatul orei",
    "settings.timeFormat.option.system": "Implicit sistem",
    "settings.timeFormat.option.12h": "12 ore",
    "settings.timeFormat.option.24h": "24 de ore",
    "settings.timeFormat.preview": "De exemplu: {example}",

    "time.relative.now": "Chiar acum",
    "time.relative.minutesAgo": {
      one: "acum un minut",
      few: "acum {count} minute",
      other: "acum {count} de minute",
    },
    "time.relative.hoursAgo": {
      one: "acum o oră",
      few: "acum {count} ore",
      other: "acum {count} de ore",
    },
    "time.relative.daysAgo": {
      one: "acum o zi",
      few: "acum {count} zile",
      other: "acum {count} de zile",
    },

    "settings.archive.autoArchive.label": "Arhivare automată",
    "settings.archive.autoArchive.description":
      "Arhivează după intervalul ales fără mesaje, rulări sau rezultate salvate. Citirea conversației nu resetează intervalul.",
    "settings.archive.after.label": "Arhivează după",
    "settings.archive.after.option.days": {
      one: "o zi",
      few: "{count} zile",
      other: "{count} de zile",
    },
    "settings.archive.after.option.custom": "Personalizat",
    "settings.archive.custom.label": "Zile de inactivitate",
    "settings.archive.custom.error.empty": "Introdu un număr de zile.",
    "settings.archive.custom.error.notWholeDays": "Introdu un număr întreg de zile, fără zecimale.",
    "settings.archive.custom.error.outOfRange": "Alege între {min} și {max} zile.",
    "settings.archive.autoArchive.saveFailed": "Codevalanche nu a putut salva setarea de arhivare automată.",

    "archive.confirm.title": "Începi arhivarea acum?",
    "archive.confirm.count": {
      one: "{count} conversație este eligibilă acum.",
      few: "{count} conversații sunt eligibile acum.",
      other: "{count} de conversații sunt eligibile acum.",
    },
    "archive.confirm.threshold": {
      one: "Niciuna nu a mai avut activitate salvată de cel puțin {count} zi.",
      few: "Niciuna nu a mai avut activitate salvată de cel puțin {count} zile.",
      other: "Niciuna nu a mai avut activitate salvată de cel puțin {count} de zile.",
    },
    "archive.confirm.projects": {
      one: "Sunt într-un proiect.",
      few: "Sunt în {count} proiecte.",
      other: "Sunt în {count} de proiecte.",
    },
    "archive.confirm.nothingEligible": {
      one: "Nicio conversație nu este încă inactivă de {count} zi, deci nu se arhivează nimic acum.",
      few: "Nicio conversație nu este încă inactivă de {count} zile, deci nu se arhivează nimic acum.",
      other: "Nicio conversație nu este încă inactivă de {count} de zile, deci nu se arhivează nimic acum.",
    },
    "archive.confirm.reversible":
      "Poți dezarhiva oricare dintre ele din Conversații arhivate. Nu se șterge nimic și niciun fișier nu este mutat.",
    "archive.confirm.confirm": "Arhivează-le",
    "archive.confirm.cancel": "Nu acum",
    "archive.sweep.summary": {
      one: "S-a arhivat {count} conversație inactivă.",
      few: "S-au arhivat {count} conversații inactive.",
      other: "S-au arhivat {count} de conversații inactive.",
    },
    "archive.sweep.failures": {
      one: "{count} conversație s-a modificat în timpul rulării și a fost lăsată neatinsă.",
      few: "{count} conversații s-au modificat în timpul rulării și au fost lăsate neatinse.",
      other: "{count} de conversații s-au modificat în timpul rulării și au fost lăsate neatinse.",
    },
    "archive.sweep.undo": "Anulează",

    "archive.reason.autoInactive": {
      one: "Arhivată automat după {count} zi de inactivitate",
      few: "Arhivată automat după {count} zile de inactivitate",
      other: "Arhivată automat după {count} de zile de inactivitate",
    },
    "archive.reason.autoInactiveUnknownDays":
      "Arhivată automat din cauza inactivității. Pragul de atunci nu a fost înregistrat.",
    "archive.reason.manual": "Arhivată de tine",
    "archive.reason.unrecorded":
      "Arhivată înainte ca Codevalanche să înregistreze motivele, așa că acesta nu este cunoscut.",

    "archive.list.search.label": "Caută în conversațiile arhivate",
    "archive.list.search.placeholder": "Titlu, proiect, text sau fișier",
    "archive.list.filter.label": "Proiect",
    "archive.list.filter.all": "Toate proiectele",
    "archive.list.sort.label": "Sortare",
    "archive.list.sort.newest": "Cele mai noi",
    "archive.list.sort.oldest": "Cele mai vechi",
    "archive.list.sort.title": "Titlu",
    "archive.list.group.projectless": "Sarcini fără proiect",
    "archive.list.group.count": {
      one: "o conversație",
      few: "{count} conversații",
      other: "{count} de conversații",
    },
    "archive.list.group.collapse": "Restrânge sau extinde {group}",
    "archive.list.row.projectUnavailable": "Proiect indisponibil",
    "archive.list.row.createdAt": "Creată {time}",
    "archive.list.row.archivedAt": "Arhivată {time}",
    "archive.list.row.lastChangedAt": "Ultima modificare {time}",
    "archive.list.empty": "Nu este nimic arhivat.",
    "archive.list.emptySearch": "Nicio conversație arhivată nu corespunde căutării tale.",
    "archive.list.selected": {
      one: "{count} selectată",
      few: "{count} selectate",
      other: "{count} selectate",
    },
    "archive.list.unarchiveSelected": "Dezarhivează selecția",
    "archive.list.unarchive": "Dezarhivează",
    "archive.list.unarchiving": "Se restaurează…",
    "archive.list.refused": {
      one: "{count} nu a putut fi restaurată, pentru că proiectul ei lipsește.",
      few: "{count} nu au putut fi restaurate, pentru că proiectele lor lipsesc.",
      other: "{count} de conversații nu au putut fi restaurate, pentru că proiectele lor lipsesc.",
    },
    "archive.list.loadFailed": "Codevalanche nu a putut citi arhiva.",
    "archive.list.partialLoad": {
      one: "{count} proiect nu a putut fi citit. Restul arhivei este mai jos.",
      few: "{count} proiecte nu au putut fi citite. Restul arhivei este mai jos.",
      other: "{count} de proiecte nu au putut fi citite. Restul arhivei este mai jos.",
    },
    "archive.list.loading": "Se citește arhiva…",

    "settings.updates.automaticDownload.label": "Actualizează automat",
    "settings.updates.automaticDownload.descriptionOneClick":
      "Descarcă în fundal actualizările Codevalanche verificate. Actualizarea pregătită se instalează doar când repornești Codevalanche din notificarea de actualizare.",
    "settings.updates.delivery.unavailable": "Livrarea automată a actualizărilor nu este disponibilă în această versiune.",
    "settings.updates.delivery.checking": "Se verifică livrarea automată a actualizărilor…",
    "settings.updates.delivery.failed": "Codevalanche nu a putut verifica livrarea automată a actualizărilor.",

    "language.name.ar": "Arabă (standard modernă)",
    "language.name.de": "Germană",
    "language.name.en": "Engleză",
    "language.name.es": "Spaniolă",
    "language.name.fr": "Franceză",
    "language.name.hi": "Hindi",
    "language.name.id": "Indoneziană",
    "language.name.it": "Italiană",
    "language.name.ja": "Japoneză",
    "language.name.ko": "Coreeană",
    "language.name.pt-BR": "Portugheză (Brazilia)",
    "language.name.ro": "Română",
    "language.name.ru": "Rusă",
    "language.name.ta": "Tamilă",
    "language.name.tr": "Turcă",
    "language.name.vi": "Vietnameză",
    "language.name.zh-Hans": "Chineză simplificată",
    "language.name.zh-Hant": "Chineză tradițională",
  },
}

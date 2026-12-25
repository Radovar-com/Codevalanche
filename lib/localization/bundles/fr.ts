import type { CodevalancheLocaleBundle } from "../codevalancheLocaleBundleContract.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_FR } from "./frSettings.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_FR } from "./frStudio.ts"
/**
 * French. Complete static resources authored against the English 2.0.0 inventory.
 *
 * Every other bundle is authored against these strings, and every key the
 * inventory declares must exist here — a missing English string is not a
 * translation gap, it is a missing product decision.
 */
export const CODEVALANCHE_LOCALE_BUNDLE_FR: CodevalancheLocaleBundle = {
  locale: "fr",
  version: "2.0.3",
  provenance:
    "Ressources françaises complètes, rédigées et vérifiées à partir du paquet source anglais 2.0.0.",
  messages: {
    "browserRemote.pcSettingUnavailable": "Ouvrez les Paramètres sur le PC. Ce paramètre est disponible uniquement sur le PC. [CV-BROWSER-001]",
    "browserRemote.configError": "Rechargez cette page. Les paramètres de connexion du navigateur n’ont pas pu être chargés. [CV-BROWSER-002]",
    "browserRemote.configReading": "Lecture de la configuration du navigateur…",
    "browserRemote.configRequired": "Demandez à la personne qui gère cette page de terminer la configuration. L’accès depuis le navigateur n’est pas configuré. [CV-BROWSER-003]",
    "browserRemote.openingStudio": "Ouverture de Codevalanche…",
    "browserRemote.openingSettings": "Ouverture des Paramètres…",
    "browserRemote.pairThisBrowser": "Associer ce navigateur",
    "browserRemote.pairingData": "Données d’association du PC",
    "browserRemote.pairingApprove": "Approuvez ce navigateur via le processus d’association existant sur le PC.",
    "browserRemote.pairingFailed": "Récupérez de nouvelles données d’association sur le PC et réessayez. L’association a échoué. [CV-BROWSER-004]",
    "browserRemote.pairBrowser": "Associer le navigateur",
    "browserRemote.deviceLabel": "Navigateur Chrome",
    "browserRemote.connection": "Connexion",
    "browserRemote.connected": "Connecté",
    "browserRemote.reconnecting": "Reconnexion",
    "browserRemote.connecting": "Connexion en cours",
    "browserRemote.revoked": "Accès révoqué",
    "browserRemote.unavailable": "Connexion indisponible",
    "browserRemote.disconnected": "Déconnecté",
    "browserRemote.pcIdentityUnavailable": "Identité du PC indisponible",
    "browserRemote.revokedHelp": "Associez à nouveau ce navigateur sur le PC. L’accès de ce navigateur a été retiré. [CV-BROWSER-005]",
    "browserRemote.pairingIncomplete": "Choisissez « Associer ce navigateur » pour recommencer. L’association n’a pas été terminée. [CV-BROWSER-006]",
    "browserRemote.noSavedPairing": "Associez ce navigateur au PC. Il n’a aucune association enregistrée. [CV-BROWSER-007]",
    "browserRemote.connectFailed": "Vérifiez que Codevalanche est ouvert sur le PC et que les deux appareils sont en ligne, puis réessayez. La connexion au PC a échoué. [CV-BROWSER-008]",
    "browserRemote.revokeFailed": "Vérifiez la connexion au PC et réessayez. L’accès de ce navigateur n’a pas pu être retiré. [CV-BROWSER-009]",
    "browserRemote.disconnect": "Déconnecter",
    "browserRemote.connect": "Connecter",
    "browserRemote.revokeThisBrowser": "Révoquer l’accès du navigateur",
    "browserRemote.revokeHelp": "Ce navigateur nécessitera une nouvelle association approuvée sur le PC.",
    "browserRemote.revokeAccess": "Révoquer l’accès",
    "browserRemote.browserConnection": "Connexion du navigateur",
    "browserRemote.connectedToPc": "Connecté au PC.",
    "browserRemote.readingStudio": "Lecture de Codevalanche depuis le PC…",
    "browserRemote.accessRevoked": "Associez à nouveau ce navigateur sur le PC. L’accès de ce navigateur a été retiré. [CV-BROWSER-010]",
    "browserRemote.pcUnavailable": "Ouvrez Codevalanche sur le PC, vérifiez que les deux appareils sont en ligne, puis reconnectez-vous. La connexion au PC est indisponible. [CV-BROWSER-011]",
    "browserRemote.closeConnection": "Fermer la connexion",
    "browserRemote.retryPcRead": "Réessayer la lecture du PC",
    "browserRemote.forgetPc": "Oublier ce PC",
    "browserRemote.forgetPcFailed": "Vérifiez quel PC est connecté et réessayez. Ce PC n’a pas pu être oublié. [CV-BROWSER-012]",
    "browserRemote.forgetPcConfirm": "Oublier ce PC ?",
    "browserRemote.forgetPcHelp": "Supprime l’association et les brouillons locaux de ce navigateur. Le PC reste connecté à son compte.",
    "browserRemote.thisBrowser": "Ce navigateur",
    "browserRemote.pcName": "PC : {pcName}",
    "browserRemote.composerUnavailable": "Vérifiez la connexion au PC, puis rouvrez les Paramètres. Les préférences de messages du PC sont indisponibles. [CV-BROWSER-013]",
    "browserRemote.viewerPreferencesSaveFailed": "Vérifiez les autorisations de données de ce site et l’espace libre dans les paramètres du navigateur, puis réessayez. Les préférences du navigateur n’ont pas pu être enregistrées. [CV-BROWSER-015]",
    "browserRemote.viewerPreferencesReadFailed": "Vérifiez les autorisations de données de ce site dans les paramètres du navigateur, puis rechargez la page. Les préférences du navigateur n’ont pas pu être lues. [CV-BROWSER-014]",
    "browserRemote.modelUnavailable": "Préférences des modèles du PC indisponibles",

    "common.close": "Fermer",
    "common.clearSearch": "Effacer la recherche",
    ...CODEVALANCHE_SETTINGS_MESSAGES_FR,
    ...CODEVALANCHE_STUDIO_MESSAGES_FR,
    "common.reset": "Réinitialiser",
    "common.tryAgain": "Réessayer",

    "settings.languageAndTime.title": "Langue et heure",
    "settings.languageAndTime.unavailable":
      "Codevalanche n’a pas pu ouvrir le stockage sécurisé des paramètres, ces choix ne peuvent donc pas encore être enregistrés.",

    "settings.language.label": "Langue de l’interface",
    "settings.language.option.system": "Langue du système",

    "settings.language.resolved.systemExact": "Langue du système : {language}.",
    "settings.language.resolved.systemRegional":
      "Langue du système : {language} — affichage en {resolved}.",
    "settings.language.resolved.systemUnsupported":
      "Langue du système : {language} — affichage en {resolved}.",
    "settings.language.resolved.explicit": "{language} est entièrement traduit.",
    "settings.language.resolved.explicitFallback":
      "{language} n’est pas encore traduit ; Codevalanche s’affiche donc en {fallback}.",

    "settings.timeFormat.label": "Format de l’heure",
    "settings.timeFormat.option.system": "Par défaut",
    "settings.timeFormat.option.12h": "12 heures",
    "settings.timeFormat.option.24h": "24 heures",
    "settings.timeFormat.preview": "Par exemple : {example}",

    "time.relative.now": "À l’instant",
    "time.relative.minutesAgo": {
      one: "Il y a {count} minute",
      other: "Il y a {count} minutes",
    },
    "time.relative.hoursAgo": {
      one: "Il y a {count} heure",
      other: "Il y a {count} heures",
    },
    "time.relative.daysAgo": {
      one: "Il y a {count} jour",
      other: "Il y a {count} jours",
    },

    "settings.archive.autoArchive.label": "Archivage automatique",
    "settings.archive.autoArchive.description":
      "Archive une conversation lorsqu’aucune activité n’y a été enregistrée pendant le nombre de jours choisi. Une activité est un message, une exécution ou un résultat enregistré ; ouvrir une conversation pour la lire ne relance pas le compteur.",
    "settings.archive.after.label": "Archiver après",
    "settings.archive.after.option.days": {
      one: "{count} jour",
      other: "{count} jours",
    },
    "settings.archive.after.option.custom": "Personnalisé",
    "settings.archive.custom.label": "Jours d’inactivité",
    "settings.archive.custom.error.empty": "Saisissez un nombre de jours.",
    "settings.archive.custom.error.notWholeDays": "Saisissez un nombre entier de jours, sans décimales.",
    "settings.archive.custom.error.outOfRange": "Choisissez entre {min} et {max} jours.",
    "settings.archive.autoArchive.saveFailed": "Codevalanche n’a pas pu enregistrer le paramètre d’archivage automatique.",

    "archive.confirm.title": "Commencer l’archivage maintenant ?",
    "archive.confirm.count": {
      one: "{count} conversation est éligible dès maintenant.",
      other: "{count} conversations sont éligibles dès maintenant.",
    },
    "archive.confirm.threshold": {
      one: "Chacune n’a eu aucune activité enregistrée depuis au moins {count} jour.",
      other: "Chacune n’a eu aucune activité enregistrée depuis au moins {count} jours.",
    },
    "archive.confirm.projects": {
      one: "Elles se trouvent dans {count} projet.",
      other: "Elles sont réparties sur {count} projets.",
    },
    "archive.confirm.nothingEligible": {
      one: "Aucune conversation n’est encore inactive depuis {count} jour ; rien ne sera archivé maintenant.",
      other: "Aucune conversation n’est encore inactive depuis {count} jours ; rien ne sera archivé maintenant.",
    },
    "archive.confirm.reversible":
      "Vous pouvez désarchiver n’importe laquelle d’entre elles depuis Conversations archivées. Rien n’est supprimé et aucun fichier n’est déplacé.",
    "archive.confirm.confirm": "Archiver",
    "archive.confirm.cancel": "Pas maintenant",
    "archive.sweep.summary": {
      one: "{count} conversation inactive archivée.",
      other: "{count} conversations inactives archivées.",
    },
    "archive.sweep.failures": {
      one: "{count} conversation a changé pendant l’opération et a été laissée telle quelle.",
      other: "{count} conversations ont changé pendant l’opération et ont été laissées telles quelles.",
    },
    "archive.sweep.undo": "Annuler",

    "archive.reason.autoInactive": {
      one: "Archivée automatiquement après {count} jour d’inactivité",
      other: "Archivée automatiquement après {count} jours d’inactivité",
    },
    "archive.reason.autoInactiveUnknownDays":
      "Archivée automatiquement pour inactivité. Le seuil en vigueur à ce moment n’a pas été enregistré.",
    "archive.reason.manual": "Archivée par vous",
    "archive.reason.unrecorded": "Archivée avant que Codevalanche n’enregistre les motifs ; celui-ci est donc inconnu.",

    "archive.list.search.label": "Rechercher des conversations archivées",
    "archive.list.search.placeholder": "Titre, projet, texte ou fichier",
    "archive.list.filter.label": "Projet",
    "archive.list.filter.all": "Tous les projets",
    "archive.list.sort.label": "Trier",
    "archive.list.sort.newest": "Les plus récentes",
    "archive.list.sort.oldest": "Les plus anciennes",
    "archive.list.sort.title": "Titre",
    "archive.list.group.projectless": "Tâches sans projet",
    "archive.list.group.count": {
      one: "{count} conversation",
      other: "{count} conversations",
    },
    "archive.list.group.collapse": "Réduire ou développer {group}",
    "archive.list.row.projectUnavailable": "Projet indisponible",
    "archive.list.row.createdAt": "Créée le {time}",
    "archive.list.row.archivedAt": "Archivée le {time}",
    "archive.list.row.lastChangedAt": "Dernière modification le {time}",
    "archive.list.empty": "Rien n’est archivé.",
    "archive.list.emptySearch": "Aucune conversation archivée ne correspond à votre recherche.",
    "archive.list.selected": {
      one: "{count} sélectionnée",
      other: "{count} sélectionnées",
    },
    "archive.list.unarchiveSelected": "Désarchiver la sélection",
    "archive.list.unarchive": "Désarchiver",
    "archive.list.unarchiving": "Restauration…",
    "archive.list.refused": {
      one: "{count} n’a pas pu être restaurée, car son projet est manquant.",
      other: "{count} n’ont pas pu être restaurées, car leurs projets sont manquants.",
    },
    "archive.list.loadFailed": "Codevalanche n’a pas pu lire les archives.",
    "archive.list.partialLoad": {
      one: "{count} projet n’a pas pu être lu. Tout le reste figure ci-dessous.",
      other: "{count} projets n’ont pas pu être lus. Tout le reste figure ci-dessous.",
    },
    "archive.list.loading": "Lecture des archives…",

    "settings.updates.automaticDownload.label": "Mettre à jour automatiquement",
    "settings.updates.automaticDownload.descriptionOneClick":
      "Télécharge en arrière-plan les mises à jour vérifiées de Codevalanche. La mise à jour prête ne s’installe que lorsque vous redémarrez Codevalanche depuis l’avis de mise à jour.",
    "settings.updates.delivery.unavailable": "La livraison automatique des mises à jour n’est pas disponible dans cette version.",
    "settings.updates.delivery.checking": "Vérification de la livraison automatique des mises à jour…",
    "settings.updates.delivery.failed": "Codevalanche n’a pas pu vérifier la livraison automatique des mises à jour.",

    "language.name.ar": "Arabe (standard moderne)",
    "language.name.de": "Allemand",
    "language.name.en": "Anglais",
    "language.name.es": "Espagnol",
    "language.name.fr": "Français",
    "language.name.hi": "Hindi",
    "language.name.id": "Indonésien",
    "language.name.it": "Italien",
    "language.name.ja": "Japonais",
    "language.name.ko": "Coréen",
    "language.name.pt-BR": "Portugais (Brésil)",
    "language.name.ro": "Roumain",
    "language.name.ru": "Russe",
    "language.name.ta": "Tamoul",
    "language.name.tr": "Turc",
    "language.name.vi": "Vietnamien",
    "language.name.zh-Hans": "Chinois (simplifié)",
    "language.name.zh-Hant": "Chinois (traditionnel)",
  },
}

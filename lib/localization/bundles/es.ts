import type { CodevalancheLocaleBundle } from "../codevalancheLocaleBundleContract.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_ES } from "./esSettings.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_ES } from "./esStudio.ts"
/**
 * Spanish. Complete static resources authored against the English 2.0.0 inventory.
 *
 * Every other bundle is authored against these strings, and every key the
 * inventory declares must exist here — a missing English string is not a
 * translation gap, it is a missing product decision.
 */
export const CODEVALANCHE_LOCALE_BUNDLE_ES: CodevalancheLocaleBundle = {
  locale: "es",
  version: "2.0.3",
  provenance:
    "Recursos completos en español, redactados y revisados a partir del paquete de origen inglés 2.0.0.",
  messages: {
    "browserRemote.pcSettingUnavailable": "Abre los ajustes en el PC. Este ajuste solo está disponible en el PC. [CV-BROWSER-001]",
    "browserRemote.configError": "Recarga esta página. No se pudieron cargar los ajustes de conexión del navegador. [CV-BROWSER-002]",
    "browserRemote.configReading": "Leyendo la configuración del navegador…",
    "browserRemote.configRequired": "Pide a quien administra esta página que complete la configuración. El acceso desde el navegador no está configurado. [CV-BROWSER-003]",
    "browserRemote.openingStudio": "Abriendo Codevalanche…",
    "browserRemote.openingSettings": "Abriendo Ajustes…",
    "browserRemote.pairThisBrowser": "Vincular este navegador",
    "browserRemote.pairingData": "Datos de vinculación del PC",
    "browserRemote.pairingApprove": "Aprueba este navegador mediante el proceso de vinculación existente en el PC.",
    "browserRemote.pairingFailed": "Obtén nuevos datos de vinculación del PC e inténtalo de nuevo. La vinculación falló. [CV-BROWSER-004]",
    "browserRemote.pairBrowser": "Vincular navegador",
    "browserRemote.deviceLabel": "Navegador Chrome",
    "browserRemote.connection": "Conexión",
    "browserRemote.connected": "Conectado",
    "browserRemote.reconnecting": "Reconectando",
    "browserRemote.connecting": "Conectando",
    "browserRemote.revoked": "Acceso revocado",
    "browserRemote.unavailable": "Conexión no disponible",
    "browserRemote.disconnected": "Desconectado",
    "browserRemote.pcIdentityUnavailable": "Identidad del PC no disponible",
    "browserRemote.revokedHelp": "Vincula de nuevo el navegador en el PC. Se ha retirado el acceso de este navegador. [CV-BROWSER-005]",
    "browserRemote.pairingIncomplete": "Elige Vincular este navegador para empezar de nuevo. La vinculación no se completó. [CV-BROWSER-006]",
    "browserRemote.noSavedPairing": "Vincula el navegador con el PC. Este navegador no tiene una vinculación guardada. [CV-BROWSER-007]",
    "browserRemote.connectFailed": "Comprueba que Codevalanche esté abierto en el PC y que ambos dispositivos tengan conexión a Internet, e inténtalo de nuevo. No se pudo conectar con el PC. [CV-BROWSER-008]",
    "browserRemote.revokeFailed": "Comprueba la conexión con el PC e inténtalo de nuevo. No se pudo retirar el acceso de este navegador. [CV-BROWSER-009]",
    "browserRemote.disconnect": "Desconectar",
    "browserRemote.connect": "Conectar",
    "browserRemote.revokeThisBrowser": "Revocar acceso del navegador",
    "browserRemote.revokeHelp": "Este navegador necesitará una nueva vinculación aprobada en el PC.",
    "browserRemote.revokeAccess": "Revocar acceso",
    "browserRemote.browserConnection": "Conexión del navegador",
    "browserRemote.connectedToPc": "Conectado al PC.",
    "browserRemote.readingStudio": "Leyendo Codevalanche desde el PC…",
    "browserRemote.accessRevoked": "Vincula de nuevo el navegador en el PC. Se ha retirado el acceso de este navegador. [CV-BROWSER-010]",
    "browserRemote.pcUnavailable": "Abre Codevalanche en el PC, comprueba que ambos dispositivos tengan conexión a Internet y vuelve a conectar. La conexión con el PC no está disponible. [CV-BROWSER-011]",
    "browserRemote.closeConnection": "Cerrar conexión",
    "browserRemote.retryPcRead": "Reintentar lectura del PC",
    "browserRemote.forgetPc": "Olvidar este PC",
    "browserRemote.forgetPcFailed": "Comprueba qué PC está conectado e inténtalo de nuevo. No se pudo olvidar este PC. [CV-BROWSER-012]",
    "browserRemote.forgetPcConfirm": "¿Olvidar este PC?",
    "browserRemote.forgetPcHelp": "Elimina la vinculación y los borradores locales de este navegador. El PC sigue conectado a su cuenta.",
    "browserRemote.thisBrowser": "Este navegador",
    "browserRemote.pcName": "PC: {pcName}",
    "browserRemote.composerUnavailable": "Comprueba la conexión con el PC y vuelve a abrir los ajustes. Las preferencias de mensajes del PC no están disponibles. [CV-BROWSER-013]",
    "browserRemote.viewerPreferencesSaveFailed": "Comprueba en los ajustes del navegador los permisos de datos de este sitio y el espacio libre, e inténtalo de nuevo. No se pudieron guardar las preferencias del navegador. [CV-BROWSER-015]",
    "browserRemote.viewerPreferencesReadFailed": "Comprueba en los ajustes del navegador los permisos de datos de este sitio y recarga la página. No se pudieron leer las preferencias del navegador. [CV-BROWSER-014]",
    "browserRemote.modelUnavailable": "Preferencias de modelos del PC no disponibles",

    "common.close": "Cerrar",
    "common.clearSearch": "Borrar búsqueda",
    ...CODEVALANCHE_SETTINGS_MESSAGES_ES,
    ...CODEVALANCHE_STUDIO_MESSAGES_ES,
    "common.reset": "Restablecer",
    "common.tryAgain": "Reintentar",

    "settings.languageAndTime.title": "Idioma y hora",
    "settings.languageAndTime.unavailable":
      "Codevalanche no pudo abrir el almacenamiento seguro de ajustes, por lo que estas opciones aún no se pueden guardar.",

    "settings.language.label": "Idioma de la interfaz",
    "settings.language.option.system": "Idioma del sistema",

    "settings.language.resolved.systemExact": "Idioma del sistema: {language}.",
    "settings.language.resolved.systemRegional":
      "Idioma del sistema: {language} — usando {resolved}.",
    "settings.language.resolved.systemUnsupported":
      "Idioma del sistema: {language} — usando {resolved}.",
    "settings.language.resolved.explicit": "{language} está completamente traducido.",
    "settings.language.resolved.explicitFallback":
      "{language} aún no está traducido, por lo que Codevalanche muestra {fallback}.",

    "settings.timeFormat.label": "Formato de hora",
    "settings.timeFormat.option.system": "Predeterminado",
    "settings.timeFormat.option.12h": "12 horas",
    "settings.timeFormat.option.24h": "24 horas",
    "settings.timeFormat.preview": "Por ejemplo: {example}",

    "time.relative.now": "Justo ahora",
    "time.relative.minutesAgo": {
      one: "Hace {count} minuto",
      other: "Hace {count} minutos",
    },
    "time.relative.hoursAgo": {
      one: "Hace {count} hora",
      other: "Hace {count} horas",
    },
    "time.relative.daysAgo": {
      one: "Hace {count} día",
      other: "Hace {count} días",
    },

    "settings.archive.autoArchive.label": "Archivado automático",
    "settings.archive.autoArchive.description":
      "Archiva tras el número de días elegido sin mensajes, ejecuciones ni resultados guardados. Leer una conversación no reinicia el contador.",
    "settings.archive.after.label": "Archivar después de",
    "settings.archive.after.option.days": {
      one: "{count} día",
      other: "{count} días",
    },
    "settings.archive.after.option.custom": "Personalizado",
    "settings.archive.custom.label": "Días de inactividad",
    "settings.archive.custom.error.empty": "Escribe un número de días.",
    "settings.archive.custom.error.notWholeDays": "Escribe un número entero de días, sin decimales.",
    "settings.archive.custom.error.outOfRange": "Elige entre {min} y {max} días.",
    "settings.archive.autoArchive.saveFailed": "Codevalanche no pudo guardar el ajuste de archivado automático.",

    "archive.confirm.title": "¿Comenzar a archivar ahora?",
    "archive.confirm.count": {
      one: "Hay {count} conversación que se puede archivar ahora mismo.",
      other: "Hay {count} conversaciones que se pueden archivar ahora mismo.",
    },
    "archive.confirm.threshold": {
      one: "Ninguna ha tenido actividad guardada durante al menos {count} día.",
      other: "Ninguna ha tenido actividad guardada durante al menos {count} días.",
    },
    "archive.confirm.projects": {
      one: "Están en {count} proyecto.",
      other: "Están repartidas en {count} proyectos.",
    },
    "archive.confirm.nothingEligible": {
      one: "Aún no hay conversaciones inactivas desde hace {count} día, así que no se archivará nada ahora.",
      other: "Aún no hay conversaciones inactivas desde hace {count} días, así que no se archivará nada ahora.",
    },
    "archive.confirm.reversible":
      "Puedes desarchivar cualquiera desde Chats archivados. No se elimina nada ni se mueve ningún archivo.",
    "archive.confirm.confirm": "Archivar",
    "archive.confirm.cancel": "Ahora no",
    "archive.sweep.summary": {
      one: "Se archivó {count} conversación inactiva.",
      other: "Se archivaron {count} conversaciones inactivas.",
    },
    "archive.sweep.failures": {
      one: "{count} conversación cambió durante la operación y se dejó intacta.",
      other: "{count} conversaciones cambiaron durante la operación y se dejaron intactas.",
    },
    "archive.sweep.undo": "Deshacer",

    "archive.reason.autoInactive": {
      one: "Archivada automáticamente tras {count} día de inactividad",
      other: "Archivada automáticamente tras {count} días de inactividad",
    },
    "archive.reason.autoInactiveUnknownDays":
      "Archivada automáticamente por inactividad. No se registró el umbral de ese momento.",
    "archive.reason.manual": "Archivada por ti",
    "archive.reason.unrecorded": "Archivada antes de que Codevalanche registrara los motivos, por lo que el motivo es desconocido.",

    "archive.list.search.label": "Buscar conversaciones archivadas",
    "archive.list.search.placeholder": "Título, proyecto, texto o archivo",
    "archive.list.filter.label": "Proyecto",
    "archive.list.filter.all": "Todos los proyectos",
    "archive.list.sort.label": "Ordenar",
    "archive.list.sort.newest": "Más reciente",
    "archive.list.sort.oldest": "Más antiguo",
    "archive.list.sort.title": "Título",
    "archive.list.group.projectless": "Tareas sin proyecto",
    "archive.list.group.count": {
      one: "{count} conversación",
      other: "{count} conversaciones",
    },
    "archive.list.group.collapse": "Contraer o expandir {group}",
    "archive.list.row.projectUnavailable": "Proyecto no disponible",
    "archive.list.row.createdAt": "Creada el {time}",
    "archive.list.row.archivedAt": "Archivada {time}",
    "archive.list.row.lastChangedAt": "Última modificación {time}",
    "archive.list.empty": "No hay nada archivado.",
    "archive.list.emptySearch": "Ninguna conversación archivada coincide con tu búsqueda.",
    "archive.list.selected": {
      one: "{count} seleccionada",
      other: "{count} seleccionadas",
    },
    "archive.list.unarchiveSelected": "Desarchivar seleccionadas",
    "archive.list.unarchive": "Desarchivar",
    "archive.list.unarchiving": "Restaurando…",
    "archive.list.refused": {
      one: "{count} no se pudo restaurar porque su proyecto falta.",
      other: "{count} no se pudieron restaurar porque sus proyectos faltan.",
    },
    "archive.list.loadFailed": "Codevalanche no pudo leer las conversaciones archivadas.",
    "archive.list.partialLoad": {
      one: "No se pudo leer {count} proyecto. Todo lo demás aparece a continuación.",
      other: "No se pudieron leer {count} proyectos. Todo lo demás aparece a continuación.",
    },
    "archive.list.loading": "Leyendo las conversaciones archivadas…",

    "settings.updates.automaticDownload.label": "Actualizar automáticamente",
    "settings.updates.automaticDownload.descriptionOneClick":
      "Descarga en segundo plano las actualizaciones verificadas de Codevalanche. La actualización lista solo se instala cuando reinicias Codevalanche desde el aviso de actualización.",
    "settings.updates.delivery.unavailable": "La entrega de actualizaciones automáticas no está disponible en esta versión.",
    "settings.updates.delivery.checking": "Comprobando la entrega de actualizaciones automáticas…",
    "settings.updates.delivery.failed": "Codevalanche no pudo comprobar la entrega de actualizaciones automáticas.",

    "language.name.ar": "Árabe (estándar moderno)",
    "language.name.de": "Alemán",
    "language.name.en": "Inglés",
    "language.name.es": "Español",
    "language.name.fr": "Francés",
    "language.name.hi": "Hindi",
    "language.name.id": "Indonesio",
    "language.name.it": "Italiano",
    "language.name.ja": "Japonés",
    "language.name.ko": "Coreano",
    "language.name.pt-BR": "Portugués (Brasil)",
    "language.name.ro": "Rumano",
    "language.name.ru": "Ruso",
    "language.name.ta": "Tamil",
    "language.name.tr": "Turco",
    "language.name.vi": "Vietnamita",
    "language.name.zh-Hans": "Chino (simplificado)",
    "language.name.zh-Hant": "Chino (tradicional)",
  },
}

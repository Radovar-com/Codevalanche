import type { CodevalancheLocaleBundle } from "../codevalancheLocaleBundleContract.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_HI } from "./hiSettings.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_HI } from "./hiStudio.ts"

/** हिन्दी। अंग्रेज़ी 2.0.0 सूची के सभी संदेशों के लिए स्थिर संसाधन। */
export const CODEVALANCHE_LOCALE_BUNDLE_HI: CodevalancheLocaleBundle = {
  locale: "hi",
  version: "2.0.3",
  provenance:
    "Codevalanche UI के अनुरूप लिखा गया; सेटिंग्स सहित सभी हिन्दी संसाधन पूरे किए गए।",
  messages: {
    "browserRemote.pcSettingUnavailable": "PC पर सेटिंग्स खोलें। यह सेटिंग केवल PC पर उपलब्ध है। [CV-BROWSER-001]",
    "browserRemote.configError": "यह पेज फिर से लोड करें। ब्राउज़र कनेक्शन की सेटिंग्स लोड नहीं हो सकीं। [CV-BROWSER-002]",
    "browserRemote.configReading": "ब्राउज़र कॉन्फ़िगरेशन पढ़ा जा रहा है…",
    "browserRemote.configRequired": "इस पेज के प्रबंधक से सेटअप पूरा करने को कहें। ब्राउज़र ऐक्सेस अभी सेट नहीं है। [CV-BROWSER-003]",
    "browserRemote.openingStudio": "Codevalanche खुल रहा है…",
    "browserRemote.openingSettings": "सेटिंग्स खुल रही हैं…",
    "browserRemote.pairThisBrowser": "इस ब्राउज़र को पेयर करें",
    "browserRemote.pairingData": "PC से पेयरिंग डेटा",
    "browserRemote.pairingApprove": "PC की मौजूदा पेयरिंग प्रक्रिया से इस ब्राउज़र को मंज़ूरी दें।",
    "browserRemote.pairingFailed": "PC से नई पेयरिंग जानकारी लें और फिर से कोशिश करें। पेयरिंग विफल रही। [CV-BROWSER-004]",
    "browserRemote.pairBrowser": "ब्राउज़र पेयर करें",
    "browserRemote.deviceLabel": "Chrome ब्राउज़र",
    "browserRemote.connection": "कनेक्शन",
    "browserRemote.connected": "कनेक्ट है",
    "browserRemote.reconnecting": "फिर से जुड़ रहा है",
    "browserRemote.connecting": "जुड़ रहा है",
    "browserRemote.revoked": "ऐक्सेस रद्द",
    "browserRemote.unavailable": "कनेक्शन उपलब्ध नहीं",
    "browserRemote.disconnected": "डिस्कनेक्ट है",
    "browserRemote.pcIdentityUnavailable": "PC की पहचान उपलब्ध नहीं",
    "browserRemote.revokedHelp": "PC पर इस ब्राउज़र को फिर से पेयर करें। इस ब्राउज़र का ऐक्सेस हटा दिया गया है। [CV-BROWSER-005]",
    "browserRemote.pairingIncomplete": "फिर से शुरू करने के लिए “इस ब्राउज़र को पेयर करें” चुनें। पेयरिंग पूरी नहीं हुई। [CV-BROWSER-006]",
    "browserRemote.noSavedPairing": "इस ब्राउज़र को PC के साथ पेयर करें। इसमें कोई पेयरिंग सहेजी नहीं गई है। [CV-BROWSER-007]",
    "browserRemote.connectFailed": "जाँचें कि PC पर Codevalanche खुला है और दोनों डिवाइस ऑनलाइन हैं, फिर दोबारा कोशिश करें। PC से कनेक्ट नहीं हो सका। [CV-BROWSER-008]",
    "browserRemote.revokeFailed": "PC से कनेक्शन जाँचें और फिर से कोशिश करें। इस ब्राउज़र का ऐक्सेस नहीं हटाया जा सका। [CV-BROWSER-009]",
    "browserRemote.disconnect": "डिस्कनेक्ट करें",
    "browserRemote.connect": "कनेक्ट करें",
    "browserRemote.revokeThisBrowser": "ब्राउज़र का ऐक्सेस रद्द करें",
    "browserRemote.revokeHelp": "इस ब्राउज़र को PC पर मंज़ूर की गई नई पेयरिंग चाहिए होगी।",
    "browserRemote.revokeAccess": "ऐक्सेस रद्द करें",
    "browserRemote.browserConnection": "ब्राउज़र कनेक्शन",
    "browserRemote.connectedToPc": "PC से कनेक्ट है।",
    "browserRemote.readingStudio": "PC से Codevalanche पढ़ा जा रहा है…",
    "browserRemote.accessRevoked": "PC पर इस ब्राउज़र को फिर से पेयर करें। इस ब्राउज़र का ऐक्सेस हटा दिया गया है। [CV-BROWSER-010]",
    "browserRemote.pcUnavailable": "PC पर Codevalanche खोलें, जाँचें कि दोनों डिवाइस ऑनलाइन हैं और फिर कनेक्ट करें। PC से कनेक्शन उपलब्ध नहीं है। [CV-BROWSER-011]",
    "browserRemote.closeConnection": "कनेक्शन बंद करें",
    "browserRemote.retryPcRead": "PC फिर से पढ़ें",
    "browserRemote.forgetPc": "इस PC को भूलें",
    "browserRemote.forgetPcFailed": "जाँचें कि कौन सा PC कनेक्ट है और फिर से कोशिश करें। इस PC को भुलाया नहीं जा सका। [CV-BROWSER-012]",
    "browserRemote.forgetPcConfirm": "इस PC को भूलें?",
    "browserRemote.forgetPcHelp": "इस ब्राउज़र की पेयरिंग और स्थानीय ड्राफ़्ट हटाएँ। PC साइन इन रहेगा।",
    "browserRemote.thisBrowser": "यह ब्राउज़र",
    "browserRemote.pcName": "PC: {pcName}",
    "browserRemote.composerUnavailable": "PC से कनेक्शन जाँचें, फिर सेटिंग्स दोबारा खोलें। PC की संदेश प्राथमिकताएँ उपलब्ध नहीं हैं। [CV-BROWSER-013]",
    "browserRemote.viewerPreferencesSaveFailed": "ब्राउज़र की सेटिंग्स में इस साइट की डेटा अनुमतियाँ और खाली जगह जाँचें, फिर दोबारा कोशिश करें। ब्राउज़र की प्राथमिकताएँ सहेजी नहीं जा सकीं। [CV-BROWSER-015]",
    "browserRemote.viewerPreferencesReadFailed": "ब्राउज़र की सेटिंग्स में इस साइट की डेटा अनुमतियाँ जाँचें, फिर पेज दोबारा लोड करें। ब्राउज़र की प्राथमिकताएँ पढ़ी नहीं जा सकीं। [CV-BROWSER-014]",
    "browserRemote.modelUnavailable": "PC मॉडल प्राथमिकताएँ उपलब्ध नहीं",

    "common.close": "बंद करें",
    "common.clearSearch": "खोज साफ़ करें",
    ...CODEVALANCHE_SETTINGS_MESSAGES_HI,
    ...CODEVALANCHE_STUDIO_MESSAGES_HI,
    "common.reset": "रीसेट करें",
    "common.tryAgain": "फिर से कोशिश करें",

    "settings.languageAndTime.title": "भाषा और समय",
    "settings.languageAndTime.unavailable":
      "Codevalanche सुरक्षित सेटिंग्स स्टोरेज नहीं खोल सका, इसलिए इन विकल्पों को अभी सहेजा नहीं जा सकता।",

    "settings.language.label": "इंटरफ़ेस की भाषा",
    "settings.language.option.system": "सिस्टम की भाषा",

    "settings.language.resolved.systemExact": "सिस्टम की भाषा: {language}",
    "settings.language.resolved.systemRegional":
      "सिस्टम की भाषा: {language} — {resolved} का उपयोग हो रहा है।",
    "settings.language.resolved.systemUnsupported":
      "सिस्टम की भाषा: {language} — {resolved} का उपयोग हो रहा है।",
    "settings.language.resolved.explicit": "{language} का पूरा अनुवाद उपलब्ध है।",
    "settings.language.resolved.explicitFallback":
      "{language} का अनुवाद अभी उपलब्ध नहीं है, इसलिए Codevalanche {fallback} दिखा रहा है।",

    "settings.timeFormat.label": "समय का फ़ॉर्मेट",
    "settings.timeFormat.option.system": "सिस्टम डिफ़ॉल्ट",
    "settings.timeFormat.option.12h": "12 घंटे",
    "settings.timeFormat.option.24h": "24 घंटे",
    "settings.timeFormat.preview": "उदाहरण: {example}",

    "time.relative.now": "अभी-अभी",
    "time.relative.minutesAgo": {
      one: "{count} मिनट पहले",
      other: "{count} मिनट पहले",
    },
    "time.relative.hoursAgo": {
      one: "{count} घंटा पहले",
      other: "{count} घंटे पहले",
    },
    "time.relative.daysAgo": {
      one: "{count} दिन पहले",
      other: "{count} दिन पहले",
    },

    "settings.archive.autoArchive.label": "ऑटो-आर्काइव",
    "settings.archive.autoArchive.description":
      "चुने गए दिनों तक कोई सहेजा गया संदेश, रन या नतीजा न होने पर बातचीत आर्काइव हो जाती है। केवल बातचीत खोलकर पढ़ने से समय की गिनती दोबारा शुरू नहीं होती।",
    "settings.archive.after.label": "इतने समय बाद आर्काइव करें",
    "settings.archive.after.option.days": {
      one: "{count} दिन",
      other: "{count} दिन",
    },
    "settings.archive.after.option.custom": "कस्टम",
    "settings.archive.custom.label": "निष्क्रिय दिनों की संख्या",
    "settings.archive.custom.error.empty": "दिनों की संख्या दर्ज करें।",
    "settings.archive.custom.error.notWholeDays": "दशमलव के बिना दिनों की पूरी संख्या दर्ज करें।",
    "settings.archive.custom.error.outOfRange": "{min} से {max} दिनों के बीच चुनें।",
    "settings.archive.autoArchive.saveFailed": "Codevalanche ऑटो-आर्काइव सेटिंग सहेज नहीं सका।",

    "archive.confirm.title": "अभी आर्काइव करना शुरू करें?",
    "archive.confirm.count": {
      one: "अभी {count} बातचीत योग्य है।",
      other: "अभी {count} बातचीत योग्य हैं।",
    },
    "archive.confirm.threshold": {
      one: "हर बातचीत में कम-से-कम {count} दिन से कोई गतिविधि सहेजी नहीं गई है।",
      other: "हर बातचीत में कम-से-कम {count} दिनों से कोई गतिविधि सहेजी नहीं गई है।",
    },
    "archive.confirm.projects": {
      one: "ये {count} प्रोजेक्ट में हैं।",
      other: "ये {count} प्रोजेक्ट में फैली हुई हैं।",
    },
    "archive.confirm.nothingEligible": {
      one: "अभी कोई बातचीत {count} दिन से निष्क्रिय नहीं है, इसलिए इस समय कुछ भी आर्काइव नहीं होगा।",
      other: "अभी कोई बातचीत {count} दिनों से निष्क्रिय नहीं है, इसलिए इस समय कुछ भी आर्काइव नहीं होगा।",
    },
    "archive.confirm.reversible":
      "आप आर्काइव की गई चैट से किसी भी बातचीत को वापस ला सकते हैं। कुछ भी हटाया नहीं जाता और कोई फ़ाइल कहीं और नहीं जाती।",
    "archive.confirm.confirm": "आर्काइव करें",
    "archive.confirm.cancel": "अभी नहीं",
    "archive.sweep.summary": {
      one: "{count} निष्क्रिय बातचीत आर्काइव की गई।",
      other: "{count} निष्क्रिय बातचीत आर्काइव की गईं।",
    },
    "archive.sweep.failures": {
      one: "प्रक्रिया के दौरान {count} बातचीत बदल गई, इसलिए उसे वैसे ही छोड़ दिया गया।",
      other: "प्रक्रिया के दौरान {count} बातचीत बदल गईं, इसलिए उन्हें वैसे ही छोड़ दिया गया।",
    },
    "archive.sweep.undo": "पूर्ववत करें",

    "archive.reason.autoInactive": {
      one: "{count} निष्क्रिय दिन बाद अपने आप आर्काइव किया गया",
      other: "{count} निष्क्रिय दिनों बाद अपने आप आर्काइव किया गया",
    },
    "archive.reason.autoInactiveUnknownDays":
      "निष्क्रिय रहने के कारण अपने आप आर्काइव किया गया। उस समय की सीमा दर्ज नहीं हुई थी।",
    "archive.reason.manual": "आपने आर्काइव किया",
    "archive.reason.unrecorded": "इसे Codevalanche द्वारा कारण दर्ज करना शुरू करने से पहले आर्काइव किया गया था, इसलिए कारण अज्ञात है।",

    "archive.list.search.label": "आर्काइव की गई बातचीत खोजें",
    "archive.list.search.placeholder": "शीर्षक, प्रोजेक्ट, टेक्स्ट या फ़ाइल",
    "archive.list.filter.label": "प्रोजेक्ट",
    "archive.list.filter.all": "सभी प्रोजेक्ट",
    "archive.list.sort.label": "क्रम",
    "archive.list.sort.newest": "सबसे नई",
    "archive.list.sort.oldest": "सबसे पुरानी",
    "archive.list.sort.title": "शीर्षक",
    "archive.list.group.projectless": "बिना प्रोजेक्ट वाले कार्य",
    "archive.list.group.count": {
      one: "{count} बातचीत",
      other: "{count} बातचीत",
    },
    "archive.list.group.collapse": "{group} को समेटें या फैलाएँ",
    "archive.list.row.projectUnavailable": "प्रोजेक्ट उपलब्ध नहीं",
    "archive.list.row.createdAt": "बनाई गई {time}",
    "archive.list.row.archivedAt": "आर्काइव: {time}",
    "archive.list.row.lastChangedAt": "आख़िरी बदलाव: {time}",
    "archive.list.empty": "कोई बातचीत आर्काइव नहीं है।",
    "archive.list.emptySearch": "आपकी खोज से मेल खाने वाली कोई आर्काइव बातचीत नहीं है।",
    "archive.list.selected": {
      one: "{count} चयनित",
      other: "{count} चयनित",
    },
    "archive.list.unarchiveSelected": "चुनी हुई बातचीत वापस लाएँ",
    "archive.list.unarchive": "आर्काइव से निकालें",
    "archive.list.unarchiving": "बहाल किया जा रहा है…",
    "archive.list.refused": {
      one: "प्रोजेक्ट उपलब्ध न होने के कारण {count} बातचीत बहाल नहीं हो सकी।",
      other: "प्रोजेक्ट उपलब्ध न होने के कारण {count} बातचीत बहाल नहीं हो सकीं।",
    },
    "archive.list.loadFailed": "Codevalanche आर्काइव पढ़ नहीं सका।",
    "archive.list.partialLoad": {
      one: "{count} प्रोजेक्ट पढ़ा नहीं जा सका। बाकी सब नीचे दिया गया है।",
      other: "{count} प्रोजेक्ट पढ़े नहीं जा सके। बाकी सब नीचे दिया गया है।",
    },
    "archive.list.loading": "आर्काइव पढ़ा जा रहा है…",

    "settings.updates.automaticDownload.label": "अपने आप अपडेट करें",
    "settings.updates.automaticDownload.descriptionOneClick":
      "सत्यापित Codevalanche अपडेट बैकग्राउंड में डाउनलोड करता है। तैयार अपडेट केवल तब इंस्टॉल होता है जब आप अपडेट सूचना से Codevalanche को रीस्टार्ट करते हैं।",
    "settings.updates.delivery.unavailable": "इस बिल्ड में ऑटोमैटिक अपडेट उपलब्ध नहीं है।",
    "settings.updates.delivery.checking": "ऑटोमैटिक अपडेट की जाँच जारी…",
    "settings.updates.delivery.failed": "Codevalanche ऑटोमैटिक अपडेट की जाँच नहीं कर सका।",

    "language.name.ar": "अरबी (आधुनिक मानक)",
    "language.name.de": "जर्मन",
    "language.name.en": "अंग्रेज़ी",
    "language.name.es": "स्पैनिश",
    "language.name.fr": "फ़्रेंच",
    "language.name.hi": "हिन्दी",
    "language.name.id": "इंडोनेशियाई",
    "language.name.it": "इतालवी",
    "language.name.ja": "जापानी",
    "language.name.ko": "कोरियाई",
    "language.name.pt-BR": "पुर्तगाली (ब्राज़ील)",
    "language.name.ro": "रोमानियाई",
    "language.name.ru": "रूसी",
    "language.name.ta": "तमिल",
    "language.name.tr": "तुर्की",
    "language.name.vi": "वियतनामी",
    "language.name.zh-Hans": "चीनी (सरलीकृत)",
    "language.name.zh-Hant": "चीनी (पारंपरिक)",
  },
}

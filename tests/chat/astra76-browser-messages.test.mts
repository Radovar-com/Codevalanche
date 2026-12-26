import assert from "node:assert/strict"
import test from "node:test"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import { getCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import type { CodevalancheUiLocaleTag } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const locales = ["en", "ar", "de", "es", "fr", "hi", "id", "it", "ja", "ko", "pt-BR", "ro", "ru", "ta", "tr", "vi", "zh-Hans", "zh-Hant"] as const satisfies readonly CodevalancheUiLocaleTag[]

// A recovery must tell the reader what to do in their chosen language.
const recovery: Record<CodevalancheUiLocaleTag, RegExp> = {
  en: /(?<!\p{L})(?:Open|Reload|Ask|Get|Pair|Choose|Check|Reconnect|Close)(?!\p{L})/u,
  ar: /(?:افتح|أعد|اطلب|احصل|أقرن|اختر|تحقق|أغلق)/u,
  de: /(?<!\p{L})(?:Öffne|Lade|Bitte|Hole|Kopple|Wähle|Prüfe|Verbinde|Schließe)(?!\p{L})/u,
  es: /(?<!\p{L})(?:Abre|Recarga|Pide|Obtén|Vincula|Elige|Comprueba|Vuelve|Cierra)(?!\p{L})/u,
  fr: /(?<!\p{L})(?:Ouvrez|Rechargez|Demandez|Récupérez|Associez|Choisissez|Vérifiez|Reconnectez|Fermez)(?!\p{L})/u,
  hi: /(?:खोलें|लोड करें|कहें|लें|जोड़ें|पेयर करें|चुनें|जाँचें|बंद करें)/u,
  id: /(?<!\p{L})(?:Buka|Muat|Minta|Ambil|Sandingkan|Pilih|Periksa|Hubungkan|Tutup)(?!\p{L})/u,
  it: /(?<!\p{L})(?:Apri|Ricarica|Chiedi|Ottieni|Associa|Scegli|Verifica|Riconnetti|Chiudi)(?!\p{L})/u,
  ja: /(?:開いて|再読み込み|依頼|取得|ペアリングして|選んで|確認して|接続して|閉じて)/u,
  ko: /(?:여세요|새로고침|요청하세요|받아|페어링하세요|선택하세요|확인|연결하세요|닫고)/u,
  "pt-BR": /(?<!\p{L})(?:Abra|Recarregue|Peça|Obtenha|Pareie|Escolha|Verifique|Reconecte|Feche)(?!\p{L})/u,
  ro: /(?<!\p{L})(?:Deschide|Reîncarcă|Cere|Ia|Asociază|Alege|Verifică|Reconectează|Închide)(?!\p{L})/u,
  ru: /(?:Откройте|Перезагрузите|Попросите|Получите|Выполните|Выберите|Проверьте|Подключитесь|Закройте)/u,
  ta: /(?:திறக்கவும்|திறந்து|ஏற்றவும்|கேட்கவும்|சொல்லவும்|பெற்று|பெறவும்|இணைக்கவும்|தேர்ந்தெடுக்கவும்|சரிபார்த்து|சரிபார்க்கவும்|மூடி)/u,
  tr: /(?:açın|yenileyin|isteyin|alın|eşleştirin|seçin|kontrol edin|bağlanın|kapatıp)/u,
  vi: /(?:Mở|Tải lại|Nhờ|Lấy|Ghép nối|Chọn|Kiểm tra|Kết nối lại|Đóng)/u,
  "zh-Hans": /(?:打开|重新加载|联系|获取|配对|选择|检查|重新连接|关闭)/u,
  "zh-Hant": /(?:開啟|重新載入|聯絡|取得|配對|選擇|檢查|重新連線|關閉)/u,
}

// Literal support codes describe distinct user-visible failures; none are
// generated from transport exceptions or server identifiers.
const failures = [
  ["pcSettingUnavailable", "CV-BROWSER-001", /only available on the PC/u],
  ["configError", "CV-BROWSER-002", /settings could not be loaded/u],
  ["configRequired", "CV-BROWSER-003", /access is not set up/u],
  ["pairingFailed", "CV-BROWSER-004", /Pairing failed/u],
  ["revokedHelp", "CV-BROWSER-005", /access was removed/u],
  ["pairingIncomplete", "CV-BROWSER-006", /Pairing was not completed/u],
  ["noSavedPairing", "CV-BROWSER-007", /no saved pairing/u],
  ["connectFailed", "CV-BROWSER-008", /Could not connect to the PC/u],
  ["revokeFailed", "CV-BROWSER-009", /Could not remove this browser/u],
  ["accessRevoked", "CV-BROWSER-010", /access was removed/u],
  ["pcUnavailable", "CV-BROWSER-011", /PC connection is unavailable/u],
  ["forgetPcFailed", "CV-BROWSER-012", /Could not forget this PC/u],
  ["composerUnavailable", "CV-BROWSER-013", /message preferences are unavailable/u],
  ["viewerPreferencesReadFailed", "CV-BROWSER-014", /Browser preferences could not be read/u],
  ["viewerPreferencesSaveFailed", "CV-BROWSER-015", /Browser preferences could not be saved/u],
] as const

for (const [suffix, code, englishCause] of failures) {
  test(`${code} ${suffix}: localized cause, recovery and support code reach the viewer`, () => {
    const key = `browserRemote.${suffix}`
    const english = createCodevalancheTranslator("en").t(key)
    const defects: string[] = []
    for (const locale of locales) {
      const raw = getCodevalancheLocaleBundle(locale)?.messages[key]
      const rendered = createCodevalancheTranslator(locale).t(key)
      if (typeof raw !== "string" || raw !== rendered) defects.push(`${locale}: missing direct translation`)
      if (!rendered.endsWith(`[${code}]`)) defects.push(`${locale}: missing ${code}`)
      const body = rendered.replace(/\s*\[CV-BROWSER-\d{3}\]$/u, "")
      if (!recovery[locale].test(body)) defects.push(`${locale}: no localized recovery action`)
      if (!recovery[locale].test(body.split(/[.!。।]/u)[0] ?? "")) defects.push(`${locale}: recovery action must come first`)
      if ((body.match(/[.!。।]/gu) ?? []).length < 2) defects.push(`${locale}: missing cause or recovery sentence`)
      if (locale !== "en" && rendered === english) defects.push(`${locale}: English fallback`)
      if (/(?:https?:|wss?:|relay|allowed origin|stack trace|browser_remote_|\b(?:HTTP|JSON|API|IPC)\b)/iu.test(body)) defects.push(`${locale}: technical details in visible copy`)
    }
    assert.match(english, englishCause)
    assert.deepEqual(defects, [], `${key}: ${defects.join("; ")}`)
  })
}

for (const [mode, code] of [["read", "CV-BROWSER-014"], ["save", "CV-BROWSER-015"]] as const) {
  test(`${code} mounted viewer ${mode} failure follows the selected language and keeps storage details private`, async t => {
    const script = await buildCodevalancheChromiumBundle({
      stubsByModule: {
        "lib/localization/codevalancheLocalizationRuntime": `const React=require('react');const{createCodevalancheTranslator}=require('@/lib/localization/codevalancheLocaleMessages');const{loadCodevalancheLocaleBundle}=require('@/lib/localization/codevalancheLocaleBundleRegistry');let snapshot={translator:createCodevalancheTranslator('en'),systemLocales:['en']};const listeners=new Set();exports.useCodevalancheLocalization=()=>React.useSyncExternalStore(f=>{listeners.add(f);return()=>listeners.delete(f)},()=>snapshot,()=>snapshot);exports.useCodevalancheTextDirection=()=> 'ltr';exports.getCodevalancheLocalizationSnapshot=()=>snapshot;exports.fixtureSetLocale=async locale=>{await loadCodevalancheLocaleBundle(locale);snapshot={translator:createCodevalancheTranslator(locale),systemLocales:[locale]};listeners.forEach(f=>f())};`,
      },
      entry: `
        import React from 'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';
        import{BrowserRemoteGeneralSettings}from'@/app/browser-remote/_components/BrowserRemoteGeneralSettings';
        import{createBrowserRemoteViewerPreferencesStore}from'@/lib/browser-remote/browserRemoteViewerPreferences';
        import{fixtureSetLocale}from'@/lib/localization/codevalancheLocalizationRuntime';
        const mode=${JSON.stringify(mode)};const fail=()=>{throw Error('QuotaExceededError private-file-path secret-token')};
        const store=createBrowserRemoteViewerPreferencesStore({getItem:()=>mode==='read'?fail():null,setItem:fail});
        if(mode==='save')store.saveLocalization({...store.getSnapshot().localization,uiLocale:'ro'});
        window.__locale=fixtureSetLocale;(async()=>{await fixtureSetLocale('ro');flushSync(()=>createRoot(document.getElementById('root')).render(<BrowserRemoteGeneralSettings policy={{platform:'browser',pcSections:[]}} viewer={{...store.getSnapshot(),onLocalizationChange:store.saveLocalization}} pcName={null} composer={null} pcWritable={false} pcSaving={false} pcError={null} onComposerChange={()=>{throw Error('PC write forbidden')}}/>));window.__ready=true})();
      `,
    })
    const { page, errors } = await openCodevalancheChromiumBundle(t, script)
    const romanian = await page.getByRole("alert").innerText()
    assert.match(romanian, /Preferințele browserului nu au putut fi/u)
    // Since 8 Nov (835a934554) support codes stay in the catalog and are never shown.
    assert.doesNotMatch(romanian, new RegExp(`\\[${code}\\]`, "u"))
    assert.doesNotMatch(romanian, /Could not|QuotaExceededError|private-file-path|secret-token/u)
    await page.evaluate(() => (window as typeof window & { __locale(locale: string): Promise<void> }).__locale("ja"))
    const japanese = await page.getByRole("alert").innerText()
    assert.match(japanese, /ブラウザーの設定/u)
    assert.doesNotMatch(japanese, new RegExp(`\\[${code}\\]`, "u"))
    assert.doesNotMatch(japanese, /Could not|QuotaExceededError|private-file-path|secret-token/u)
    assert.deepEqual(errors, [])
  })
}

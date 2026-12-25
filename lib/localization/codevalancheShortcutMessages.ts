import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"
import { getCodevalancheLocalizationSnapshot } from "./codevalancheLocalizationRuntime.ts"

const messages = {
  ar: ["تعذّر حفظ الاختصار. حاول مرة أخرى.", "تستخدم الطرفية هذه المفاتيح. اختر اختصارًا آخر أو غيّر الشرط."],
  de: ["Das Kürzel konnte nicht gespeichert werden. Versuche es erneut.", "Das Terminal belegt diese Tasten. Ändere das Kürzel oder die Bedingung."],
  en: ["Could not save the shortcut. Try again.", "The terminal uses these keys. Choose another shortcut or change the condition."],
  es: ["No se pudo guardar el atajo. Inténtalo de nuevo.", "El terminal usa estas teclas. Elige otro atajo o cambia la condición."],
  fr: ["Impossible d’enregistrer le raccourci. Réessayez.", "Le terminal utilise ces touches. Choisissez un autre raccourci ou modifiez la condition."],
  hi: ["शॉर्टकट सहेजा नहीं जा सका। फिर से कोशिश करें।", "टर्मिनल इन कुंजियों का इस्तेमाल करता है। दूसरा शॉर्टकट चुनें या शर्त बदलें।"],
  id: ["Pintasan gagal disimpan. Coba lagi.", "Terminal menggunakan tombol ini. Pilih pintasan lain atau ubah syaratnya."],
  it: ["Impossibile salvare la scorciatoia. Riprova.", "Il terminale usa questi tasti. Scegli un’altra scorciatoia o cambia la condizione."],
  ja: ["ショートカットを保存できませんでした。もう一度お試しください。", "ターミナルがこのキーを使用します。別のショートカットを選ぶか、条件を変更してください。"],
  ko: ["단축키를 저장하지 못했습니다. 다시 시도하세요.", "터미널에서 이 키를 사용합니다. 다른 단축키를 선택하거나 조건을 변경하세요."],
  "pt-BR": ["Não foi possível salvar o atalho. Tente novamente.", "O terminal usa essas teclas. Escolha outro atalho ou mude a condição."],
  ro: ["Nu am putut salva comanda rapidă. Încearcă din nou.", "Terminalul folosește aceste taste. Alege altă combinație sau schimbă condiția."],
  ru: ["Не удалось сохранить сочетание клавиш. Повторите попытку.", "Терминал использует эти клавиши. Выберите другое сочетание или измените условие."],
  ta: ["குறுக்குவழியைச் சேமிக்க முடியவில்லை. மீண்டும் முயற்சிக்கவும்.", "டெர்மினல் இந்த விசைகளைப் பயன்படுத்துகிறது. வேறு குறுக்குவழியைத் தேர்ந்தெடுக்கவும் அல்லது நிபந்தனையை மாற்றவும்."],
  tr: ["Kısayol kaydedilemedi. Yeniden deneyin.", "Terminal bu tuşları kullanıyor. Başka bir kısayol seçin veya koşulu değiştirin."],
  vi: ["Không thể lưu phím tắt. Hãy thử lại.", "Terminal dùng các phím này. Hãy chọn phím tắt khác hoặc đổi điều kiện."],
  "zh-Hans": ["无法保存快捷键。请重试。", "终端会使用这些按键。请选择其他快捷键或更改条件。"],
  "zh-Hant": ["無法儲存快速鍵。請再試一次。", "終端機會使用這些按鍵。請選擇其他快速鍵或變更條件。"],
} satisfies Record<CodevalancheUiLocaleTag, readonly [saveFailed: string, terminalConflict: string]>

export function shortcutMessages(locale = getCodevalancheLocalizationSnapshot().resolution.resolvedLocale) {
  const [saveFailed, terminalConflict] = messages[locale]
  return { saveFailed, terminalConflict }
}

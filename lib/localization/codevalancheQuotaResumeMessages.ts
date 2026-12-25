import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

// The reset is a lower bound. Readiness is checked again by the background worker.
export const QUOTA_RESUME_MESSAGES = {
  ar: "ستتم إعادة المحاولة تلقائيًا بدءًا من {time}.",
  de: "Automatischer neuer Versuch frühestens ab {time}.",
  en: "Automatic retry no earlier than {time}.",
  es: "Reintento automático a partir de {time}.",
  fr: "Nouvelle tentative automatique au plus tôt le {time}.",
  hi: "{time} से पहले अपने आप दोबारा कोशिश नहीं होगी।",
  id: "Percobaan ulang otomatis paling cepat pada {time}.",
  it: "Nuovo tentativo automatico a partire da {time}.",
  ja: "{time} 以降に自動で再試行します。",
  ko: "{time} 이후에 자동으로 다시 시도합니다.",
  "pt-BR": "Nova tentativa automática a partir de {time}.",
  ro: "Reluare automată cel mai devreme pe {time}.",
  ru: "Автоматическая повторная попытка не ранее {time}.",
  ta: "தானியங்கி மறுமுயற்சி {time}-க்கு முன் நடக்காது.",
  tr: "Otomatik yeniden deneme en erken {time} tarihinde yapılır.",
  vi: "Tự động thử lại sớm nhất vào {time}.",
  "zh-Hans": "最早于 {time} 自动重试。",
  "zh-Hant": "最早於 {time} 自動重試。",
} as const satisfies Record<CodevalancheUiLocaleTag, string>

// The provider reported a limit. Passing the reset time never proves readiness.
export const QUOTA_PAUSE_STATUS = {
  ar: ["تم رصد الحد في {time}.", "موعد إعادة التعيين المعلن {time}. الاستئناف التلقائي ينتظر توفر الحساب نفسه.", "لا يوجد موعد للاستئناف التلقائي."],
  de: ["Limit um {time} erkannt.", "Gemeldete Rücksetzung um {time}. Automatische Fortsetzung, sobald dasselbe Konto verfügbar ist.", "Kein Termin für die automatische Fortsetzung."],
  en: ["Limit observed at {time}.", "Reported reset at {time}. Automatic retry waits for the same account to be available.", "No automatic retry time is available."],
  es: ["Límite detectado el {time}.", "Restablecimiento indicado para el {time}. El reintento automático espera a que la misma cuenta esté disponible.", "No hay hora de reintento automático."],
  fr: ["Limite constatée le {time}.", "Réinitialisation annoncée pour le {time}. La reprise automatique attend que le même compte soit disponible.", "Aucune heure de reprise automatique disponible."],
  hi: ["{time} पर सीमा दर्ज हुई।", "रीसेट का बताया गया समय {time} था। उसी खाते के उपलब्ध होने पर अपने आप फिर से कोशिश होगी।", "अपने आप फिर से कोशिश करने का समय उपलब्ध नहीं है।"],
  id: ["Batas terdeteksi pada {time}.", "Waktu reset yang dilaporkan {time}. Percobaan ulang otomatis menunggu akun yang sama tersedia.", "Waktu percobaan ulang otomatis belum tersedia."],
  it: ["Limite rilevato il {time}.", "Azzeramento indicato per il {time}. Il nuovo tentativo automatico attende che lo stesso account sia disponibile.", "Orario del nuovo tentativo automatico non disponibile."],
  ja: ["{time} に上限を確認しました。", "報告されたリセット時刻は {time} です。同じアカウントが利用可能になるまで自動再試行を待機します。", "自動再試行の時刻は未定です。"],
  ko: ["{time}에 한도가 감지되었습니다.", "안내된 초기화 시각은 {time}입니다. 같은 계정을 사용할 수 있을 때까지 자동 재시도를 기다립니다.", "자동 재시도 시각을 알 수 없습니다."],
  "pt-BR": ["Limite detectado em {time}.", "Redefinição informada para {time}. A nova tentativa automática aguarda a disponibilidade da mesma conta.", "Sem horário para a nova tentativa automática."],
  ro: ["Limită constatată la {time}.", "Resetare anunțată pentru {time}. Reluarea automată așteaptă ca același cont să fie disponibil.", "Nu există o oră pentru reluarea automată."],
  ru: ["Лимит зафиксирован {time}.", "Заявленное время сброса — {time}. Автоматический повтор ждёт доступности того же аккаунта.", "Время автоматического повтора неизвестно."],
  ta: ["வரம்பு கவனிக்கப்பட்ட நேரம்: {time}.", "தெரிவிக்கப்பட்ட மீட்டமைப்பு நேரம்: {time}. அதே கணக்கு கிடைக்கும் வரை தானியங்கி மறுமுயற்சி காத்திருக்கும்.", "தானியங்கி மறுமுயற்சிக்கான நேரம் கிடைக்கவில்லை."],
  tr: ["Sınır {time} tarihinde algılandı.", "Bildirilen sıfırlama zamanı {time}. Otomatik yeniden deneme için aynı hesabın kullanılabilir olması bekleniyor.", "Otomatik yeniden deneme zamanı bilinmiyor."],
  vi: ["Đã ghi nhận giới hạn lúc {time}.", "Thời điểm đặt lại được báo là {time}. Hệ thống chờ cùng tài khoản đó khả dụng để tự động thử lại.", "Chưa có thời gian tự động thử lại."],
  "zh-Hans": ["于 {time} 检测到限额。", "报告的重置时间为 {time}。正在等待同一账户可用后自动重试。", "暂无自动重试时间。"],
  "zh-Hant": ["於 {time} 偵測到用量上限。", "回報的重設時間為 {time}。正在等待同一帳戶可用後自動重試。", "尚無自動重試時間。"],
} as const satisfies Record<CodevalancheUiLocaleTag, readonly [string, string, string]>

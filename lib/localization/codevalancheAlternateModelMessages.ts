import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

export const ALTERNATE_MODEL_MESSAGES = {
  ar: ["بلغ مزوّد الذكاء الاصطناعي حد الاستخدام. يمكنك متابعة المهمة نفسها بكل سياقها باستخدام نموذج متصل آخر.", "المتابعة باستخدام {model}"],
  de: ["Der KI-Anbieter hat das Nutzungslimit erreicht. Du kannst dieselbe Aufgabe mit dem gesamten Kontext mit einem anderen verbundenen Modell fortsetzen.", "Mit {model} fortfahren"],
  en: ["The AI provider has reached its usage limit. You can continue the same task with all its context using another connected model.", "Continue with {model}"],
  es: ["El proveedor de IA ha alcanzado su límite de uso. Puedes continuar la misma tarea con todo su contexto usando otro modelo conectado.", "Continuar con {model}"],
  fr: ["Le fournisseur d’IA a atteint sa limite d’utilisation. Vous pouvez poursuivre la même tâche avec tout son contexte en utilisant un autre modèle connecté.", "Continuer avec {model}"],
  hi: ["AI प्रदाता की उपयोग सीमा पूरी हो गई है। आप किसी अन्य जुड़े हुए मॉडल के साथ पूरा संदर्भ रखते हुए वही कार्य जारी रख सकते हैं।", "{model} के साथ जारी रखें"],
  id: ["Penyedia AI telah mencapai batas penggunaan. Anda dapat melanjutkan tugas yang sama dengan seluruh konteksnya menggunakan model lain yang sudah terhubung.", "Lanjutkan dengan {model}"],
  it: ["Il fornitore di IA ha raggiunto il limite di utilizzo. Puoi continuare la stessa attività con tutto il contesto usando un altro modello connesso.", "Continua con {model}"],
  ja: ["AIプロバイダーの利用上限に達しました。接続済みの別のモデルで、すべてのコンテキストを引き継いで同じタスクを続行できます。", "{model}で続行"],
  ko: ["AI 제공업체의 사용량 한도에 도달했습니다. 연결된 다른 모델로 전체 컨텍스트를 유지하면서 같은 작업을 계속할 수 있습니다.", "{model}(으)로 계속"],
  "pt-BR": ["O provedor de IA atingiu o limite de uso. Você pode continuar a mesma tarefa com todo o contexto usando outro modelo conectado.", "Continuar com {model}"],
  ro: ["Furnizorul AI a atins limita de utilizare. Poți continua aceeași sarcină, cu tot contextul, folosind alt model deja conectat.", "Continuă cu {model}"],
  ru: ["Достигнут лимит использования провайдера ИИ. Вы можете продолжить ту же задачу со всем контекстом, используя другую подключённую модель.", "Продолжить с {model}"],
  ta: ["AI வழங்குநர் அதன் பயன்பாட்டு வரம்பை எட்டிவிட்டது. இணைக்கப்பட்ட மற்றொரு மாடல் மூலம் அதே பணியை அதன் முழுச் சூழலுடன் தொடரலாம்.", "{model} மூலம் தொடரவும்"],
  tr: ["Yapay zekâ sağlayıcısının kullanım sınırına ulaşıldı. Bağlı başka bir modelle tüm bağlamı koruyarak aynı göreve devam edebilirsiniz.", "{model} ile devam et"],
  vi: ["Nhà cung cấp AI đã đạt giới hạn sử dụng. Bạn có thể tiếp tục cùng tác vụ với toàn bộ ngữ cảnh bằng một mô hình khác đã kết nối.", "Tiếp tục với {model}"],
  "zh-Hans": ["AI 提供商已达到用量限额。你可以使用另一个已连接的模型，保留全部上下文继续同一任务。", "使用 {model} 继续"],
  "zh-Hant": ["AI 供應商已達用量上限。你可以使用另一個已連接的模型，保留完整上下文繼續同一項任務。", "使用 {model} 繼續"],
} as const satisfies Record<CodevalancheUiLocaleTag, readonly [string, string]>

export function alternateModelCopy(locale: CodevalancheUiLocaleTag, model: string) {
  const [message, button] = ALTERNATE_MODEL_MESSAGES[locale]
  return { message, button: button.replace("{model}", () => model), refused: ALTERNATE_MODEL_REFUSALS[locale] }
}

export const ALTERNATE_MODEL_REFUSALS = {
  ar: "لم تبدأ المتابعة. تم الاحتفاظ بالمهمة وسياقها. تحقّق من توفر النموذج ومن قدرته على استيعاب السياق الكامل، ثم حاول مجددًا.",
  de: "Die Fortsetzung wurde nicht gestartet. Aufgabe und Kontext bleiben erhalten. Prüfe, ob das Modell verfügbar ist und den gesamten Kontext aufnehmen kann, und versuche es erneut.",
  en: "Continuation did not start. Your task and context are preserved. Check that the model is available and can accept the complete context, then try again.",
  es: "La continuación no se inició. La tarea y el contexto se conservan. Comprueba que el modelo esté disponible y admita todo el contexto, e inténtalo de nuevo.",
  fr: "La poursuite de la tâche n’a pas démarré. Votre tâche et son contexte sont conservés. Vérifiez que le modèle est disponible et peut recevoir tout le contexte, puis réessayez.",
  hi: "कार्य आगे जारी नहीं हुआ। आपका कार्य और संदर्भ सुरक्षित हैं। जाँचें कि मॉडल उपलब्ध है और पूरा संदर्भ स्वीकार कर सकता है, फिर दोबारा कोशिश करें।",
  id: "Tugas belum dilanjutkan. Tugas dan konteks Anda tetap tersimpan. Pastikan model tersedia dan dapat menerima seluruh konteks, lalu coba lagi.",
  it: "La continuazione non è stata avviata. L’attività e il contesto sono conservati. Verifica che il modello sia disponibile e possa ricevere l’intero contesto, poi riprova.",
  ja: "続行を開始できませんでした。タスクとコンテキストは保持されています。モデルが利用可能で、すべてのコンテキストを受け取れることを確認し、もう一度お試しください。",
  ko: "작업을 계속하지 못했습니다. 작업과 컨텍스트는 보존되어 있습니다. 모델을 사용할 수 있고 전체 컨텍스트를 수용할 수 있는지 확인한 후 다시 시도하세요.",
  "pt-BR": "A continuação não foi iniciada. Sua tarefa e o contexto foram preservados. Verifique se o modelo está disponível e pode receber todo o contexto e tente novamente.",
  ro: "Continuarea nu a pornit. Sarcina și contextul sunt păstrate. Verifică dacă modelul este disponibil și poate primi întregul context, apoi încearcă din nou.",
  ru: "Продолжение не запущено. Задача и контекст сохранены. Убедитесь, что модель доступна и может принять весь контекст, затем повторите попытку.",
  ta: "தொடர்ச்சி தொடங்கவில்லை. உங்கள் பணியும் சூழலும் பாதுகாக்கப்பட்டுள்ளன. மாடல் கிடைக்கிறதா, முழுச் சூழலையும் ஏற்க முடியுமா எனச் சரிபார்த்து, மீண்டும் முயற்சிக்கவும்.",
  tr: "Devam işlemi başlatılamadı. Göreviniz ve bağlamı korundu. Modelin kullanılabilir olduğunu ve tüm bağlamı kabul edebildiğini kontrol edip yeniden deneyin.",
  vi: "Chưa thể tiếp tục. Tác vụ và ngữ cảnh của bạn vẫn được giữ lại. Hãy kiểm tra xem mô hình có sẵn và có thể nhận toàn bộ ngữ cảnh hay không, rồi thử lại.",
  "zh-Hans": "未能开始继续执行。任务和上下文已保留。请确认模型可用且能接收完整上下文，然后重试。",
  "zh-Hant": "未能開始繼續執行。任務和上下文已保留。請確認模型可用且能接收完整上下文，然後重試。",
} as const satisfies Record<CodevalancheUiLocaleTag, string>

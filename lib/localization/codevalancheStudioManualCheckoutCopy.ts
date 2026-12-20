import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog"

const notices = {
  ar: "لا يدعم المحرّك الأصلي بعد تشغيل Codex وClaude يدويًا في نسخة عمل منفصلة.",
  de: "Die native Engine unterstützt den manuellen Start von Codex und Claude in einem separaten Arbeitsverzeichnis noch nicht.",
  en: "The native engine can’t yet start Codex or Claude manually in a separate worktree.",
  es: "El motor nativo aún no permite iniciar Codex o Claude manualmente en una copia de trabajo independiente.",
  fr: "Le moteur natif ne permet pas encore de démarrer Codex ou Claude manuellement dans une copie de travail séparée.",
  hi: "नेटिव इंजन अभी अलग वर्कट्री में Codex या Claude को मैन्युअल रूप से शुरू नहीं कर सकता।",
  id: "Mesin bawaan belum mendukung peluncuran manual Codex atau Claude di salinan kerja terpisah.",
  it: "Il motore nativo non supporta ancora l’avvio manuale di Codex o Claude in una copia di lavoro separata.",
  ja: "ネイティブエンジンは、別の作業ツリーでの Codex や Claude の手動起動にまだ対応していません。",
  ko: "네이티브 엔진에서는 아직 별도 작업 트리에서 Codex나 Claude를 수동으로 시작할 수 없습니다.",
  "pt-BR": "O mecanismo nativo ainda não permite iniciar o Codex ou o Claude manualmente em uma cópia de trabalho separada.",
  ro: "Motorul nativ încă nu poate porni manual Codex sau Claude într-o copie de lucru separată.",
  ru: "Встроенный движок пока не поддерживает ручной запуск Codex или Claude в отдельной рабочей копии.",
  tr: "Yerel motor henüz Codex veya Claude’u ayrı bir çalışma kopyasında elle başlatamıyor.",
  vi: "Bộ máy gốc chưa hỗ trợ khởi chạy thủ công Codex hoặc Claude trong bản sao làm việc riêng.",
  "zh-Hans": "原生引擎暂不支持在独立工作树中手动启动 Codex 或 Claude。",
  "zh-Hant": "原生引擎尚不支援在獨立工作樹中手動啟動 Codex 或 Claude。",
} satisfies Record<CodevalancheUiLocaleTag, string>

export function manualCheckoutNotice(locale: CodevalancheUiLocaleTag) {
  return notices[locale]
}

const recovery = {
  ar: { message: "لا يمكن بدء التشغيل يدويًا في نسخة العمل المحفوظة هذه. يمكنك استخدام مجلد المشروع لهذه المهمة.", action: "استخدام مجلد المشروع" },
  de: { message: "Ein manueller Start in dieser gespeicherten Arbeitskopie ist nicht möglich. Du kannst für diese Aufgabe den Projektordner verwenden.", action: "Projektordner verwenden" },
  en: { message: "Manual launch is unavailable in this saved worktree. You can use the project folder for this task.", action: "Use project folder" },
  es: { message: "No se puede iniciar manualmente en esta copia de trabajo guardada. Puedes usar la carpeta del proyecto para esta tarea.", action: "Usar la carpeta del proyecto" },
  fr: { message: "Le démarrage manuel dans cette copie de travail enregistrée est indisponible. Vous pouvez utiliser le dossier du projet pour cette tâche.", action: "Utiliser le dossier du projet" },
  hi: { message: "इस सहेजी गई वर्कट्री में मैन्युअल रूप से शुरू नहीं किया जा सकता। इस काम के लिए प्रोजेक्ट फ़ोल्डर का उपयोग कर सकते हैं।", action: "प्रोजेक्ट फ़ोल्डर इस्तेमाल करें" },
  id: { message: "Tugas tidak dapat dimulai secara manual di salinan kerja yang tersimpan ini. Anda dapat menggunakan folder proyek untuk tugas ini.", action: "Gunakan folder proyek" },
  it: { message: "L’avvio manuale in questa copia di lavoro salvata non è disponibile. Puoi usare la cartella del progetto per questa attività.", action: "Usa la cartella del progetto" },
  ja: { message: "保存した作業ツリーでは手動で開始できません。このタスクにはプロジェクトフォルダーを使用できます。", action: "プロジェクトフォルダーを使う" },
  ko: { message: "저장된 이 작업 트리에서는 수동으로 시작할 수 없습니다. 이 작업에 프로젝트 폴더를 사용할 수 있습니다.", action: "프로젝트 폴더 사용" },
  "pt-BR": { message: "Não é possível iniciar manualmente nesta cópia de trabalho salva. Você pode usar a pasta do projeto para esta tarefa.", action: "Usar a pasta do projeto" },
  ro: { message: "Pornirea manuală în copia de lucru salvată nu este disponibilă. Poți folosi folderul proiectului pentru această sarcină.", action: "Folosește folderul proiectului" },
  ru: { message: "В сохранённой рабочей копии ручной запуск недоступен. Для этой задачи можно использовать папку проекта.", action: "Использовать папку проекта" },
  tr: { message: "Kaydedilen çalışma kopyasında elle başlatma kullanılamıyor. Bu görev için proje klasörünü kullanabilirsiniz.", action: "Proje klasörünü kullan" },
  vi: { message: "Không thể khởi chạy thủ công trong bản làm việc đã lưu này. Bạn có thể dùng thư mục dự án cho tác vụ này.", action: "Dùng thư mục dự án" },
  "zh-Hans": { message: "无法在已保存的工作树中手动启动。你可以为此任务使用项目文件夹。", action: "使用项目文件夹" },
  "zh-Hant": { message: "無法在已儲存的工作樹中手動啟動。你可以為此任務使用專案資料夾。", action: "使用專案資料夾" },
} satisfies Record<CodevalancheUiLocaleTag, { message: string; action: string }>

export function manualCheckoutRecovery(locale: CodevalancheUiLocaleTag) {
  return recovery[locale]
}

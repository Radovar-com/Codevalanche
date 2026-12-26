import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog"

const copy = {
  "ar": ["راجع البلاغ. يبدأ العمل عند الإرسال فقط.", "افتح المهمة الحالية لإضافة التفاصيل", "اختر المشروع المطابق وحده.", "أعد إنتاج المشكلة باختبار واقترح إصلاحًا محليًا. اذكر نتائج الاختبارات ولا تنشر شيئًا.", "إزالة البلاغ"],
  "de": ["Meldung prüfen. Erst Senden startet die Aufgabe.", "Bestehende Aufgabe ergänzen", "Wähle nur das passende Projekt aus.", "Reproduziere den Fehler mit einem Test und schlage eine lokale Korrektur vor. Nenne die Testergebnisse. Veröffentliche nichts.", "Meldung entfernen"],
  "en": ["Review the report. Only Send starts work.", "Open the existing task to add details", "Select only the matching project.", "Reproduce the issue with a test and propose a local fix. Report test results. Do not publish anything.", "Remove report"],
  "es": ["Revisa el aviso. Solo Enviar inicia el trabajo.", "Abrir la tarea existente para añadir detalles", "Selecciona solo el proyecto correspondiente.", "Reproduce el problema con una prueba y propón una solución local. Indica los resultados. No publiques nada.", "Quitar aviso"],
  "fr": ["Vérifiez le signalement. Seul l’envoi lance le travail.", "Compléter la tâche existante", "Sélectionnez uniquement le projet correspondant.", "Reproduis le problème avec un test et propose un correctif local. Indique les résultats. Ne publie rien.", "Retirer le signalement"],
  "hi": ["रिपोर्ट जाँचें। भेजने पर ही काम शुरू होगा।", "विवरण जोड़ने के लिए मौजूदा कार्य खोलें", "केवल संबंधित प्रोजेक्ट चुनें।", "टेस्ट से समस्या दोहराएँ और स्थानीय सुधार सुझाएँ। नतीजे बताएँ। कुछ प्रकाशित न करें।", "रिपोर्ट हटाएँ"],
  "id": ["Tinjau laporan. Pekerjaan dimulai saat dikirim.", "Buka tugas yang ada untuk menambah detail", "Pilih hanya proyek yang sesuai.", "Reproduksi masalah dengan pengujian dan usulkan perbaikan lokal. Laporkan hasil uji. Jangan terbitkan apa pun.", "Hapus laporan"],
  "it": ["Controlla la segnalazione. Solo «Invia» avvia il lavoro.", "Apri l’attività esistente per aggiungere dettagli", "Seleziona solo il progetto corrispondente.", "Riproduci il problema con un test e proponi una correzione locale. Riporta i risultati. Non pubblicare nulla.", "Rimuovi segnalazione"],
  "ja": ["報告を確認してください。送信すると作業を開始します。", "既存のタスクを開いて詳細を追加", "該当するプロジェクトだけを選択してください。", "テストで問題を再現し、ローカルでの修正案とテスト結果を示してください。公開は禁止です。", "報告を削除"],
  "ko": ["신고 내용을 확인하세요. 전송해야 작업이 시작됩니다.", "기존 작업을 열어 세부 정보 추가", "해당 프로젝트만 선택하세요.", "테스트로 문제를 재현하고 로컬 수정안을 제안하세요. 테스트 결과를 보고하고 아무것도 게시하지 마세요.", "신고 제거"],
  "pt-BR": ["Revise o relato. O trabalho só começa ao enviar.", "Abrir tarefa existente para adicionar detalhes", "Selecione apenas o projeto correspondente.", "Reproduza o problema com um teste e proponha uma correção local. Informe os resultados. Não publique nada.", "Remover relato"],
  "ro": ["Verifică sesizarea. Lucrul începe doar când apeși Trimite.", "Deschide sarcina existentă pentru completări", "Alege doar proiectul corespunzător.", "Reprodu problema printr-un test și propune o remediere locală. Arată rezultatele testelor. Nu publica nimic.", "Elimină sesizarea"],
  "ru": ["Проверьте обращение. Работа начнётся только после отправки.", "Открыть задачу и добавить подробности", "Выберите только соответствующий проект.", "Воспроизведи проблему тестом и предложи локальное исправление. Покажи результаты тестов. Ничего не публикуй.", "Убрать обращение"],
  "ta": ["அறிக்கையை மதிப்பாய்வு செய்யவும். “அனுப்பவும்” மட்டுமே வேலையைத் தொடங்கும்.", "விவரங்களைச் சேர்க்க ஏற்கெனவே உள்ள பணியைத் திறக்கவும்", "பொருந்தும் புராஜெக்ட்டை மட்டும் தேர்ந்தெடுக்கவும்.", "ஒரு சோதனை மூலம் சிக்கலை மீண்டும் உருவாக்கி, உள்ளூர் திருத்தத்தை முன்மொழி. சோதனை முடிவுகளைத் தெரிவி. எதையும் வெளியிடாதே.", "அறிக்கையை அகற்றவும்"],
  "tr": ["Bildirimi inceleyin. Çalışma yalnızca gönderince başlar.", "Ayrıntı eklemek için mevcut görevi açın", "Yalnızca ilgili projeyi seçin.", "Sorunu bir testle yeniden oluştur ve yerel bir çözüm öner. Test sonuçlarını bildir. Hiçbir şey yayımlama.", "Bildirimi kaldır"],
  "vi": ["Xem lại báo cáo. Chỉ bắt đầu khi bạn gửi.", "Mở tác vụ hiện có để bổ sung", "Chỉ chọn dự án tương ứng.", "Tái hiện lỗi bằng kiểm thử và đề xuất bản sửa cục bộ. Báo kết quả kiểm thử. Không xuất bản gì.", "Bỏ báo cáo"],
  "zh-Hans": ["请检查问题报告。发送后才会开始工作。", "打开已有任务补充详情", "请仅选择对应的项目。", "用测试复现问题，提出本地修复方案并报告测试结果。不要发布任何内容。", "移除报告"],
  "zh-Hant": ["請檢查問題回報。傳送後才會開始工作。", "開啟現有任務補充詳情", "請只選取對應的專案。", "用測試重現問題，提出本機修正方案並回報測試結果。請勿發佈任何內容。", "移除回報"],
} satisfies Record<CodevalancheUiLocaleTag, [string, string, string, string, string]>

export function studioTaskIntakeCopy(locale: CodevalancheUiLocaleTag) {
  const [review, existing, project, instruction, remove] = copy[locale]
  return { review, existing, project, instruction, remove }
}

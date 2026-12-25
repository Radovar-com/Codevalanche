/** Messages for the PR form, explicit PR proposal review and the existing watch preference. */
export const PR_WATCH_MESSAGES = {
  "en": {
    "studio": {
      "studio.git.watchFixPending": "Proposal added to the draft. Review it before sending.",
      "studio.git.watchFixWaitingConversation": "A local fix is proposed in the conversation linked to this pull request. You decide whether to send it.",
      "studio.git.openFixConversation": "Add proposal to draft",
      "studio.git.watchFixBlockedByDraft": "Your draft is unchanged. Finish it before adding the proposal.",
      "studio.git.watchConversationOpenFailed": "Check the conversation, checkout, branch and revision, then retry. The proposal could not be confirmed.",
      "studio.git.watchReason.fix_already_requested": "a proposal already exists for this revision",
      "studio.git.prTemplate.unreadable": "Cannot read the repository template. Check access, UTF-8 and the 20,000-character limit, then reopen the form.",
      "studio.git.prTemplate.generate": "Generate description from commits",
      "studio.git.prTemplate.generationFailed": "Description generation failed. Your text is unchanged.",
      "studio.git.prTemplate.closed": "The draft stays in this panel until you leave it. Reopen the form to continue.",
      "studio.git.prTemplate.restored": "Local changes and staging were restored. No branch was published.",
      "studio.git.prTemplate.localCommit": "Commit {sha} remains on the local branch {branch}."
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "Resumes watching selected pull requests after restart. Failed checks and conflicts offer a draft in the linked conversation. No agent starts and no changes are published automatically by this option.",
      "settings.git.watchInstructionsDescription": "Included in each local fix proposal."
    }
  },
  "ro": {
    "studio": {
      "studio.git.watchFixPending": "Propunerea a fost adăugată în ciornă. Verific-o înainte de trimitere.",
      "studio.git.watchFixWaitingConversation": "Există o propunere de remediere locală în conversația asociată acestui pull request. Tu decizi dacă o trimiți.",
      "studio.git.openFixConversation": "Adaugă propunerea în ciornă",
      "studio.git.watchFixBlockedByDraft": "Ciorna ta a rămas intactă. Termin-o înainte de a adăuga propunerea.",
      "studio.git.watchConversationOpenFailed": "Verifică conversația, copia de lucru, ramura și revizia, apoi reîncearcă. Propunerea nu a putut fi confirmată.",
      "studio.git.watchReason.fix_already_requested": "există deja o propunere pentru această revizie",
      "studio.git.prTemplate.unreadable": "Nu se poate citi șablonul proiectului. Verifică accesul, codarea UTF-8 și limita de 20.000 de caractere, apoi redeschide formularul.",
      "studio.git.prTemplate.generate": "Generează descrierea din commituri",
      "studio.git.prTemplate.generationFailed": "Generarea descrierii a eșuat. Textul tău a rămas intact.",
      "studio.git.prTemplate.closed": "Ciorna rămâne aici până părăsești panoul. Redeschide formularul ca să continui.",
      "studio.git.prTemplate.restored": "Modificările locale și selecția pentru commit au fost restaurate. Nicio ramură nu a fost publicată.",
      "studio.git.prTemplate.localCommit": "Commitul {sha} rămâne pe ramura locală {branch}."
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "Urmărirea pull request-urilor selectate se reia după repornire. La verificări eșuate sau conflicte poți prelua o ciornă în conversația asociată. Această opțiune nu pornește agenți și nu publică automat.",
      "settings.git.watchInstructionsDescription": "Se includ în fiecare propunere de remediere locală."
    }
  },
  "fr": {
    "studio": {
      "studio.git.watchFixPending": "Proposition ajoutée au brouillon. Vérifiez-la avant l’envoi.",
      "studio.git.watchFixWaitingConversation": "Une correction locale est proposée dans la conversation associée à cette pull request. À vous de décider si vous l’envoyez.",
      "studio.git.openFixConversation": "Ajouter la proposition au brouillon",
      "studio.git.watchFixBlockedByDraft": "Votre brouillon est intact. Terminez-le avant d’ajouter la proposition.",
      "studio.git.watchConversationOpenFailed": "Vérifiez la conversation, la copie de travail, la branche et la révision, puis réessayez. Proposition non confirmée.",
      "studio.git.watchReason.fix_already_requested": "une proposition existe déjà pour cette révision",
      "studio.git.prTemplate.unreadable": "Impossible de lire le modèle du dépôt. Vérifiez les accès, l’encodage UTF-8 et la limite de 20 000 caractères, puis rouvrez le formulaire.",
      "studio.git.prTemplate.generate": "Générer la description à partir des commits",
      "studio.git.prTemplate.generationFailed": "La génération a échoué. Votre texte est intact.",
      "studio.git.prTemplate.closed": "Le brouillon reste ici jusqu’à ce que vous quittiez ce panneau. Rouvrez le formulaire pour continuer.",
      "studio.git.prTemplate.restored": "Les modifications locales et l’index ont été restaurés. Aucune branche n’a été publiée.",
      "studio.git.prTemplate.localCommit": "Le commit {sha} reste sur la branche locale {branch}."
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "La surveillance des pull requests choisies reprend au redémarrage. En cas d’échec de vérifications ou de conflit, un brouillon est proposé dans la conversation associée. Cette option ne lance aucun agent et ne publie rien automatiquement.",
      "settings.git.watchInstructionsDescription": "Incluses dans chaque proposition de correction locale."
    }
  },
  "de": {
    "studio": {
      "studio.git.watchFixPending": "Vorschlag zum Entwurf hinzugefügt. Prüfe ihn vor dem Senden.",
      "studio.git.watchFixWaitingConversation": "In der Unterhaltung zu diesem Pull Request wird eine lokale Korrektur vorgeschlagen. Du entscheidest, ob du sie sendest.",
      "studio.git.openFixConversation": "Vorschlag zum Entwurf hinzufügen",
      "studio.git.watchFixBlockedByDraft": "Dein Entwurf bleibt erhalten. Schließe ihn ab, bevor du den Vorschlag hinzufügst.",
      "studio.git.watchConversationOpenFailed": "Prüfe Unterhaltung, Arbeitskopie, Branch und Revision und versuche es erneut. Der Vorschlag konnte nicht bestätigt werden.",
      "studio.git.watchReason.fix_already_requested": "für diese Revision gibt es bereits einen Vorschlag",
      "studio.git.prTemplate.unreadable": "Die Repository-Vorlage konnte nicht gelesen werden. Prüfe Zugriff, UTF-8 und das Limit von 20.000 Zeichen und öffne das Formular erneut.",
      "studio.git.prTemplate.generate": "Beschreibung aus Commits erstellen",
      "studio.git.prTemplate.generationFailed": "Die Beschreibung konnte nicht erstellt werden. Dein Text ist unverändert.",
      "studio.git.prTemplate.closed": "Der Entwurf bleibt hier, bis du diesen Bereich verlässt. Öffne das Formular erneut, um fortzufahren.",
      "studio.git.prTemplate.restored": "Lokale Änderungen und Vormerkungen wurden wiederhergestellt. Es wurde kein Branch veröffentlicht.",
      "studio.git.prTemplate.localCommit": "Commit {sha} bleibt auf dem lokalen Branch {branch}."
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "Ausgewählte Pull Requests werden nach dem Neustart weiter überwacht. Bei fehlgeschlagenen Checks und Konflikten gibt es in der zugehörigen Unterhaltung einen Entwurf. Diese Option startet keine Agenten und veröffentlicht nichts automatisch.",
      "settings.git.watchInstructionsDescription": "In jedem lokalen Korrekturvorschlag enthalten."
    }
  },
  "es": {
    "studio": {
      "studio.git.watchFixPending": "Propuesta añadida al borrador. Revísala antes de enviarla.",
      "studio.git.watchFixWaitingConversation": "Hay una propuesta de corrección local en la conversación vinculada a este pull request. Tú decides si la envías.",
      "studio.git.openFixConversation": "Añadir propuesta al borrador",
      "studio.git.watchFixBlockedByDraft": "Tu borrador sigue intacto. Termínalo antes de añadir la propuesta.",
      "studio.git.watchConversationOpenFailed": "Comprueba la conversación, la copia de trabajo, la rama y la revisión e inténtalo de nuevo. No se pudo confirmar la propuesta.",
      "studio.git.watchReason.fix_already_requested": "ya hay una propuesta para esta revisión",
      "studio.git.prTemplate.unreadable": "No se pudo leer la plantilla del repositorio. Revisa el acceso, UTF-8 y el límite de 20 000 caracteres y vuelve a abrir el formulario.",
      "studio.git.prTemplate.generate": "Generar descripción a partir de los commits",
      "studio.git.prTemplate.generationFailed": "No se pudo generar la descripción. Tu texto sigue intacto.",
      "studio.git.prTemplate.closed": "El borrador permanece aquí hasta que salgas del panel. Vuelve a abrir el formulario para continuar.",
      "studio.git.prTemplate.restored": "Se restauraron los cambios locales y el índice. No se publicó ninguna rama.",
      "studio.git.prTemplate.localCommit": "El commit {sha} permanece en la rama local {branch}."
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "La supervisión de los pull requests elegidos se reanuda al reiniciar. Si fallan las comprobaciones o hay conflictos, se ofrece un borrador en la conversación vinculada. Esta opción no inicia agentes ni publica nada automáticamente.",
      "settings.git.watchInstructionsDescription": "Se incluyen en cada propuesta de corrección local."
    }
  },
  "it": {
    "studio": {
      "studio.git.watchFixPending": "Proposta aggiunta alla bozza. Rileggila prima di inviarla.",
      "studio.git.watchFixWaitingConversation": "Nella conversazione collegata è disponibile una proposta di correzione locale. Decidi tu se inviarla.",
      "studio.git.openFixConversation": "Aggiungi alla bozza",
      "studio.git.watchFixBlockedByDraft": "La bozza è intatta. Completala prima di aggiungere la proposta.",
      "studio.git.watchConversationOpenFailed": "Controlla conversazione, checkout, branch e revisione, poi riprova. Proposta non confermata.",
      "studio.git.watchReason.fix_already_requested": "esiste già una proposta per questa revisione",
      "studio.git.prTemplate.unreadable": "Impossibile leggere il modello del repository. Controlla l’accesso, UTF-8 e il limite di 20.000 caratteri e riapri il modulo.",
      "studio.git.prTemplate.generate": "Genera descrizione dai commit",
      "studio.git.prTemplate.generationFailed": "Generazione non riuscita. Il testo è rimasto invariato.",
      "studio.git.prTemplate.closed": "La bozza rimane qui finché non lasci il pannello. Riapri il modulo per continuare.",
      "studio.git.prTemplate.restored": "Modifiche locali e staging ripristinati. Nessun branch pubblicato.",
      "studio.git.prTemplate.localCommit": "Il commit {sha} rimane nel branch locale {branch}."
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "Il monitoraggio delle pull request scelte riprende al riavvio. Se i controlli falliscono o ci sono conflitti, nella conversazione collegata viene proposta una bozza. Questa opzione non avvia agenti e non pubblica nulla automaticamente.",
      "settings.git.watchInstructionsDescription": "Incluse in ogni proposta di correzione locale."
    }
  },
  "ptBR": {
    "studio": {
      "studio.git.watchFixPending": "Proposta adicionada ao rascunho. Revise antes de enviar.",
      "studio.git.watchFixWaitingConversation": "Há uma proposta de correção local na conversa associada. Você decide se vai enviar.",
      "studio.git.openFixConversation": "Adicionar ao rascunho",
      "studio.git.watchFixBlockedByDraft": "Seu rascunho continua intacto. Termine antes de adicionar a proposta.",
      "studio.git.watchConversationOpenFailed": "Verifique a conversa, a cópia de trabalho, o branch e a revisão e tente novamente. Não foi possível confirmar a proposta.",
      "studio.git.watchReason.fix_already_requested": "já existe uma proposta para esta revisão",
      "studio.git.prTemplate.unreadable": "Não foi possível ler o modelo do repositório. Verifique o acesso, UTF-8 e o limite de 20.000 caracteres e reabra o formulário.",
      "studio.git.prTemplate.generate": "Gerar descrição com base nos commits",
      "studio.git.prTemplate.generationFailed": "Não foi possível gerar a descrição. Seu texto foi preservado.",
      "studio.git.prTemplate.closed": "O rascunho fica aqui até você sair do painel. Reabra o formulário para continuar.",
      "studio.git.prTemplate.restored": "As alterações locais e o índice foram restaurados. Nenhum branch foi publicado.",
      "studio.git.prTemplate.localCommit": "O commit {sha} continua no branch local {branch}."
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "O monitoramento dos pull requests escolhidos é retomado após reiniciar. Em caso de falha ou conflito, há um rascunho na conversa vinculada. Esta opção não inicia agentes nem publica nada automaticamente.",
      "settings.git.watchInstructionsDescription": "Incluídas em cada proposta de correção local."
    }
  },
  "ru": {
    "studio": {
      "studio.git.watchFixPending": "Предложение добавлено в черновик. Проверьте его перед отправкой.",
      "studio.git.watchFixWaitingConversation": "В беседе, связанной с этим PR, предложено локальное исправление. Вы решаете, отправлять ли его.",
      "studio.git.openFixConversation": "Добавить предложение в черновик",
      "studio.git.watchFixBlockedByDraft": "Ваш черновик сохранён без изменений. Завершите его перед добавлением предложения.",
      "studio.git.watchConversationOpenFailed": "Проверьте беседу, рабочую копию, ветку и версию и повторите попытку. Не удалось подтвердить предложение.",
      "studio.git.watchReason.fix_already_requested": "для этой версии уже есть предложение",
      "studio.git.prTemplate.unreadable": "Не удалось прочитать шаблон репозитория. Проверьте доступ, кодировку UTF-8 и ограничение в 20 000 символов, затем снова откройте форму.",
      "studio.git.prTemplate.generate": "Создать описание по коммитам",
      "studio.git.prTemplate.generationFailed": "Не удалось создать описание. Ваш текст не изменился.",
      "studio.git.prTemplate.closed": "Черновик останется здесь, пока вы не покинете панель. Снова откройте форму, чтобы продолжить.",
      "studio.git.prTemplate.restored": "Локальные изменения и индекс восстановлены. Ветки не опубликованы.",
      "studio.git.prTemplate.localCommit": "Коммит {sha} остаётся в локальной ветке {branch}."
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "После перезапуска наблюдение за выбранными PR возобновляется. При сбое проверки или конфликте в связанной беседе предлагается черновик. Эта настройка не запускает агентов и ничего не публикует автоматически.",
      "settings.git.watchInstructionsDescription": "Включаются в каждое предложение локального исправления."
    }
  },
  "ta": {
    "studio": {
      "studio.git.watchFixPending": "முன்மொழிவு வரைவில் சேர்க்கப்பட்டது. அனுப்பும் முன் மதிப்பாய்வு செய்யவும்.",
      "studio.git.watchFixWaitingConversation": "இந்த Pull Request-உடன் இணைந்த உரையாடலில் உள்ளூர்த் திருத்தம் முன்மொழியப்பட்டுள்ளது. அதை அனுப்புவதா என நீங்களே முடிவு செய்யவும்.",
      "studio.git.openFixConversation": "முன்மொழிவை வரைவில் சேர்க்கவும்",
      "studio.git.watchFixBlockedByDraft": "உங்கள் வரைவு மாறவில்லை. முன்மொழிவைச் சேர்க்கும் முன் அதை முடிக்கவும்.",
      "studio.git.watchConversationOpenFailed": "உரையாடல், checkout, Branch, திருத்தம் ஆகியவற்றைச் சரிபார்த்து, மீண்டும் முயற்சிக்கவும். முன்மொழிவை உறுதிப்படுத்த முடியவில்லை.",
      "studio.git.watchReason.fix_already_requested": "இந்தத் திருத்தத்துக்கு ஏற்கெனவே ஒரு முன்மொழிவு உள்ளது",
      "studio.git.prTemplate.unreadable": "களஞ்சியத்தின் வார்ப்புருவைப் படிக்க முடியவில்லை. அணுகல், UTF-8, 20,000 எழுத்து வரம்பு ஆகியவற்றைச் சரிபார்த்து, படிவத்தை மீண்டும் திறக்கவும்.",
      "studio.git.prTemplate.generate": "Commit-களிலிருந்து விளக்கத்தை உருவாக்கவும்",
      "studio.git.prTemplate.generationFailed": "விளக்கத்தை உருவாக்க முடியவில்லை. உங்கள் உரை மாறவில்லை.",
      "studio.git.prTemplate.closed": "நீங்கள் இந்தப் பேனலை விட்டு வெளியேறும் வரை வரைவு இங்கே இருக்கும். தொடரப் படிவத்தை மீண்டும் திறக்கவும்.",
      "studio.git.prTemplate.restored": "உள்ளூர் மாற்றங்களும் Stage நிலையும் மீட்டெடுக்கப்பட்டன. எந்த Branch-உம் வெளியிடப்படவில்லை.",
      "studio.git.prTemplate.localCommit": "Commit {sha} உள்ளூர் Branch {branch}-இல் உள்ளது."
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "மறுதொடக்கத்துக்குப் பிறகு தேர்ந்தெடுத்த Pull Request-களைக் கவனிப்பதைத் தொடரும். தோல்வியடைந்த சரிபார்ப்புகளுக்கும் முரண்பாடுகளுக்கும் இணைக்கப்பட்ட உரையாடலில் வரைவு வழங்கப்படும். இந்த விருப்பத்தால் எந்த ஏஜென்ட்டும் தானாகத் தொடங்காது; எந்த மாற்றமும் தானாக வெளியிடப்படாது.",
      "settings.git.watchInstructionsDescription": "ஒவ்வொரு உள்ளூர் திருத்த முன்மொழிவிலும் சேர்க்கப்படும்."
    }
  },
  "tr": {
    "studio": {
      "studio.git.watchFixPending": "Öneri taslağa eklendi. Göndermeden önce inceleyin.",
      "studio.git.watchFixWaitingConversation": "Bağlı sohbette yerel düzeltme önerisi hazır. Gönderip göndermeyeceğinize siz karar verin.",
      "studio.git.openFixConversation": "Öneriyi taslağa ekle",
      "studio.git.watchFixBlockedByDraft": "Taslağınız değişmedi. Öneriyi eklemeden önce taslağı tamamlayın.",
      "studio.git.watchConversationOpenFailed": "Sohbeti, çalışma kopyasını, dalı ve sürümü kontrol edip yeniden deneyin. Öneri doğrulanamadı.",
      "studio.git.watchReason.fix_already_requested": "bu sürüm için zaten bir öneri var",
      "studio.git.prTemplate.unreadable": "Depo şablonu okunamadı. Erişimi, UTF-8 kodlamasını ve 20.000 karakter sınırını kontrol edip formu yeniden açın.",
      "studio.git.prTemplate.generate": "Commitlerden açıklama oluştur",
      "studio.git.prTemplate.generationFailed": "Açıklama oluşturulamadı. Metniniz değişmedi.",
      "studio.git.prTemplate.closed": "Siz bu panelden ayrılana kadar taslak burada kalır. Devam etmek için formu yeniden açın.",
      "studio.git.prTemplate.restored": "Yerel değişiklikler ve commit için hazırlananlar geri yüklendi. Hiçbir dal yayımlanmadı.",
      "studio.git.prTemplate.localCommit": "{sha} commit’i yerel {branch} dalında kalır."
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "Yeniden başlatınca seçilen pull request’ler izlenmeye devam eder. Başarısız kontrollerde veya çakışmalarda bağlı sohbette bir taslak önerilir. Bu seçenek otomatik olarak ajan başlatmaz veya değişiklik yayımlamaz.",
      "settings.git.watchInstructionsDescription": "Her yerel düzeltme önerisine eklenir."
    }
  },
  "id": {
    "studio": {
      "studio.git.watchFixPending": "Usulan ditambahkan ke draf. Tinjau sebelum mengirim.",
      "studio.git.watchFixWaitingConversation": "Usulan perbaikan lokal tersedia di percakapan yang tertaut ke pull request ini. Anda yang menentukan apakah akan mengirimnya.",
      "studio.git.openFixConversation": "Tambahkan usulan ke draf",
      "studio.git.watchFixBlockedByDraft": "Draf Anda tidak berubah. Selesaikan sebelum menambahkan usulan.",
      "studio.git.watchConversationOpenFailed": "Periksa percakapan, salinan kerja, branch, dan revisi, lalu coba lagi. Usulan tidak dapat dikonfirmasi.",
      "studio.git.watchReason.fix_already_requested": "sudah ada usulan untuk revisi ini",
      "studio.git.prTemplate.unreadable": "Templat repositori tidak dapat dibaca. Periksa akses, UTF-8, dan batas 20.000 karakter, lalu buka kembali formulir.",
      "studio.git.prTemplate.generate": "Buat deskripsi dari commit",
      "studio.git.prTemplate.generationFailed": "Deskripsi gagal dibuat. Teks Anda tidak berubah.",
      "studio.git.prTemplate.closed": "Draf tetap di panel ini sampai Anda meninggalkannya. Buka kembali formulir untuk melanjutkan.",
      "studio.git.prTemplate.restored": "Perubahan lokal dan status stage dipulihkan. Tidak ada branch yang diterbitkan.",
      "studio.git.prTemplate.localCommit": "Commit {sha} tetap ada di branch lokal {branch}."
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "Pemantauan pull request terpilih berlanjut setelah mulai ulang. Jika pemeriksaan gagal atau terjadi konflik, draf ditawarkan di percakapan terkait. Opsi ini tidak memulai agen atau menerbitkan perubahan secara otomatis.",
      "settings.git.watchInstructionsDescription": "Disertakan dalam setiap usulan perbaikan lokal."
    }
  },
  "vi": {
    "studio": {
      "studio.git.watchFixPending": "Đã thêm đề xuất vào bản nháp. Hãy xem lại trước khi gửi.",
      "studio.git.watchFixWaitingConversation": "Cuộc trò chuyện liên kết có đề xuất sửa lỗi cục bộ. Bạn quyết định có gửi hay không.",
      "studio.git.openFixConversation": "Thêm vào bản nháp",
      "studio.git.watchFixBlockedByDraft": "Bản nháp vẫn nguyên vẹn. Hãy hoàn tất trước khi thêm đề xuất.",
      "studio.git.watchConversationOpenFailed": "Kiểm tra cuộc trò chuyện, bản sao làm việc, nhánh và phiên bản rồi thử lại. Không thể xác nhận đề xuất.",
      "studio.git.watchReason.fix_already_requested": "đã có đề xuất cho phiên bản này",
      "studio.git.prTemplate.unreadable": "Không đọc được mẫu của kho mã. Hãy kiểm tra quyền truy cập, UTF-8 và giới hạn 20.000 ký tự rồi mở lại biểu mẫu.",
      "studio.git.prTemplate.generate": "Tạo mô tả từ các commit",
      "studio.git.prTemplate.generationFailed": "Không thể tạo mô tả. Văn bản của bạn vẫn nguyên vẹn.",
      "studio.git.prTemplate.closed": "Bản nháp được giữ ở đây đến khi bạn rời bảng này. Mở lại biểu mẫu để tiếp tục.",
      "studio.git.prTemplate.restored": "Đã khôi phục các thay đổi cục bộ và trạng thái stage. Không có nhánh nào được xuất bản.",
      "studio.git.prTemplate.localCommit": "Commit {sha} vẫn nằm trên nhánh cục bộ {branch}."
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "Tiếp tục theo dõi các pull request đã chọn sau khi khởi động lại. Khi kiểm tra thất bại hoặc có xung đột, bạn có thể nhận bản nháp trong cuộc trò chuyện liên kết. Tùy chọn này không tự chạy tác nhân hay xuất bản thay đổi.",
      "settings.git.watchInstructionsDescription": "Được thêm vào mỗi đề xuất sửa lỗi cục bộ."
    }
  },
  "ja": {
    "studio": {
      "studio.git.watchFixPending": "提案を下書きに追加しました。送信前に確認してください。",
      "studio.git.watchFixWaitingConversation": "関連する会話でローカル修正案を確認できます。送信するかどうかは自分で決められます。",
      "studio.git.openFixConversation": "提案を下書きに追加",
      "studio.git.watchFixBlockedByDraft": "下書きは変更されていません。先に書きかけのメッセージを完了してください。",
      "studio.git.watchConversationOpenFailed": "会話、作業コピー、ブランチ、リビジョンを確認して再試行してください。提案を確認できませんでした。",
      "studio.git.watchReason.fix_already_requested": "このリビジョンにはすでに提案があります",
      "studio.git.prTemplate.unreadable": "リポジトリのテンプレートを読み取れません。アクセス権、UTF-8、20,000 文字の上限を確認し、フォームを開き直してください。",
      "studio.git.prTemplate.generate": "コミットから説明を生成",
      "studio.git.prTemplate.generationFailed": "説明の生成に失敗しました。入力内容はそのままです。",
      "studio.git.prTemplate.closed": "このパネルを離れるまで下書きが残ります。続けるにはフォームを開き直してください。",
      "studio.git.prTemplate.restored": "ローカルの変更とステージングを復元しました。ブランチは公開されていません。",
      "studio.git.prTemplate.localCommit": "コミット {sha} はローカルブランチ {branch} に残ります。"
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "選択したプルリクエストの監視は再起動後に再開します。チェックの失敗や競合があると、関連する会話で下書きが提案されます。この設定ではエージェントの起動や公開は自動で行われません。",
      "settings.git.watchInstructionsDescription": "各ローカル修正案に含まれます。"
    }
  },
  "ko": {
    "studio": {
      "studio.git.watchFixPending": "초안에 제안을 추가했습니다. 보내기 전에 검토하세요.",
      "studio.git.watchFixWaitingConversation": "이 풀 리퀘스트에 연결된 대화에 로컬 수정 제안이 있습니다. 보낼지는 직접 결정하세요.",
      "studio.git.openFixConversation": "초안에 제안 추가",
      "studio.git.watchFixBlockedByDraft": "기존 초안은 그대로입니다. 제안을 추가하기 전에 작성을 마치세요.",
      "studio.git.watchConversationOpenFailed": "대화, 작업 사본, 브랜치와 리비전을 확인하고 다시 시도하세요. 제안을 확인하지 못했습니다.",
      "studio.git.watchReason.fix_already_requested": "이 리비전에 대한 제안이 이미 있습니다",
      "studio.git.prTemplate.unreadable": "저장소 템플릿을 읽을 수 없습니다. 접근 권한, UTF-8 및 20,000자 제한을 확인하고 양식을 다시 여세요.",
      "studio.git.prTemplate.generate": "커밋으로 설명 생성",
      "studio.git.prTemplate.generationFailed": "설명을 생성하지 못했습니다. 입력한 내용은 그대로입니다.",
      "studio.git.prTemplate.closed": "이 패널을 떠날 때까지 초안이 유지됩니다. 계속하려면 양식을 다시 여세요.",
      "studio.git.prTemplate.restored": "로컬 변경 사항과 스테이징을 복원했습니다. 브랜치는 게시되지 않았습니다.",
      "studio.git.prTemplate.localCommit": "커밋 {sha}은(는) 로컬 브랜치 {branch}에 남아 있습니다."
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "다시 시작한 뒤에도 선택한 풀 리퀘스트를 계속 모니터링합니다. 검사 실패나 충돌이 발생하면 연결된 대화에 초안을 제안합니다. 이 옵션은 에이전트를 자동으로 시작하거나 변경 사항을 자동으로 게시하지 않습니다.",
      "settings.git.watchInstructionsDescription": "각 로컬 수정 제안에 포함됩니다."
    }
  },
  "zhHans": {
    "studio": {
      "studio.git.watchFixPending": "建议已添加到草稿。请先检查再发送。",
      "studio.git.watchFixWaitingConversation": "与此拉取请求关联的对话中提出了本地修复建议。是否发送由你决定。",
      "studio.git.openFixConversation": "将建议添加到草稿",
      "studio.git.watchFixBlockedByDraft": "现有草稿未更改。请先完成草稿再添加建议。",
      "studio.git.watchConversationOpenFailed": "请检查对话、工作副本、分支和修订版本后重试。无法确认建议。",
      "studio.git.watchReason.fix_already_requested": "此修订版本已有建议",
      "studio.git.prTemplate.unreadable": "无法读取仓库模板。请检查访问权限、UTF-8 编码和 20,000 字符限制，然后重新打开表单。",
      "studio.git.prTemplate.generate": "根据提交生成说明",
      "studio.git.prTemplate.generationFailed": "说明生成失败。你的文字没有改变。",
      "studio.git.prTemplate.closed": "离开此面板前，草稿会保留在这里。重新打开表单即可继续。",
      "studio.git.prTemplate.restored": "本地更改和暂存区已恢复。未发布任何分支。",
      "studio.git.prTemplate.localCommit": "提交 {sha} 仍保留在本地分支 {branch} 上。"
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "重新启动后将继续监控所选拉取请求。检查失败或有冲突时，会在关联的对话中提供草稿。此选项不会自动启动智能体或发布更改。",
      "settings.git.watchInstructionsDescription": "包含在每条本地修复建议中。"
    }
  },
  "zhHant": {
    "studio": {
      "studio.git.watchFixPending": "建議已加入草稿。請先檢查再傳送。",
      "studio.git.watchFixWaitingConversation": "關聯的對話中有本機修正建議。是否傳送由你決定。",
      "studio.git.openFixConversation": "將建議加入草稿",
      "studio.git.watchFixBlockedByDraft": "現有草稿未變更。請先完成草稿再加入建議。",
      "studio.git.watchConversationOpenFailed": "請檢查對話、工作副本、分支和修訂版本後再試一次。無法確認建議。",
      "studio.git.watchReason.fix_already_requested": "此修訂版本已有建議",
      "studio.git.prTemplate.unreadable": "無法讀取儲存庫範本。請檢查存取權、UTF-8 編碼和 20,000 字元限制，然後重新開啟表單。",
      "studio.git.prTemplate.generate": "依據提交產生說明",
      "studio.git.prTemplate.generationFailed": "無法產生說明。你的文字沒有變更。",
      "studio.git.prTemplate.closed": "離開此面板之前，草稿會保留在這裡。請重新開啟表單以繼續。",
      "studio.git.prTemplate.restored": "已還原本機變更和暫存區。未發佈任何分支。",
      "studio.git.prTemplate.localCommit": "提交 {sha} 仍保留在本機分支 {branch} 上。"
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "重新啟動後會繼續監控所選的提取要求。檢查失敗或發生衝突時，會在關聯的對話中提供草稿。此選項不會自動啟動代理或發佈變更。",
      "settings.git.watchInstructionsDescription": "包含在每個本機修正建議中。"
    }
  },
  "ar": {
    "studio": {
      "studio.git.watchFixPending": "أُضيف الاقتراح إلى المسودة. راجعه قبل الإرسال.",
      "studio.git.watchFixWaitingConversation": "يوجد اقتراح إصلاح محلي في المحادثة المرتبطة بطلب السحب هذا. القرار لك بشأن إرساله.",
      "studio.git.openFixConversation": "إضافة الاقتراح إلى المسودة",
      "studio.git.watchFixBlockedByDraft": "لم تتغير مسودتك. أكملها قبل إضافة الاقتراح.",
      "studio.git.watchConversationOpenFailed": "تحقق من المحادثة ونسخة العمل والفرع والمراجعة ثم أعد المحاولة. تعذّر تأكيد الاقتراح.",
      "studio.git.watchReason.fix_already_requested": "يوجد اقتراح لهذه المراجعة بالفعل",
      "studio.git.prTemplate.unreadable": "تعذّرت قراءة قالب المستودع. تحقق من صلاحيات الوصول وترميز UTF-8 والحد الأقصى البالغ 20,000 حرف ثم أعد فتح النموذج.",
      "studio.git.prTemplate.generate": "إنشاء الوصف من الإيداعات",
      "studio.git.prTemplate.generationFailed": "تعذّر إنشاء الوصف. بقي نصك كما هو.",
      "studio.git.prTemplate.closed": "تبقى المسودة هنا حتى تغادر هذه اللوحة. أعد فتح النموذج للمتابعة.",
      "studio.git.prTemplate.restored": "تمت استعادة التغييرات المحلية ومنطقة التجهيز. لم يُنشر أي فرع.",
      "studio.git.prTemplate.localCommit": "يبقى الإيداع {sha} في الفرع المحلي {branch}."
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "تُستأنف متابعة طلبات السحب المحددة بعد إعادة التشغيل. عند فشل الفحوصات أو حدوث تعارض، تُعرض مسودة في المحادثة المرتبطة. لا يشغّل هذا الخيار وكلاء ولا ينشر تغييرات تلقائيًا.",
      "settings.git.watchInstructionsDescription": "تُضاف إلى كل اقتراح إصلاح محلي."
    }
  },
  "hi": {
    "studio": {
      "studio.git.watchFixPending": "सुझाव ड्राफ़्ट में जोड़ा गया। भेजने से पहले उसकी समीक्षा करें।",
      "studio.git.watchFixWaitingConversation": "इस पुल रिक्वेस्ट से लिंक की गई बातचीत में एक स्थानीय सुधार का सुझाव है। उसे भेजना है या नहीं, यह फ़ैसला आपका है।",
      "studio.git.openFixConversation": "सुझाव ड्राफ़्ट में जोड़ें",
      "studio.git.watchFixBlockedByDraft": "आपका ड्राफ़्ट नहीं बदला है। सुझाव जोड़ने से पहले इसे पूरा करें।",
      "studio.git.watchConversationOpenFailed": "बातचीत, चेकआउट, ब्रांच और संशोधन जाँचें, फिर दोबारा कोशिश करें। सुझाव की पुष्टि नहीं हो सकी।",
      "studio.git.watchReason.fix_already_requested": "इस संशोधन के लिए पहले से एक सुझाव है",
      "studio.git.prTemplate.unreadable": "रिपॉज़िटरी टेम्पलेट पढ़ा नहीं जा सका। ऐक्सेस, UTF-8 और 20,000 वर्णों की सीमा जाँचें, फिर फ़ॉर्म दोबारा खोलें।",
      "studio.git.prTemplate.generate": "कमिट से विवरण बनाएँ",
      "studio.git.prTemplate.generationFailed": "विवरण नहीं बनाया जा सका। आपका टेक्स्ट नहीं बदला है।",
      "studio.git.prTemplate.closed": "जब तक आप यह पैनल नहीं छोड़ते, ड्राफ़्ट यहीं रहेगा। जारी रखने के लिए फ़ॉर्म फिर से खोलें।",
      "studio.git.prTemplate.restored": "स्थानीय बदलाव और स्टेजिंग बहाल हो गए। कोई ब्रांच प्रकाशित नहीं हुई।",
      "studio.git.prTemplate.localCommit": "कमिट {sha} स्थानीय ब्रांच {branch} पर बना हुआ है।"
    },
    "settings": {
      "settings.git.watchAndFixDescriptionKept": "रीस्टार्ट के बाद चुने गए पुल रिक्वेस्ट पर फिर से नज़र रखता है। जाँच विफल होने या टकराव होने पर लिंक की गई बातचीत में ड्राफ़्ट का सुझाव मिलता है। यह विकल्प अपने आप न कोई एजेंट शुरू करता है, न कोई बदलाव प्रकाशित करता है।",
      "settings.git.watchInstructionsDescription": "स्थानीय सुधार के हर सुझाव में शामिल किए जाते हैं।"
    }
  }
} as const

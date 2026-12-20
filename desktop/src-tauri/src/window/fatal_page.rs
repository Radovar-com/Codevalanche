//! The shell's own documents, and the title a failed boot sets, in the
//! reader's language.
//!
//! Release readiness S1 (13 Oct 2026), the remainder after N4's
//! `proxy::stopped_page`. `studio-fatal.html` was English whatever language
//! the person reads, and so was the window title that carries its failure
//! code. `studio-skeleton.html` has no words at all — a breathing mark — but
//! declared itself English all the same.
//!
//! HOW THE WORDS GET IN. Neither document passes through the proxy: the
//! custom protocol answers both from the bundle. The Studio window's
//! `on_web_resource_request` hook sees that answer before the engine does, and
//! swaps the sentences of the document it is about to receive — the same
//! one-sentence swap `proxy::stopped_page` does. The documents on disk stay the
//! English pages, whole and readable, because those are what the shell's
//! document scans read (`window::tests`). Nothing else changes: no script, no
//! fetch, the same policy and the same structure.
//!
//! WHICH LANGUAGE. N4's table: the Studio's seventeen, from the request's
//! `Accept-Language` when the engine sends one. A custom-protocol request is
//! not promised that header, so without it the answer is the operating
//! system's preferred UI languages, which are what WebView2 fills the header
//! from in the first place. The window title has no request behind it, so it
//! reads the operating system directly. Anything else reads in English.
//!
//! Latin names inside Arabic are isolated (U+2066 … U+2069), the way the
//! Studio's Arabic bundle and the stopped page do it.

use std::borrow::Cow;

use crate::proxy::stopped_page::PageLanguage;

use super::{STUDIO_FATAL_DOCUMENT, STUDIO_SKELETON_DOCUMENT};

/// Every sentence of the fatal document, already escaped for HTML, and the
/// window title with `{code}` where the failure code goes.
struct Words {
    heading: &'static str,
    runtime: &'static str,
    next: &'static str,
    code: &'static str,
    title: &'static str,
}

/// The sentences exactly as `studio-fatal.html` spells them.
const ENGLISH: Words = Words {
    heading: "Codevalanche could not finish starting",
    runtime: "The local runtime did not come up, so the workspace cannot open. Everything this launch started has been stopped, and this window closes on its own in a few seconds.",
    next: "Starting Codevalanche again is the next step. If it keeps happening, the details of this failure are in the log.",
    code: "The failure code is in the window title and in <b>logs/main.log</b>, in your Codevalanche profile directory.",
    title: "Codevalanche — startup failed ({code})",
};

/// Romanian, in the familiar register the Studio uses.
const ROMANIAN: Words = Words {
    heading: "Codevalanche nu a putut termina pornirea",
    runtime: "Serviciul local al aplicației nu a pornit, așa că spațiul de lucru nu se poate deschide. Tot ce a pornit această lansare a fost oprit, iar fereastra se închide singură în câteva secunde.",
    next: "Următorul pas este să pornești Codevalanche din nou. Dacă se tot întâmplă, detaliile acestei erori sunt în jurnal.",
    code: "Codul erorii este în titlul ferestrei și în <b>logs/main.log</b>, în directorul profilului tău Codevalanche.",
    title: "Codevalanche — pornirea a eșuat ({code})",
};

const GERMAN: Words = Words {
    heading: "Codevalanche konnte den Start nicht abschließen",
    runtime: "Der lokale Dienst der App ist nicht gestartet, deshalb kann der Arbeitsbereich nicht geöffnet werden. Alles, was dieser Start in Gang gesetzt hat, wurde beendet, und dieses Fenster schließt sich in wenigen Sekunden von selbst.",
    next: "Als Nächstes startest du Codevalanche erneut. Wenn es immer wieder passiert, stehen die Details dieses Fehlers im Protokoll.",
    code: "Der Fehlercode steht im Fenstertitel und in <b>logs/main.log</b> in deinem Codevalanche-Profilordner.",
    title: "Codevalanche — Start fehlgeschlagen ({code})",
};

const SPANISH: Words = Words {
    heading: "Codevalanche no pudo terminar de iniciarse",
    runtime: "El servicio local de la aplicación no se inició, así que el espacio de trabajo no puede abrirse. Todo lo que puso en marcha este inicio se ha detenido, y esta ventana se cerrará sola en unos segundos.",
    next: "El siguiente paso es volver a iniciar Codevalanche. Si sigue ocurriendo, los detalles de este fallo están en el registro.",
    code: "El código del fallo está en el título de la ventana y en <b>logs/main.log</b>, en la carpeta de tu perfil de Codevalanche.",
    title: "Codevalanche — no se pudo iniciar ({code})",
};

const FRENCH: Words = Words {
    heading: "Codevalanche n’a pas pu terminer son démarrage",
    runtime: "Le service local de l’application n’a pas démarré, l’espace de travail ne peut donc pas s’ouvrir. Tout ce que ce lancement avait démarré a été arrêté, et cette fenêtre se fermera d’elle-même dans quelques secondes.",
    next: "Relancer Codevalanche est la prochaine étape. Si cela se reproduit, les détails de cet échec se trouvent dans le journal.",
    code: "Le code d’échec figure dans le titre de la fenêtre et dans <b>logs/main.log</b>, dans le dossier de votre profil Codevalanche.",
    title: "Codevalanche — échec du démarrage ({code})",
};

const ITALIAN: Words = Words {
    heading: "Codevalanche non è riuscito a completare l’avvio",
    runtime: "Il servizio locale dell’app non si è avviato, quindi l’area di lavoro non può aprirsi. Tutto ciò che questo avvio aveva fatto partire è stato fermato e questa finestra si chiuderà da sola tra pochi secondi.",
    next: "Il passo successivo è avviare di nuovo Codevalanche. Se continua a succedere, i dettagli di questo errore sono nel log.",
    code: "Il codice dell’errore è nel titolo della finestra e in <b>logs/main.log</b>, nella cartella del tuo profilo Codevalanche.",
    title: "Codevalanche — avvio non riuscito ({code})",
};

const PORTUGUESE_BRAZIL: Words = Words {
    heading: "O Codevalanche não conseguiu terminar de iniciar",
    runtime: "O serviço local do app não iniciou, então o espaço de trabalho não pode abrir. Tudo o que esta inicialização começou foi interrompido, e esta janela vai fechar sozinha em alguns segundos.",
    next: "O próximo passo é abrir o Codevalanche de novo. Se continuar acontecendo, os detalhes desta falha estão no log.",
    code: "O código da falha está no título da janela e em <b>logs/main.log</b>, na pasta do seu perfil do Codevalanche.",
    title: "Codevalanche — falha ao iniciar ({code})",
};

const RUSSIAN: Words = Words {
    heading: "Codevalanche не удалось завершить запуск",
    runtime: "Локальная служба приложения не запустилась, поэтому рабочее пространство не может открыться. Всё, что было запущено при этом старте, остановлено, а окно закроется само через несколько секунд.",
    next: "Следующий шаг — снова запустить Codevalanche. Если это повторяется, подробности об этом сбое — в журнале.",
    code: "Код сбоя указан в заголовке окна и в <b>logs/main.log</b> в папке вашего профиля Codevalanche.",
    title: "Codevalanche — сбой запуска ({code})",
};

const TURKISH: Words = Words {
    heading: "Codevalanche başlatma işlemini tamamlayamadı",
    runtime: "Uygulamanın yerel hizmeti başlamadı, bu yüzden çalışma alanı açılamıyor. Bu başlatmanın çalıştırdığı her şey durduruldu ve bu pencere birkaç saniye içinde kendiliğinden kapanacak.",
    next: "Sonraki adım Codevalanche’ı yeniden başlatmaktır. Bu durum tekrarlanırsa bu hatanın ayrıntıları günlüktedir.",
    code: "Hata kodu pencere başlığında ve Codevalanche profil klasörünüzdeki <b>logs/main.log</b> dosyasındadır.",
    title: "Codevalanche — başlatma başarısız ({code})",
};

const INDONESIAN: Words = Words {
    heading: "Codevalanche tidak dapat menyelesaikan proses memulai",
    runtime: "Layanan lokal aplikasi tidak berjalan, jadi ruang kerja tidak dapat dibuka. Semua yang dijalankan peluncuran ini telah dihentikan, dan jendela ini akan tertutup sendiri dalam beberapa detik.",
    next: "Langkah berikutnya adalah memulai Codevalanche lagi. Jika terus terjadi, detail kegagalan ini ada di log.",
    code: "Kode kegagalan ada di judul jendela dan di <b>logs/main.log</b>, di folder profil Codevalanche Anda.",
    title: "Codevalanche — gagal memulai ({code})",
};

const VIETNAMESE: Words = Words {
    heading: "Codevalanche không thể khởi động xong",
    runtime: "Dịch vụ cục bộ của ứng dụng không khởi chạy được nên không thể mở không gian làm việc. Mọi thứ lần khởi chạy này đã bật đều đã được dừng, và cửa sổ này sẽ tự đóng sau vài giây.",
    next: "Bước tiếp theo là khởi động lại Codevalanche. Nếu lỗi cứ lặp lại, chi tiết về lỗi này nằm trong nhật ký.",
    code: "Mã lỗi nằm trong tiêu đề cửa sổ và trong <b>logs/main.log</b>, trong thư mục hồ sơ Codevalanche của bạn.",
    title: "Codevalanche — khởi động thất bại ({code})",
};

const HINDI: Words = Words {
    heading: "Codevalanche शुरू होना पूरा नहीं कर सका",
    runtime: "ऐप की लोकल सेवा शुरू नहीं हुई, इसलिए वर्कस्पेस नहीं खुल सकता। इस लॉन्च ने जो कुछ भी शुरू किया था उसे बंद कर दिया गया है, और यह विंडो कुछ ही सेकंड में अपने आप बंद हो जाएगी।",
    next: "अगला कदम Codevalanche को फिर से शुरू करना है। अगर यह बार-बार होता है, तो इस विफलता का विवरण लॉग में है।",
    code: "विफलता कोड विंडो के शीर्षक में और आपकी Codevalanche प्रोफ़ाइल डायरेक्टरी में <b>logs/main.log</b> में है।",
    title: "Codevalanche — शुरू नहीं हो सका ({code})",
};

const JAPANESE: Words = Words {
    heading: "Codevalanche の起動を完了できませんでした",
    runtime: "アプリのローカルサービスが起動しなかったため、ワークスペースを開けません。今回の起動で開始したものはすべて停止しました。このウィンドウは数秒後に自動的に閉じます。",
    next: "次は Codevalanche をもう一度起動してください。繰り返し起きる場合、この失敗の詳細はログにあります。",
    code: "失敗コードはウィンドウのタイトルと、Codevalanche プロファイルディレクトリ内の <b>logs/main.log</b> にあります。",
    title: "Codevalanche — 起動に失敗しました（{code}）",
};

const KOREAN: Words = Words {
    heading: "Codevalanche 시작을 완료하지 못했습니다",
    runtime: "앱의 로컬 서비스가 시작되지 않아 작업 공간을 열 수 없습니다. 이번 실행에서 시작된 모든 것이 중지되었으며, 이 창은 몇 초 후 자동으로 닫힙니다.",
    next: "다음 단계는 Codevalanche를 다시 시작하는 것입니다. 계속 발생하면 이 오류의 자세한 내용은 로그에 있습니다.",
    code: "오류 코드는 창 제목과 Codevalanche 프로필 디렉터리의 <b>logs/main.log</b>에 있습니다.",
    title: "Codevalanche — 시작 실패 ({code})",
};

const CHINESE_SIMPLIFIED: Words = Words {
    heading: "Codevalanche 未能完成启动",
    runtime: "应用的本地服务没有启动，因此无法打开工作区。本次启动开启的所有内容都已停止，此窗口将在几秒钟后自动关闭。",
    next: "下一步是重新启动 Codevalanche。如果问题反复出现，此次失败的详细信息在日志中。",
    code: "失败代码在窗口标题中，也在你的 Codevalanche 配置文件目录中的 <b>logs/main.log</b> 里。",
    title: "Codevalanche — 启动失败（{code}）",
};

const CHINESE_TRADITIONAL: Words = Words {
    heading: "Codevalanche 無法完成啟動",
    runtime: "應用程式的本機服務沒有啟動，因此無法開啟工作區。這次啟動所開啟的一切都已停止，此視窗會在幾秒後自動關閉。",
    next: "下一步是重新啟動 Codevalanche。如果問題一再發生，這次失敗的詳細資訊位於記錄檔中。",
    code: "失敗代碼在視窗標題中，也在你的 Codevalanche 設定檔目錄中的 <b>logs/main.log</b>。",
    title: "Codevalanche — 啟動失敗（{code}）",
};

const ARABIC: Words = Words {
    heading: "تعذّر على \u{2066}Codevalanche\u{2069} إكمال بدء التشغيل",
    runtime: "لم تبدأ الخدمة المحلية للتطبيق، لذلك لا يمكن فتح مساحة العمل. تم إيقاف كل ما بدأه هذا التشغيل، وستُغلق هذه النافذة من تلقاء نفسها خلال ثوانٍ.",
    next: "الخطوة التالية هي تشغيل \u{2066}Codevalanche\u{2069} من جديد. إذا تكرر ذلك، فتفاصيل هذا الفشل موجودة في السجل.",
    code: "رمز الفشل موجود في عنوان النافذة وفي <b>\u{2066}logs/main.log\u{2069}</b> داخل مجلد ملفك الشخصي في \u{2066}Codevalanche\u{2069}.",
    title: "\u{2066}Codevalanche\u{2069} — تعذّر بدء التشغيل (\u{2066}{code}\u{2069})",
};

fn words(language: PageLanguage) -> &'static Words {
    match language {
        PageLanguage::English => &ENGLISH,
        PageLanguage::Romanian => &ROMANIAN,
        PageLanguage::German => &GERMAN,
        PageLanguage::Spanish => &SPANISH,
        PageLanguage::French => &FRENCH,
        PageLanguage::Italian => &ITALIAN,
        PageLanguage::PortugueseBrazil => &PORTUGUESE_BRAZIL,
        PageLanguage::Russian => &RUSSIAN,
        PageLanguage::Turkish => &TURKISH,
        PageLanguage::Indonesian => &INDONESIAN,
        PageLanguage::Vietnamese => &VIETNAMESE,
        PageLanguage::Hindi => &HINDI,
        PageLanguage::Japanese => &JAPANESE,
        PageLanguage::Korean => &KOREAN,
        PageLanguage::ChineseSimplified => &CHINESE_SIMPLIFIED,
        PageLanguage::ChineseTraditional => &CHINESE_TRADITIONAL,
        PageLanguage::Arabic => &ARABIC,
    }
}

/// The window title a failed boot sets: the failure code, in `language`.
pub(crate) fn startup_failed_title(language: PageLanguage, code: &str) -> String {
    words(language).title.replacen("{code}", code, 1)
}

/// `template` (one of the English documents) in `language`: its `<html>` tag
/// and, where they are present, the fatal document's sentences.
pub(crate) fn render(template: &str, language: PageLanguage) -> String {
    let reader = words(language);
    let mut page = template.to_owned();
    for (english, said) in [
        (PageLanguage::English.html_tag(), language.html_tag()),
        (ENGLISH.heading, reader.heading),
        (ENGLISH.runtime, reader.runtime),
        (ENGLISH.next, reader.next),
        (ENGLISH.code, reader.code),
    ] {
        page = page.replacen(english, said, 1);
    }
    page
}

/// The operating system's languages, most preferred first.
pub(crate) fn system_language() -> PageLanguage {
    system_language_ranges().map_or(PageLanguage::English, |ranges| PageLanguage::negotiate(&ranges))
}

/// The language a request for one of the shell's documents is answered in.
fn request_language(headers: &http::HeaderMap) -> PageLanguage {
    if headers.contains_key(http::header::ACCEPT_LANGUAGE) {
        PageLanguage::of_window(headers)
    } else {
        system_language()
    }
}

/// The Studio window's `on_web_resource_request`: the skeleton and the fatal
/// document leave in the reader's language; every other answer is untouched.
pub(crate) fn in_reader_language(
    request: http::Request<Vec<u8>>,
    response: &mut http::Response<Cow<'static, [u8]>>,
) {
    let document = request.uri().path().strip_prefix('/');
    if !matches!(document, Some(STUDIO_FATAL_DOCUMENT | STUDIO_SKELETON_DOCUMENT))
        || !response.status().is_success()
    {
        return;
    }
    let Ok(served) = std::str::from_utf8(response.body()) else {
        return;
    };
    let page = render(served, request_language(request.headers()));
    *response.body_mut() = Cow::Owned(page.into_bytes());
}

/// `GetUserPreferredUILanguages`, as an `Accept-Language`-shaped list.
#[cfg(target_os = "windows")]
fn system_language_ranges() -> Option<String> {
    use windows::Win32::Globalization::{GetUserPreferredUILanguages, MUI_LANGUAGE_NAME};
    let mut count = 0u32;
    let mut length = 0u32;
    // SAFETY: a null buffer asks only for the length, written into `length`.
    unsafe { GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, None, &mut length) }.ok()?;
    let mut buffer = vec![0u16; usize::try_from(length).ok()?];
    // SAFETY: `buffer` holds the `length` UTF-16 units the call just asked for.
    unsafe {
        GetUserPreferredUILanguages(
            MUI_LANGUAGE_NAME,
            &mut count,
            Some(windows_core::PWSTR(buffer.as_mut_ptr())),
            &mut length,
        )
    }
    .ok()?;
    let names = String::from_utf16_lossy(&buffer);
    Some(names.split('\0').filter(|name| !name.is_empty()).collect::<Vec<_>>().join(","))
}

/// The POSIX locale variables, in the order `gettext` reads them.
#[cfg(not(target_os = "windows"))]
fn system_language_ranges() -> Option<String> {
    ["LANGUAGE", "LC_ALL", "LC_MESSAGES", "LANG"]
        .iter()
        .filter_map(|key| std::env::var(key).ok())
        .find(|value| !value.trim().is_empty())
        .map(|value| posix_locale_ranges(&value))
}

/// `ro_RO.UTF-8:en_US` -> `ro_RO,en_US`.
#[cfg(not(target_os = "windows"))]
fn posix_locale_ranges(value: &str) -> String {
    value
        .split(':')
        .map(|locale| locale.split(['.', '@']).next().unwrap_or_default())
        .filter(|locale| !locale.is_empty())
        .collect::<Vec<_>>()
        .join(",")
}

#[cfg(test)]
mod tests {
    use super::*;

    const FATAL: &str = include_str!("../../shell-assets/studio-fatal.html");
    const SKELETON: &str = include_str!("../../shell-assets/studio-skeleton.html");

    const EVERY_LANGUAGE: [PageLanguage; 17] = [
        PageLanguage::English,
        PageLanguage::Romanian,
        PageLanguage::German,
        PageLanguage::Spanish,
        PageLanguage::French,
        PageLanguage::Italian,
        PageLanguage::PortugueseBrazil,
        PageLanguage::Russian,
        PageLanguage::Turkish,
        PageLanguage::Indonesian,
        PageLanguage::Vietnamese,
        PageLanguage::Hindi,
        PageLanguage::Japanese,
        PageLanguage::Korean,
        PageLanguage::ChineseSimplified,
        PageLanguage::ChineseTraditional,
        PageLanguage::Arabic,
    ];

    fn served(document: &str, accept_language: Option<&str>, body: &str) -> String {
        let mut request = http::Request::builder().uri(format!("http://tauri.localhost/{document}"));
        if let Some(value) = accept_language {
            request = request.header(http::header::ACCEPT_LANGUAGE, value);
        }
        let request = request.body(Vec::new()).expect("request");
        let mut response = http::Response::new(Cow::Owned(body.as_bytes().to_vec()));
        in_reader_language(request, &mut response);
        String::from_utf8(response.into_body().into_owned()).expect("utf-8")
    }

    /// Each swap is a replacement of one exact sentence, so each sentence must
    /// be in the document, once, or the swap is a guess.
    #[test]
    fn every_english_sentence_is_in_the_fatal_document_exactly_once() {
        for sentence in [
            PageLanguage::English.html_tag(),
            ENGLISH.heading,
            ENGLISH.runtime,
            ENGLISH.next,
            ENGLISH.code,
        ] {
            assert_eq!(FATAL.matches(sentence).count(), 1, "{sentence:?}");
        }
        assert_eq!(SKELETON.matches(PageLanguage::English.html_tag()).count(), 1);
        assert_eq!(render(FATAL, PageLanguage::English), FATAL);
        assert_eq!(render(SKELETON, PageLanguage::English), SKELETON);
    }

    /// Every language reads the same document: nothing fetched, nothing run,
    /// the policy as it was, every sentence its own.
    #[test]
    fn every_language_is_the_same_fatal_document_with_only_its_words_swapped() {
        for language in EVERY_LANGUAGE {
            let words = words(language);
            let page = render(FATAL, language);
            assert_eq!(page.matches(language.html_tag()).count(), 1, "{language:?}");
            assert!(page.contains("script-src 'none'") && page.contains("form-action 'none'"));
            for offender in ["src=", "href=", "@import", "url(", "<script"] {
                assert!(!page.contains(offender), "{language:?} fetches or runs {offender}");
            }
            assert!(page.contains("logs/main.log"), "{language:?}: the file keeps its name");
            for sentence in [words.heading, words.runtime, words.next, words.code] {
                assert_eq!(page.matches(sentence).count(), 1, "{language:?}: {sentence:?}");
            }
            if language != PageLanguage::English {
                for english in [ENGLISH.heading, ENGLISH.runtime, ENGLISH.next, ENGLISH.code] {
                    assert!(!page.contains(english), "{language:?} still says {english:?}");
                }
            }
            // Only words move: the page minus its sentences is the template
            // minus its own.
            let strip = |mut page: String, words: &Words, html: &str| {
                for sentence in [html, words.heading, words.runtime, words.next, words.code] {
                    page = page.replacen(sentence, "", 1);
                }
                page
            };
            assert_eq!(
                strip(page, words, language.html_tag()),
                strip(FATAL.to_owned(), &ENGLISH, PageLanguage::English.html_tag()),
                "{language:?}"
            );
        }
    }

    /// The first frame has no words; only its declared language follows the
    /// reader, and the mark it draws is untouched.
    #[test]
    fn the_first_frame_changes_only_its_declared_language() {
        for language in EVERY_LANGUAGE {
            let page = render(SKELETON, language);
            assert_eq!(
                page.replacen(language.html_tag(), PageLanguage::English.html_tag(), 1),
                SKELETON,
                "{language:?}"
            );
        }
    }

    #[test]
    fn the_failed_boot_title_carries_the_code_in_every_language() {
        assert_eq!(
            startup_failed_title(PageLanguage::English, "proxy_bind_failed"),
            "Codevalanche — startup failed (proxy_bind_failed)"
        );
        for language in EVERY_LANGUAGE {
            let title = startup_failed_title(language, "proxy_bind_failed");
            assert_eq!(title.matches("proxy_bind_failed").count(), 1, "{language:?}");
            assert!(title.contains("Codevalanche") && !title.contains("{code}"), "{language:?}");
            if language != PageLanguage::English {
                assert!(!title.contains("startup failed"), "{language:?}: {title}");
            }
        }
    }

    /// The hook answers the two documents in the window's language and leaves
    /// every other answer, and every failed one, exactly as it was.
    #[test]
    fn the_window_hook_translates_only_the_shell_documents() {
        assert_eq!(
            served(STUDIO_FATAL_DOCUMENT, Some("ro-RO,ro;q=0.9,en;q=0.8"), FATAL),
            render(FATAL, PageLanguage::Romanian)
        );
        assert_eq!(
            served(STUDIO_SKELETON_DOCUMENT, Some("ar-EG"), SKELETON),
            render(SKELETON, PageLanguage::Arabic)
        );
        assert_eq!(served(STUDIO_FATAL_DOCUMENT, Some("nl-NL"), FATAL), FATAL);
        // No header: the operating system's languages, as WebView2 would send.
        assert_eq!(
            served(STUDIO_FATAL_DOCUMENT, None, FATAL),
            render(FATAL, system_language())
        );
        assert_eq!(served("studio-service-stopped.html", Some("ro"), FATAL), FATAL);
        assert_eq!(served("index.html", Some("ro"), FATAL), FATAL);

        let request = http::Request::builder()
            .uri(format!("http://tauri.localhost/{STUDIO_FATAL_DOCUMENT}"))
            .header(http::header::ACCEPT_LANGUAGE, "ro")
            .body(Vec::new())
            .expect("request");
        let mut missing = http::Response::new(Cow::Borrowed(FATAL.as_bytes()));
        *missing.status_mut() = http::StatusCode::NOT_FOUND;
        in_reader_language(request, &mut missing);
        assert_eq!(missing.body().as_ref(), FATAL.as_bytes());
    }

    #[test]
    fn the_operating_system_language_is_one_of_the_seventeen() {
        assert!(EVERY_LANGUAGE.contains(&system_language()));
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn posix_locales_become_a_preference_list() {
        assert_eq!(posix_locale_ranges("ro_RO.UTF-8"), "ro_RO");
        assert_eq!(posix_locale_ranges("de_DE@euro:en_US.UTF-8"), "de_DE,en_US");
        assert_eq!(PageLanguage::negotiate(&posix_locale_ranges("C.UTF-8")), PageLanguage::English);
        assert_eq!(PageLanguage::negotiate(&posix_locale_ranges("zh_TW.UTF-8")), PageLanguage::ChineseTraditional);
    }
}

//! The service-stopped page in the reader's language, naming only what is on
//! the reader's screen.
//!
//! N2 release readiness S1 (13 Oct 2026). The page a person is left on once
//! the background service has stopped for good had two faults:
//!
//! * it was English whatever language the person reads, and
//! * on Windows and Linux it told the reader to use `Help ▸ Restart Sidecar`,
//!   a row of the workspace's own titlebar, which the navigation that puts
//!   this page on screen has just replaced. Only the macOS menu bar outlives
//!   the page.
//!
//! The document on disk stays the English page, whole and readable, because
//! that is what the shell's document scans read (`tests/electron_parity.rs`,
//! `window::tests`). A window is answered with that document with its
//! sentences swapped for the reader's, which is the same one-sentence swap the
//! restarting answer has always been, and with the menu sentence dropped where
//! there is no menu on screen. The policy, the one control and the structure
//! do not change.
//!
//! WHICH LANGUAGE. The shell keeps no UI locale of its own (the Studio's lives
//! in the renderer), and the page runs no script that could read one. The one
//! language this path is told is the window engine's `Accept-Language`, which
//! WebView2 and WKWebView fill from the operating system's languages. The
//! languages are the Studio's eighteen; anything else reads in English.
//!
//! The menu row keeps its English label in every language, because that is the
//! label the native menu shows. Latin names inside Arabic are isolated
//! (U+2066 … U+2069), the way the Studio's Arabic bundle does it.

use http::{HeaderMap, Method};

/// Whether this request is a WINDOW asking for a page.
///
/// Only a top-level document navigation gets the human-readable page. Every
/// other request — `fetch`, a script, an image, a poll — keeps the typed
/// plain-text code it has always had, because that is what a renderer parses
/// and what the transport tests pin. A browser engine puts `text/html` FIRST in
/// `Accept` for a navigation and nowhere near first for a subresource (`*/*`
/// for script and fetch, `image/...` for images, `text/css` for stylesheets),
/// so the first media type is the whole test. The method is checked as well, so
/// a POST that happens to accept HTML is not answered with a page either.
pub(super) fn is_document_navigation(method: &Method, headers: &HeaderMap) -> bool {
    if method != Method::GET {
        return false;
    }
    headers
        .get(http::header::ACCEPT)
        .and_then(|value| value.to_str().ok())
        .and_then(|accept| accept.split(',').next())
        .is_some_and(|first| {
            first
                .split(';')
                .next()
                .unwrap_or(first)
                .trim()
                .eq_ignore_ascii_case("text/html")
        })
}

/// A language the stopped page can be read in: the Studio's eighteen.
///
/// `Copy`, so it travels beside "a window asked" through the connect path
/// without that path knowing what a page is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PageLanguage {
    English,
    Romanian,
    German,
    Spanish,
    French,
    Italian,
    PortugueseBrazil,
    Russian,
    Turkish,
    Indonesian,
    Vietnamese,
    Hindi,
    Tamil,
    Japanese,
    Korean,
    ChineseSimplified,
    ChineseTraditional,
    Arabic,
}

/// Every sentence of the page, already escaped for HTML.
struct Words {
    /// The opening `<html>` tag: language, and direction where it is not LTR.
    html: &'static str,
    heading: &'static str,
    lead: &'static str,
    restarting_lead: &'static str,
    control: &'static str,
    menu: &'static str,
    saved: &'static str,
    logs: &'static str,
}

/// The sentences exactly as `studio-service-stopped.html` spells them.
const ENGLISH: Words = Words {
    html: "<html lang=\"en\">",
    heading: "Codevalanche&rsquo;s background service stopped",
    lead: super::SERVICE_STOPPED_LEAD,
    restarting_lead: super::SERVICE_RESTARTING_LEAD,
    control: "Restart the background service",
    menu: "Wherever the menu is on screen, <b>Help &#9656; Restart Sidecar</b> does the same thing.",
    saved: "Everything that had already finished is saved. Nothing else on this machine was changed, and the window stays open so you can choose when to try again.",
    logs: "If it keeps stopping, the details are in <b>logs/main.log</b>, in your Codevalanche profile directory.",
};

/// Romanian, in the familiar register the Studio uses.
const ROMANIAN: Words = Words {
    html: "<html lang=\"ro\">",
    heading: "Serviciul de fundal Codevalanche s-a oprit",
    lead: "Folosește butonul de mai jos ca să-l pornești din nou sau închide și redeschide aplicația.",
    restarting_lead: "Se repornește&hellip; spațiul de lucru revine singur într-o clipă.",
    control: "Repornește serviciul de fundal",
    menu: "Oriunde se află meniul pe ecran, <b>Help &#9656; Restart Sidecar</b> face același lucru.",
    saved: "Tot ce se terminase deja este salvat. Nimic altceva de pe acest computer nu a fost modificat, iar fereastra rămâne deschisă ca să alegi tu când încerci din nou.",
    logs: "Dacă se tot oprește, detaliile sunt în <b>logs/main.log</b>, în directorul profilului tău Codevalanche.",
};

const GERMAN: Words = Words {
    html: "<html lang=\"de\">",
    heading: "Der Hintergrunddienst von Codevalanche wurde beendet",
    lead: "Starte ihn mit der Schaltfläche unten neu oder schließe die App und öffne sie erneut.",
    restarting_lead: "Wird neu gestartet&hellip; der Arbeitsbereich ist gleich von selbst wieder da.",
    control: "Hintergrunddienst neu starten",
    menu: "Wo auch immer das Menü auf dem Bildschirm ist, <b>Help &#9656; Restart Sidecar</b> macht dasselbe.",
    saved: "Alles, was bereits fertig war, ist gespeichert. Sonst wurde auf diesem Computer nichts geändert, und das Fenster bleibt offen, damit du selbst entscheidest, wann du es erneut versuchst.",
    logs: "Wenn er immer wieder stoppt, stehen die Details in <b>logs/main.log</b> in deinem Codevalanche-Profilordner.",
};

const SPANISH: Words = Words {
    html: "<html lang=\"es\">",
    heading: "El servicio en segundo plano de Codevalanche se detuvo",
    lead: "Usa el botón de abajo para iniciarlo de nuevo, o cierra y vuelve a abrir la aplicación.",
    restarting_lead: "Reiniciando&hellip; el espacio de trabajo volverá solo en un momento.",
    control: "Reiniciar el servicio en segundo plano",
    menu: "Dondequiera que esté el menú en pantalla, <b>Help &#9656; Restart Sidecar</b> hace lo mismo.",
    saved: "Todo lo que ya había terminado está guardado. No se cambió nada más en este equipo, y la ventana sigue abierta para que elijas cuándo volver a intentarlo.",
    logs: "Si se sigue deteniendo, los detalles están en <b>logs/main.log</b>, en la carpeta de tu perfil de Codevalanche.",
};

const FRENCH: Words = Words {
    html: "<html lang=\"fr\">",
    heading: "Le service d’arrière-plan de Codevalanche s’est arrêté",
    lead: "Utilisez le bouton ci-dessous pour le redémarrer, ou fermez puis rouvrez l’application.",
    restarting_lead: "Redémarrage&hellip; l’espace de travail reviendra de lui-même dans un instant.",
    control: "Redémarrer le service d’arrière-plan",
    menu: "Où que se trouve le menu à l’écran, <b>Help &#9656; Restart Sidecar</b> fait la même chose.",
    saved: "Tout ce qui était déjà terminé est enregistré. Rien d’autre n’a été modifié sur cet ordinateur, et la fenêtre reste ouverte pour que vous choisissiez quand réessayer.",
    logs: "Si l’arrêt se répète, les détails se trouvent dans <b>logs/main.log</b>, dans le dossier de votre profil Codevalanche.",
};

const ITALIAN: Words = Words {
    html: "<html lang=\"it\">",
    heading: "Il servizio in background di Codevalanche si è interrotto",
    lead: "Usa il pulsante qui sotto per riavviarlo, oppure chiudi e riapri l’app.",
    restarting_lead: "Riavvio in corso&hellip; l’area di lavoro tornerà da sola tra un attimo.",
    control: "Riavvia il servizio in background",
    menu: "Ovunque si trovi il menu sullo schermo, <b>Help &#9656; Restart Sidecar</b> fa la stessa cosa.",
    saved: "Tutto ciò che era già terminato è salvato. Nient’altro è stato modificato su questo computer e la finestra resta aperta, così puoi scegliere quando riprovare.",
    logs: "Se continua a interrompersi, i dettagli sono in <b>logs/main.log</b>, nella cartella del tuo profilo Codevalanche.",
};

const PORTUGUESE_BRAZIL: Words = Words {
    html: "<html lang=\"pt-BR\">",
    heading: "O serviço em segundo plano do Codevalanche parou",
    lead: "Use o botão abaixo para iniciá-lo novamente, ou feche e abra o app de novo.",
    restarting_lead: "Reiniciando&hellip; o espaço de trabalho vai voltar sozinho em instantes.",
    control: "Reiniciar o serviço em segundo plano",
    menu: "Onde quer que o menu esteja na tela, <b>Help &#9656; Restart Sidecar</b> faz a mesma coisa.",
    saved: "Tudo o que já tinha terminado está salvo. Nada mais neste computador foi alterado, e a janela continua aberta para você escolher quando tentar de novo.",
    logs: "Se continuar parando, os detalhes estão em <b>logs/main.log</b>, na pasta do seu perfil do Codevalanche.",
};

const RUSSIAN: Words = Words {
    html: "<html lang=\"ru\">",
    heading: "Фоновая служба Codevalanche остановлена",
    lead: "Нажмите кнопку ниже, чтобы запустить её снова, или закройте и снова откройте приложение.",
    restarting_lead: "Перезапуск&hellip; рабочее пространство вернётся само через мгновение.",
    control: "Перезапустить фоновую службу",
    menu: "Где бы ни было меню на экране, <b>Help &#9656; Restart Sidecar</b> делает то же самое.",
    saved: "Всё, что уже было завершено, сохранено. Больше ничего на этом компьютере не изменилось, а окно остаётся открытым, чтобы вы сами выбрали, когда попробовать снова.",
    logs: "Если служба продолжает останавливаться, подробности — в <b>logs/main.log</b> в папке вашего профиля Codevalanche.",
};

const TURKISH: Words = Words {
    html: "<html lang=\"tr\">",
    heading: "Codevalanche arka plan hizmeti durdu",
    lead: "Yeniden başlatmak için aşağıdaki düğmeyi kullanın ya da uygulamayı kapatıp yeniden açın.",
    restarting_lead: "Yeniden başlatılıyor&hellip; çalışma alanı birazdan kendiliğinden geri gelecek.",
    control: "Arka plan hizmetini yeniden başlat",
    menu: "Menü ekranın neresinde olursa olsun, <b>Help &#9656; Restart Sidecar</b> aynı işi yapar.",
    saved: "Tamamlanmış olan her şey kaydedildi. Bu bilgisayarda başka hiçbir şey değiştirilmedi ve pencere açık kalıyor; ne zaman yeniden deneyeceğinize siz karar verin.",
    logs: "Durmaya devam ederse ayrıntılar Codevalanche profil klasörünüzdeki <b>logs/main.log</b> dosyasındadır.",
};

const INDONESIAN: Words = Words {
    html: "<html lang=\"id\">",
    heading: "Layanan latar belakang Codevalanche berhenti",
    lead: "Gunakan tombol di bawah untuk memulainya lagi, atau tutup lalu buka kembali aplikasinya.",
    restarting_lead: "Memulai ulang&hellip; ruang kerja akan kembali dengan sendirinya sebentar lagi.",
    control: "Mulai ulang layanan latar belakang",
    menu: "Di mana pun menu berada di layar, <b>Help &#9656; Restart Sidecar</b> melakukan hal yang sama.",
    saved: "Semua yang sudah selesai telah disimpan. Tidak ada hal lain di komputer ini yang diubah, dan jendela tetap terbuka agar Anda bisa memilih kapan mencoba lagi.",
    logs: "Jika terus berhenti, detailnya ada di <b>logs/main.log</b>, di folder profil Codevalanche Anda.",
};

const VIETNAMESE: Words = Words {
    html: "<html lang=\"vi\">",
    heading: "Dịch vụ nền của Codevalanche đã dừng",
    lead: "Dùng nút bên dưới để khởi động lại, hoặc đóng rồi mở lại ứng dụng.",
    restarting_lead: "Đang khởi động lại&hellip; không gian làm việc sẽ tự quay lại sau giây lát.",
    control: "Khởi động lại dịch vụ nền",
    menu: "Dù menu ở đâu trên màn hình, <b>Help &#9656; Restart Sidecar</b> cũng làm điều tương tự.",
    saved: "Mọi thứ đã hoàn tất đều được lưu. Không có gì khác trên máy tính này bị thay đổi, và cửa sổ vẫn mở để bạn chọn khi nào thử lại.",
    logs: "Nếu dịch vụ cứ dừng, chi tiết nằm trong <b>logs/main.log</b>, trong thư mục hồ sơ Codevalanche của bạn.",
};

const HINDI: Words = Words {
    html: "<html lang=\"hi\">",
    heading: "Codevalanche की बैकग्राउंड सेवा बंद हो गई",
    lead: "इसे फिर से शुरू करने के लिए नीचे दिए बटन का उपयोग करें, या ऐप को बंद करके फिर से खोलें।",
    restarting_lead: "फिर से शुरू हो रही है&hellip; वर्कस्पेस कुछ ही पल में अपने आप वापस आ जाएगा।",
    control: "बैकग्राउंड सेवा फिर से शुरू करें",
    menu: "मेन्यू स्क्रीन पर जहाँ भी हो, <b>Help &#9656; Restart Sidecar</b> यही काम करता है।",
    saved: "जो कुछ पहले ही पूरा हो चुका था, वह सहेजा गया है। इस कंप्यूटर पर और कुछ नहीं बदला गया, और विंडो खुली रहती है ताकि आप चुन सकें कि फिर से कब कोशिश करनी है।",
    logs: "अगर यह बार-बार बंद होती है, तो विवरण आपकी Codevalanche प्रोफ़ाइल डायरेक्टरी में <b>logs/main.log</b> में हैं।",
};

const TAMIL: Words = Words {
    html: "<html lang=\"ta\">",
    heading: "Codevalanche-இன் பின்னணிச் சேவை நின்றது",
    lead: "அதை மீண்டும் தொடங்கக் கீழே உள்ள பொத்தானைப் பயன்படுத்தவும் அல்லது செயலியை மூடி மீண்டும் திறக்கவும்.",
    restarting_lead: "மறுதொடக்கம் செய்கிறது&hellip; பணியிடம் சில நொடிகளில் தானாகத் திரும்பும்.",
    control: "பின்னணிச் சேவையை மறுதொடக்கம் செய்யவும்",
    menu: "மெனு திரையில் எங்கிருந்தாலும், <b>Help &#9656; Restart Sidecar</b> இதையே செய்யும்.",
    saved: "ஏற்கெனவே முடிந்தவை அனைத்தும் சேமிக்கப்பட்டுள்ளன. இந்தக் கணினியில் வேறு எதுவும் மாற்றப்படவில்லை; எப்போது மீண்டும் முயற்சிக்க வேண்டும் என நீங்கள் தேர்ந்தெடுக்க, சாளரம் திறந்தே இருக்கும்.",
    logs: "அது தொடர்ந்து நின்றால், விவரங்கள் உங்கள் Codevalanche சுயவிவரக் கோப்புறையில் உள்ள <b>logs/main.log</b> கோப்பில் உள்ளன.",
};

const JAPANESE: Words = Words {
    html: "<html lang=\"ja\">",
    heading: "Codevalanche のバックグラウンドサービスが停止しました",
    lead: "下のボタンで再起動するか、アプリを閉じてもう一度開いてください。",
    restarting_lead: "再起動しています&hellip;まもなくワークスペースが自動的に戻ります。",
    control: "バックグラウンドサービスを再起動",
    menu: "メニューが画面のどこにあっても、<b>Help &#9656; Restart Sidecar</b> で同じことができます。",
    saved: "すでに完了していた作業は保存されています。このコンピューター上のほかのものは何も変更されていません。ウィンドウは開いたままなので、再試行するタイミングを選べます。",
    logs: "停止が繰り返される場合、詳細は Codevalanche プロファイルディレクトリ内の <b>logs/main.log</b> にあります。",
};

const KOREAN: Words = Words {
    html: "<html lang=\"ko\">",
    heading: "Codevalanche 백그라운드 서비스가 중지되었습니다",
    lead: "아래 버튼으로 다시 시작하거나, 앱을 닫았다가 다시 여세요.",
    restarting_lead: "다시 시작하는 중&hellip; 잠시 후 작업 공간이 자동으로 돌아옵니다.",
    control: "백그라운드 서비스 다시 시작",
    menu: "메뉴가 화면 어디에 있든 <b>Help &#9656; Restart Sidecar</b>도 같은 일을 합니다.",
    saved: "이미 완료된 작업은 모두 저장되었습니다. 이 컴퓨터의 다른 것은 아무것도 변경되지 않았으며, 창은 열린 상태로 유지되므로 언제 다시 시도할지 선택할 수 있습니다.",
    logs: "계속 중지되면 Codevalanche 프로필 디렉터리의 <b>logs/main.log</b>에서 자세한 내용을 확인하세요.",
};

const CHINESE_SIMPLIFIED: Words = Words {
    html: "<html lang=\"zh-Hans\">",
    heading: "Codevalanche 的后台服务已停止",
    lead: "使用下面的按钮重新启动它，或关闭并重新打开应用。",
    restarting_lead: "正在重新启动&hellip;工作区稍后会自动恢复。",
    control: "重新启动后台服务",
    menu: "无论菜单在屏幕上的什么位置，<b>Help &#9656; Restart Sidecar</b> 都能做同样的事。",
    saved:
        "已经完成的内容都已保存。这台电脑上的其他内容都没有更改，窗口会保持打开，由你决定何时重试。",
    logs: "如果它一再停止，详细信息在你的 Codevalanche 配置文件目录中的 <b>logs/main.log</b> 里。",
};

const CHINESE_TRADITIONAL: Words = Words {
    html: "<html lang=\"zh-Hant\">",
    heading: "Codevalanche 的背景服務已停止",
    lead: "使用下方的按鈕重新啟動，或關閉後重新開啟應用程式。",
    restarting_lead: "正在重新啟動&hellip;工作區稍後會自動恢復。",
    control: "重新啟動背景服務",
    menu: "無論選單在畫面上的哪個位置，<b>Help &#9656; Restart Sidecar</b> 都能做同樣的事。",
    saved:
        "已經完成的內容都已儲存。這台電腦上的其他內容都沒有變更，視窗會保持開啟，由你決定何時重試。",
    logs: "如果它一再停止，詳細資訊位於你的 Codevalanche 設定檔目錄中的 <b>logs/main.log</b>。",
};

const ARABIC: Words = Words {
    html: "<html lang=\"ar\" dir=\"rtl\">",
    heading: "توقفت خدمة الخلفية في \u{2066}Codevalanche\u{2069}",
    lead: "استخدم الزر أدناه لتشغيلها من جديد، أو أغلق التطبيق وأعد فتحه.",
    restarting_lead: "جارٍ إعادة التشغيل&hellip; ستعود مساحة العمل من تلقاء نفسها خلال لحظة.",
    control: "إعادة تشغيل خدمة الخلفية",
    menu: "أينما كانت القائمة على الشاشة، يؤدي <b>\u{2066}Help &#9656; Restart Sidecar\u{2069}</b> الأمر نفسه.",
    saved: "كل ما كان قد اكتمل محفوظ. لم يتغير أي شيء آخر على هذا الجهاز، وتبقى النافذة مفتوحة لتختار متى تحاول مرة أخرى.",
    logs: "إذا استمرت في التوقف، فالتفاصيل موجودة في <b>\u{2066}logs/main.log\u{2069}</b> داخل مجلد ملفك الشخصي في \u{2066}Codevalanche\u{2069}.",
};

/// The caller's own table of words, one constant for each language, picked by language.
macro_rules! in_language {
    ($language:expr) => {
        match $language {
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
            PageLanguage::Tamil => &TAMIL,
            PageLanguage::Japanese => &JAPANESE,
            PageLanguage::Korean => &KOREAN,
            PageLanguage::ChineseSimplified => &CHINESE_SIMPLIFIED,
            PageLanguage::ChineseTraditional => &CHINESE_TRADITIONAL,
            PageLanguage::Arabic => &ARABIC,
        }
    };
}
pub(crate) use in_language;

impl PageLanguage {
    #[cfg(test)]
    pub(crate) const ALL: [Self; 18] = [
        Self::English,
        Self::Romanian,
        Self::German,
        Self::Spanish,
        Self::French,
        Self::Italian,
        Self::PortugueseBrazil,
        Self::Russian,
        Self::Turkish,
        Self::Indonesian,
        Self::Vietnamese,
        Self::Hindi,
        Self::Tamil,
        Self::Japanese,
        Self::Korean,
        Self::ChineseSimplified,
        Self::ChineseTraditional,
        Self::Arabic,
    ];

    /// The language of the window that asked.
    pub(crate) fn of_window(headers: &HeaderMap) -> Self {
        headers
            .get(http::header::ACCEPT_LANGUAGE)
            .and_then(|value| value.to_str().ok())
            .map_or(Self::English, Self::negotiate)
    }

    /// The most preferred range in `Accept-Language` the page has words for;
    /// ties keep the header's order, and `q=0` means "not this one".
    pub(crate) fn negotiate(accept_language: &str) -> Self {
        let mut ranges: Vec<(f32, usize, &str)> = accept_language
            .split(',')
            .enumerate()
            .filter_map(|(order, range)| {
                let mut parts = range.split(';');
                let tag = parts.next()?.trim();
                let quality = parts
                    .find_map(|part| part.trim().strip_prefix("q="))
                    .map_or(Some(1.0), |q| q.trim().parse::<f32>().ok())?;
                (!tag.is_empty() && quality > 0.0).then_some((quality, order, tag))
            })
            .collect();
        ranges.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
        ranges
            .into_iter()
            .find_map(|(_, _, tag)| Self::of_tag(tag))
            .unwrap_or(Self::English)
    }

    /// One BCP 47 tag, by its primary subtag; Chinese by script or region.
    fn of_tag(tag: &str) -> Option<Self> {
        let tag = tag.to_ascii_lowercase();
        let mut subtags = tag.split(['-', '_']);
        Some(match subtags.next()? {
            "en" => Self::English,
            "ro" => Self::Romanian,
            "de" => Self::German,
            "es" => Self::Spanish,
            "fr" => Self::French,
            "it" => Self::Italian,
            "pt" => Self::PortugueseBrazil,
            "ru" => Self::Russian,
            "tr" => Self::Turkish,
            "id" | "in" => Self::Indonesian,
            "vi" => Self::Vietnamese,
            "hi" => Self::Hindi,
            "ta" => Self::Tamil,
            "ja" => Self::Japanese,
            "ko" => Self::Korean,
            "ar" => Self::Arabic,
            "zh" if subtags.any(|subtag| matches!(subtag, "hant" | "tw" | "hk" | "mo")) => {
                Self::ChineseTraditional
            }
            "zh" => Self::ChineseSimplified,
            _ => return None,
        })
    }

    /// The opening `<html>` tag in this language: the same table, read by the
    /// shell's other documents (`window::fatal_page`).
    pub(crate) fn html_tag(self) -> &'static str {
        self.words().html
    }

    /// n10 F5: the Studio's own tag for this language (`CODEVALANCHE_UI_LOCALE_TAGS`).
    pub(crate) fn tag(self) -> &'static str {
        match self {
            Self::English => "en",
            Self::Romanian => "ro",
            Self::German => "de",
            Self::Spanish => "es",
            Self::French => "fr",
            Self::Italian => "it",
            Self::PortugueseBrazil => "pt-BR",
            Self::Russian => "ru",
            Self::Turkish => "tr",
            Self::Indonesian => "id",
            Self::Vietnamese => "vi",
            Self::Hindi => "hi",
            Self::Tamil => "ta",
            Self::Japanese => "ja",
            Self::Korean => "ko",
            Self::ChineseSimplified => "zh-Hans",
            Self::ChineseTraditional => "zh-Hant",
            Self::Arabic => "ar",
        }
    }

    fn words(self) -> &'static Words {
        match self {
            Self::English => &ENGLISH,
            Self::Romanian => &ROMANIAN,
            Self::German => &GERMAN,
            Self::Spanish => &SPANISH,
            Self::French => &FRENCH,
            Self::Italian => &ITALIAN,
            Self::PortugueseBrazil => &PORTUGUESE_BRAZIL,
            Self::Russian => &RUSSIAN,
            Self::Turkish => &TURKISH,
            Self::Indonesian => &INDONESIAN,
            Self::Vietnamese => &VIETNAMESE,
            Self::Hindi => &HINDI,
            Self::Tamil => &TAMIL,
            Self::Japanese => &JAPANESE,
            Self::Korean => &KOREAN,
            Self::ChineseSimplified => &CHINESE_SIMPLIFIED,
            Self::ChineseTraditional => &CHINESE_TRADITIONAL,
            Self::Arabic => &ARABIC,
        }
    }
}

/// The page a window is answered with: `template` (the English document) in
/// `language`, as the stopped page or, once its control has been used, as the
/// restarting page.
pub(crate) fn render(template: &str, language: PageLanguage, restarting: bool) -> String {
    let words = language.words();
    let mut page = template.to_owned();
    if !cfg!(target_os = "macos") {
        page = page.replacen(&format!("<p>{}</p>", ENGLISH.menu), "", 1);
    }
    let lead = if restarting {
        words.restarting_lead
    } else {
        words.lead
    };
    for (english, said) in [
        (ENGLISH.html, words.html),
        (ENGLISH.heading, words.heading),
        (ENGLISH.lead, lead),
        (ENGLISH.control, words.control),
        (ENGLISH.menu, words.menu),
        (ENGLISH.saved, words.saved),
        (ENGLISH.logs, words.logs),
    ] {
        page = page.replacen(english, said, 1);
    }
    page
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_requires_a_readable_first_media_type_and_get() {
        let mut headers = HeaderMap::new();
        headers.insert(http::header::ACCEPT, http::HeaderValue::from_static("Text/HTML; charset=utf-8, */*"));
        assert!(is_document_navigation(&Method::GET, &headers));
        assert!(!is_document_navigation(&Method::HEAD, &headers));
        headers.insert(http::header::ACCEPT, http::HeaderValue::from_static("text/plain, text/html"));
        assert!(!is_document_navigation(&Method::GET, &headers));
        let opaque = http::HeaderValue::from_bytes(&[0x80]);
        assert!(opaque.is_ok());
        if let Ok(value) = opaque {
            headers.insert(http::header::ACCEPT, value);
            assert!(!is_document_navigation(&Method::GET, &headers));
        }
    }

    const TEMPLATE: &str = include_str!("../../shell-assets/studio-service-stopped.html");

    /// Each swap is a replacement of one exact sentence, so each sentence must
    /// be in the document, once, or the swap is a guess.
    #[test]
    fn every_english_sentence_is_in_the_document_exactly_once() {
        for sentence in [
            ENGLISH.html,
            ENGLISH.heading,
            ENGLISH.lead,
            ENGLISH.control,
            ENGLISH.menu,
            ENGLISH.saved,
            ENGLISH.logs,
        ] {
            assert_eq!(TEMPLATE.matches(sentence).count(), 1, "{sentence:?}");
        }
        assert_eq!(
            TEMPLATE
                .matches(&format!("<p>{}</p>", ENGLISH.menu))
                .count(),
            1
        );
    }

    /// Every language reads the same document: one control to the shell's own
    /// path, nothing fetched, the policy as it was, every sentence its own and
    /// nothing from inside the machine.
    #[test]
    fn every_language_is_the_same_document_with_only_its_words_swapped() {
        for language in PageLanguage::ALL {
            let words = language.words();
            for restarting in [false, true] {
                let page = render(TEMPLATE, language, restarting);
                assert_eq!(page.matches(words.html).count(), 1, "{language:?}");
                assert!(page.contains("script-src 'none'") && page.contains("form-action 'none'"));
                assert_eq!(page.matches("href=").count(), 1);
                assert!(page.contains(&format!(
                    "href=\"{}\">{}</a>",
                    super::super::SERVICE_RESTART_PATH,
                    words.control
                )));
                assert!(!page.contains("src="));
                assert!(
                    page.contains("logs/main.log"),
                    "{language:?}: the file keeps its name"
                );
                let lead = if restarting {
                    words.restarting_lead
                } else {
                    words.lead
                };
                for sentence in [words.heading, lead, words.saved, words.logs] {
                    assert_eq!(
                        page.matches(sentence).count(),
                        1,
                        "{language:?}: {sentence:?}"
                    );
                }
                assert_eq!(
                    page.contains(words.menu),
                    cfg!(target_os = "macos"),
                    "{language:?}: the menu is named only where it is on screen"
                );
                if language != PageLanguage::English {
                    for english in [
                        ENGLISH.heading,
                        ENGLISH.lead,
                        ENGLISH.restarting_lead,
                        ENGLISH.saved,
                        ENGLISH.logs,
                    ] {
                        assert!(
                            !page.contains(english),
                            "{language:?} still says {english:?}"
                        );
                    }
                }
                let remainder = page.replace("Restart Sidecar", "").to_ascii_lowercase();
                for forbidden in [
                    "sidecar",
                    "503",
                    "502",
                    "proxy",
                    "supervisor",
                    "restart_limit",
                    "node.exe",
                    "panic",
                    "exit code",
                    "at codevalanche",
                ] {
                    assert!(
                        !remainder.contains(forbidden),
                        "{language:?} shows {forbidden:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn the_window_language_is_negotiated_by_preference_and_falls_back_to_english() {
        for (header, expected) in [
            (
                "ro-RO,ro;q=0.9,en-US;q=0.8,en;q=0.7",
                PageLanguage::Romanian,
            ),
            ("RO", PageLanguage::Romanian),
            ("en-US,en;q=0.9,ro;q=0.8", PageLanguage::English),
            ("nl-NL,nl;q=0.9,ro;q=0.5", PageLanguage::Romanian),
            ("en;q=0.5, de;q=0.8", PageLanguage::German),
            ("ro;q=0,en;q=0.1", PageLanguage::English),
            ("pt-PT", PageLanguage::PortugueseBrazil),
            ("zh-CN,zh;q=0.9", PageLanguage::ChineseSimplified),
            ("zh-TW", PageLanguage::ChineseTraditional),
            ("zh-Hant-HK", PageLanguage::ChineseTraditional),
            ("in-ID", PageLanguage::Indonesian),
            ("ar-EG", PageLanguage::Arabic),
            ("nl-NL,nl;q=0.9", PageLanguage::English),
            ("ro;q=bogus", PageLanguage::English),
            ("", PageLanguage::English),
        ] {
            assert_eq!(PageLanguage::negotiate(header), expected, "{header:?}");
        }
        assert_eq!(
            PageLanguage::of_window(&HeaderMap::new()),
            PageLanguage::English
        );
        // Arabic is laid out right to left; nothing else is.
        assert!(ARABIC.html.contains("dir=\"rtl\""));
        assert_eq!(
            PageLanguage::ALL
                .iter()
                .filter(|language| language.words().html.contains("dir="))
                .count(),
            1
        );
    }
}

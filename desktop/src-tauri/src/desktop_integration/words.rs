//! The tray's words, in the Studio's seventeen languages.
//!
//! The tray menu is native: it has no page and no `Accept-Language`, so it
//! reads the operating system's preferred UI languages, the same way the
//! failed-boot title does (`window::fatal_page::system_language`). "New
//! conversation" is the Studio's own `studio.core.newConversation` in each
//! bundle, so the tray and the window say the same thing.
//!
//! Latin names inside Arabic are isolated (U+2066 … U+2069), the way the
//! Studio's Arabic bundle does it.

use crate::proxy::stopped_page::PageLanguage;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrayWords {
    pub open: &'static str,
    pub new_conversation: &'static str,
    pub quick_ask: &'static str,
    pub quit: &'static str,
    /// The tooltip's second half while at least one run is active.
    pub working: &'static str,
}

const ENGLISH: TrayWords = TrayWords {
    open: "Open Codevalanche",
    new_conversation: "New conversation",
    quick_ask: "Quick Ask",
    quit: "Quit Codevalanche",
    working: "Agent working",
};
const ROMANIAN: TrayWords = TrayWords {
    open: "Deschide Codevalanche",
    new_conversation: "Conversație nouă",
    quick_ask: "Întrebare rapidă",
    quit: "Închide Codevalanche",
    working: "Agentul lucrează",
};
const GERMAN: TrayWords = TrayWords {
    open: "Codevalanche öffnen",
    new_conversation: "Neue Unterhaltung",
    quick_ask: "Schnellfrage",
    quit: "Codevalanche beenden",
    working: "Agent arbeitet",
};
const SPANISH: TrayWords = TrayWords {
    open: "Abrir Codevalanche",
    new_conversation: "Nueva conversación",
    quick_ask: "Pregunta rápida",
    quit: "Salir de Codevalanche",
    working: "Agente trabajando",
};
const FRENCH: TrayWords = TrayWords {
    open: "Ouvrir Codevalanche",
    new_conversation: "Nouvelle conversation",
    quick_ask: "Question rapide",
    quit: "Quitter Codevalanche",
    working: "Agent au travail",
};
const ITALIAN: TrayWords = TrayWords {
    open: "Apri Codevalanche",
    new_conversation: "Nuova conversazione",
    quick_ask: "Domanda rapida",
    quit: "Esci da Codevalanche",
    working: "Agente al lavoro",
};
const PORTUGUESE_BRAZIL: TrayWords = TrayWords {
    open: "Abrir o Codevalanche",
    new_conversation: "Nova conversa",
    quick_ask: "Pergunta rápida",
    quit: "Sair do Codevalanche",
    working: "Agente trabalhando",
};
const RUSSIAN: TrayWords = TrayWords {
    open: "Открыть Codevalanche",
    new_conversation: "Новый диалог",
    quick_ask: "Быстрый вопрос",
    quit: "Выйти из Codevalanche",
    working: "Агент работает",
};
const TURKISH: TrayWords = TrayWords {
    open: "Codevalanche'ı aç",
    new_conversation: "Yeni konuşma",
    quick_ask: "Hızlı soru",
    quit: "Codevalanche'tan çık",
    working: "Ajan çalışıyor",
};
const INDONESIAN: TrayWords = TrayWords {
    open: "Buka Codevalanche",
    new_conversation: "Percakapan baru",
    quick_ask: "Tanya cepat",
    quit: "Keluar dari Codevalanche",
    working: "Agen sedang bekerja",
};
const VIETNAMESE: TrayWords = TrayWords {
    open: "Mở Codevalanche",
    new_conversation: "Cuộc trò chuyện mới",
    quick_ask: "Hỏi nhanh",
    quit: "Thoát Codevalanche",
    working: "Tác tử đang làm việc",
};
const HINDI: TrayWords = TrayWords {
    open: "Codevalanche खोलें",
    new_conversation: "नई बातचीत",
    quick_ask: "त्वरित प्रश्न",
    quit: "Codevalanche से बाहर निकलें",
    working: "एजेंट काम कर रहा है",
};
const JAPANESE: TrayWords = TrayWords {
    open: "Codevalanche を開く",
    new_conversation: "新しい会話",
    quick_ask: "クイック質問",
    quit: "Codevalanche を終了",
    working: "エージェントが作業中",
};
const KOREAN: TrayWords = TrayWords {
    open: "Codevalanche 열기",
    new_conversation: "새 대화",
    quick_ask: "빠른 질문",
    quit: "Codevalanche 종료",
    working: "에이전트 작업 중",
};
const CHINESE_SIMPLIFIED: TrayWords = TrayWords {
    open: "打开 Codevalanche",
    new_conversation: "新建对话",
    quick_ask: "快速提问",
    quit: "退出 Codevalanche",
    working: "智能体正在工作",
};
const CHINESE_TRADITIONAL: TrayWords = TrayWords {
    open: "開啟 Codevalanche",
    new_conversation: "新對話",
    quick_ask: "快速提問",
    quit: "結束 Codevalanche",
    working: "代理程式正在工作",
};
const ARABIC: TrayWords = TrayWords {
    open: "فتح \u{2066}Codevalanche\u{2069}",
    new_conversation: "محادثة جديدة",
    quick_ask: "سؤال سريع",
    quit: "إنهاء \u{2066}Codevalanche\u{2069}",
    working: "الوكيل يعمل",
};

pub(crate) fn tray_words(language: PageLanguage) -> &'static TrayWords {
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

/// The words for whoever is at this machine.
pub fn system_tray_words() -> &'static TrayWords {
    tray_words(crate::window::fatal_page::system_language())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: [PageLanguage; 17] = [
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

    #[test]
    fn every_language_has_every_word_and_only_english_is_english() {
        for language in ALL {
            let words = tray_words(language);
            for word in [words.open, words.new_conversation, words.quick_ask, words.quit, words.working] {
                assert!(!word.trim().is_empty(), "{language:?}");
                assert!(!word.chars().any(char::is_control), "{language:?}");
            }
            if language != PageLanguage::English {
                assert_ne!(words.new_conversation, ENGLISH.new_conversation, "{language:?} untranslated");
                assert_ne!(words.quick_ask, ENGLISH.quick_ask, "{language:?} untranslated");
                assert_ne!(words.working, ENGLISH.working, "{language:?} untranslated");
            }
        }
    }

    #[test]
    fn the_product_name_survives_translation() {
        for language in ALL {
            assert!(tray_words(language).open.contains("Codevalanche"), "{language:?}");
            assert!(tray_words(language).quit.contains("Codevalanche"), "{language:?}");
        }
    }
}

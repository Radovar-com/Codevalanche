// Written by `node scripts/texts/texts.mjs build` from lib/localization/texts/languages.json.

export const GENERATED_LANGUAGE_TAGS = [
  "ar",
  "de",
  "en",
  "es",
  "fr",
  "hi",
  "id",
  "it",
  "ja",
  "ko",
  "pt-BR",
  "ro",
  "ru",
  "ta",
  "tr",
  "vi",
  "zh-Hans",
  "zh-Hant"
] as const

export const GENERATED_LANGUAGES = {
  "ar": {
    "tag": "ar",
    "englishName": "Arabic (Modern Standard)",
    "endonym": "العربية الفصحى",
    "direction": "rtl",
    "script": "arabic",
    "formattingLocale": "ar",
    "match": [
      "ar"
    ]
  },
  "de": {
    "tag": "de",
    "englishName": "German",
    "endonym": "Deutsch",
    "direction": "ltr",
    "script": "latin",
    "formattingLocale": "de",
    "match": [
      "de"
    ]
  },
  "en": {
    "tag": "en",
    "englishName": "English",
    "endonym": "English",
    "direction": "ltr",
    "script": "latin",
    "formattingLocale": "en",
    "match": [
      "en"
    ]
  },
  "es": {
    "tag": "es",
    "englishName": "Spanish",
    "endonym": "Español",
    "direction": "ltr",
    "script": "latin",
    "formattingLocale": "es",
    "match": [
      "es"
    ]
  },
  "fr": {
    "tag": "fr",
    "englishName": "French",
    "endonym": "Français",
    "direction": "ltr",
    "script": "latin",
    "formattingLocale": "fr",
    "match": [
      "fr"
    ]
  },
  "hi": {
    "tag": "hi",
    "englishName": "Hindi",
    "endonym": "हिन्दी",
    "direction": "ltr",
    "script": "devanagari",
    "formattingLocale": "hi",
    "match": [
      "hi"
    ]
  },
  "id": {
    "tag": "id",
    "englishName": "Indonesian",
    "endonym": "Bahasa Indonesia",
    "direction": "ltr",
    "script": "latin",
    "formattingLocale": "id",
    "match": [
      "id",
      "in"
    ]
  },
  "it": {
    "tag": "it",
    "englishName": "Italian",
    "endonym": "Italiano",
    "direction": "ltr",
    "script": "latin",
    "formattingLocale": "it",
    "match": [
      "it"
    ]
  },
  "ja": {
    "tag": "ja",
    "englishName": "Japanese",
    "endonym": "日本語",
    "direction": "ltr",
    "script": "japanese",
    "formattingLocale": "ja",
    "match": [
      "ja"
    ]
  },
  "ko": {
    "tag": "ko",
    "englishName": "Korean",
    "endonym": "한국어",
    "direction": "ltr",
    "script": "hangul",
    "formattingLocale": "ko",
    "match": [
      "ko"
    ]
  },
  "pt-BR": {
    "tag": "pt-BR",
    "englishName": "Portuguese (Brazil)",
    "endonym": "Português (Brasil)",
    "direction": "ltr",
    "script": "latin",
    "formattingLocale": "pt-BR",
    "match": [
      "pt"
    ]
  },
  "ro": {
    "tag": "ro",
    "englishName": "Romanian",
    "endonym": "Română",
    "direction": "ltr",
    "script": "latin",
    "formattingLocale": "ro",
    "match": [
      "ro",
      "mo"
    ]
  },
  "ru": {
    "tag": "ru",
    "englishName": "Russian",
    "endonym": "Русский",
    "direction": "ltr",
    "script": "cyrillic",
    "formattingLocale": "ru",
    "match": [
      "ru"
    ]
  },
  "ta": {
    "tag": "ta",
    "englishName": "Tamil",
    "endonym": "தமிழ்",
    "direction": "ltr",
    "script": "tamil",
    "formattingLocale": "ta",
    "match": [
      "ta"
    ]
  },
  "tr": {
    "tag": "tr",
    "englishName": "Turkish",
    "endonym": "Türkçe",
    "direction": "ltr",
    "script": "latin",
    "formattingLocale": "tr",
    "match": [
      "tr"
    ]
  },
  "vi": {
    "tag": "vi",
    "englishName": "Vietnamese",
    "endonym": "Tiếng Việt",
    "direction": "ltr",
    "script": "latin",
    "formattingLocale": "vi",
    "match": [
      "vi"
    ]
  },
  "zh-Hans": {
    "tag": "zh-Hans",
    "englishName": "Chinese (Simplified)",
    "endonym": "简体中文",
    "direction": "ltr",
    "script": "han-simplified",
    "formattingLocale": "zh-Hans-CN",
    "match": [
      "zh-Hans",
      "zh"
    ]
  },
  "zh-Hant": {
    "tag": "zh-Hant",
    "englishName": "Chinese (Traditional)",
    "endonym": "繁體中文",
    "direction": "ltr",
    "script": "han-traditional",
    "formattingLocale": "zh-Hant-TW",
    "match": [
      "zh-Hant",
      "zh-TW",
      "zh-HK",
      "zh-MO"
    ]
  }
} as const

export const GENERATED_FONT_STACKS = {
  "arabic": "\"Segoe UI\", \"Noto Naskh Arabic\", \"Geeza Pro\", \"Tahoma\", system-ui, sans-serif",
  "cyrillic": "\"Inter\", \"Segoe UI\", system-ui, sans-serif",
  "devanagari": "\"Nirmala UI\", \"Noto Sans Devanagari\", \"Kohinoor Devanagari\", system-ui, sans-serif",
  "han-simplified": "\"Microsoft YaHei\", \"PingFang SC\", \"Noto Sans SC\", \"Source Han Sans SC\", system-ui, sans-serif",
  "han-traditional": "\"Microsoft JhengHei\", \"PingFang TC\", \"Noto Sans TC\", \"Source Han Sans TC\", system-ui, sans-serif",
  "hangul": "\"Malgun Gothic\", \"Apple SD Gothic Neo\", \"Noto Sans KR\", system-ui, sans-serif",
  "japanese": "\"Yu Gothic UI\", \"Hiragino Sans\", \"Noto Sans JP\", \"Meiryo\", system-ui, sans-serif",
  "latin": "\"Inter\", \"Segoe UI\", system-ui, sans-serif",
  "tamil": "\"Nirmala UI\", \"Noto Sans Tamil\", \"Tamil Sangam MN\", \"Latha\", system-ui, sans-serif"
} as const

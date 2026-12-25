// Written by `node scripts/texts/texts.mjs build` from lib/localization/texts/languages.json.

// One download per language, fetched when somebody picks it. English is built in.
export const GENERATED_LANGUAGE_LOADERS = {
  "ar": () => Promise.all([
    import("../texts/ar/app.json", { with: { type: "json" } }),
    import("../texts/ar/settings.json", { with: { type: "json" } }),
    import("../texts/ar/studio.json", { with: { type: "json" } }),
    import("../texts/ar/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "de": () => Promise.all([
    import("../texts/de/app.json", { with: { type: "json" } }),
    import("../texts/de/settings.json", { with: { type: "json" } }),
    import("../texts/de/studio.json", { with: { type: "json" } }),
    import("../texts/de/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "es": () => Promise.all([
    import("../texts/es/app.json", { with: { type: "json" } }),
    import("../texts/es/settings.json", { with: { type: "json" } }),
    import("../texts/es/studio.json", { with: { type: "json" } }),
    import("../texts/es/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "fr": () => Promise.all([
    import("../texts/fr/app.json", { with: { type: "json" } }),
    import("../texts/fr/settings.json", { with: { type: "json" } }),
    import("../texts/fr/studio.json", { with: { type: "json" } }),
    import("../texts/fr/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "hi": () => Promise.all([
    import("../texts/hi/app.json", { with: { type: "json" } }),
    import("../texts/hi/settings.json", { with: { type: "json" } }),
    import("../texts/hi/studio.json", { with: { type: "json" } }),
    import("../texts/hi/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "id": () => Promise.all([
    import("../texts/id/app.json", { with: { type: "json" } }),
    import("../texts/id/settings.json", { with: { type: "json" } }),
    import("../texts/id/studio.json", { with: { type: "json" } }),
    import("../texts/id/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "it": () => Promise.all([
    import("../texts/it/app.json", { with: { type: "json" } }),
    import("../texts/it/settings.json", { with: { type: "json" } }),
    import("../texts/it/studio.json", { with: { type: "json" } }),
    import("../texts/it/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "ja": () => Promise.all([
    import("../texts/ja/app.json", { with: { type: "json" } }),
    import("../texts/ja/settings.json", { with: { type: "json" } }),
    import("../texts/ja/studio.json", { with: { type: "json" } }),
    import("../texts/ja/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "ko": () => Promise.all([
    import("../texts/ko/app.json", { with: { type: "json" } }),
    import("../texts/ko/settings.json", { with: { type: "json" } }),
    import("../texts/ko/studio.json", { with: { type: "json" } }),
    import("../texts/ko/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "pt-BR": () => Promise.all([
    import("../texts/pt-BR/app.json", { with: { type: "json" } }),
    import("../texts/pt-BR/settings.json", { with: { type: "json" } }),
    import("../texts/pt-BR/studio.json", { with: { type: "json" } }),
    import("../texts/pt-BR/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "ro": () => Promise.all([
    import("../texts/ro/app.json", { with: { type: "json" } }),
    import("../texts/ro/settings.json", { with: { type: "json" } }),
    import("../texts/ro/studio.json", { with: { type: "json" } }),
    import("../texts/ro/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "ru": () => Promise.all([
    import("../texts/ru/app.json", { with: { type: "json" } }),
    import("../texts/ru/settings.json", { with: { type: "json" } }),
    import("../texts/ru/studio.json", { with: { type: "json" } }),
    import("../texts/ru/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "ta": () => Promise.all([
    import("../texts/ta/app.json", { with: { type: "json" } }),
    import("../texts/ta/settings.json", { with: { type: "json" } }),
    import("../texts/ta/studio.json", { with: { type: "json" } }),
    import("../texts/ta/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "tr": () => Promise.all([
    import("../texts/tr/app.json", { with: { type: "json" } }),
    import("../texts/tr/settings.json", { with: { type: "json" } }),
    import("../texts/tr/studio.json", { with: { type: "json" } }),
    import("../texts/tr/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "vi": () => Promise.all([
    import("../texts/vi/app.json", { with: { type: "json" } }),
    import("../texts/vi/settings.json", { with: { type: "json" } }),
    import("../texts/vi/studio.json", { with: { type: "json" } }),
    import("../texts/vi/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "zh-Hans": () => Promise.all([
    import("../texts/zh-Hans/app.json", { with: { type: "json" } }),
    import("../texts/zh-Hans/settings.json", { with: { type: "json" } }),
    import("../texts/zh-Hans/studio.json", { with: { type: "json" } }),
    import("../texts/zh-Hans/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
  "zh-Hant": () => Promise.all([
    import("../texts/zh-Hant/app.json", { with: { type: "json" } }),
    import("../texts/zh-Hant/settings.json", { with: { type: "json" } }),
    import("../texts/zh-Hant/studio.json", { with: { type: "json" } }),
    import("../texts/zh-Hant/projects.json", { with: { type: "json" } }),
  ]).then((parts) => parts.map((part) => part.default)),
}

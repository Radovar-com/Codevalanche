import type { CodevalancheNaturalVoiceLanguage } from "../codevalanche/voice/codevalancheNaturalVoiceContract.ts"
import type { CodevalancheVoiceSpokenPhrases } from "../contracts/voice/codevalancheVoiceSpokenPhrasesContract.ts"
import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

type PrimaryLanguage<Tag extends string> = Tag extends `${infer Language}-${string}` ? Language : Tag
type VoiceOnlyLanguage = Exclude<CodevalancheNaturalVoiceLanguage, PrimaryLanguage<CodevalancheUiLocaleTag>>
export type CodevalancheVoiceProgressKind = "thinking" | "reading" | "editing" | "running" | "web" | "browser"

type VoiceLanguagePhrases = {
  readonly spoken: CodevalancheVoiceSpokenPhrases
  readonly cues: {
    readonly acknowledgements: readonly [string, string, string, string]
    readonly stillWorking: string
    readonly progress: Readonly<Record<CodevalancheVoiceProgressKind, string>>
  }
}

// UI languages own these lines in their texts. A voice language that becomes a UI language may stay here too.
const VOICE_ONLY_PHRASES = {
  bg: {
    spoken: { detailsOnScreen: "Подробностите са на екрана.", doneDetailsOnScreen: "Готово. Подробностите са на екрана." },
    cues: {
      acknowledgements: ["Добре.", "Разбирам.", "Един момент.", "Ще проверя."],
      stillWorking: "Още работя. Ще ти кажа, когато приключа.",
      progress: {
        thinking: "Момент да помисля.",
        reading: "Преглеждам файловете.",
        editing: "Правя промените.",
        running: "Изпълнявам команда.",
        web: "Търся в интернет.",
        browser: "Работя в браузъра.",
      },
    },
  },
  cs: {
    spoken: { detailsOnScreen: "Podrobnosti jsou na obrazovce.", doneDetailsOnScreen: "Hotovo. Podrobnosti jsou na obrazovce." },
    cues: {
      acknowledgements: ["Dobře.", "Rozumím.", "Moment.", "Podívám se."],
      stillWorking: "Ještě na tom pracuji. Až to bude hotové, dám vědět.",
      progress: {
        thinking: "Chvilku, přemýšlím.",
        reading: "Procházím soubory.",
        editing: "Právě provádím změny.",
        running: "Spouštím příkaz.",
        web: "Hledám na internetu.",
        browser: "Pracuji v prohlížeči.",
      },
    },
  },
  da: {
    spoken: { detailsOnScreen: "Du kan se detaljerne på skærmen.", doneDetailsOnScreen: "Så er det klaret. Du kan se detaljerne på skærmen." },
    cues: {
      acknowledgements: ["Godt.", "Forstået.", "Et øjeblik.", "Det tjekker jeg."],
      stillWorking: "Jeg arbejder stadig på det. Jeg siger til, når jeg er færdig.",
      progress: {
        thinking: "Giv mig et øjeblik til at tænke.",
        reading: "Jeg gennemgår filerne.",
        editing: "Jeg laver ændringerne nu.",
        running: "Jeg kører en kommando.",
        web: "Jeg slår det op på nettet.",
        browser: "Jeg arbejder i browseren.",
      },
    },
  },
  el: {
    spoken: { detailsOnScreen: "Οι λεπτομέρειες είναι στην οθόνη.", doneDetailsOnScreen: "Έτοιμο. Οι λεπτομέρειες είναι στην οθόνη." },
    cues: {
      acknowledgements: ["Εντάξει.", "Κατάλαβα.", "Μια στιγμή.", "Θα το κοιτάξω."],
      stillWorking: "Το δουλεύω ακόμα. Θα σου πω μόλις τελειώσω.",
      progress: {
        thinking: "Μια στιγμή να το σκεφτώ.",
        reading: "Κοιτάζω τα αρχεία.",
        editing: "Κάνω τις αλλαγές τώρα.",
        running: "Εκτελώ μια εντολή.",
        web: "Ψάχνω στο διαδίκτυο.",
        browser: "Δουλεύω στο πρόγραμμα περιήγησης.",
      },
    },
  },
  et: {
    spoken: { detailsOnScreen: "Üksikasjad on ekraanil.", doneDetailsOnScreen: "Valmis. Üksikasjad on ekraanil." },
    cues: {
      acknowledgements: ["Selge.", "Sain aru.", "Üks hetk.", "Ma vaatan."],
      stillWorking: "Tegelen sellega veel. Annan teada, kui valmis saan.",
      progress: {
        thinking: "Mõtlen hetke.",
        reading: "Vaatan faile läbi.",
        editing: "Teen praegu muudatusi.",
        running: "Käivitan käsu.",
        web: "Otsin seda internetist.",
        browser: "Töötan brauseris.",
      },
    },
  },
  fi: {
    spoken: { detailsOnScreen: "Tarkemmat tiedot näkyvät näytöllä.", doneDetailsOnScreen: "Valmista tuli. Tarkemmat tiedot näkyvät näytöllä." },
    cues: {
      acknowledgements: ["Selvä.", "Ymmärsin.", "Pieni hetki.", "Tarkistan asian."],
      stillWorking: "Työ on vielä kesken. Ilmoitan, kun se on valmis.",
      progress: {
        thinking: "Mietin hetken.",
        reading: "Käyn tiedostoja läpi.",
        editing: "Teen muutoksia parhaillaan.",
        running: "Suoritan komentoa.",
        web: "Etsin tietoa verkosta.",
        browser: "Työskentelen selaimessa.",
      },
    },
  },
  hr: {
    spoken: { detailsOnScreen: "Pojedinosti su na zaslonu.", doneDetailsOnScreen: "Gotovo. Pojedinosti su na zaslonu." },
    cues: {
      acknowledgements: ["U redu.", "Razumijem.", "Samo trenutak.", "Provjerit ću."],
      stillWorking: "Još radim na tome. Javit ću kad završim.",
      progress: {
        thinking: "Samo trenutak da razmislim.",
        reading: "Pregledavam datoteke.",
        editing: "Upravo unosim promjene.",
        running: "Izvršavam naredbu.",
        web: "Tražim to na internetu.",
        browser: "Radim u pregledniku.",
      },
    },
  },
  hu: {
    spoken: { detailsOnScreen: "A részletek a képernyőn láthatók.", doneDetailsOnScreen: "Kész. A részletek a képernyőn láthatók." },
    cues: {
      acknowledgements: ["Rendben.", "Értem.", "Egy pillanat.", "Megnézem."],
      stillWorking: "Még dolgozom rajta. Szólok, ha kész.",
      progress: {
        thinking: "Egy pillanat, átgondolom.",
        reading: "Átnézem a fájlokat.",
        editing: "Most végzem a módosításokat.",
        running: "Futtatok egy parancsot.",
        web: "Utánanézek az interneten.",
        browser: "A böngészőben dolgozom.",
      },
    },
  },
  lt: {
    spoken: { detailsOnScreen: "Išsamesnė informacija rodoma ekrane.", doneDetailsOnScreen: "Baigta. Išsamesnė informacija rodoma ekrane." },
    cues: {
      acknowledgements: ["Gerai.", "Supratau.", "Akimirką.", "Patikrinsiu."],
      stillWorking: "Dar dirbu. Pranešiu, kai baigsiu.",
      progress: {
        thinking: "Leisk akimirką pagalvoti.",
        reading: "Peržiūriu failus.",
        editing: "Dabar darau pakeitimus.",
        running: "Vykdau komandą.",
        web: "Ieškau informacijos internete.",
        browser: "Dirbu naršyklėje.",
      },
    },
  },
  lv: {
    spoken: { detailsOnScreen: "Sīkāka informācija ir redzama ekrānā.", doneDetailsOnScreen: "Gatavs. Sīkāka informācija ir redzama ekrānā." },
    cues: {
      acknowledgements: ["Labi.", "Sapratu.", "Vienu brīdi.", "Pārbaudīšu."],
      stillWorking: "Vēl strādāju. Padošu ziņu, kad pabeigšu.",
      progress: {
        thinking: "Ļauj brīdi padomāt.",
        reading: "Pārskatu failus.",
        editing: "Tagad veicu izmaiņas.",
        running: "Izpildu komandu.",
        web: "Meklēju informāciju internetā.",
        browser: "Strādāju pārlūkprogrammā.",
      },
    },
  },
  nl: {
    spoken: { detailsOnScreen: "Je ziet de details op het scherm.", doneDetailsOnScreen: "Klaar. Je ziet de details op het scherm." },
    cues: {
      acknowledgements: ["Goed.", "Begrepen.", "Een ogenblik.", "Ik kijk even."],
      stillWorking: "Ik ben er nog mee bezig. Ik laat het je weten als ik klaar ben.",
      progress: {
        thinking: "Even nadenken.",
        reading: "Ik neem de bestanden door.",
        editing: "Ik breng de wijzigingen aan.",
        running: "Ik voer een opdracht uit.",
        web: "Ik zoek het online op.",
        browser: "Ik werk in de browser.",
      },
    },
  },
  pl: {
    spoken: { detailsOnScreen: "Szczegóły widać na ekranie.", doneDetailsOnScreen: "Gotowe. Szczegóły widać na ekranie." },
    cues: {
      acknowledgements: ["Dobrze.", "Rozumiem.", "Chwileczkę.", "Już sprawdzam."],
      stillWorking: "Jeszcze nad tym pracuję. Dam znać, gdy skończę.",
      progress: {
        thinking: "Daj mi chwilę do namysłu.",
        reading: "Przeglądam pliki.",
        editing: "Wprowadzam zmiany.",
        running: "Wykonuję polecenie.",
        web: "Szukam informacji w internecie.",
        browser: "Pracuję w przeglądarce.",
      },
    },
  },
  sk: {
    spoken: { detailsOnScreen: "Podrobnosti sú na obrazovke.", doneDetailsOnScreen: "Hotovo. Podrobnosti sú na obrazovke." },
    cues: {
      acknowledgements: ["Dobre.", "Rozumiem.", "Chvíľku.", "Pozriem sa na to."],
      stillWorking: "Ešte na tom pracujem. Keď to bude hotové, dám vedieť.",
      progress: {
        thinking: "Chvíľku, premýšľam.",
        reading: "Prezerám súbory.",
        editing: "Práve robím zmeny.",
        running: "Spúšťam príkaz.",
        web: "Hľadám na internete.",
        browser: "Pracujem v prehliadači.",
      },
    },
  },
  sl: {
    spoken: { detailsOnScreen: "Podrobnosti so na zaslonu.", doneDetailsOnScreen: "Končano. Podrobnosti so na zaslonu." },
    cues: {
      acknowledgements: ["V redu.", "Razumem.", "Samo trenutek.", "Že preverjam."],
      stillWorking: "Še vedno delam na tem. Sporočim, ko končam.",
      progress: {
        thinking: "Trenutek, da razmislim.",
        reading: "Pregledujem datoteke.",
        editing: "Zdaj vnašam spremembe.",
        running: "Izvajam ukaz.",
        web: "Iščem po spletu.",
        browser: "Delam v brskalniku.",
      },
    },
  },
  sv: {
    spoken: { detailsOnScreen: "Du ser detaljerna på skärmen.", doneDetailsOnScreen: "Klart. Du ser detaljerna på skärmen." },
    cues: {
      acknowledgements: ["Okej.", "Jag förstår.", "Ett ögonblick.", "Jag kollar."],
      stillWorking: "Jag jobbar fortfarande på det. Jag säger till när jag är klar.",
      progress: {
        thinking: "Låt mig tänka en stund.",
        reading: "Jag går igenom filerna.",
        editing: "Jag gör ändringarna nu.",
        running: "Jag kör ett kommando.",
        web: "Jag söker på nätet.",
        browser: "Jag jobbar i webbläsaren.",
      },
    },
  },
  uk: {
    spoken: { detailsOnScreen: "Подробиці на екрані.", doneDetailsOnScreen: "Готово. Подробиці на екрані." },
    cues: {
      acknowledgements: ["Добре.", "Зрозуміло.", "Хвилинку.", "Зараз перевірю."],
      stillWorking: "Ще працюю. Повідомлю, коли закінчу.",
      progress: {
        thinking: "Хвилинку, я думаю.",
        reading: "Переглядаю файли.",
        editing: "Зараз вношу зміни.",
        running: "Виконую команду.",
        web: "Шукаю в інтернеті.",
        browser: "Працюю в браузері.",
      },
    },
  },
} as const satisfies Record<VoiceOnlyLanguage, VoiceLanguagePhrases> & Partial<Record<CodevalancheNaturalVoiceLanguage, VoiceLanguagePhrases>>

export function getCodevalancheVoiceOnlyPhrases(languageTag: string | null | undefined): VoiceLanguagePhrases | null {
  if (!languageTag) return null
  try {
    const primary = new Intl.Locale(languageTag.trim().replaceAll("_", "-")).language
    return Object.hasOwn(VOICE_ONLY_PHRASES, primary) ? VOICE_ONLY_PHRASES[primary as keyof typeof VOICE_ONLY_PHRASES] : null
  } catch {
    return null
  }
}

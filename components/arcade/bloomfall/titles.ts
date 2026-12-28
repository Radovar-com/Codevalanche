import { gameCopy } from "../gameLocale.ts"
import { dailyNameEn } from "./campaign.ts"

const titles = {
  "level1": "titles.level1",
  "level2": "titles.level2",
  "level3": "titles.level3",
  "level4": "titles.level4",
  "level5": "titles.level5",
  "level6": "titles.level6",
  "level7": "titles.level7",
  "level8": "titles.level8",
  "level9": "titles.level9",
  "level10": "titles.level10",
  "level11": "titles.level11",
  "level12": "titles.level12",
  "level13": "titles.level13",
  "level14": "titles.level14",
  "level15": "titles.level15",
  "level16": "titles.level16",
  "level17": "titles.level17",
  "level18": "titles.level18",
  "level19": "titles.level19",
  "level20": "titles.level20",
  "level21": "titles.level21",
  "level22": "titles.level22",
  "level23": "titles.level23",
  "level24": "titles.level24",
  "level25": "titles.level25",
  "level26": "titles.level26",
  "level27": "titles.level27",
  "level28": "titles.level28",
  "level29": "titles.level29",
  "level30": "titles.level30",
  "level31": "titles.level31",
  "level32": "titles.level32",
  "level33": "titles.level33",
  "level34": "titles.level34",
  "level35": "titles.level35",
  "level36": "titles.level36",
  "level37": "titles.level37",
  "level38": "titles.level38",
  "level39": "titles.level39",
  "level40": "titles.level40",
  "day1": "titles.day1",
  "day2": "titles.day2",
  "day3": "titles.day3",
  "day4": "titles.day4",
  "day5": "titles.day5",
  "day6": "titles.day6",
  "day7": "titles.day7",
} as const

const days = ["day1","day2","day3","day4","day5","day6","day7"] as const
// 2024-01-01 was a Monday. The campaign owns weekday rotation and date validation.
const dailyKeys = new Map<string, typeof days[number]>(
  days.map((key, index) => [dailyNameEn("2024-01-0" + (index + 1)), key]),
)

export function levelNames(locale: string) {
  const local = gameCopy(locale, titles)
  return {
    campaign: Array.from({length:40}, (_,i)=>local[("level"+(i+1)) as keyof typeof titles]),
    daily: (date: string) => local[dailyKeys.get(dailyNameEn(date))!],
  }
}

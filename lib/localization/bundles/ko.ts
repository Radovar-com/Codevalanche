import type { CodevalancheLocaleBundle } from "../codevalancheLocaleBundleContract.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_KO } from "./koSettings.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_KO } from "./koStudio.ts"

/** 한국어. 영어 2.0.0 인벤토리의 모든 메시지에 대응하는 정적 리소스입니다. */
export const CODEVALANCHE_LOCALE_BUNDLE_KO: CodevalancheLocaleBundle = {
  locale: "ko",
  version: "2.0.3",
  provenance:
    "Codevalanche UI에 맞춰 작성했으며 설정 화면을 포함한 전체 한국어 리소스를 제공합니다.",
  messages: {
    "browserRemote.pcSettingUnavailable": "PC에서 설정을 여세요. 이 설정은 PC에서만 사용할 수 있습니다. [CV-BROWSER-001]",
    "browserRemote.configError": "이 페이지를 새로고침하세요. 브라우저 연결 설정을 불러오지 못했습니다. [CV-BROWSER-002]",
    "browserRemote.configReading": "브라우저 구성을 읽는 중…",
    "browserRemote.configRequired": "이 페이지 관리자에게 설정을 완료해 달라고 요청하세요. 브라우저 접근이 설정되지 않았습니다. [CV-BROWSER-003]",
    "browserRemote.openingStudio": "Codevalanche를 여는 중…",
    "browserRemote.openingSettings": "설정을 여는 중…",
    "browserRemote.pairThisBrowser": "이 브라우저 페어링",
    "browserRemote.pairingData": "PC의 페어링 데이터",
    "browserRemote.pairingApprove": "PC의 기존 페어링 절차로 이 브라우저를 승인하세요.",
    "browserRemote.pairingFailed": "PC에서 새 페어링 데이터를 받아 다시 시도하세요. 페어링에 실패했습니다. [CV-BROWSER-004]",
    "browserRemote.pairBrowser": "브라우저 페어링",
    "browserRemote.deviceLabel": "Chrome 브라우저",
    "browserRemote.connection": "연결",
    "browserRemote.connected": "연결됨",
    "browserRemote.reconnecting": "다시 연결하는 중",
    "browserRemote.connecting": "연결하는 중",
    "browserRemote.revoked": "접근 철회됨",
    "browserRemote.unavailable": "연결할 수 없음",
    "browserRemote.disconnected": "연결 해제됨",
    "browserRemote.pcIdentityUnavailable": "PC 식별 정보를 확인할 수 없음",
    "browserRemote.revokedHelp": "PC에서 이 브라우저를 다시 페어링하세요. 이 브라우저의 접근 권한이 삭제되었습니다. [CV-BROWSER-005]",
    "browserRemote.pairingIncomplete": "처음부터 다시 시작하려면 “이 브라우저 페어링”을 선택하세요. 페어링이 완료되지 않았습니다. [CV-BROWSER-006]",
    "browserRemote.noSavedPairing": "PC와 페어링하세요. 이 브라우저에 저장된 페어링이 없습니다. [CV-BROWSER-007]",
    "browserRemote.connectFailed": "PC에서 Codevalanche가 열려 있고 두 기기가 온라인 상태인지 확인한 후 다시 시도하세요. PC에 연결하지 못했습니다. [CV-BROWSER-008]",
    "browserRemote.revokeFailed": "PC 연결을 확인한 후 다시 시도하세요. 이 브라우저의 접근 권한을 삭제하지 못했습니다. [CV-BROWSER-009]",
    "browserRemote.disconnect": "연결 해제",
    "browserRemote.connect": "연결",
    "browserRemote.revokeThisBrowser": "브라우저 접근 철회",
    "browserRemote.revokeHelp": "이 브라우저에는 PC에서 승인된 새 페어링이 필요합니다.",
    "browserRemote.revokeAccess": "접근 철회",
    "browserRemote.browserConnection": "브라우저 연결",
    "browserRemote.connectedToPc": "PC에 연결되었습니다.",
    "browserRemote.readingStudio": "PC에서 Codevalanche를 읽는 중…",
    "browserRemote.accessRevoked": "PC에서 이 브라우저를 다시 페어링하세요. 이 브라우저의 접근 권한이 삭제되었습니다. [CV-BROWSER-010]",
    "browserRemote.pcUnavailable": "PC에서 Codevalanche를 여세요. 두 기기가 온라인 상태인지 확인하고 다시 연결하세요. PC 연결을 사용할 수 없습니다. [CV-BROWSER-011]",
    "browserRemote.closeConnection": "연결 화면 닫기",
    "browserRemote.retryPcRead": "PC 읽기 다시 시도",
    "browserRemote.forgetPc": "이 PC 잊기",
    "browserRemote.forgetPcFailed": "연결된 PC가 어느 것인지 확인한 후 다시 시도하세요. 이 PC의 페어링 정보를 지우지 못했습니다. [CV-BROWSER-012]",
    "browserRemote.forgetPcConfirm": "이 PC를 잊을까요?",
    "browserRemote.forgetPcHelp": "이 브라우저의 페어링과 로컬 초안을 삭제합니다. PC는 로그인 상태를 유지합니다.",
    "browserRemote.thisBrowser": "이 브라우저",
    "browserRemote.pcName": "PC: {pcName}",
    "browserRemote.composerUnavailable": "PC 연결을 확인한 후 설정을 다시 여세요. PC의 메시지 환경설정을 사용할 수 없습니다. [CV-BROWSER-013]",
    "browserRemote.viewerPreferencesSaveFailed": "브라우저 설정에서 이 사이트의 데이터 권한과 여유 공간을 확인한 후 다시 시도하세요. 브라우저 환경설정을 저장하지 못했습니다. [CV-BROWSER-015]",
    "browserRemote.viewerPreferencesReadFailed": "브라우저 설정에서 이 사이트의 데이터 권한을 확인한 후 페이지를 새로고침하세요. 브라우저 환경설정을 읽지 못했습니다. [CV-BROWSER-014]",
    "browserRemote.modelUnavailable": "PC 모델 설정을 확인할 수 없음",

    "common.close": "닫기",
    "common.clearSearch": "검색 지우기",
    ...CODEVALANCHE_SETTINGS_MESSAGES_KO,
    ...CODEVALANCHE_STUDIO_MESSAGES_KO,
    "common.reset": "초기화",
    "common.tryAgain": "다시 시도",

    "settings.languageAndTime.title": "언어 및 시간",
    "settings.languageAndTime.unavailable":
      "Codevalanche에서 보안 설정 저장소를 열지 못해 아직 선택 항목을 저장할 수 없습니다.",

    "settings.language.label": "인터페이스 언어",
    "settings.language.option.system": "시스템 언어",

    "settings.language.resolved.systemExact": "시스템 언어: {language}",
    "settings.language.resolved.systemRegional":
      "시스템 언어: {language} — {resolved} 사용",
    "settings.language.resolved.systemUnsupported":
      "시스템 언어: {language} — {resolved} 사용",
    "settings.language.resolved.explicit": "{language} 번역이 완료되었습니다.",
    "settings.language.resolved.explicitFallback":
      "{language}은(는) 아직 번역되지 않아 Codevalanche에서 {fallback}을(를) 표시합니다.",

    "settings.timeFormat.label": "시간 형식",
    "settings.timeFormat.option.system": "시스템 기본값",
    "settings.timeFormat.option.12h": "12시간제",
    "settings.timeFormat.option.24h": "24시간제",
    "settings.timeFormat.preview": "예: {example}",

    "time.relative.now": "방금",
    "time.relative.minutesAgo": {
      one: "{count}분 전",
      other: "{count}분 전",
    },
    "time.relative.hoursAgo": {
      one: "{count}시간 전",
      other: "{count}시간 전",
    },
    "time.relative.daysAgo": {
      one: "{count}일 전",
      other: "{count}일 전",
    },

    "settings.archive.autoArchive.label": "비활성 대화 자동 보관",
    "settings.archive.autoArchive.description":
      "선택한 일수 동안 아무 내용도 기록되지 않은 대화를 보관합니다. 활동은 저장된 메시지, 실행 또는 결과를 뜻합니다. 대화를 읽기 위해 여는 것만으로는 기간 계산이 다시 시작되지 않습니다.",
    "settings.archive.after.label": "보관 기준",
    "settings.archive.after.option.days": {
      one: "{count}일",
      other: "{count}일",
    },
    "settings.archive.after.option.custom": "사용자 지정",
    "settings.archive.custom.label": "비활성 일수",
    "settings.archive.custom.error.empty": "일수를 입력하세요.",
    "settings.archive.custom.error.notWholeDays": "소수 없이 일수를 정수로 입력하세요.",
    "settings.archive.custom.error.outOfRange": "{min}일에서 {max}일 사이로 선택하세요.",
    "settings.archive.autoArchive.saveFailed": "Codevalanche에서 자동 보관 설정을 저장하지 못했습니다.",

    "archive.confirm.title": "지금 보관하시겠습니까?",
    "archive.confirm.count": {
      one: "현재 대화 {count}개가 대상입니다.",
      other: "현재 대화 {count}개가 대상입니다.",
    },
    "archive.confirm.threshold": {
      one: "각 대화에 저장된 활동이 {count}일 이상 없습니다.",
      other: "각 대화에 저장된 활동이 {count}일 이상 없습니다.",
    },
    "archive.confirm.projects": {
      one: "대상은 프로젝트 {count}개에 있습니다.",
      other: "대상은 프로젝트 {count}개에 나뉘어 있습니다.",
    },
    "archive.confirm.nothingEligible": {
      one: "아직 {count}일 동안 비활성 상태인 대화가 없어 지금은 아무것도 보관하지 않습니다.",
      other: "아직 {count}일 동안 비활성 상태인 대화가 없어 지금은 아무것도 보관하지 않습니다.",
    },
    "archive.confirm.reversible":
      "보관된 대화에서 언제든 보관을 해제할 수 있습니다. 데이터가 삭제되거나 파일이 이동되지 않습니다.",
    "archive.confirm.confirm": "보관",
    "archive.confirm.cancel": "나중에",
    "archive.sweep.summary": {
      one: "비활성 대화 {count}개를 보관했습니다.",
      other: "비활성 대화 {count}개를 보관했습니다.",
    },
    "archive.sweep.failures": {
      one: "처리 중 변경된 대화 {count}개는 그대로 두었습니다.",
      other: "처리 중 변경된 대화 {count}개는 그대로 두었습니다.",
    },
    "archive.sweep.undo": "실행 취소",

    "archive.reason.autoInactive": {
      one: "{count}일 동안 비활성 상태여서 자동으로 보관됨",
      other: "{count}일 동안 비활성 상태여서 자동으로 보관됨",
    },
    "archive.reason.autoInactiveUnknownDays":
      "비활성 상태여서 자동으로 보관되었습니다. 당시 기준 일수는 기록되지 않았습니다.",
    "archive.reason.manual": "직접 보관함",
    "archive.reason.unrecorded": "Codevalanche에서 사유를 기록하기 전에 보관되어 사유를 알 수 없습니다.",

    "archive.list.search.label": "보관된 대화 검색",
    "archive.list.search.placeholder": "제목, 프로젝트, 텍스트 또는 파일",
    "archive.list.filter.label": "프로젝트",
    "archive.list.filter.all": "모든 프로젝트",
    "archive.list.sort.label": "정렬",
    "archive.list.sort.newest": "최신순",
    "archive.list.sort.oldest": "오래된순",
    "archive.list.sort.title": "제목",
    "archive.list.group.projectless": "프로젝트 없는 작업",
    "archive.list.group.count": {
      one: "대화 {count}개",
      other: "대화 {count}개",
    },
    "archive.list.group.collapse": "{group} 접기 또는 펼치기",
    "archive.list.row.projectUnavailable": "프로젝트를 사용할 수 없음",
    "archive.list.row.createdAt": "생성: {time}",
    "archive.list.row.archivedAt": "보관: {time}",
    "archive.list.row.lastChangedAt": "마지막 변경: {time}",
    "archive.list.empty": "보관된 대화가 없습니다.",
    "archive.list.emptySearch": "검색과 일치하는 보관된 대화가 없습니다.",
    "archive.list.selected": {
      one: "{count}개 선택됨",
      other: "{count}개 선택됨",
    },
    "archive.list.unarchiveSelected": "선택 항목 보관 해제",
    "archive.list.unarchive": "보관 해제",
    "archive.list.unarchiving": "복원 중…",
    "archive.list.refused": {
      one: "프로젝트가 없어 {count}개를 복원하지 못했습니다.",
      other: "프로젝트가 없어 {count}개를 복원하지 못했습니다.",
    },
    "archive.list.loadFailed": "Codevalanche에서 보관함을 읽지 못했습니다.",
    "archive.list.partialLoad": {
      one: "프로젝트 {count}개를 읽지 못했습니다. 나머지는 아래에 표시됩니다.",
      other: "프로젝트 {count}개를 읽지 못했습니다. 나머지는 아래에 표시됩니다.",
    },
    "archive.list.loading": "보관함 읽는 중…",

    "settings.updates.automaticDownload.label": "자동으로 업데이트",
    "settings.updates.automaticDownload.descriptionOneClick":
      "검증된 Codevalanche 업데이트를 백그라운드에서 다운로드합니다. 준비된 업데이트는 업데이트 알림에서 Codevalanche를 다시 시작할 때만 설치됩니다.",
    "settings.updates.delivery.unavailable": "이 빌드에서는 자동 업데이트를 제공하지 않습니다.",
    "settings.updates.delivery.checking": "자동 업데이트 제공 여부 확인 중…",
    "settings.updates.delivery.failed": "Codevalanche에서 자동 업데이트 제공 여부를 확인하지 못했습니다.",

    "language.name.ar": "아랍어(현대 표준어)",
    "language.name.de": "독일어",
    "language.name.en": "영어",
    "language.name.es": "스페인어",
    "language.name.fr": "프랑스어",
    "language.name.hi": "힌디어",
    "language.name.id": "인도네시아어",
    "language.name.it": "이탈리아어",
    "language.name.ja": "일본어",
    "language.name.ko": "한국어",
    "language.name.pt-BR": "포르투갈어(브라질)",
    "language.name.ro": "루마니아어",
    "language.name.ru": "러시아어",
    "language.name.ta": "타밀어",
    "language.name.tr": "튀르키예어",
    "language.name.vi": "베트남어",
    "language.name.zh-Hans": "중국어(간체)",
    "language.name.zh-Hant": "중국어(번체)",
  },
}

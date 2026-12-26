import type { CodevalancheLocaleBundle } from "../codevalancheLocaleBundleContract.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_JA } from "./jaSettings.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_JA } from "./jaStudio.ts"

/** 日本語。英語版 2.0.0 の全メッセージに対応する静的リソースです。 */
export const CODEVALANCHE_LOCALE_BUNDLE_JA: CodevalancheLocaleBundle = {
  locale: "ja",
  version: "2.0.3",
  provenance:
    "Codevalanche UI に合わせて作成し、設定画面を含む日本語リソースをすべて収録。",
  messages: {
    "browserRemote.pcSettingUnavailable": "PCで設定を開いてください。この設定はPCでのみ利用できます。 [CV-BROWSER-001]",
    "browserRemote.configError": "このページを再読み込みしてください。ブラウザーの接続設定を読み込めませんでした。 [CV-BROWSER-002]",
    "browserRemote.configReading": "ブラウザー設定を読み取り中…",
    "browserRemote.configRequired": "このページの管理者に設定の完了を依頼してください。ブラウザーからのアクセスが設定されていません。 [CV-BROWSER-003]",
    "browserRemote.openingStudio": "Codevalancheを開いています…",
    "browserRemote.openingSettings": "設定を開いています…",
    "browserRemote.pairThisBrowser": "このブラウザーをペアリング",
    "browserRemote.pairingData": "PCのペアリングデータ",
    "browserRemote.pairingApprove": "PCの既存のペアリング手順でこのブラウザーを承認してください。",
    "browserRemote.pairingFailed": "PCから新しいペアリングデータを取得して、もう一度お試しください。ペアリングに失敗しました。 [CV-BROWSER-004]",
    "browserRemote.pairBrowser": "ブラウザーをペアリング",
    "browserRemote.deviceLabel": "Chromeブラウザー",
    "browserRemote.connection": "接続",
    "browserRemote.connected": "接続済み",
    "browserRemote.reconnecting": "再接続中",
    "browserRemote.connecting": "接続中",
    "browserRemote.revoked": "アクセス取り消し済み",
    "browserRemote.unavailable": "接続できません",
    "browserRemote.disconnected": "切断済み",
    "browserRemote.pcIdentityUnavailable": "PCの識別情報がありません",
    "browserRemote.revokedHelp": "PCでこのブラウザーを再度ペアリングしてください。このブラウザーのアクセス権が削除されました。 [CV-BROWSER-005]",
    "browserRemote.pairingIncomplete": "「このブラウザーをペアリング」を選んで、やり直してください。ペアリングが完了していません。 [CV-BROWSER-006]",
    "browserRemote.noSavedPairing": "PCとペアリングしてください。このブラウザーにはペアリングが保存されていません。 [CV-BROWSER-007]",
    "browserRemote.connectFailed": "PCでCodevalancheが開いていて、両方のデバイスがオンラインであることを確認して、もう一度お試しください。PCに接続できませんでした。 [CV-BROWSER-008]",
    "browserRemote.revokeFailed": "PCとの接続を確認して、もう一度お試しください。このブラウザーのアクセス権を削除できませんでした。 [CV-BROWSER-009]",
    "browserRemote.disconnect": "切断",
    "browserRemote.connect": "接続",
    "browserRemote.revokeThisBrowser": "ブラウザーのアクセスを取り消す",
    "browserRemote.revokeHelp": "このブラウザーには、PCで承認された新しいペアリングが必要になります。",
    "browserRemote.revokeAccess": "アクセスを取り消す",
    "browserRemote.browserConnection": "ブラウザー接続",
    "browserRemote.connectedToPc": "PCに接続済みです。",
    "browserRemote.readingStudio": "PCからCodevalancheを読み取り中…",
    "browserRemote.accessRevoked": "PCでこのブラウザーを再度ペアリングしてください。このブラウザーのアクセス権が削除されました。 [CV-BROWSER-010]",
    "browserRemote.pcUnavailable": "PCでCodevalancheを開いて、両方のデバイスがオンラインであることを確認し、再接続してください。PCとの接続を利用できません。 [CV-BROWSER-011]",
    "browserRemote.closeConnection": "接続画面を閉じる",
    "browserRemote.retryPcRead": "PCの読み取りを再試行",
    "browserRemote.forgetPc": "このPCの登録を削除",
    "browserRemote.forgetPcFailed": "接続先のPCを確認して、もう一度お試しください。このPCの登録を削除できませんでした。 [CV-BROWSER-012]",
    "browserRemote.forgetPcConfirm": "このPCの登録を削除しますか？",
    "browserRemote.forgetPcHelp": "このブラウザーのペアリングとローカルの下書きを削除します。PCはサインインしたままです。",
    "browserRemote.thisBrowser": "このブラウザー",
    "browserRemote.pcName": "PC: {pcName}",
    "browserRemote.composerUnavailable": "PCとの接続を確認して、設定を開き直してください。PCのメッセージ設定を利用できません。 [CV-BROWSER-013]",
    "browserRemote.viewerPreferencesSaveFailed": "ブラウザーの設定でこのサイトのデータ保存の許可と空き容量を確認して、もう一度お試しください。ブラウザーの設定を保存できませんでした。 [CV-BROWSER-015]",
    "browserRemote.viewerPreferencesReadFailed": "ブラウザーの設定でこのサイトのデータ保存の許可を確認して、ページを再読み込みしてください。ブラウザーの設定を読み取れませんでした。 [CV-BROWSER-014]",
    "browserRemote.modelUnavailable": "PCのモデル設定を取得できません",

    "common.close": "閉じる",
    "common.clearSearch": "検索をクリア",
    ...CODEVALANCHE_SETTINGS_MESSAGES_JA,
    ...CODEVALANCHE_STUDIO_MESSAGES_JA,
    "common.reset": "リセット",
    "common.tryAgain": "再試行",

    "settings.languageAndTime.title": "言語と時刻",
    "settings.languageAndTime.unavailable":
      "Codevalanche は安全な設定ストレージを開けなかったため、まだ選択内容を保存できません。",

    "settings.language.label": "表示言語",
    "settings.language.option.system": "システム言語",

    "settings.language.resolved.systemExact": "システム言語：{language}",
    "settings.language.resolved.systemRegional":
      "システム言語：{language} — {resolved}を使用します。",
    "settings.language.resolved.systemUnsupported":
      "システム言語：{language} — {resolved}を使用します。",
    "settings.language.resolved.explicit": "{language}は完全に翻訳されています。",
    "settings.language.resolved.explicitFallback":
      "{language}はまだ翻訳されていないため、Codevalanche では{fallback}を表示しています。",

    "settings.timeFormat.label": "時刻形式",
    "settings.timeFormat.option.system": "システムの既定値",
    "settings.timeFormat.option.12h": "12時間制",
    "settings.timeFormat.option.24h": "24時間制",
    "settings.timeFormat.preview": "例：{example}",

    "time.relative.now": "たった今",
    "time.relative.minutesAgo": {
      one: "{count}分前",
      other: "{count}分前",
    },
    "time.relative.hoursAgo": {
      one: "{count}時間前",
      other: "{count}時間前",
    },
    "time.relative.daysAgo": {
      one: "{count}日前",
      other: "{count}日前",
    },

    "settings.archive.autoArchive.label": "非アクティブな会話を自動アーカイブ",
    "settings.archive.autoArchive.description":
      "指定した日数にわたって何も書き込まれなかった会話をアーカイブします。アクティビティとは、保存されたメッセージ、実行、結果を指します。会話を開いて読むだけでは日数のカウントはリセットされません。",
    "settings.archive.after.label": "アーカイブまでの期間",
    "settings.archive.after.option.days": {
      one: "{count}日",
      other: "{count}日",
    },
    "settings.archive.after.option.custom": "カスタム",
    "settings.archive.custom.label": "非アクティブ日数",
    "settings.archive.custom.error.empty": "日数を入力してください。",
    "settings.archive.custom.error.notWholeDays": "小数を使わず、日数を整数で入力してください。",
    "settings.archive.custom.error.outOfRange": "{min}～{max}日の範囲で選択してください。",
    "settings.archive.autoArchive.saveFailed": "Codevalanche は自動アーカイブ設定を保存できませんでした。",

    "archive.confirm.title": "今すぐアーカイブしますか？",
    "archive.confirm.count": {
      one: "現在{count}件の会話が対象です。",
      other: "現在{count}件の会話が対象です。",
    },
    "archive.confirm.threshold": {
      one: "いずれも{count}日以上、保存されたアクティビティがありません。",
      other: "いずれも{count}日以上、保存されたアクティビティがありません。",
    },
    "archive.confirm.projects": {
      one: "対象は{count}件のプロジェクトにあります。",
      other: "対象は{count}件のプロジェクトに分かれています。",
    },
    "archive.confirm.nothingEligible": {
      one: "まだ{count}日間非アクティブな会話がないため、今回は何もアーカイブされません。",
      other: "まだ{count}日間非アクティブな会話がないため、今回は何もアーカイブされません。",
    },
    "archive.confirm.reversible":
      "どの会話も「アーカイブ済みチャット」から解除できます。データは削除されず、ファイルも移動されません。",
    "archive.confirm.confirm": "アーカイブ",
    "archive.confirm.cancel": "今はしない",
    "archive.sweep.summary": {
      one: "非アクティブな会話を{count}件アーカイブしました。",
      other: "非アクティブな会話を{count}件アーカイブしました。",
    },
    "archive.sweep.failures": {
      one: "処理中に変更された会話が{count}件あったため、そのまま残しました。",
      other: "処理中に変更された会話が{count}件あったため、そのまま残しました。",
    },
    "archive.sweep.undo": "元に戻す",

    "archive.reason.autoInactive": {
      one: "{count}日間非アクティブだったため自動的にアーカイブ",
      other: "{count}日間非アクティブだったため自動的にアーカイブ",
    },
    "archive.reason.autoInactiveUnknownDays":
      "非アクティブだったため自動的にアーカイブされました。当時の基準日数は記録されていません。",
    "archive.reason.manual": "手動でアーカイブ",
    "archive.reason.unrecorded": "Codevalanche が理由を記録する前にアーカイブされたため、理由は不明です。",

    "archive.list.search.label": "アーカイブ済みの会話を検索",
    "archive.list.search.placeholder": "タイトル、プロジェクト、本文、ファイル",
    "archive.list.filter.label": "プロジェクト",
    "archive.list.filter.all": "すべてのプロジェクト",
    "archive.list.sort.label": "並び順",
    "archive.list.sort.newest": "新しい順",
    "archive.list.sort.oldest": "古い順",
    "archive.list.sort.title": "タイトル",
    "archive.list.group.projectless": "プロジェクトなしのタスク",
    "archive.list.group.count": {
      one: "{count}件の会話",
      other: "{count}件の会話",
    },
    "archive.list.group.collapse": "{group}を折りたたむ／展開する",
    "archive.list.row.projectUnavailable": "プロジェクトを利用できません",
    "archive.list.row.createdAt": "作成日時 {time}",
    "archive.list.row.archivedAt": "アーカイブ：{time}",
    "archive.list.row.lastChangedAt": "最終変更：{time}",
    "archive.list.empty": "アーカイブ済みの会話はありません。",
    "archive.list.emptySearch": "検索条件に一致するアーカイブ済みの会話はありません。",
    "archive.list.selected": {
      one: "{count}件を選択中",
      other: "{count}件を選択中",
    },
    "archive.list.unarchiveSelected": "選択項目のアーカイブを解除",
    "archive.list.unarchive": "アーカイブを解除",
    "archive.list.unarchiving": "復元中…",
    "archive.list.refused": {
      one: "プロジェクトが見つからないため、{count}件を復元できませんでした。",
      other: "プロジェクトが見つからないため、{count}件を復元できませんでした。",
    },
    "archive.list.loadFailed": "Codevalanche はアーカイブを読み込めませんでした。",
    "archive.list.partialLoad": {
      one: "{count}件のプロジェクトを読み込めませんでした。その他は以下に表示されています。",
      other: "{count}件のプロジェクトを読み込めませんでした。その他は以下に表示されています。",
    },
    "archive.list.loading": "アーカイブを読み込み中…",

    "settings.updates.automaticDownload.label": "自動的に更新",
    "settings.updates.automaticDownload.descriptionOneClick":
      "検証済みの Codevalanche 更新をバックグラウンドでダウンロードします。準備済みの更新は、更新の通知から Codevalanche を再起動したときにのみインストールされます。",
    "settings.updates.delivery.unavailable": "このビルドでは自動更新を配信できません。",
    "settings.updates.delivery.checking": "自動更新の配信を確認中…",
    "settings.updates.delivery.failed": "Codevalanche は自動更新の配信を確認できませんでした。",

    "language.name.ar": "アラビア語（現代標準）",
    "language.name.de": "ドイツ語",
    "language.name.en": "英語",
    "language.name.es": "スペイン語",
    "language.name.fr": "フランス語",
    "language.name.hi": "ヒンディー語",
    "language.name.id": "インドネシア語",
    "language.name.it": "イタリア語",
    "language.name.ja": "日本語",
    "language.name.ko": "韓国語",
    "language.name.pt-BR": "ポルトガル語（ブラジル）",
    "language.name.ro": "ルーマニア語",
    "language.name.ru": "ロシア語",
    "language.name.ta": "タミル語",
    "language.name.tr": "トルコ語",
    "language.name.vi": "ベトナム語",
    "language.name.zh-Hans": "中国語（簡体字）",
    "language.name.zh-Hant": "中国語（繁体字）",
  },
}

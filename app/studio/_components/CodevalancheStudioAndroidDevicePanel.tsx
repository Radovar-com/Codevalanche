"use client"

import { useId, useRef, useState, type ReactNode, type PointerEvent } from "react"
import { ArrowRight, ArrowLeft, Camera, House as Home, RotateCw, Smartphone } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Banner } from "@/components/ui/banner"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Spinner } from "@/app/_components/Spinner"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { CodevalancheStudioPaneHeader, CodevalancheStudioPaneTitle } from "./CodevalancheStudioPaneChrome"
import { useCodevalancheAndroidDevice } from "./useCodevalancheAndroidDevice"
import { AgentWorkingMark } from "./AgentWorkingMark"

export type CodevalancheStudioAndroidDevicePanelProps = {
  workspaceId: string
  conversationId?: string | null
  controls?: ReactNode
}
export function CodevalancheStudioAndroidDevicePanel(props: CodevalancheStudioAndroidDevicePanelProps) {
  const { t, translator } = useCodevalancheStudioLocalization(),
    model = useCodevalancheAndroidDevice(props.workspaceId, props.conversationId),
    uid = useId()
  const [sdk, setSdk] = useState(""),
    [accepted, setAccepted] = useState<string[]>([]),
    [imageId, setImageId] = useState(""),
    [apk, setApk] = useState(""),
    [url, setUrl] = useState(""),
    [draft, setDraft] = useState({ text: "" })
  const { text } = draft
  const pointer = useRef<{ x: number; y: number } | null>(null)
  const running = model.status.phase === "running",
    preparing = model.status.phase === "installing" || model.status.phase === "starting"
  const insufficientSpace =
    model.plan?.availableBytes !== undefined && model.plan.availableBytes < model.plan.requiredBytes
  const bytes = (value: number) =>
    new Intl.NumberFormat(translator.formattingLocale, {
      style: "unit",
      unit: value < 1e8 ? "megabyte" : "gigabyte",
      unitDisplay: "short",
      maximumFractionDigits: 1,
    }).format(value / (value < 1e8 ? 1e6 : 1e9))
  const row = (label: string, value: ReactNode) => (
    <Card padding="sm"
      key={label}
      className="flex min-w-0 items-start justify-between gap-4"
    >
      <span className="shrink-0 text-[var(--cv-fg-secondary)]">{label}</span>
      <span className="min-w-0 break-words text-end">{value}</span>
    </Card>
  )
  const point = (event: PointerEvent<HTMLImageElement>) => {
    const box = event.currentTarget.getBoundingClientRect(),
      frame = model.frame
    if (!frame || !box.width || !box.height) return null
    return {
      x: Math.max(0, Math.min(frame.width - 1, Math.floor(((event.clientX - box.left) / box.width) * frame.width))),
      y: Math.max(0, Math.min(frame.height - 1, Math.floor(((event.clientY - box.top) / box.height) * frame.height))),
    }
  }
  const save = async () => {
    const answer = await model.input({ action: "screenshot" }),
      data = answer?.result?.dataBase64
    if (typeof data !== "string") return
    const blob = new Blob([Uint8Array.from(atob(data), (character) => character.charCodeAt(0))], { type: "image/png" }),
      objectUrl = URL.createObjectURL(blob),
      link = document.createElement("a")
    link.href = objectUrl
    link.download = `android-device-${Date.now()}.png`
    link.click()
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
  }
  return (
    <>
      <CodevalancheStudioPaneHeader controls={props.controls}>
        <Smartphone className="size-[var(--cv-icon)] shrink-0" aria-hidden />
        <CodevalancheStudioPaneTitle>{t("studio.android.title")}</CodevalancheStudioPaneTitle>
      </CodevalancheStudioPaneHeader>
      <div
        className={[
          "flex min-h-0 flex-1 flex-col overflow-y-auto bg-[var(--cv-surface)]",
          "p-6 text-platform-label text-[var(--cv-fg)]",
          running ? "[container-type:size]" : "",
        ].join(" ")}
        data-testid="android-device-pane"
      >
        {model.error && (
          <Banner tone="danger"
            className="mb-4"
          >
            <p>{t(`studio.android.error.${model.error}`)}</p>
            {model.error === "acceleration" && (
              <p className="mt-3 text-[var(--cv-fg-secondary)]">
                {t(
                  typeof navigator !== "undefined" && /Mac/.test(navigator.userAgent)
                    ? "studio.android.accelMac"
                    : typeof navigator !== "undefined" && /Linux/.test(navigator.userAgent)
                      ? "studio.android.accelLinux"
                      : "studio.android.accelWindows",
                )}
              </p>
            )}
            {model.error === "java" && (
              <p className="mt-3 text-[var(--cv-fg-secondary)]">{t("studio.android.javaHelp")}</p>
            )}
            {!model.pending && (
              <Button
                className="mt-3"
                variant="secondary"
                onClick={() => {
                  if (model.readError) void model.request()
                  else if (["catalogue", "download", "checksum", "archive", "licence"].includes(model.error!)) {
                    setAccepted([])
                    void model.request({ action: "plan" })
                  } else if (model.status.phase === "error" && (model.status.images?.length ?? 0) > 0)
                    void model.start(model.status.imageId || imageId || model.status.images?.[0]?.id)
                  else {
                    model.clearError()
                    void model.request()
                  }
                }}
              >
                {t("studio.android.check")}
              </Button>
            )}
          </Banner>
        )}
        {model.readError && !preparing && !running && !model.plan ? (
          <ul>{model.knownImages.map(image => <li key={image.id}>{image.id}</li>)}</ul>
        ) : preparing ? (
          <div role="status">
            <div className="mb-6 flex items-center gap-3">
              <Spinner className="motion-reduce:animate-none" />
              <h3 className="text-platform-section-title font-medium">
                {t(model.status.phase === "installing" ? "studio.android.installing" : "studio.android.starting")}
              </h3>
            </div>
            {(["download", "verify", "extract", "device"] as const).map((step) => (
              <div
                key={step}
                className="border-b border-[var(--cv-border-subtle)] py-4"
                data-current={model.status.step === step}
              >
                {t(`studio.android.step.${step}`)}
                {model.status.step === step && model.status.total !== undefined && (
                  <span className="ms-3 text-[var(--cv-fg-secondary)]">
                    {bytes(model.status.downloaded ?? 0)} / {bytes(model.status.total)}
                  </span>
                )}
              </div>
            ))}
            <Button variant="secondary" className="mt-4" onClick={() => void model.stop()}>
              {t("studio.android.cancel")}
            </Button>
          </div>
        ) : running ? (
          <>
            <div className="mb-4 flex min-h-[var(--cv-control-md)] min-w-0 flex-wrap items-center gap-2">
              {(model.status.images?.length ?? 0) > 1 ? (
                <Select
                  value={model.status.imageId ?? model.status.images?.[0]?.id}
                  onValueChange={(id) => {
                    void model.stop().then(() => model.start(id))
                  }}
                >
                  <SelectTrigger aria-label={t("studio.android.device")} className="min-w-0 flex-1">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {model.status.images!.map((image) => (
                      <SelectItem key={image.id} value={image.id}>{`Android API ${image.api}`}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <span className="min-w-0 flex-1 truncate">{model.status.device}</span>
              )}
              {!model.pending && (
                <Button variant="secondary" onClick={() => void model.stop()}>
                  {t("studio.android.stop")}
                </Button>
              )}
            </div>
            <div className="mb-4 flex min-h-[var(--cv-control-md)] flex-wrap justify-center gap-1">
              {!model.pending &&
                [
                  ["rotate", RotateCw],
                  ["back", ArrowLeft],
                  ["home", Home],
                  ["screenshot", Camera],
                ].map(([name, Icon]) => {
                  const action = name as "rotate" | "back" | "home" | "screenshot",
                    Glyph = Icon as typeof Camera
                  return (
                    <Button
                      key={action}
                      variant="ghost"
                      size="icon"
                      aria-label={t(`studio.android.${action}`)}
                      title={t(`studio.android.${action}`)}
                      onClick={() =>
                        action === "screenshot"
                          ? void save()
                          : void model.input(
                              action === "rotate"
                                ? { action }
                                : { action: "key", key: action === "home" ? "Home" : "GoBack" },
                            )
                      }
                    >
                      <Glyph className="size-[var(--cv-icon)]" />
                    </Button>
                  )
                })}
              {!model.pending && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`${t("studio.android.key")}: Tab`}
                  title={`${t("studio.android.key")}: Tab`}
                  onClick={() => void model.input({ action: "key", key: "Tab" })}
                >
                  <span aria-hidden><ArrowRight size="sm" /></span>
                </Button>
              )}
            </div>
            <div className="flex justify-center">
              {model.frame ? (
                <div
                  className={[
                    "max-w-full overflow-hidden rounded-[var(--ui-radius-xl)] border-4",
                    "border-[var(--cv-border-strong)] bg-[var(--cv-bg)] p-1",
                  ].join(" ")}
                >
                  <img
                    data-testid="android-device-screen"
                    src={`data:image/png;base64,${model.frame.dataBase64}`}
                    alt={t("studio.android.device")}
                    draggable={false}
                    tabIndex={0}
                    className={[
                      "max-h-[var(--cv-size-android-screen-max-h)] max-w-full touch-none rounded-[var(--ui-radius-lg)]",
                      "object-contain outline-offset-4",
                    ].join(" ")}
                    style={{ aspectRatio: `${model.frame.width}/${model.frame.height}`, width: "auto", height: "auto" }}
                    onPointerDown={(event) => {
                      pointer.current = point(event)
                      event.currentTarget.setPointerCapture(event.pointerId)
                    }}
                    onPointerCancel={() => {
                      pointer.current = null
                    }}
                    onPointerUp={(event) => {
                      const from = pointer.current,
                        to = point(event)
                      pointer.current = null
                      if (from && to)
                        void model.input(
                          Math.hypot(to.x - from.x, to.y - from.y) > 12
                            ? { action: "swipe", x: from.x, y: from.y, x2: to.x, y2: to.y }
                            : { action: "tap", ...to },
                        )
                    }}
                    onKeyDown={(event) => {
                      if (
                        ["Enter", "Backspace", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)
                      ) {
                        event.preventDefault()
                        void model.input({ action: "key", key: event.key })
                      } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
                        event.preventDefault()
                        void model.input({ action: "type", text: event.key })
                      }
                    }}
                  />
                </div>
              ) : (
                <Spinner aria-label={t("studio.android.starting")} className="motion-reduce:animate-none" />
              )}
            </div>
            {model.status.agentUsing && (
              <p
                role="status"
                className={[
                  "my-3 flex items-center justify-center gap-2",
                  "text-platform-caption text-[var(--cv-fg-secondary)]",
                ].join(" ")}
              >
                <AgentWorkingMark
                  provider={undefined}
                  fallback={<Spinner size="sm" className="motion-reduce:animate-none" aria-hidden />}
                />
                {t("studio.android.agent")}
              </p>
            )}
            <form
              className="mt-4 flex gap-2"
              onSubmit={(event) => {
                event.preventDefault()
                if (!text || model.pending) return
                void model.input({ action: "type", text }).then((answer) => {
                  // A fresh edit can have the same words as the text just sent.
                  if (answer) setDraft(current => current === draft ? { text: "" } : current)
                })
              }}
            >
              <Input
                aria-label={t("studio.android.typeText")}
                placeholder={t("studio.android.typeText")}
                value={text}
                onChange={(event) => setDraft({ text: event.target.value })}
                maxLength={4096}
              />
              {text && !model.pending && (
                <Button type="submit" variant="secondary">
                  {t("studio.android.send")}
                </Button>
              )}
            </form>
            <h3 className="mb-3 mt-6 font-medium">{t("studio.android.chooseApk")}</h3>
            <form
              className="mb-3 flex gap-2"
              onSubmit={(event) => {
                event.preventDefault()
                if (apk) void model.input({ action: "install", apk })
              }}
            >
              <Input
                aria-label={t("studio.android.apkPath")}
                placeholder={t("studio.android.apkPath")}
                value={apk}
                onChange={(event) => setApk(event.target.value)}
              />
              {apk && !model.pending && (
                <Button type="submit" variant="secondary">
                  {t("studio.android.installApk")}
                </Button>
              )}
            </form>
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault()
                if (url) void model.input({ action: "launch", url })
              }}
            >
              <Input
                type="url"
                aria-label={t("studio.android.url")}
                placeholder={t("studio.android.url")}
                value={url}
                onChange={(event) => setUrl(event.target.value)}
              />
              {url && !model.pending && (
                <Button type="submit" variant="secondary">
                  {t("studio.android.openUrl")}
                </Button>
              )}
            </form>
          </>
        ) : (
          <>
            <div className="mb-6 mt-2 flex items-center gap-3">
              <Smartphone className="size-8 shrink-0" aria-hidden />
              <div>
                <h3 className="text-platform-section-title font-medium">{t("studio.android.setup")}</h3>
                <p className="mt-1 text-[var(--cv-fg-secondary)]">{t("studio.android.setupHelp")}</p>
              </div>
            </div>
            {model.status.sdkRoot && !model.plan && (
              <>
                {row(t("studio.android.location"), model.status.sdkRoot)}
                {(model.status.images?.length ?? 0) > 1 && (
                  <Select value={imageId || model.status.images?.[0]?.id} onValueChange={setImageId}>
                    <SelectTrigger aria-label={t("studio.android.device")} className="mt-4">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {model.status.images!.map((image) => (
                        <SelectItem key={image.id} value={image.id}>{`Android API ${image.api}`}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                {!model.pending && (model.status.images?.length ?? 0) > 0 && (
                  <Button className="mt-4" onClick={() => void model.start(imageId || model.status.images?.[0]?.id)}>
                    {t("studio.android.start")}
                  </Button>
                )}
              </>
            )}
            {model.plan && (
              <>
                {row(t("studio.android.source"), "dl.google.com")}
                {row(t("studio.android.download"), bytes(model.plan.downloadBytes))}
                {row(t("studio.android.space"), bytes(model.plan.requiredBytes))}
                {row(t("studio.android.location"), model.plan.root)}
                {insufficientSpace && (
                  <Banner tone="warning" className="my-4">
                    <p>{t("studio.android.error.space")}</p>
                    {!model.pending && (
                      <Button
                        variant="secondary"
                        className="mt-3"
                        onClick={() => {
                          setAccepted([])
                          void model.request({ action: "plan" })
                        }}
                      >
                        {t("studio.android.check")}
                      </Button>
                    )}
                  </Banner>
                )}
                {model.plan.packages.map((item) => row(item.name, bytes(item.bytes)))}
                <h4 className="mb-3 mt-4 font-medium">{t("studio.android.license")}</h4>
                {model.plan.licences.map((licence, index) => (
                  <div key={licence.hash} className="mb-4">
                    <Card variant="inset"
                      tabIndex={0}
                      dir="auto"
                      className={[
                        "max-h-52 overflow-auto whitespace-pre-wrap",
                        "text-platform-caption text-[var(--cv-fg-secondary)]",
                      ].join(" ")}
                    >
                      {licence.text}
                    </Card>
                    <label htmlFor={`${uid}-${index}`} className="mt-3 flex items-start gap-3">
                      <Checkbox
                        id={`${uid}-${index}`}
                        className="mt-1"
                        checked={accepted.includes(licence.hash)}
                        onChange={(event) =>
                          setAccepted((previous) =>
                            event.target.checked
                              ? [...previous, licence.hash]
                              : previous.filter((hash) => hash !== licence.hash),
                          )
                        }
                      />
                      <span>{t("studio.android.accept")}</span>
                    </label>
                  </div>
                ))}
                {!model.pending &&
                  !insufficientSpace &&
                  model.plan.licences.every((licence) => accepted.includes(licence.hash)) && (
                    <Button
                      onClick={() =>
                        void model.request({
                          action: "install",
                          planId: model.plan!.id,
                          accepted: true,
                          licences: accepted,
                        })
                      }
                    >
                      {t("studio.android.install")}
                    </Button>
                  )}
                {!model.pending && (
                  <Button
                    variant="secondary"
                    className="mt-3"
                    onClick={() => {
                      model.clearPlan()
                      setAccepted([])
                    }}
                  >
                    {t("studio.android.cancel")}
                  </Button>
                )}
              </>
            )}
            {!model.pending && !model.plan && (
              <Button
                variant="secondary"
                className="mt-4"
                onClick={() => {
                  setAccepted([])
                  void model.request({ action: "plan" })
                }}
              >
                {t("studio.android.checkSetup")}
              </Button>
            )}
            {model.pending && (
              <Spinner aria-label={t("studio.android.checkSetup")} className="mt-4 motion-reduce:animate-none" />
            )}
            {!model.plan && (
              <form
                className="mt-4 flex min-w-0 flex-wrap gap-2"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (sdk) void model.request({ action: "selectSdk", root: sdk })
                }}
              >
                <Input
                  className="min-w-0 flex-1"
                  aria-label={t("studio.android.sdkPath")}
                  placeholder={t("studio.android.sdkPath")}
                  value={sdk}
                  onChange={(event) => setSdk(event.target.value)}
                />
                {sdk && !model.pending && (
                  <Button type="submit" variant="secondary">
                    {t("studio.android.useSdk")}
                  </Button>
                )}
              </form>
            )}
          </>
        )}
      </div>
    </>
  )
}

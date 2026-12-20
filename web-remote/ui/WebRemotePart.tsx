import type { ReactNode, RefObject } from 'react'
import { PanelErrorBoundary } from '../../components/ui/panel-error-boundary'
import type { WebRemoteTranslator } from '../localization'

/** Evaluate list projections inside the boundary as well as their child views. */
function Content({ render }: { render: () => ReactNode }) {
  return render()
}

function RecoveryText({ t, id }: { t: WebRemoteTranslator; id: 'webRemote.partFailed' | 'webRemote.tryAgain' }) {
  return t(id)
}

export function WebRemotePart({ name, t, resetKey, navigation, editorRef, children }: {
  name: string
  t: WebRemoteTranslator
  resetKey?: string | null
  navigation?: ReactNode
  editorRef?: RefObject<HTMLTextAreaElement | null>
  children: ReactNode | (() => ReactNode)
}) {
  return (
    <PanelErrorBoundary name={name} resetKey={resetKey} editorRef={editorRef}
      message={<RecoveryText t={t} id="webRemote.partFailed" />} fallbackAction={navigation}
      retryLabel={<RecoveryText t={t} id="webRemote.tryAgain" />}>
      {typeof children === 'function' ? <Content render={children} /> : children}
    </PanelErrorBoundary>
  )
}

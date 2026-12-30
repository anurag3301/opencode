import { createSignal, onCleanup } from "solid-js"
import type { MouseEvent } from "@opentui/core"
import { useTheme } from "../../context/theme"
import { tint } from "../../theme/color"
import { dictate, type Dictation } from "../../voice"
import { errorMessage } from "../../util/error"

export type VoiceState = "idle" | "recording" | "transcribing"

export function createVoiceInput(props: { onText: (text: string) => void; onError: (message: string) => void }) {
  const [state, setState] = createSignal<VoiceState>("idle")
  let session: Dictation | undefined
  let heard = false
  let disposed = false
  let discarding = false

  async function toggle() {
    if (state() === "transcribing") return
    if (state() === "recording") {
      setState("transcribing")
      session?.stop()
      return
    }
    heard = false
    setState("recording")
    await dictate({
      onText: (text) => {
        if (disposed || discarding) return
        heard = true
        props.onText(text)
      },
      onClose: (error) => {
        session = undefined
        const discarded = discarding
        discarding = false
        if (disposed) return
        setState("idle")
        if (error) props.onError(error.message)
        else if (!heard && !discarded) props.onError("No speech detected.")
      },
    }).then(
      (next) => {
        session = next
        // The prompt may have unmounted while the recorder was starting.
        if (disposed) next.stop()
      },
      (error) => {
        setState("idle")
        props.onError(errorMessage(error))
      },
    )
  }

  /** Stops listening and drops any speech not yet turned into text. */
  function discard() {
    if (state() !== "recording") return
    discarding = true
    setState("transcribing")
    session?.stop()
  }

  onCleanup(() => {
    disposed = true
    session?.stop()
  })

  return { state, toggle, discard }
}

export function VoiceButton(props: { state: VoiceState; onToggle: () => void }) {
  return (
    <PromptIconButton
      id="prompt.voice"
      active={props.state === "recording"}
      label={props.state === "transcribing" ? "🎤 …" : "🎤"}
      onPress={props.onToggle}
    />
  )
}

/** Shown only while a reply is being read aloud; pressing it silences the speech. */
export function StopSpeakingButton(props: { onStop: () => void }) {
  return <PromptIconButton id="prompt.voice.stop" active label="🔇" onPress={props.onStop} />
}

function PromptIconButton(props: { id: string; active: boolean; label: string; onPress: () => void }) {
  const theme = useTheme()
  const [hovered, setHovered] = createSignal(false)
  const color = () => {
    if (props.active) return theme.text.base
    return hovered() ? theme.text.action.primary.base : theme.text.muted
  }

  return (
    <box
      id={props.id}
      flexShrink={0}
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={
        props.active ? tint(theme.background.raised.base, theme.text.feedback.warning.base, 0.55) : undefined
      }
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      onMouseUp={(event: MouseEvent) => {
        if (event.button !== 0) return
        event.stopPropagation()
        props.onPress()
      }}
    >
      <text fg={color()} wrapMode="none">
        {props.label}
      </text>
    </box>
  )
}

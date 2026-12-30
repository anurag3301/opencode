import type { SessionMessageInfo } from "@opencode/client"
import { createEffect, onCleanup } from "solid-js"
import { useData } from "../context/data"
import { shutdownSpeech, speak, stopSpeaking, warmSpeech } from "../speech"
import { useToast } from "../ui/toast"
import { nextSpeech } from "./speakable"
import { useVoiceMode, type VoiceMode } from "./voice-mode"

/**
 * Reads the open session's assistant replies aloud while voice mode is `full`, a sentence at a time as they stream.
 * A new prompt, dictation or leaving voice mode silences what is playing. Pass `undefined` to stay out of the way,
 * as an embedded panel does.
 */
export function useSpeechFollower(sessionID: () => string | undefined) {
  const data = useData()
  const voice = useVoiceMode()
  const toast = useToast()
  const onError = (message: string) => toast.show({ title: "Voice output", message, variant: "error", duration: 8000 })

  followSpeech({
    sessionID,
    mode: voice.mode,
    listening: voice.listening,
    messages: (id) => data.session.message.list(id),
    speaker: {
      warm: () => void warmSpeech(onError),
      say: (text) => speak(text, onError),
      stop: stopSpeaking,
      shutdown: shutdownSpeech,
    },
  })
}

/** Must run inside a reactive owner. */
export function followSpeech(input: {
  sessionID: () => string | undefined
  mode: () => VoiceMode
  listening: () => boolean
  messages: (sessionID: string) => readonly SessionMessageInfo[]
  speaker: { warm(): void; say(text: string): void; stop(): void; shutdown(): void }
}) {
  // Where reading stopped in each text part, and the messages already seen in the watched session.
  const spoken = new Map<string, number>()
  const seen = new Set<string>()
  let watching: string | undefined
  let baselined = false

  createEffect(() => {
    const id = input.sessionID()
    if (id === undefined) return
    if (input.mode() !== "full") {
      if (watching !== undefined) input.speaker.shutdown()
      watching = undefined
      return
    }
    if (watching !== id) {
      input.speaker.stop()
      spoken.clear()
      seen.clear()
      watching = id
      baselined = false
    }
    input.speaker.warm()

    input.messages(id).forEach((message) => {
      const first = !seen.has(message.id)
      seen.add(message.id)
      if (message.type === "user") {
        if (first && baselined) input.speaker.stop()
        return
      }
      if (message.type !== "assistant") return
      const finished = message.time.completed !== undefined
      message.content.forEach((part, index) => {
        if (part.type !== "text") return
        const key = `${message.id}:${index}`
        // A reply that was already finished when voice came on is history, not something to read out.
        if (!spoken.has(key)) spoken.set(key, !baselined && finished ? part.text.length : 0)
        // A later part means this one is complete even though the message is still streaming.
        const next = nextSpeech(part.text, spoken.get(key) ?? 0, finished || index < message.content.length - 1)
        spoken.set(key, next.end)
        if (next.speech && !input.listening()) input.speaker.say(next.speech)
      })
    })
    baselined = true
  })

  onCleanup(() => {
    if (watching !== undefined) input.speaker.stop()
  })
}

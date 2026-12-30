import { useStorage } from "../context/storage"

/** `mic` enables dictation only; `full` also reads responses aloud. */
export type VoiceMode = "off" | "mic" | "full"

// In memory on purpose: voice always starts off and stays on only until the TUI exits.
export function useVoiceMode() {
  const [store, update] = useStorage().memory<{ mode: VoiceMode; listening: boolean }>("voice", {
    initial: { mode: "off", listening: false },
  })

  return {
    mode: () => store.mode,
    /** True while the microphone is capturing, so speech output stays quiet instead of being heard as input. */
    listening: () => store.listening,
    set(mode: VoiceMode) {
      update((draft) => {
        draft.mode = mode
      })
    },
    setListening(listening: boolean) {
      update((draft) => {
        draft.listening = listening
      })
    },
  }
}

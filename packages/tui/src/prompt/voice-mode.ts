import { useStorage } from "../context/storage"

/** `mic` enables dictation only; `full` also reads responses aloud. */
export type VoiceMode = "off" | "mic" | "full"

// In memory on purpose: voice always starts off and stays on only until the TUI exits.
export function useVoiceMode() {
  const [store, update] = useStorage().memory<{ mode: VoiceMode }>("voice", { initial: { mode: "off" } })

  return {
    mode: () => store.mode,
    set(mode: VoiceMode) {
      update((draft) => {
        draft.mode = mode
      })
    },
  }
}

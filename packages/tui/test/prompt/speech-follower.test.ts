import { afterEach, beforeEach, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createStore, produce } from "solid-js/store"
import type { SessionMessageInfo } from "@opencode/client"
import { followSpeech } from "../../src/prompt/speech-follower"

type Content = { type: "text"; text: string } | { type: "reasoning"; text: string }
type Message =
  | { type: "user"; id: string; text: string }
  | { type: "assistant"; id: string; time: { created: number; completed?: number }; content: Content[] }

const [messages, setMessages] = createStore<{ list: Message[] }>({ list: [] })
const [voice, setVoice] = createStore({ mode: "full" as "off" | "mic" | "full", listening: false })
const calls: string[] = []
const speaker = {
  warm: () => {},
  say: (text: string) => calls.push(`say:${text}`),
  stop: () => calls.push("stop"),
  shutdown: () => calls.push("shutdown"),
}

const disposers: Array<() => void> = []

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose())
})

beforeEach(() => {
  calls.length = 0
  setMessages("list", [])
  setVoice({ mode: "full", listening: false })
})

const flush = () => Promise.resolve()

function updateAssistant(index: number, change: (message: Extract<Message, { type: "assistant" }>) => void) {
  setMessages(
    "list",
    index,
    produce((message) => {
      if (message.type === "assistant") change(message)
    }),
  )
}

function follow(embedded = false) {
  disposers.push(
    createRoot((dispose) => {
      followSpeech({
        sessionID: () => (embedded ? undefined : "ses_1"),
        mode: () => voice.mode,
        listening: () => voice.listening,
        messages: () => messages.list as unknown as readonly SessionMessageInfo[],
        speaker,
      })
      return dispose
    }),
  )
}

test("does not read history that was finished before voice came on", async () => {
  setMessages("list", [
    {
      type: "assistant",
      id: "a1",
      time: { created: 1, completed: 2 },
      content: [{ type: "text", text: "Old answer." }],
    },
  ])
  follow()
  await flush()
  expect(calls.filter((call) => call.startsWith("say:"))).toEqual([])
})

test("reads a streaming reply a sentence at a time and flushes the rest on completion", async () => {
  follow()
  setMessages("list", [{ type: "user", id: "u1", text: "hi" }])
  setMessages("list", (list) => [
    ...list,
    { type: "assistant", id: "a1", time: { created: 1 }, content: [{ type: "text", text: "First sentence. Second" }] },
  ])
  await flush()
  updateAssistant(
    1,
    (message) => (message.content = [{ type: "text", text: "First sentence. Second sentence. Third bit" }]),
  )
  await flush()
  updateAssistant(1, (message) => (message.time.completed = 5))
  await flush()
  expect(calls.filter((call) => call.startsWith("say:"))).toEqual([
    "say:First sentence.",
    "say:Second sentence.",
    "say:Third bit.",
  ])
})

test("skips reasoning and code and silences the previous reply on a new prompt", async () => {
  follow()
  await flush()
  setMessages("list", [{ type: "user", id: "u1", text: "hi" }])
  await flush()
  setMessages("list", (list) => [
    ...list,
    {
      type: "assistant",
      id: "a1",
      time: { created: 1, completed: 2 },
      content: [
        { type: "reasoning", text: "Thinking about it." },
        { type: "text", text: "Here.\n```sh\nrm -rf /\n```\nDone." },
      ],
    },
  ])
  await flush()
  expect(calls.filter((call) => call.startsWith("say:"))).toEqual(["say:Here. Done."])

  calls.length = 0
  setMessages("list", (list) => [...list, { type: "user", id: "u2", text: "again" }])
  await flush()
  expect(calls).toContain("stop")
})

test("drops sentences finished while the microphone is listening and resumes after", async () => {
  follow()
  setVoice("listening", true)
  setMessages("list", [
    { type: "assistant", id: "a1", time: { created: 1 }, content: [{ type: "text", text: "Heard you. And more" }] },
  ])
  await flush()
  setVoice("listening", false)
  updateAssistant(0, (message) => (message.time.completed = 3))
  await flush()
  expect(calls.filter((call) => call.startsWith("say:"))).toEqual(["say:And more."])
})

test("unloads the engine when voice goes off or drops to mic only", async () => {
  follow()
  await flush()
  setVoice("mode", "mic")
  await flush()
  expect(calls).toContain("shutdown")
})

test("an embedded panel never speaks", async () => {
  follow(true)
  setMessages("list", [
    { type: "assistant", id: "a1", time: { created: 1, completed: 2 }, content: [{ type: "text", text: "Hidden." }] },
  ])
  await flush()
  expect(calls).toEqual([])
})

import { expect, test } from "bun:test"
import { nextSpeech, speakable } from "../../src/prompt/speakable"

test("strips markdown down to prose", () => {
  expect(speakable("## Plan\n\n- **Fix** the `parser`\n- See [the docs](https://example.com/docs)\n")).toBe(
    "Plan. Fix the parser. See the docs.",
  )
})

test("skips code blocks and bare URLs", () => {
  expect(speakable("Run this:\n```sh\nbun install\n```\nThen open https://example.com/x now.")).toBe(
    "Run this: Then open link now.",
  )
})

test("reads tables as comma separated cells", () => {
  expect(speakable("| Name | Size |\n| --- | --- |\n| base | 145MB |")).toBe("Name, Size. base, 145MB.")
})

test("holds back an unfinished sentence", () => {
  const text = "First sentence. Second sentence is still"
  const first = nextSpeech(text, 0, false)
  expect(first).toEqual({ speech: "First sentence.", end: "First sentence.".length })
  expect(nextSpeech(text, first.end, false).speech).toBe("")
})

test("resumes where it stopped as the text grows", () => {
  const first = nextSpeech("One. Two", 0, false)
  expect(first.speech).toBe("One.")
  const second = nextSpeech("One. Two. Three", first.end, false)
  expect(second.speech).toBe("Two.")
  const done = nextSpeech("One. Two. Three", second.end, true)
  expect(done.speech).toBe("Three.")
})

test("waits for a code fence to close and never reads it", () => {
  const open = "Here is code.\n```ts\nconst a = 1."
  const before = nextSpeech(open, 0, false)
  expect(before.speech).toBe("Here is code.")
  expect(nextSpeech(open, before.end, false).speech).toBe("")

  const closed = `${open}\n\`\`\`\nThat is all.`
  const after = nextSpeech(closed, before.end, true)
  expect(after.speech).toBe("That is all.")
})

test("does not split a decimal number", () => {
  expect(nextSpeech("Version 3.5 is out", 0, false).speech).toBe("")
  expect(nextSpeech("Version 3.5 is out", 0, true).speech).toBe("Version 3.5 is out.")
})

test("a complete reply releases a trailing unfenced fragment", () => {
  expect(nextSpeech("Done", 0, true).speech).toBe("Done.")
})

test("an offset past the end is clamped", () => {
  expect(nextSpeech("Short.", 99, true)).toEqual({ speech: "", end: 6 })
})

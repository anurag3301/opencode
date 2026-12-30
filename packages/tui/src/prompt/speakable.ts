/**
 * Picks the part of a streaming markdown reply that can be read aloud now.
 *
 * Speech starts at `from` and runs to the last complete sentence or line, so a half-written sentence waits for more
 * text. An unfinished code fence holds everything from its opening back until it closes. Once the reply is `complete`
 * the whole remainder is released. `end` is where the next call should resume.
 */
export function nextSpeech(text: string, from: number, complete: boolean) {
  const start = Math.min(from, text.length)
  const rest = text.slice(start)
  const limit = complete ? rest.length : openFence(rest)
  const end = complete ? limit : lastBoundary(rest.slice(0, limit))
  return { speech: speakable(rest.slice(0, end)), end: start + end }
}

/** Turns markdown into plain prose: no code, links, URLs or formatting marks. */
export function speakable(markdown: string) {
  return (
    markdown
      .replace(/```[\s\S]*?(```|$)/g, "\n")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/https?:\/\/\S+/g, "link")
      .replace(/<[^>]+>/g, "")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/\*(\S(?:.*?\S)?)\*/g, "$1")
      .split("\n")
      .map((line) =>
        line
          .replace(/^\s*(#{1,6}|>|[-*+])\s+/, "")
          .replace(/^\s*\|?[\s|:-]+\|?\s*$/, "")
          .replace(/^\s*\||\|\s*$/g, "")
          .replace(/\s*\|\s*/g, ", ")
          .trim(),
      )
      .filter(Boolean)
      // A line without closing punctuation is a heading or list item; end it so the voice pauses.
      .map((line) => (/[.!?:;,]$/.test(line) ? line : `${line}.`))
      .join(" ")
  )
}

function openFence(text: string) {
  const fences = [...text.matchAll(/^[ \t]*```/gm)]
  return fences.length % 2 === 1 ? fences[fences.length - 1].index : text.length
}

function lastBoundary(text: string) {
  const matches = [...text.matchAll(/[.!?…]["')\]]*(?=\s)|\n/g)]
  const last = matches.at(-1)
  return last ? last.index + last[0].length : 0
}

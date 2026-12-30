import { spawn } from "node:child_process"
import { accessSync, constants, existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Schema } from "effect"

export class VoiceError extends Error {}

export type Dictation = {
  /** Stops listening. Phrases still being transcribed are delivered before `onClose` fires. */
  stop(): void
}

const SAMPLE_RATE = "16000"

const decodeText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String))

// Runs inside the voice venv: `python -c <script> <model> <language>`, reading 16 kHz mono s16le audio on stdin and
// printing one JSON string per finished phrase. A phrase ends after a pause, found with the Silero VAD bundled in
// faster-whisper, so only speech is transcribed. A reader thread drains stdin while the model loads, so nothing
// spoken in the meantime is lost. Prefers the cached model: loading otherwise queries the Hugging Face Hub on every
// run, which hangs offline.
const DICTATE_SCRIPT = `
import sys, json, queue, threading
import numpy as np
from faster_whisper import WhisperModel
from faster_whisper.vad import VadOptions, get_speech_timestamps

RATE = 16000
PAUSE = int(RATE * 0.45)
LEAD = RATE // 5
MAX_PHRASE = RATE * 25
CHECK_EVERY = RATE // 5

chunks = queue.Queue()

def read_stdin():
    leftover = b""
    while True:
        data = sys.stdin.buffer.read1(65536)
        if not data:
            chunks.put(None)
            return
        data = leftover + data
        usable = len(data) - len(data) % 2
        leftover = data[usable:]
        chunks.put(np.frombuffer(data[:usable], dtype=np.int16).astype(np.float32) / 32768.0)

threading.Thread(target=read_stdin, daemon=True).start()

try:
    model = WhisperModel(sys.argv[1], device="auto", compute_type="int8", local_files_only=True)
except Exception:
    model = WhisperModel(sys.argv[1], device="auto", compute_type="int8")
language = sys.argv[2] or None
vad = VadOptions(min_silence_duration_ms=300, speech_pad_ms=100)

# The first call is much slower than later ones, so pay for it while the user is still starting to speak.
list(model.transcribe(np.zeros(RATE, dtype=np.float32), language=language, beam_size=1)[0])

def emit(audio):
    segments, _ = model.transcribe(audio, language=language, vad_filter=False, beam_size=1, condition_on_previous_text=False)
    text = " ".join(segment.text.strip() for segment in segments).strip()
    if text:
        print(json.dumps(text), flush=True)

pending = np.zeros(0, dtype=np.float32)
unchecked = 0
done = False
while not done:
    batch = [chunks.get()]
    while not chunks.empty():
        batch.append(chunks.get_nowait())
    for audio in batch:
        if audio is None:
            done = True
        else:
            pending = np.concatenate([pending, audio])
            unchecked += len(audio)
    if not done and unchecked < CHECK_EVERY:
        continue
    unchecked = 0
    speech = get_speech_timestamps(pending, vad)
    if not speech:
        pending = pending[-RATE:]
        continue
    silent = len(pending) - speech[-1]["end"]
    if not (done or silent >= PAUSE or len(pending) >= MAX_PHRASE):
        continue
    cut = len(pending) if done or silent < PAUSE else min(len(pending), speech[-1]["end"] + LEAD)
    emit(pending[max(0, speech[0]["start"] - LEAD):cut])
    pending = pending[cut:]
`

export function voiceHome() {
  if (process.env.OPENCODE_VOICE_HOME) return process.env.OPENCODE_VOICE_HOME
  const data = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share")
  return path.join(data, "opencode", "voice")
}

export function voicePython() {
  return path.join(voiceHome(), "venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python")
}

export const SETUP_HINT = [
  `python3 -m venv ${path.join(voiceHome(), "venv")}`,
  `${path.join(voiceHome(), "venv", "bin", "pip")} install faster-whisper piper-tts`,
  `${path.join(voiceHome(), "venv", "bin", "python")} -m piper_tts.download_voices --download-dir ${path.join(voiceHome(), "voices")} en_US-lessac-medium`,
].join(" && ")

/**
 * Listens on the microphone and calls `onText` with each phrase as soon as the speaker pauses.
 * `onClose` fires exactly once, after listening ended and the last phrase was delivered, with the failure if any.
 */
export async function dictate(input: {
  onText: (text: string) => void
  onClose: (error?: VoiceError) => void
}): Promise<Dictation> {
  const recorder = recorders().find((item) => which(item.command))
  if (!recorder)
    throw new VoiceError("No audio recorder found. Install pipewire (pw-record), alsa-utils (arecord) or ffmpeg.")
  const python = voicePython()
  if (!existsSync(python)) throw new VoiceError(`Voice input is not set up. Run: ${SETUP_HINT}`)

  const mic = spawn(recorder.command, recorder.args, { stdio: ["ignore", "pipe", "pipe"] })
  const worker = spawn(
    python,
    ["-c", DICTATE_SCRIPT, process.env.OPENCODE_VOICE_MODEL ?? "base", process.env.OPENCODE_VOICE_LANGUAGE ?? "en"],
    { stdio: ["pipe", "pipe", "pipe"] },
  )
  let micLog = ""
  let workerLog = ""
  let buffered = ""
  let stopping = false
  let micFailed: VoiceError | undefined
  let closed = false
  const close = (error?: VoiceError) => {
    if (closed) return
    closed = true
    mic.kill("SIGINT")
    input.onClose(error)
  }
  mic.stderr.on("data", (chunk: Buffer) => (micLog += chunk.toString()))
  worker.stderr.on("data", (chunk: Buffer) => (workerLog += chunk.toString()))
  worker.stdout.on("data", (chunk: Buffer) => {
    const lines = (buffered + chunk.toString()).split("\n")
    buffered = lines.pop() ?? ""
    lines.forEach((line) => {
      const text = decodeText(line)
      if (text._tag === "Some") input.onText(text.value)
    })
  })
  mic.stdout.pipe(worker.stdin)
  // The worker may exit early (for example a missing module), which breaks the pipe.
  worker.stdin.on("error", () => {})

  mic.once("error", (error) => {
    micFailed = new VoiceError(`Could not start ${recorder.command}: ${error.message}`)
    worker.stdin.end()
  })
  mic.once("close", (code) => {
    if (!stopping && !micFailed) {
      const detail = micLog.trim().split("\n").at(-1)
      micFailed = new VoiceError(`${recorder.command} stopped${detail ? `: ${detail}` : ` (exit code ${code})`}`)
    }
    worker.stdin.end()
  })
  worker.once("close", (code) => {
    if (micFailed) return close(micFailed)
    if (code === 0) return close()
    if (workerLog.includes("No module named 'faster_whisper'"))
      return close(new VoiceError(`faster-whisper is not installed. Run: ${SETUP_HINT}`))
    close(new VoiceError(`Transcription failed: ${workerLog.trim().split("\n").at(-1) ?? `exit code ${code}`}`))
  })
  worker.once("error", (error) => close(new VoiceError(`Could not start transcription: ${error.message}`)))

  return {
    stop() {
      stopping = true
      // SIGINT makes every supported recorder flush and exit; the closed pipe then ends the worker's input.
      mic.kill("SIGINT")
    },
  }
}

function recorders() {
  return [
    {
      command: "pw-record",
      args: ["--rate", SAMPLE_RATE, "--channels", "1", "--format", "s16", "-"],
    },
    {
      command: "arecord",
      args: ["-q", "-t", "raw", "-f", "S16_LE", "-r", SAMPLE_RATE, "-c", "1"],
    },
    {
      command: "ffmpeg",
      args: [
        "-loglevel",
        "error",
        "-f",
        process.platform === "darwin" ? "avfoundation" : "pulse",
        "-i",
        process.platform === "darwin" ? ":default" : "default",
        "-ac",
        "1",
        "-ar",
        SAMPLE_RATE,
        "-f",
        "s16le",
        "-",
      ],
    },
  ]
}

function which(command: string) {
  return (process.env.PATH ?? "").split(path.delimiter).some((dir) => {
    try {
      accessSync(path.join(dir, command), constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

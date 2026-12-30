import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { Schema } from "effect"
import { createSignal } from "solid-js"
import { SETUP_HINT, VoiceError, voiceHome, voicePython } from "./voice"

// Runs inside the voice venv: `python -c <script> <voice.onnx>`, reading one JSON command per line on stdin:
// {"say": text} queues a phrase and {"stop": true} drops everything queued and silences what is playing. It prints
// {"speaking": bool} on stdout whenever speech starts or ends. Phrases are
// synthesized with Piper and streamed as raw PCM to a player process, which is kept between phrases so speech is
// gapless and closed once idle so the audio device is released.
const SPEAK_SCRIPT = `
import sys, os, json, queue, shutil, subprocess, threading, time
from piper_tts import PiperVoice

voice = PiperVoice.load(sys.argv[1])
sample_rate = voice.config.sample_rate
rate = str(sample_rate)
players = [
    ["pw-cat", "--playback", "--rate", rate, "--channels", "1", "--format", "s16", "-"],
    ["aplay", "-q", "-t", "raw", "-f", "S16_LE", "-r", rate, "-c", "1", "-"],
    ["ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet", "-f", "s16le", "-ar", rate, "-ac", "1", "-i", "-"],
]
command = next((item for item in players if shutil.which(item[0])), None)
if command is None:
    sys.exit("No audio player found")

lock = threading.Lock()
report_lock = threading.Lock()
jobs = queue.Queue()
# "until" estimates when the audio written so far finishes playing.
status = {"busy": False, "until": 0.0, "reported": False, "quiet": 0}
generation = 0
active = []

def current():
    for process in active:
        if process.poll() is None and not process.stdin.closed:
            return process

def play(pcm, token):
    with lock:
        if token != generation:
            return
        process = current()
        if process is None:
            active[:] = [item for item in active if item.poll() is None]
            process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            active.append(process)
    try:
        process.stdin.write(pcm)
        process.stdin.flush()
    except (BrokenPipeError, OSError, ValueError):
        return
    status["until"] = max(status["until"], time.monotonic()) + len(pcm) / (sample_rate * 2)

def speak():
    while True:
        try:
            token, text = jobs.get(timeout=2)
        except queue.Empty:
            with lock:
                process = current()
                if process is not None:
                    process.stdin.close()
            continue
        status["busy"] = True
        try:
            for chunk in voice.synthesize(text):
                if token != generation:
                    break
                play(chunk.audio_int16_bytes, token)
        finally:
            status["busy"] = False

def stop():
    global generation
    with lock:
        generation += 1
        for process in active:
            if process.poll() is None:
                process.kill()
            process.wait()
        active.clear()
    while not jobs.empty():
        try:
            jobs.get_nowait()
        except queue.Empty:
            break
    status["busy"] = False
    status["until"] = 0.0
    report(False)

def speaking():
    return status["busy"] or not jobs.empty() or time.monotonic() < status["until"] + 0.3

# Prints {"speaking": bool} when it changes. Going quiet waits out a short spell, so the gap between two queued
# phrases does not flicker; \`force\` skips that wait.
def report(force=None):
    with report_lock:
        now = speaking() if force is None else force
        status["quiet"] = 0 if now else status["quiet"] + 1
        if not now and force is None and status["quiet"] < 3:
            return
        if now != status["reported"]:
            status["reported"] = now
            print(json.dumps({"speaking": now}), flush=True)

def monitor():
    while True:
        time.sleep(0.1)
        report()

threading.Thread(target=speak, daemon=True).start()
threading.Thread(target=monitor, daemon=True).start()
for line in sys.stdin:
    command_line = json.loads(line)
    if "say" in command_line:
        jobs.put((generation, command_line["say"]))
    elif command_line.get("stop"):
        stop()
stop()
os._exit(0)
`

export function voiceName() {
  return process.env.OPENCODE_VOICE_SPEECH_VOICE ?? "en_US-lessac-medium"
}

const decodeStatus = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ speaking: Schema.Boolean })))
const [speaking, setSpeaking] = createSignal(false)

/** True from the first phrase being prepared until the last one finishes playing. */
export { speaking }

let worker: ChildProcess | undefined
let reported = false
let muted = false

/** Starts the speech engine if it is not running; reports a setup problem at most once per session of voice. */
export function warmSpeech(onError: (message: string) => void) {
  if (worker) return worker
  const model = path.join(voiceHome(), "voices", `${voiceName()}.onnx`)
  const missing = !existsSync(voicePython())
    ? "Voice output is not set up."
    : !existsSync(model)
      ? `Voice ${voiceName()} is not installed.`
      : undefined
  if (missing) {
    fail(onError, new VoiceError(`${missing} Run: ${SETUP_HINT}`))
    return
  }

  const child = spawn(voicePython(), ["-c", SPEAK_SCRIPT, model], { stdio: ["pipe", "pipe", "pipe"] })
  let log = ""
  let buffered = ""
  child.stderr.on("data", (chunk: Buffer) => (log += chunk.toString()))
  child.stdout.on("data", (chunk: Buffer) => {
    const lines = (buffered + chunk.toString()).split("\n")
    buffered = lines.pop() ?? ""
    lines.forEach((line) => {
      const status = decodeStatus(line)
      if (status._tag === "Some" && worker === child) setSpeaking(status.value.speaking)
    })
  })
  child.stdin.on("error", () => {})
  child.once("error", (error) => {
    if (worker === child) worker = undefined
    fail(onError, new VoiceError(`Could not start speech: ${error.message}`))
  })
  child.once("close", (code) => {
    if (worker !== child) return
    worker = undefined
    setSpeaking(false)
    if (code === 0) return
    const detail = log.trim().split("\n").at(-1)
    fail(onError, new VoiceError(`Speech stopped: ${detail ?? `exit code ${code}`}`))
  })
  worker = child
  return child
}

export function speak(text: string, onError: (message: string) => void) {
  if (muted) return
  warmSpeech(onError)?.stdin?.write(JSON.stringify({ say: text }) + "\n")
}

/** Silences what is playing and drops what is queued, keeping the engine loaded. */
export function stopSpeaking() {
  muted = false
  silence()
}

/** Like `stopSpeaking`, and also drops whatever the current reply has yet to say; a new prompt speaks again. */
export function muteSpeech() {
  muted = true
  silence()
}

function silence() {
  setSpeaking(false)
  worker?.stdin?.write(JSON.stringify({ stop: true }) + "\n")
}

/** Silences everything and unloads the engine. */
export function shutdownSpeech() {
  reported = false
  muted = false
  setSpeaking(false)
  const child = worker
  worker = undefined
  child?.stdin?.end()
}

function fail(onError: (message: string) => void, error: VoiceError) {
  if (reported) return
  reported = true
  onError(error.message)
}

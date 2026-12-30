import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { SETUP_HINT, VoiceError, voiceHome, voicePython } from "./voice"

// Runs inside the voice venv: `python -c <script> <voice.onnx>`, reading one JSON command per line on stdin:
// {"say": text} queues a phrase and {"stop": true} drops everything queued and silences what is playing. Phrases are
// synthesized with Piper and streamed as raw PCM to a player process, which is kept between phrases so speech is
// gapless and closed once idle so the audio device is released.
const SPEAK_SCRIPT = `
import sys, os, json, queue, shutil, subprocess, threading
from piper_tts import PiperVoice

voice = PiperVoice.load(sys.argv[1])
rate = str(voice.config.sample_rate)
players = [
    ["pw-cat", "--playback", "--rate", rate, "--channels", "1", "--format", "s16", "-"],
    ["aplay", "-q", "-t", "raw", "-f", "S16_LE", "-r", rate, "-c", "1", "-"],
    ["ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet", "-f", "s16le", "-ar", rate, "-ac", "1", "-i", "-"],
]
command = next((item for item in players if shutil.which(item[0])), None)
if command is None:
    sys.exit("No audio player found")

lock = threading.Lock()
jobs = queue.Queue()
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
        pass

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
        for chunk in voice.synthesize(text):
            if token != generation:
                break
            play(chunk.audio_int16_bytes, token)

def stop():
    global generation
    with lock:
        generation += 1
        for process in active:
            if process.poll() is None:
                process.kill()
            process.wait()
        active.clear()

threading.Thread(target=speak, daemon=True).start()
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

let worker: ChildProcess | undefined
let reported = false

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

  const child = spawn(voicePython(), ["-c", SPEAK_SCRIPT, model], { stdio: ["pipe", "ignore", "pipe"] })
  let log = ""
  child.stderr.on("data", (chunk: Buffer) => (log += chunk.toString()))
  child.stdin.on("error", () => {})
  child.once("error", (error) => {
    if (worker === child) worker = undefined
    fail(onError, new VoiceError(`Could not start speech: ${error.message}`))
  })
  child.once("close", (code) => {
    if (worker !== child) return
    worker = undefined
    if (code === 0) return
    const detail = log.trim().split("\n").at(-1)
    fail(onError, new VoiceError(`Speech stopped: ${detail ?? `exit code ${code}`}`))
  })
  worker = child
  return child
}

export function speak(text: string, onError: (message: string) => void) {
  warmSpeech(onError)?.stdin?.write(JSON.stringify({ say: text }) + "\n")
}

/** Silences what is playing and drops what is queued, keeping the engine loaded. */
export function stopSpeaking() {
  worker?.stdin?.write(JSON.stringify({ stop: true }) + "\n")
}

/** Silences everything and unloads the engine. */
export function shutdownSpeech() {
  reported = false
  const child = worker
  worker = undefined
  child?.stdin?.end()
}

function fail(onError: (message: string) => void, error: VoiceError) {
  if (reported) return
  reported = true
  onError(error.message)
}

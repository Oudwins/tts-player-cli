import { spawn, ChildProcess } from "child_process";
import { once } from "events";
import { Readable } from "stream";
import readline from "readline";
import "dotenv/config";

// Audio configuration
const SAMPLE_RATE = 48000; // 48kHz
const CHANNELS = 1; // mono
const BYTES_PER_SAMPLE = 2; // 16-bit signed little-endian
const SILENCE_CHUNK_MS = 10; // write small chunks to minimize latency
const APLAY_BUFFER_TIME_US = 100_000; // 100ms buffer
const APLAY_PERIOD_TIME_US = 20_000; // 20ms period

// Generate a buffer of silence of a given duration in milliseconds
function generateSilence(durationMs: number): Buffer {
  const totalSamples = Math.floor((SAMPLE_RATE * durationMs) / 1000);
  const buffer = Buffer.alloc(totalSamples * BYTES_PER_SAMPLE * CHANNELS);
  return buffer;
}

// Generate a sine wave "ping" tone
function generatePingBuffer(options: {
  frequencyHz: number;
  durationMs: number;
  volume: number;
}): Buffer {
  const { frequencyHz, durationMs, volume } = options;
  const totalSamples = Math.floor((SAMPLE_RATE * durationMs) / 1000);
  const amplitude = Math.max(0, Math.min(1, volume)) * 0.9; // clamp and leave headroom

  const data = Buffer.alloc(totalSamples * BYTES_PER_SAMPLE * CHANNELS);
  for (let i = 0; i < totalSamples; i++) {
    const t = i / SAMPLE_RATE;
    const sample = Math.sin(2 * Math.PI * frequencyHz * t);
    const value = Math.floor(sample * amplitude * 32767);
    data.writeInt16LE(value, i * BYTES_PER_SAMPLE);
  }
  return data;
}

// Start an aplay process configured for PCM 16-bit little endian mono
function startAplay(): ChildProcess {
  const args = [
    "-f",
    "S16_LE",
    "-c",
    String(CHANNELS),
    "-r",
    String(SAMPLE_RATE),
    "-B",
    String(APLAY_BUFFER_TIME_US),
    "-F",
    String(APLAY_PERIOD_TIME_US),
    "-", // read from stdin
  ];

  const child = spawn("aplay", args, { stdio: ["pipe", "ignore", "ignore"] });
  child.on("error", (err) => {
    console.error(
      "Failed to start aplay. Is ALSA installed and aplay available?",
      err
    );
    process.exit(1);
  });
  return child;
}

// Keep the audio device alive by continuously writing small chunks of silence.
class SilenceStreamer {
  private process: ChildProcess;
  private intervalId: NodeJS.Timeout | null = null;
  private chunk: Buffer;
  private waitingForDrain: boolean = false;
  private suppress: boolean = false;
  private suppressTimer: NodeJS.Timeout | null = null;
  private isPlayingStream: boolean = false;

  constructor(process: ChildProcess) {
    this.process = process;
    // 10ms of silence chunk for low latency
    this.chunk = generateSilence(SILENCE_CHUNK_MS);
  }

  start() {
    if (this.intervalId) return;
    this.intervalId = setInterval(() => {
      const stdin = this.process.stdin;
      if (!stdin) return;
      if (this.waitingForDrain || this.suppress) return;
      const ok = stdin.write(this.chunk);
      if (!ok) {
        // backpressure: pause until 'drain'
        this.waitingForDrain = true;
        stdin.once("drain", () => {
          this.waitingForDrain = false;
        });
      }
    }, SILENCE_CHUNK_MS); // write at real-time pacing
  }

  stop() {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  write(buffer: Buffer) {
    // Interleave ping with ongoing silence
    const stdin = this.process.stdin;
    if (!stdin) return;
    if (this.waitingForDrain) {
      stdin.once("drain", () => {
        this.write(buffer);
      });
      return;
    }
    const ok = stdin.write(buffer);
    if (!ok) {
      this.waitingForDrain = true;
      stdin.once("drain", () => {
        this.waitingForDrain = false;
      });
    }
  }

  suppressFor(durationMs: number) {
    this.suppress = true;
    if (this.suppressTimer) clearTimeout(this.suppressTimer);
    this.suppressTimer = setTimeout(() => {
      this.suppress = false;
      this.suppressTimer = null;
    }, durationMs);
  }

  async playPcmReadableStream(readable: Readable): Promise<void> {
    const stdin = this.process.stdin;
    if (!stdin) return;
    // Prevent silence writes during playback
    this.suppress = true;
    this.isPlayingStream = true;

    try {
      for await (const chunk of readable) {
        const buf: Buffer = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk as any);
        if (!stdin.write(buf)) {
          await once(stdin, "drain");
        }
      }
    } finally {
      this.isPlayingStream = false;
      this.suppress = false;
    }
  }

  async playMp3Stream(mp3Stream: Readable): Promise<void> {
    // Prevent silence writes during playback
    this.suppress = true;
    this.isPlayingStream = true;

    try {
      // Use ffmpeg to decode MP3 to raw PCM and pipe directly to our existing aplay process
      const ffmpeg = spawn(
        "ffmpeg",
        [
          "-i",
          "pipe:0",
          "-f",
          "s16le",
          "-ar",
          String(SAMPLE_RATE),
          "-ac",
          String(CHANNELS),
          "-loglevel",
          "error",
          "pipe:1",
        ],
        {
          stdio: ["pipe", "pipe", "ignore"],
        }
      );

      // Handle ffmpeg errors
      ffmpeg.on("error", (err) => {
        console.error("ffmpeg error:", err);
      });

      // Pipe MP3 data into ffmpeg
      mp3Stream.pipe(ffmpeg.stdin);

      // Pipe decoded PCM directly into our existing aplay stdin
      if (this.process.stdin) {
        ffmpeg.stdout.pipe(this.process.stdin, { end: false });
      }

      // Wait for ffmpeg to finish
      await once(ffmpeg, "close");
    } finally {
      this.isPlayingStream = false;
      this.suppress = false;
    }
  }
}

function setupCli(onLine: (text: string) => void) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });

  console.log(
    "Paste text and press Enter to speak via ElevenLabs. Ctrl+C to exit."
  );

  const ask = () =>
    rl.question("> ", (answer) => {
      onLine(answer);
      ask();
    });

  ask();

  const cleanup = () => {
    rl.close();
  };

  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
}

async function main() {
  const aplay = startAplay();
  const streamer = new SilenceStreamer(aplay);
  streamer.start();

  // TTS config via env vars
  const ELEVEN_API_KEY = process.env.ELEVENLABS_API_KEY;
  const ELEVEN_VOICE_ID = process.env.ELEVENLABS_VOICE_ID;
  const ELEVEN_MODEL_ID = process.env.ELEVENLABS_MODEL_ID || "eleven_v3";
  //   const ELEVEN_OUTPUT_FORMAT =
  //     process.env.ELEVENLABS_OUTPUT_FORMAT || "pcm_48000"; // matches our aplay config

  async function fetchElevenLabsMp3(text: string): Promise<Readable> {
    if (!ELEVEN_API_KEY || !ELEVEN_VOICE_ID) {
      throw new Error(
        "Missing ELEVENLABS_API_KEY or ELEVENLABS_VOICE_ID env vars."
      );
    }

    const url = `https://api.elevenlabs.io/v1/text-to-speech/${ELEVEN_VOICE_ID}?output_format=mp3_44100_128`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "xi-api-key": ELEVEN_API_KEY,
        "Content-Type": "application/json",
        Accept: "application/octet-stream",
      } as any,
      body: JSON.stringify({
        text,
        model_id: ELEVEN_MODEL_ID,
        // output_format: ELEVEN_OUTPUT_FORMAT,
      }),
    } as any);

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => "<no body>");
      throw new Error(`ElevenLabs error ${res.status}: ${errText}`);
    }

    // Convert web ReadableStream to Node stream
    const nodeStream = Readable.fromWeb(res.body as any);
    return nodeStream as unknown as Readable;
  }

  let busy = false;
  setupCli(async (text: string) => {
    if (busy) {
      console.log("Still playing previous audio. Please wait...");
      return;
    }
    if (!text || !text.trim()) return;

    try {
      busy = true;
      const stream = await fetchElevenLabsMp3(text.trim());
      await streamer.playMp3Stream(stream);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("TTS failed:", message);
    } finally {
      busy = false;
    }
  });

  // Also handle child exit
  aplay.on("close", (code, signal) => {
    console.error(`aplay exited (code=${code}, signal=${signal}). Exiting.`);
    process.exit(1);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

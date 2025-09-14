import { spawn, ChildProcess } from "child_process";
import readline from "readline";

// Audio configuration
const SAMPLE_RATE = 48000; // 48kHz
const CHANNELS = 1; // mono
const BYTES_PER_SAMPLE = 2; // 16-bit signed little-endian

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
    "-", // read from stdin
  ];

  const child = spawn("aplay", args, { stdio: ["pipe", "inherit", "inherit"] });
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

  constructor(process: ChildProcess) {
    this.process = process;
    // 50ms of silence chunk
    this.chunk = generateSilence(50);
  }

  start() {
    if (this.intervalId) return;
    this.intervalId = setInterval(() => {
      const stdin = this.process.stdin;
      if (!stdin) return;
      if (this.waitingForDrain) return;
      const ok = stdin.write(this.chunk);
      if (!ok) {
        // backpressure: pause until 'drain'
        this.waitingForDrain = true;
        stdin.once("drain", () => {
          this.waitingForDrain = false;
        });
      }
    }, 40); // write slightly faster than real-time to avoid underruns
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
}

function setupCli(onLine: (text: string) => void) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });

  console.log("Paste text and press Enter to play ping. Ctrl+C to exit.");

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

  setupCli((_text: string) => {
    // Play a short ping on each input
    const ping = generatePingBuffer({
      frequencyHz: 880,
      durationMs: 180,
      volume: 0.6,
    });
    streamer.write(ping);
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

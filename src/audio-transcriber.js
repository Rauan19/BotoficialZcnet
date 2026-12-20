import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 120_000;

const extensionsByMimeType = {
  'audio/aac': '.aac',
  'audio/mp4': '.m4a',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/wav': '.wav',
  'audio/webm': '.webm',
  'audio/x-wav': '.wav',
};

export class WhisperCppTranscriber {
  constructor({
    whisperPath = process.env.WHISPER_CPP_BIN,
    modelPath = process.env.WHISPER_MODEL_PATH,
    ffmpegPath = process.env.FFMPEG_BIN || 'ffmpeg',
    runCommand = execFileAsync,
  } = {}) {
    this.whisperPath = whisperPath;
    this.modelPath = modelPath;
    this.ffmpegPath = ffmpegPath;
    this.runCommand = runCommand;
  }

  async transcribe(audio, mimeType = 'audio/ogg') {
    if (!this.whisperPath || !this.modelPath) {
      throw new Error('Configure WHISPER_CPP_BIN e WHISPER_MODEL_PATH para transcrever áudios.');
    }
    if (!Buffer.isBuffer(audio) || audio.length === 0) {
      throw new Error('O áudio recebido está vazio ou inválido.');
    }
    if (audio.length > MAX_AUDIO_BYTES) {
      throw new Error('O áudio recebido excede o limite de 20 MB.');
    }

    const extension = extensionsByMimeType[mimeType.split(';')[0].trim().toLowerCase()] || '.audio';
    const directory = await mkdtemp(path.join(tmpdir(), 'zcnet-audio-'));
    const inputPath = path.join(directory, `input${extension}`);
    const wavPath = path.join(directory, 'audio.wav');

    try {
      await writeFile(inputPath, audio, { mode: 0o600 });
      await this.runCommand(
        this.ffmpegPath,
        ['-nostdin', '-v', 'error', '-y', '-i', inputPath, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath],
        { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      );
      const { stdout } = await this.runCommand(
        this.whisperPath,
        ['-m', this.modelPath, '-f', wavPath, '-l', 'pt', '-nt', '-np'],
        { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      );
      return String(stdout ?? '').trim();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

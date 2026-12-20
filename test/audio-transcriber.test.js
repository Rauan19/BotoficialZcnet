import assert from 'node:assert/strict';
import test from 'node:test';
import { WhisperCppTranscriber } from '../src/audio-transcriber.js';

test('converts an audio buffer and transcribes Portuguese locally', async () => {
  const commands = [];
  const transcriber = new WhisperCppTranscriber({
    whisperPath: 'C:\\whisper\\whisper-cli.exe',
    modelPath: 'C:\\whisper\\ggml-base.bin',
    ffmpegPath: 'C:\\ffmpeg\\ffmpeg.exe',
    runCommand: async (command, args) => {
      commands.push({ command, args });
      return { stdout: commands.length === 2 ? '  Estou sem internet.  ' : '' };
    },
  });

  const transcript = await transcriber.transcribe(Buffer.from('audio bytes'), 'audio/ogg');

  assert.equal(transcript, 'Estou sem internet.');
  assert.equal(commands[0].command, 'C:\\ffmpeg\\ffmpeg.exe');
  assert.equal(commands[0].args[commands[0].args.indexOf('-i') + 1].endsWith('.ogg'), true);
  assert.equal(commands[1].command, 'C:\\whisper\\whisper-cli.exe');
  assert.deepEqual(commands[1].args.slice(-4), ['-l', 'pt', '-nt', '-np']);
});

test('requires a local whisper executable and model before transcribing', async () => {
  const transcriber = new WhisperCppTranscriber({
    whisperPath: '',
    modelPath: '',
  });

  await assert.rejects(
    transcriber.transcribe(Buffer.from('audio bytes')),
    /Configure WHISPER_CPP_BIN e WHISPER_MODEL_PATH/,
  );
});

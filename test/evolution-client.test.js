import assert from 'node:assert/strict';
import test from 'node:test';
import { EvolutionClient, parseWebhook } from '../src/evolution.js';

test('sendTextTo targets the sales recipient instead of the webhook customer', async () => {
  const client = new EvolutionClient('http://evolution.local', 'test-key');
  const requests = [];
  client.http.post = async (path, body) => {
    requests.push({ path, body });
    return { data: { success: true } };
  };

  await client.runWithContext(
    { instance: 'zc_teste_local', replyTo: '5575999887766' },
    () => client.sendTextTo('5511999999999', 'Novo pedido comercial'),
  );

  assert.deepEqual(requests, [{
    path: '/message/sendText/zc_teste_local',
    body: { number: '5511999999999', text: 'Novo pedido comercial' },
  }]);
});

test('downloads an incoming audio message through the Evolution media endpoint', async () => {
  const client = new EvolutionClient('http://evolution.local', 'test-key');
  const requests = [];
  client.http.post = async (path, body) => {
    requests.push({ path, body });
    return { data: { base64: 'YXVkaW8=', mimetype: 'audio/ogg' } };
  };
  const message = {
    key: { id: 'audio-1' },
    message: { audioMessage: { mimetype: 'audio/ogg' } },
  };

  const result = await client.runWithContext(
    { instance: 'zc_teste_local' },
    () => client.getBase64FromMediaMessage(message),
  );

  assert.deepEqual(result, { base64: 'YXVkaW8=', mimetype: 'audio/ogg' });
  assert.deepEqual(requests, [{
    path: '/chat/getBase64FromMediaMessage/zc_teste_local',
    body: { message, convertToMp4: false },
  }]);
});

test('parses incoming audio messages even when they have no text body', () => {
  const message = {
    key: {
      id: 'audio-1',
      remoteJid: '5575999887766@s.whatsapp.net',
      fromMe: false,
    },
    message: { audioMessage: { mimetype: 'audio/ogg', ptt: true } },
  };

  const parsed = parseWebhook({
    event: 'messages.upsert',
    instance: 'zc_teste_local',
    data: message,
  });

  assert.equal(parsed.messageId, 'audio-1');
  assert.equal(parsed.text, '');
  assert.equal(parsed.audioMessage.mimeType, 'audio/ogg');
  assert.equal(parsed.audioMessage.message, message);
});

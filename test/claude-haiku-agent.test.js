import assert from 'node:assert/strict';
import test from 'node:test';
import { ClaudeHaikuAgent } from '../src/claude-haiku-agent.js';

test('sends redacted message to Anthropic and parses the routing tool', async () => {
  let request;
  const agent = new ClaudeHaikuAgent('test-key', {
    fetchImpl: async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return {
        ok: true,
        json: async () => ({
          content: [{
            type: 'tool_use',
            name: 'route_customer_message',
            input: { intent: 'support', reply: 'Vamos verificar sua conexão.' },
          }],
        }),
      };
    },
  });

  const result = await agent.routeMessage('5575999887766', 'Meu CPF é 123.456.789-01 e a internet caiu');

  assert.equal(request.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(request.options.headers['x-api-key'], 'test-key');
  assert.equal(request.body.model, 'claude-haiku-5-5');
  assert.match(request.body.system, /faça uma pergunta objetiva por vez/i);
  assert.match(request.body.system, /desconectar o cabo de fibra óptica/i);
  assert.match(request.body.messages.at(-1).content, /\[dado numérico removido\]/);
  assert.doesNotMatch(request.body.messages.at(-1).content, /123\.456\.789-01/);
  assert.equal(result.intent, 'support');
  assert.equal(result.reply, 'Vamos verificar sua conexão.');
});

test('preserves short support context for the next troubleshooting turn', async () => {
  const requests = [];
  const agent = new ClaudeHaikuAgent('test-key', {
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      const reply = requests.length === 1
        ? 'O modem e o roteador estão ligados? Há luz vermelha?'
        : 'Obrigado. Não mexa no cabo de fibra; a equipe pode verificar o sinal.';
      return {
        ok: true,
        json: async () => ({
          content: [{
            type: 'tool_use',
            name: 'route_customer_message',
            input: { intent: 'support', reply },
          }],
        }),
      };
    },
  });

  await agent.routeMessage('5575999887766', 'Estou sem internet');
  await agent.routeMessage('5575999887766', 'O LOS ficou vermelho');

  assert.deepEqual(
    requests[1].messages.map(({ role }) => role),
    ['user', 'assistant', 'user'],
  );
  assert.equal(requests[1].messages[0].content, 'Estou sem internet');
  assert.equal(requests[1].messages[1].content, 'O modem e o roteador estão ligados? Há luz vermelha?');
  assert.equal(requests[1].messages[2].content, 'O LOS ficou vermelho');
});

test('gives Haiku the current Brazil day so weekend availability is accurate', () => {
  const saturday = new ClaudeHaikuAgent('test-key', {
    now: () => new Date('2026-12-19T12:00:00-03:00'),
  });
  const monday = new ClaudeHaikuAgent('test-key', {
    now: () => new Date('2026-12-21T12:00:00-03:00'),
  });

  assert.match(saturday.buildSystemPrompt(), /Hoje é sábado.*retorna na segunda-feira/s);
  assert.match(monday.buildSystemPrompt(), /segunda a sexta-feira, em horário comercial/);
});

test('surfaces Anthropic HTTP errors instead of returning a success-shaped response', async () => {
  const agent = new ClaudeHaikuAgent('test-key', {
    fetchImpl: async () => ({ ok: false, status: 429 }),
  });

  await assert.rejects(agent.routeMessage('5575999887766', 'oi'), /HTTP 429/);
});

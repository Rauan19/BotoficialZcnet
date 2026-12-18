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
  assert.match(request.body.messages.at(-1).content, /\[dado numérico removido\]/);
  assert.doesNotMatch(request.body.messages.at(-1).content, /123\.456\.789-01/);
  assert.equal(result.intent, 'support');
  assert.equal(result.reply, 'Vamos verificar sua conexão.');
});

test('surfaces Anthropic HTTP errors instead of returning a success-shaped response', async () => {
  const agent = new ClaudeHaikuAgent('test-key', {
    fetchImpl: async () => ({ ok: false, status: 429 }),
  });

  await assert.rejects(agent.routeMessage('5575999887766', 'oi'), /HTTP 429/);
});

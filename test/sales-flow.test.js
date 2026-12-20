import assert from 'node:assert/strict';
import test from 'node:test';
import { BotHandlers } from '../src/handlers.js';

function createWa() {
  const messages = [];
  const menus = [];
  const teamMessages = [];
  return {
    messages,
    menus,
    teamMessages,
    sendText: async (_number, text) => messages.push(text),
    sendTextTo: async (number, text) => teamMessages.push({ number, text }),
    sendMenu: async (_number, menu) => menus.push(menu),
    setChatRead: async () => {},
  };
}

test('shows plan prices for natural-language requests to contract', async () => {
  const wa = createWa();
  let agentCalls = 0;
  const handlers = new BotHandlers(wa, {}, {
    routeMessage: async () => {
      agentCalls += 1;
      return { intent: 'general', reply: 'resposta do modelo' };
    },
  });

  await handlers.handleMessage({
    from: '5575999887766',
    body: 'Quero contratar internet',
  });

  assert.match(wa.menus[0].text, /PLANO 200 MEGAS[\s\S]*R\$ 69,99\/mês/);
  assert.match(wa.menus[0].text, /PLANO 300 MEGAS[\s\S]*R\$ 84,99\/mês/);
  assert.match(wa.menus[0].text, /PLANO 500 MEGAS[\s\S]*R\$ 110,00\/mês/);
  assert.equal(agentCalls, 0);
});

test('a price question shows the plans without starting a contract request', async () => {
  const wa = createWa();
  const handlers = new BotHandlers(wa, {}, null, () => new Date(), '5511999999999');

  await handlers.handleMessage({
    from: '5575999887766',
    body: 'Quanto custa o plano de 300 megas?',
  });

  assert.match(wa.menus[0].text, /PLANO 300 MEGAS[\s\S]*R\$ 84,99\/mês/);
  assert.equal(handlers.contratacaoState.size, 0);
  assert.equal(wa.messages.length, 0);
});

test('collects name and installation address, then sends a sales handoff', async () => {
  const wa = createWa();
  const handlers = new BotHandlers(
    wa,
    {},
    null,
    () => new Date('2026-12-18T12:00:00-03:00'),
    '5511999999999',
  );
  const customer = '5575999887766';

  await handlers.handleMessage({ from: customer, body: 'Quero contratar internet' });
  await handlers.handleMessage({
    from: customer,
    body: 'assinar_300',
    buttonOrListid: 'assinar_300',
  });
  assert.match(wa.messages.at(-1), /300 megas.*R\$ 84,99\/mês/i);
  assert.match(wa.messages.at(-1), /nome completo/i);

  await handlers.handleMessage({ from: customer, body: 'Maria Silva' });
  assert.match(wa.messages.at(-1), /cidade, bairro, rua e número/i);

  await handlers.handleMessage({
    from: customer,
    body: 'Jequié, Centro, Rua das Flores, 123',
  });

  assert.equal(wa.teamMessages.length, 1);
  assert.equal(wa.teamMessages[0].number, '5511999999999');
  assert.match(wa.teamMessages[0].text, /Cliente: Maria Silva/);
  assert.match(wa.teamMessages[0].text, /Plano: 300 megas \(R\$ 84,99\/mês\)/);
  assert.match(wa.teamMessages[0].text, /Jequié, Centro, Rua das Flores, 123/);
  assert.match(wa.messages.at(-1), /encaminhei seu interesse.*comercial/i);
  assert.match(wa.messages.at(-1), /segunda a sexta-feira, em horário comercial/i);
  assert.match(wa.messages.at(-1), /não confirma cobertura nem contratação/i);
  assert.equal(handlers.contratacaoState.has(customer), false);
});

test('tells weekend signups the sales team returns Monday during business hours', async () => {
  const wa = createWa();
  const handlers = new BotHandlers(
    wa,
    {},
    null,
    () => new Date('2026-12-20T12:00:00-03:00'),
    '5511999999999',
  );
  const customer = '5575999887766';

  await handlers.handleMessage({ from: customer, body: 'Quero contratar o plano 200' });
  assert.match(wa.messages.at(-1), /hoje é domingo.*segunda-feira, em horário comercial/i);
  await handlers.handleMessage({ from: customer, body: 'Maria Silva' });
  await handlers.handleMessage({
    from: customer,
    body: 'Jequié, Centro, Rua das Flores, 123',
  });

  assert.equal(wa.teamMessages.length, 1);
  assert.match(wa.messages.at(-1), /Hoje é domingo/);
  assert.match(wa.messages.at(-1), /não atende aos sábados e domingos/);
  assert.match(wa.messages.at(-1), /retorna na segunda-feira, em horário comercial/);
});

test('does not collect personal details or promise handoff without a configured sales number', async () => {
  const wa = createWa();
  const handlers = new BotHandlers(wa);

  await handlers.handleMessage({
    from: '5575999887766',
    body: 'Quero contratar o plano 200',
  });

  assert.match(wa.messages.at(-1), /200 megas.*R\$ 69,99\/mês/i);
  assert.match(wa.messages.at(-1), /WhatsApp da equipe comercial não está configurado/i);
  assert.match(wa.messages.at(-1), /nenhum dado foi enviado/i);
  assert.equal(handlers.contratacaoState.size, 0);
});

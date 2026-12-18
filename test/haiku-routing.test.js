import assert from 'node:assert/strict';
import test from 'node:test';
import { BotHandlers } from '../src/handlers.js';

function createWa() {
  const messages = [];
  return {
    messages,
    sendText: async (_number, text) => messages.push(text),
    setChatRead: async () => {},
    sendMenu: async () => {},
  };
}

test('routes payment, payment status, and support without sending CPF to Haiku', async () => {
  const wa = createWa();
  const agentInputs = [];
  const agent = {
    routeMessage: async (_number, text) => {
      agentInputs.push(text);
      if (text.includes('paguei')) return { intent: 'payment_status', reply: '' };
      if (text.includes('pagar')) return { intent: 'payment', reply: '' };
      return { intent: 'support', reply: 'Confira se o modem está ligado.' };
    },
  };
  const handlers = new BotHandlers(wa, {}, agent);
  const number = '5575999887766';

  await handlers.handleMessage({ from: number, body: 'Quero pagar a internet' });
  assert.equal(handlers.pagamentoState.get(number).etapa, 'cpf');
  assert.match(wa.messages.at(-1), /CPF do titular/);

  await handlers.handleMessage({ from: number, body: 'menu' });
  await handlers.handleMessage({ from: number, body: 'Já paguei no PIX' });
  assert.equal(handlers.pagamentoState.get(number).intencao, 'verificar_pagamento');

  await handlers.handleMessage({ from: number, body: 'menu' });
  await handlers.handleMessage({ from: number, body: 'Minha internet caiu' });
  assert.equal(wa.messages.at(-1), 'Confira se o modem está ligado.');
  assert.deepEqual(agentInputs, [
    'Quero pagar a internet',
    'Já paguei no PIX',
    'Minha internet caiu',
  ]);
});

test('checks payment status through the ZCNET API and treats unpaid status as unconfirmed', async () => {
  const wa = createWa();
  const calls = [];
  let agentCalls = 0;
  const paymentsApi = {
    buscarClientePorCpf: async (cpf) => {
      calls.push(['buscarClientePorCpf', cpf]);
      return { id: 'cliente-1' };
    },
    listarServicos: async (clienteId) => {
      calls.push(['listarServicos', clienteId]);
      return [{ id: 'servico-1' }];
    },
    listarCobrancas: async (clienteId, servicoId) => {
      calls.push(['listarCobrancas', clienteId, servicoId]);
      return [{ id: 'cobranca-1', dataPagamento: null, statusDescricao: 'Não foi pago' }];
    },
  };
  const handlers = new BotHandlers(wa, paymentsApi, {
    routeMessage: async () => {
      agentCalls += 1;
      return { intent: 'payment_status', reply: '' };
    },
  });
  const number = '5575999887766';

  await handlers.handleMessage({ from: number, body: 'Fiz o pagamento ontem' });
  await handlers.handleMessage({ from: number, body: '123.456.789-01' });

  assert.deepEqual(calls, [
    ['buscarClientePorCpf', '12345678901'],
    ['listarServicos', 'cliente-1'],
    ['listarCobrancas', 'cliente-1', 'servico-1'],
  ]);
  assert.equal(agentCalls, 1);
  assert.match(wa.messages.at(-1), /não encontrei uma baixa confirmada/i);
  assert.match(wa.messages.at(-1), /não faça outro pagamento/i);
  assert.equal(handlers.pagamentoState.has(number), false);
});

test('reports a payment only when the ZCNET API marks a charge as paid', async () => {
  const wa = createWa();
  const handlers = new BotHandlers(wa, {
    buscarClientePorCpf: async () => ({ id: 'cliente-1' }),
    listarServicos: async () => [{ id: 'servico-1' }],
    listarCobrancas: async () => [{ id: 'cobranca-1', dataPagamento: null, statusDescricao: 'Pago' }],
  });
  const number = '5575999887766';

  await handlers.handleJaPaguei(number);
  await handlers.handleMessage({ from: number, body: '12345678901' });

  assert.match(wa.messages.at(-1), /marcada como paga no seu cadastro/i);
});

test('intercepts cancellation requests before Haiku and does not promise a ticket or handoff', async () => {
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
    body: 'Quero cancelar porque a internet está ruim',
  });

  assert.equal(agentCalls, 0);
  assert.match(wa.messages[0], /não atende aos fins de semana/i);
  assert.doesNotMatch(wa.messages[0], /protocolo|solicitação registrada|já encaminhei/i);
});

test('routes indirect cancellation intent from Haiku to the safe response', async () => {
  const wa = createWa();
  const handlers = new BotHandlers(wa, {}, {
    routeMessage: async () => ({ intent: 'cancel_request', reply: '' }),
  });

  await handlers.handleMessage({
    from: '5575999887766',
    body: 'Se continuar assim, cancelo',
  });

  assert.match(wa.messages[0], /não consigo concluir ou encaminhar cancelamentos/i);
  assert.doesNotMatch(wa.messages[0], /protocolo|solicitação registrada|já encaminhei/i);
});

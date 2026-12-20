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

test('routes payment intents directly and uses Haiku only for the support message', async () => {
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
  assert.deepEqual(agentInputs, ['Minha internet caiu']);
});

test('answers simple greetings with a short menu without swallowing greeting plus a request', async () => {
  const wa = createWa();
  const menus = [];
  wa.sendMenu = async (_number, menu) => menus.push(menu);
  const agentInputs = [];
  const handlers = new BotHandlers(wa, {}, {
    routeMessage: async (_number, text) => {
      agentInputs.push(text);
      return { intent: 'support', reply: 'Vamos verificar sua conexão.' };
    },
  });
  const number = '5575999887766';

  await handlers.handleMessage({ from: number, body: 'Oi, tudo bem?' });
  assert.match(menus[0].text, /^Oi! Estou por aqui\. Como posso ajudar\?/);
  assert.equal(agentInputs.length, 0);

  await handlers.handleMessage({ from: number, body: 'Oi, minha internet caiu' });
  assert.equal(wa.messages.at(-1), 'Vamos verificar sua conexão.');
  assert.deepEqual(agentInputs, ['Oi, minha internet caiu']);
});

test('transcribes an incoming audio message and routes the transcript through normal handling', async () => {
  const wa = createWa();
  const downloadedMessages = [];
  wa.getBase64FromMediaMessage = async (message) => {
    downloadedMessages.push(message);
    return { base64: Buffer.from('audio bytes').toString('base64'), mimetype: 'audio/ogg' };
  };
  const routedMessages = [];
  const handlers = new BotHandlers(
    wa,
    {},
    {
      routeMessage: async (_number, text) => {
        routedMessages.push(text);
        return { intent: 'support', reply: 'Vamos verificar sua conexão.' };
      },
    },
    undefined,
    null,
    {
      transcribe: async (audio, mimeType) => {
        assert.equal(audio.toString(), 'audio bytes');
        assert.equal(mimeType, 'audio/ogg');
        return 'Minha internet caiu';
      },
    },
  );
  const audioMessage = {
    message: { key: { id: 'audio-1' } },
    mimeType: 'audio/ogg',
  };

  await handlers.handleMessage({
    from: '5575999887766',
    audioMessage,
  });

  assert.deepEqual(downloadedMessages, [audioMessage.message]);
  assert.deepEqual(routedMessages, ['Minha internet caiu']);
  assert.equal(wa.messages.at(-1), 'Vamos verificar sua conexão.');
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
  assert.equal(agentCalls, 0);
  assert.match(wa.messages.at(-1), /não encontrei uma baixa confirmada/i);
  assert.match(wa.messages.at(-1), /não faça outro pagamento/i);
  assert.equal(handlers.pagamentoState.has(number), false);
});

test('understands natural payment-method replies without calling Haiku', async () => {
  const wa = createWa();
  const handlers = new BotHandlers(wa, {
    listarFormasPagamento: async () => ['PIX', 'BOLETO'],
  }, {
    routeMessage: async () => {
      assert.fail('known payment replies should not call Haiku');
    },
  });
  const number = '5575999887766';
  let selectedMethod = null;
  handlers.pagamentoState.set(number, {
    etapa: 'cobranca',
    clienteId: 'cliente-1',
    servicosId: 'servico-1',
    cobrancas: [{ id: 'cobranca-1', valor: 59.9, dataVencimento: '2026-12-20' }],
  });
  handlers.processarPagamentoPix = async () => { selectedMethod = 'pix'; };
  handlers.processarBoleto = async () => { selectedMethod = 'boleto'; };

  await handlers.handleMessage({ from: number, body: 'a primeira cobrança' });
  assert.equal(handlers.pagamentoState.get(number).etapa, 'pagamento');
  assert.match(wa.messages.at(-1), /PIX.*boleto/i);

  await handlers.handleMessage({ from: number, body: 'quero pagar por pix' });
  assert.equal(selectedMethod, 'pix');

  await handlers.handleMessage({ from: number, body: 'prefiro linha digitável' });
  assert.equal(selectedMethod, 'boleto');
});

test('lets the customer change topic during payment and routes plan questions to the plan menu', async () => {
  const wa = createWa();
  const routedMessages = [];
  const menus = [];
  wa.sendMenu = async (_number, menu) => menus.push(menu);
  const handlers = new BotHandlers(wa, {}, {
    routeMessage: async (_number, text) => {
      routedMessages.push(text);
      return { intent: 'support', reply: 'Vamos verificar sua conexão.' };
    },
  });
  const number = '5575999887766';

  handlers.pagamentoState.set(number, { etapa: 'cpf' });
  await handlers.handleMessage({ from: number, body: 'Minha internet caiu' });
  assert.equal(handlers.pagamentoState.has(number), false);
  assert.equal(wa.messages.at(-1), 'Vamos verificar sua conexão.');

  handlers.pagamentoState.set(number, {
    etapa: 'cobranca',
    clienteId: 'cliente-1',
    servicosId: 'servico-1',
    cobrancas: [{ id: 'cobranca-1' }],
  });
  await handlers.handleMessage({ from: number, body: 'Quero saber dos planos' });
  assert.equal(handlers.pagamentoState.has(number), false);
  assert.match(menus.at(-1).text, /PLANO 200 MEGAS[\s\S]*R\$ 69,99\/mês/);
  assert.deepEqual(routedMessages, ['Minha internet caiu']);
});

test('gives safe, useful internet troubleshooting guidance when Haiku is unavailable', async () => {
  const wa = createWa();
  let agentCalls = 0;
  const now = () => new Date('2026-12-20T12:00:00-03:00');
  const handlers = new BotHandlers(wa, {}, {
    routeMessage: async () => {
      agentCalls += 1;
      throw new Error('Anthropic unavailable');
    },
  }, now);

  await handlers.handleMessage({ from: '5575999887766', body: 'Estou sem internet' });
  assert.match(wa.messages.at(-1), /modem e o roteador estão ligados/i);
  assert.match(wa.messages.at(-1), /luz vermelha/i);

  await handlers.handleMessage({
    from: '5575999887766',
    body: 'A luz LOS está vermelha',
  });
  assert.match(wa.messages.at(-1), /não mexa nem desconecte o cabo de fibra/i);
  assert.match(wa.messages.at(-1), /hoje é domingo.*segunda-feira, em horário comercial/i);
  assert.match(wa.messages.at(-1), /não consegue abrir protocolo/i);
  assert.equal(agentCalls, 2);
});

test('adds the correct technical-team availability for weekend and weekday support replies', async () => {
  for (const [date, expected] of [
    ['2026-12-19T12:00:00-03:00', /hoje é sábado.*segunda-feira, em horário comercial/i],
    ['2026-12-21T12:00:00-03:00', /segunda a sexta-feira, em horário comercial/i],
  ]) {
    const wa = createWa();
    const handlers = new BotHandlers(wa, {}, {
      routeMessage: async () => ({
        intent: 'support',
        reply: 'Se continuar sem conexão, procure nossa equipe técnica.',
      }),
    }, () => new Date(date));

    await handlers.handleMessage({ from: '5575999887766', body: 'Minha internet continua sem conexão' });

    assert.match(wa.messages.at(-1), expected);
    assert.doesNotMatch(wa.messages.at(-1), /já encaminhei|protocolo aberto/i);
  }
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
  }, () => new Date('2026-12-20T12:00:00-03:00'));

  await handlers.handleMessage({
    from: '5575999887766',
    body: 'Quero cancelar porque a internet está ruim',
  });

  assert.equal(agentCalls, 0);
  assert.match(wa.messages[0], /não atende aos sábados e domingos.*segunda-feira, em horário comercial/i);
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

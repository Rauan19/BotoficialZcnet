import assert from 'node:assert/strict';
import test from 'node:test';
import { BotHandlers } from '../src/handlers.js';

test('payment menu asks for CPF and routes pending invoices through the API client', async () => {
  const sentMessages = [];
  const sentMenus = [];
  const apiCalls = [];
  const wa = {
    sendText: async (_number, text) => sentMessages.push(text),
    setChatRead: async () => {},
    sendMenu: async (_number, menu) => sentMenus.push(menu),
  };
  const paymentsApi = {
    buscarClientePorCpf: async (cpf) => {
      apiCalls.push(['buscarClientePorCpf', cpf]);
      return { id: 'cliente-1', nome: 'Cliente' };
    },
    listarServicos: async (clienteId) => {
      apiCalls.push(['listarServicos', clienteId]);
      return [{ id: 'servico-1', tipoServico: 'INTERNET' }];
    },
    listarCobrancas: async (clienteId, servicoId) => {
      apiCalls.push(['listarCobrancas', clienteId, servicoId]);
      return [{
        id: 'cobranca-1',
        descricao: 'Mensalidade',
        valor: 59.9,
        dataVencimento: '2026-12-20',
        dataPagamento: null,
        statusDescricao: 'Não pago',
      }];
    },
    listarFormasPagamento: async (clienteId, servicoId) => {
      apiCalls.push(['listarFormasPagamento', clienteId, servicoId]);
      return ['PIX', 'BOLETO'];
    },
  };
  const handlers = new BotHandlers(wa, paymentsApi);
  const number = '5575999887766';

  await handlers.handleMessage({ from: number, body: 'fatura' });
  assert.equal(handlers.pagamentoState.get(number).etapa, 'cpf');
  assert.match(sentMessages.at(-1), /CPF do titular/);

  await handlers.handleMessage({ from: number, body: '123' });
  assert.match(sentMessages.at(-1), /11 números/);
  assert.deepEqual(apiCalls, []);

  await handlers.handleMessage({ from: number, body: '123.456.789-01' });
  assert.equal(handlers.pagamentoState.get(number).etapa, 'cobranca');
  assert.deepEqual(apiCalls.slice(0, 3), [
    ['buscarClientePorCpf', '12345678901'],
    ['listarServicos', 'cliente-1'],
    ['listarCobrancas', 'cliente-1', 'servico-1'],
  ]);
  assert.equal(sentMenus.at(-1).choices[0].split('|')[1], 'cobranca_0');

  await handlers.handleMessage({ from: number, buttonOrListid: 'cobranca_0' });
  assert.equal(handlers.pagamentoState.get(number).etapa, 'pagamento');
  assert.deepEqual(apiCalls.at(-1), [
    'listarFormasPagamento',
    'cliente-1',
    'servico-1',
  ]);

  await handlers.handleMessage({ from: number, buttonOrListid: 'menu' });
  assert.equal(handlers.pagamentoState.has(number), false);
});

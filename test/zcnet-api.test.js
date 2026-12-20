import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { ZcnetApiClient } from '../src/zcnet-api.js';

test('generates PIX through the app QR endpoint with the customer JWT', async (t) => {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        body: Buffer.concat(chunks).toString(),
      });

      if (request.url === '/auth/login') {
        response.writeHead(200, {
          'Content-Type': 'application/json',
          Connection: 'close',
        });
        response.end(JSON.stringify({
          clienteId: 'customer-1',
          nome: 'Cliente',
          accessToken: 'customer-jwt',
        }));
        return;
      }
      if (request.url === '/cliente/cobrancas/charge-1/pagamento/qrcode?tipo=PIX') {
        response.writeHead(200, {
          'Content-Type': 'application/json',
          Connection: 'close',
        });
        response.end(JSON.stringify({ payload: 'pix-payload-for-testing' }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = new ZcnetApiClient(`http://127.0.0.1:${address.port}`, 'bot-jwt');

  const result = await api.gerarQrcodePix(
    'customer-1',
    'service-1',
    'charge-1',
    '123.456.789-01',
  );
  assert.deepEqual(result, {
    payload: 'pix-payload-for-testing',
    emv: 'pix-payload-for-testing',
  });

  assert.equal(requests.length, 2);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, '/auth/login');
  assert.deepEqual(JSON.parse(requests[0].body), { cpf: '12345678901' });
  assert.equal(requests[1].method, 'POST');
  assert.equal(
    requests[1].url,
    '/cliente/cobrancas/charge-1/pagamento/qrcode?tipo=PIX',
  );
  assert.equal(requests[1].authorization, 'Bearer customer-jwt');
});

import axios from 'axios';

const encode = (value) => encodeURIComponent(String(value));

export class ZcnetApiClient {
  constructor(baseUrl, token) {
    this.client = axios.create({
      baseURL: baseUrl.replace(/\/+$/, ''),
      timeout: 30000,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });
  }

  async buscarClientePorCpf(cpf) {
    const { data } = await this.client.post('/bot/pagamentos/clientes/buscar', { cpf });
    return data;
  }

  async listarServicos(clienteId) {
    const { data } = await this.client.get(
      `/bot/pagamentos/clientes/${encode(clienteId)}/servicos`,
    );
    return data;
  }

  async listarCobrancas(clienteId, servicoId) {
    const { data } = await this.client.get(
      `/bot/pagamentos/clientes/${encode(clienteId)}/servicos/${encode(servicoId)}/cobrancas`,
    );
    return data;
  }

  async listarFormasPagamento(clienteId, servicoId) {
    const { data } = await this.client.get(
      `/bot/pagamentos/clientes/${encode(clienteId)}/servicos/${encode(servicoId)}/formas-pagamento`,
    );
    return data;
  }

  async gerarQrcodePix(clienteId, _servicoId, cobrancaId, cpf) {
    const cpfLimpo = String(cpf ?? '').replace(/\D/g, '');
    if (cpfLimpo.length !== 11) {
      throw new Error('CPF do titular ausente para solicitar o QR Code PIX.');
    }

    const { data: sessao } = await this.client.post('/auth/login', {
      cpf: cpfLimpo,
    });
    if (
      !sessao ||
      typeof sessao.clienteId !== 'string' ||
      String(sessao.clienteId) !== String(clienteId) ||
      typeof sessao.accessToken !== 'string' ||
      !sessao.accessToken
    ) {
      throw new Error('A API do app não autenticou o titular desta cobrança.');
    }

    const { data } = await this.client.post(
      `/cliente/cobrancas/${encode(cobrancaId)}/pagamento/qrcode?tipo=PIX`,
      null,
      {
        headers: {
          Authorization: `Bearer ${sessao.accessToken}`,
        },
      },
    );
    const payload = this.extractPixPayload(data);
    if (!payload) {
      throw new Error('A API do ZCNET não retornou os dados do PIX.');
    }
    return { payload, emv: payload };
  }

  async gerarPdfBoleto(clienteId, servicoId, cobrancaId) {
    const { data } = await this.client.get(
      `/bot/pagamentos/clientes/${encode(clienteId)}/servicos/${encode(servicoId)}/cobrancas/${encode(cobrancaId)}/boleto`,
    );
    return data;
  }

  extractPixPayload(value, depth = 0) {
    if (!value || depth > 8) return null;
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = this.extractPixPayload(item, depth + 1);
        if (found) return found;
      }
      return null;
    }
    if (typeof value !== 'object') return null;

    const candidates = [
      'pixPayload',
      'payload',
      'emv',
      'qrcode',
      'qrCode',
      'qr_code',
      'codigo',
      'copyPaste',
      'copiaecola',
      'copiaECola',
    ];
    for (const key of candidates) {
      if (typeof value[key] === 'string' && value[key].length > 10) {
        return value[key];
      }
    }
    for (const child of Object.values(value)) {
      const found = this.extractPixPayload(child, depth + 1);
      if (found) return found;
    }
    return null;
  }
}

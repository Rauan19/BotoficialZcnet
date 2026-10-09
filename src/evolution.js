import axios from 'axios';
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Cliente da Evolution API.
 *
 * Mantém a mesma interface que o bot já usava (sendText, sendMenu, sendMedia...).
 * Para responder pela instância certa, o webhook roda cada mensagem dentro de
 * `runWithContext({ instance, replyTo }, fn)`. Tudo que o handler enviar dentro
 * dessa função sai pela instância (aparelho) que recebeu a mensagem, e para o JID
 * original do cliente (importante em contas @lid, que não têm número de telefone).
 */
export class EvolutionClient {
  constructor(server, apiKey, defaultInstance = null) {
    this.server = server.replace(/\/+$/, '');
    this.defaultInstance = defaultInstance;
    this.context = new AsyncLocalStorage();
    this.http = axios.create({
      baseURL: this.server,
      headers: { apikey: apiKey, 'Content-Type': 'application/json' },
      timeout: 20000
    });
  }

  runWithContext(ctx, fn) {
    return this.context.run(ctx, fn);
  }

  instanceName() {
    const instance = this.context.getStore()?.instance || this.defaultInstance;
    if (!instance) {
      throw new Error('Instância não definida (defina EVOLUTION_INSTANCE ou envie "instance" no webhook).');
    }
    return instance;
  }

  /** Destino do envio: JID/numero guardado no contexto da mensagem, senão o informado. */
  target(number) {
    return this.context.getStore()?.replyTo || String(number);
  }

  async post(path, body) {
    try {
      const { data } = await this.http.post(`${path}/${this.instanceName()}`, body);
      return data;
    } catch (error) {
      const detail = error.response?.data ? JSON.stringify(error.response.data) : error.message;
      throw new Error(`Evolution POST ${path} falhou: ${detail}`);
    }
  }

  /** Lista as instâncias e o estado de conexão de cada uma. */
  async getStatus() {
    const { data } = await this.http.get('/instance/fetchInstances');
    return (Array.isArray(data) ? data : []).map((raw) => {
      const i = raw.instance ?? raw;
      return {
        instance: i.name ?? i.instanceName,
        status: i.connectionStatus ?? i.status,
        number: i.number ?? (i.ownerJid ? String(i.ownerJid).split('@')[0] : null)
      };
    });
  }

  async sendText(number, text) {
    return this.post('/message/sendText', { number: this.target(number), text });
  }

  /**
   * Envia menu interativo. Aceita o formato antigo do bot:
   *   { text, footerText, choices: ['Rótulo|id', ...] }
   * Até 3 opções vira botões de resposta; 4 ou mais vira lista (limite do WhatsApp).
   */
  async sendMenu(number, menuData) {
    const choices = (menuData.choices || []).map((choice) => {
      const cut = String(choice).lastIndexOf('|');
      return cut === -1
        ? { label: String(choice).trim(), id: String(choice).trim() }
        : { label: choice.slice(0, cut).trim(), id: choice.slice(cut + 1).trim() };
    });

    // Primeira linha vira título; o resto, descrição (a Evolution exige os dois).
    const lines = String(menuData.text || '').split('\n');
    const title = (lines.shift() || 'Menu').trim() || 'Menu';
    const description = lines.join('\n').trim() || ' ';
    const footer = menuData.footerText || undefined;

    if (choices.length === 0) {
      return this.sendText(number, menuData.text || '');
    }

    if (choices.length <= 3) {
      return this.post('/message/sendButtons', {
        number: this.target(number),
        title,
        description,
        footer,
        buttons: choices.map((c) => ({
          type: 'reply',
          displayText: c.label.slice(0, 20),
          id: c.id
        }))
      });
    }

    return this.post('/message/sendList', {
      number: this.target(number),
      title,
      description,
      buttonText: 'Ver opções',
      footerText: footer,
      sections: [
        {
          title: 'Opções',
          rows: choices.map((c) => ({ title: c.label.slice(0, 24), rowId: c.id }))
        }
      ]
    });
  }

  /**
   * Envia imagem ou documento.
   * @param {string} file URL, base64 puro ou data URI (data:image/png;base64,...)
   */
  async sendMedia(number, type, file, text = '', options = {}) {
    let media = String(file);
    let mimetype = options.mimetype;
    const dataUri = media.match(/^data:([^;]+);base64,(.*)$/s);
    if (dataUri) {
      mimetype = mimetype || dataUri[1];
      media = dataUri[2];
    }

    const mediatype = type === 'document' ? 'document' : type === 'video' ? 'video' : type === 'audio' ? 'audio' : 'image';
    const ext = (mimetype || '').split('/')[1] || (mediatype === 'image' ? 'png' : 'bin');

    return this.post('/message/sendMedia', {
      number: this.target(number),
      mediatype,
      mimetype: mimetype || (mediatype === 'image' ? 'image/png' : 'application/octet-stream'),
      media,
      caption: text,
      fileName: options.docName || `arquivo.${ext}`
    });
  }

  async sendDocument(number, file, fileName, text = '') {
    return this.sendMedia(number, 'document', file, text, { docName: fileName });
  }

  /** A Evolution não tem "marcar como não lido" sem a última mensagem; mantido por compatibilidade. */
  async setChatRead() {
    return null;
  }
}

/**
 * Extrai de um webhook `messages.upsert` da Evolution o que o bot precisa.
 * Retorna null para o que deve ser ignorado (grupo, eco do bot, evento de outro tipo).
 */
export function parseWebhook(payload) {
  const root = payload && typeof payload === 'object' ? payload : null;
  if (!root) return null;

  const event = String(root.event ?? '').toLowerCase().replace(/_/g, '.');
  if (event && event !== 'messages.upsert') return null;

  const instance = String(root.instance ?? root.instanceName ?? '').trim();
  if (!instance) return null;

  const data = root.data ?? root;
  const key = data.key;
  const message = data.message;
  const remoteJid = String(key?.remoteJid ?? '').trim();
  if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') return null;
  if (key?.fromMe) return null;

  // Resposta de botão/lista: usar o id (estável) e não o texto exibido.
  const buttonId =
    message?.buttonsResponseMessage?.selectedButtonId ??
    message?.listResponseMessage?.singleSelectReply?.selectedRowId ??
    message?.templateButtonReplyMessage?.selectedId ??
    '';

  const text =
    message?.conversation ??
    message?.extendedTextMessage?.text ??
    message?.imageMessage?.caption ??
    '';

  if (!buttonId && !String(text).trim()) return null;

  // JID de telefone vira só dígitos; @lid precisa voltar inteiro para a Evolution reconhecer o contato.
  const replyTo = remoteJid.includes('@lid') ? remoteJid : remoteJid.replace(/@.*/, '').replace(/\D/g, '');

  return {
    instance,
    messageId: key?.id ?? null,
    remoteJid,
    replyTo,
    buttonId: String(buttonId),
    text: String(text).trim(),
    senderName: data.pushName ?? ''
  };
}

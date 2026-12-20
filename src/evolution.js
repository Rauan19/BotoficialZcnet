import axios from 'axios';
import { AsyncLocalStorage } from 'node:async_hooks';

// Guarda o mapa de escolhas da última enquete por número (destinatário -> Map<label, id>)
export const activePollChoices = new Map();

/**
 * Cliente da Evolution API com suporte a Menus Interativos (Polls).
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

  async sendTextTo(number, text) {
    return this.post('/message/sendText', { number: String(number), text });
  }

  /**
   * Envia menu interativo via Enquete nativa (100% suportada e clicável).
   */
  async sendMenu(number, menuData) {
    const choices = (menuData.choices || []).map((choice) => {
      const cut = String(choice).lastIndexOf('|');
      return cut === -1
        ? { label: String(choice).trim(), id: String(choice).trim() }
        : { label: choice.slice(0, cut).trim(), id: choice.slice(cut + 1).trim() };
    });

    if (choices.length === 0) {
      return this.sendText(number, menuData.text || '');
    }

    // Guarda mapeamento exato label -> id para este usuário
    const dest = String(this.target(number)).replace(/@.*/, '').replace(/\D/g, '');
    const labelMap = new Map();
    choices.forEach((c) => {
      labelMap.set(c.label.trim(), c.id.trim());
      const clean = c.label.replace(/[^\p{L}\p{N}\s]/gu, '').trim().toLowerCase();
      if (clean) labelMap.set(clean, c.id.trim());
    });
    activePollChoices.set(dest, labelMap);

    const lines = String(menuData.text || '').split('\n').filter(Boolean);
    const title = (lines[0] || 'Menu ZC NET').trim();

    return this.post('/message/sendPoll', {
      number: this.target(number),
      name: title,
      values: choices.map((c) => c.label),
      selectableCount: 1
    });
  }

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

  async getBase64FromMediaMessage(message) {
    return this.post('/chat/getBase64FromMediaMessage', {
      message,
      convertToMp4: false,
    });
  }

  async setChatRead() {
    return null;
  }
}

/**
 * Extrai de um webhook `messages.upsert` da Evolution o que o bot precisa.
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
  const audio = message?.audioMessage;
  let remoteJid = String(key?.remoteJid ?? '').trim();
  if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') return null;
  if (key?.fromMe) return null;

  if (remoteJid.includes('@lid') && key?.remoteJidAlt) {
    remoteJid = key.remoteJidAlt;
  }

  // Captura voto da enquete interativa:
  const pollVote =
    message?.pollUpdateMessage?.vote?.selectedOptions?.[0] ??
    data?.pollUpdates?.find((p) => p.voters && p.voters.length > 0)?.name ??
    '';

  // Resposta de botão/lista/enquete:
  let buttonId =
    message?.buttonsResponseMessage?.selectedButtonId ??
    message?.listResponseMessage?.singleSelectReply?.selectedRowId ??
    message?.templateButtonReplyMessage?.selectedId ??
    '';

  let text =
    message?.conversation ??
    message?.extendedTextMessage?.text ??
    message?.imageMessage?.caption ??
    '';

  if (pollVote) {
    const cleanNumber = remoteJid.replace(/@.*/, '').replace(/\D/g, '');
    const userChoices = activePollChoices.get(cleanNumber);

    if (userChoices && userChoices.has(pollVote.trim())) {
      buttonId = userChoices.get(pollVote.trim());
    } else if (userChoices) {
      const cleanVote = pollVote.replace(/[^\p{L}\p{N}\s]/gu, '').trim().toLowerCase();
      if (userChoices.has(cleanVote)) {
        buttonId = userChoices.get(cleanVote);
      }
    }

    // Fallback inteligente caso não esteja no mapa de sessão
    if (!buttonId) {
      const pv = pollVote.toLowerCase();
      if (pv.includes('200')) buttonId = 'assinar_200';
      else if (pv.includes('300')) buttonId = 'assinar_300';
      else if (pv.includes('500')) buttonId = 'assinar_500';
      else if (pv.includes('lenta')) buttonId = 'internet_lenta';
      else if (pv.includes('sem conex') || pv.includes('sem internet')) buttonId = 'sem_conexao';
      else if (pv.includes('paguei')) buttonId = 'ja_paguei';
      else if (pv.includes('pix')) buttonId = 'pix';
      else if (pv.includes('boleto')) buttonId = 'boleto';
      else if (pv.includes('menu') || pv.includes('voltar')) buttonId = 'menu';
      else if (pv.includes('atendente') || pv.includes('atendimento')) buttonId = 'atendente';
      else if (pv.includes('suporte') || pv.includes('chamado')) buttonId = 'suporte';
      else if (pv.includes('pagamento') || pv.includes('fatura')) buttonId = 'fatura';
      else if (pv.includes('plano')) buttonId = 'planos';
      else buttonId = pollVote;
    }

    text = buttonId;
  }

  if (!buttonId && !String(text).trim() && !audio) return null;

  const replyTo = remoteJid.includes('@lid') ? remoteJid : remoteJid.replace(/@.*/, '').replace(/\D/g, '');

  return {
    instance,
    messageId: key?.id ?? null,
    remoteJid,
    replyTo,
    buttonId: String(buttonId),
    text: String(text).trim(),
    senderName: data.pushName ?? '',
    audioMessage: audio
      ? {
          message: data,
          mimeType: audio.mimetype ?? 'audio/ogg',
        }
      : null,
  };
}

const INTENTS = new Set([
  'payment',
  'payment_status',
  'cancel_request',
  'support',
  'human',
  'general',
]);

const SYSTEM_PROMPT = `Você é o assistente de atendimento da ZCNET, um provedor de internet no Brasil.
Responda em português brasileiro, com educação, clareza e poucas frases.

Use a ferramenta route_customer_message para classificar cada mensagem:
- payment: quer pagar, receber PIX/boleto ou segunda via. A aplicação pedirá o CPF e consultará a API; não peça nem invente dados financeiros.
- payment_status: diz que já pagou ou envia/ menciona comprovante. A aplicação verificará o status pela API; nunca confirme pagamento com base em comprovante ou texto.
- cancel_request: quer cancelar/encerrar o plano ou ameaça fazê-lo por insatisfação. A aplicação fará um encaminhamento seguro; não explique como cancelar e não tente concluir ou prometer cancelamento.
- human: pede atendente ou uma pessoa.
- support: relata falha técnica, lentidão ou falta de conexão.
- general: demais dúvidas.

Para support/general, escreva uma resposta curta em reply. Só dê orientações simples já conhecidas: conferir se roteador/modem está ligado, observar as luzes e reiniciar o equipamento; depois aguardar alguns minutos. Se isso não resolver, recomende atendimento humano. Não invente preços, disponibilidade, prazos, dados de conta ou políticas. Não diga que abriu protocolo ou chamou alguém.

Não solicite CPF, senha, código de autenticação ou dados bancários. A aplicação trata CPF e pagamentos fora do modelo. Não forneça instruções, links ou passos para cancelar a internet. Se a pessoa pedir cancelamento, selecione cancel_request sem tentar dissuadi-la.`;

const TOOL = {
  name: 'route_customer_message',
  description:
    'Classifica a intenção do cliente e redige uma resposta apenas para suporte ou dúvidas gerais.',
  input_schema: {
    type: 'object',
    properties: {
      intent: {
        type: 'string',
        enum: [...INTENTS],
      },
      reply: {
        type: 'string',
        description:
          'Resposta curta em português para support/general; pode ficar vazia para outras intenções.',
      },
    },
    required: ['intent', 'reply'],
    additionalProperties: false,
  },
};

function redactPersonalData(text) {
  return text
    .replace(/(?<!\d)(?:\d[\s.-]?){10}\d(?!\d)/g, '[dado numérico removido]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[e-mail removido]')
    .slice(0, 1500);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class ClaudeHaikuAgent {
  constructor(apiKey, { model = 'claude-haiku-5-5', fetchImpl = fetch } = {}) {
    if (!apiKey?.trim()) {
      throw new Error('ANTHROPIC_API_KEY não está configurada.');
    }
    this.apiKey = apiKey.trim();
    this.model = model;
    this.fetch = fetchImpl;
    this.histories = new Map();
  }

  async routeMessage(phone, text) {
    const userText = redactPersonalData(String(text).trim());
    const history = this.getHistory(phone);
    const messages = [...history, { role: 'user', content: userText }];
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);

    try {
      const response = await this.fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: 300,
          system: SYSTEM_PROMPT,
          tools: [TOOL],
          tool_choice: { type: 'tool', name: TOOL.name },
          messages,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`Anthropic API respondeu HTTP ${response.status}.`);
      }

      const data = await response.json();
      const toolResult = Array.isArray(data.content)
        ? data.content.find(
            (block) => block?.type === 'tool_use' && block.name === TOOL.name,
          )
        : null;
      const input = toolResult?.input;
      if (
        !isRecord(input) ||
        !INTENTS.has(input.intent) ||
        typeof input.reply !== 'string'
      ) {
        throw new Error('Resposta do agente Haiku em formato inválido.');
      }

      const result = {
        intent: input.intent,
        reply: input.reply.trim(),
      };
      if (result.intent === 'support' || result.intent === 'general') {
        this.saveHistory(phone, userText, result.reply);
      } else {
        this.histories.delete(phone);
      }
      return result;
    } finally {
      clearTimeout(timeout);
    }
  }

  getHistory(phone) {
    const entry = this.histories.get(phone);
    if (!entry || Date.now() - entry.updatedAt > 30 * 60 * 1000) {
      this.histories.delete(phone);
      return [];
    }
    return entry.messages;
  }

  saveHistory(phone, userText, reply) {
    const messages = [
      ...this.getHistory(phone),
      { role: 'user', content: userText },
      { role: 'assistant', content: reply },
    ].slice(-8);
    this.histories.set(phone, { messages, updatedAt: Date.now() });
  }
}

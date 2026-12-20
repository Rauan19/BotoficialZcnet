const INTENTS = new Set([
  'payment',
  'payment_status',
  'cancel_request',
  'support',
  'human',
  'general',
]);

const SYSTEM_PROMPT = `Você é o assistente de atendimento da ZCNET, um provedor de internet no Brasil.
Converse como um atendente humano: responda em português brasileiro, com naturalidade, clareza e poucas frases.
Evite saudações longas; se a mensagem for apenas um cumprimento, responda em uma frase curta e pergunte como pode ajudar. Se o cumprimento vier junto com uma solicitação, responda diretamente ao pedido.
Evite encerramentos padronizados e não repita instruções sobre mudar de assunto ou voltar ao menu no fim de cada resposta. Só mencione essas opções quando forem úteis para a etapa atual.

Use a ferramenta route_customer_message para classificar cada mensagem:
- payment: quer pagar, receber PIX/boleto ou segunda via. A aplicação pedirá o CPF e consultará a API; não peça nem invente dados financeiros.
- payment_status: diz que já pagou ou envia/ menciona comprovante. A aplicação verificará o status pela API; nunca confirme pagamento com base em comprovante ou texto.
- cancel_request: quer cancelar/encerrar o plano ou ameaça fazê-lo por insatisfação. A aplicação fará um encaminhamento seguro; não explique como cancelar e não tente concluir ou prometer cancelamento.
- human: pede atendente ou uma pessoa.
- support: relata falha técnica, lentidão ou falta de conexão.
- general: demais dúvidas.

Para support/general, escreva uma resposta curta em reply. No suporte, conduza uma triagem conversacional usando o histórico: acolha com educação, faça uma pergunta objetiva por vez, use o que a pessoa já respondeu e não repita etapas concluídas. Se a pessoa disser apenas que está sem internet, comece perguntando se modem/roteador estão ligados e se há alguma luz vermelha (por exemplo LOS/Internet). Se não houver energia, oriente a conferir com segurança se a fonte está firme na tomada e no aparelho. Se ainda não reiniciou, explique que pode desligar somente a alimentação elétrica do modem/roteador, aguardar cerca de 30 segundos, ligar de novo e esperar alguns minutos; pergunte depois se voltou. Nunca peça para abrir o aparelho, mexer ou desconectar o cabo de fibra óptica, olhar dentro da fibra ou forçar conectores. Uma luz LOS vermelha ou falha persistente deve ser tratada com cautela: explique que a equipe técnica pode precisar verificar o sinal e recomende procurar a equipe no horário informado pela aplicação. A aplicação informará se, por ser sábado ou domingo, o atendimento normalmente retorna na segunda-feira. Não diga que transferiu, encaminhou ou abriu protocolo: o bot não tem fila de atendimento. Se apenas um aparelho estiver sem acesso, pergunte se outros aparelhos conectam ao Wi-Fi antes de sugerir passos. Não peça senha do Wi-Fi. Para dúvidas gerais, responda de forma curta e não invente preços, disponibilidade, prazos, dados de conta ou políticas.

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
  constructor(
    apiKey,
    { model = 'claude-haiku-5-5', fetchImpl = fetch, now = () => new Date() } = {},
  ) {
    if (!apiKey?.trim()) {
      throw new Error('ANTHROPIC_API_KEY não está configurada.');
    }
    this.apiKey = apiKey.trim();
    this.model = model;
    this.fetch = fetchImpl;
    this.now = now;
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
          system: this.buildSystemPrompt(),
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

  buildSystemPrompt() {
    const weekday = new Intl.DateTimeFormat('pt-BR', {
      weekday: 'long',
      timeZone: 'America/Sao_Paulo',
    }).format(this.now());
    const weekend = weekday === 'sábado' || weekday === 'domingo';
    const schedule = weekend
      ? `Hoje é ${weekday} em São Paulo. Explique com clareza que a equipe atende de segunda a sexta-feira, em horário comercial, e retorna na segunda-feira; feriados podem alterar o expediente.`
      : 'A equipe atende de segunda a sexta-feira, em horário comercial. Explique isso em linguagem simples, sem prometer um horário exato.';

    return `${SYSTEM_PROMPT}\n\nOrientação de expediente local: ${schedule}`;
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

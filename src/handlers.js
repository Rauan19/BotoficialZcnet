function normalizarTexto(texto) {
  return String(texto ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function isPedidoDeCancelamento(texto) {
  const normalizado = normalizarTexto(texto);
  if (/\bnao\s+(?:quero|vou|pretendo)\s+(?:cancelar|encerrar)\b/.test(normalizado)) {
    return false;
  }

  const verbo = /\b(?:cancel(?:ar|o|a|amento)?|encerr(?:ar|o|amento)?|desistir)\b/;
  const pedidoDireto = /\b(?:quero|vou|preciso|gostaria de|pode)\s+(?:cancelar|encerrar|desistir)\b/;
  const assuntoPlano = /\b(?:internet|plano|servico|contrato|conexao|assinatura)\b/;
  return pedidoDireto.test(normalizado) || (verbo.test(normalizado) && assuntoPlano.test(normalizado));
}

function cobrancaEstaPaga(cobranca) {
  const datasPagamento = [
    cobranca.dataPagamento,
    cobranca.data_pagamento,
    cobranca.dataPagamentoReal,
    cobranca.data_pagamento_real,
  ];
  if (
    datasPagamento.some((data) => {
      if (data == null) return false;
      const valor = String(data).trim().toLowerCase();
      return !['', '-', 'null', 'undefined', '0000-00-00', '00/00/0000'].includes(valor);
    })
  ) {
    return true;
  }

  const status = normalizarTexto(
    cobranca.statusDescricao ||
      cobranca.status_descricao ||
      cobranca.status ||
      cobranca.situacao,
  );
  const explicitamentePendente =
    /\b(?:nao\s+(?:(?:foi|esta)\s+)?(?:pag[oa]|quitad[oa]|liquidado)|em aberto|pendente|aguardando pagamento)\b/.test(status);
  return !explicitamentePendente && /\b(?:pago|quitado|liquidado)\b/.test(status);
}

/**
 * Handlers de comandos do bot para provedor de internet
 */
export class BotHandlers {
  constructor(waClient, paymentsApi = null, haikuAgent = null) {
    this.wa = waClient;
    this.paymentsApi = paymentsApi;
    this.haikuAgent = haikuAgent;
    // Armazena estado do fluxo de pagamento: { [number]: { etapa: 'cpf', cpf: '...', clienteId: '...', servicosId: '...', cobrancaId: '...' } }
    this.pagamentoState = new Map();
    // Armazena números que tiveram CPF não encontrado - para evitar que o bot continue insistindo
    // { [number]: timestamp } - expira após 1 hora
    this.cpfNaoEncontrado = new Map();
    
    // Limpa entradas antigas de CPF não encontrado periodicamente (a cada 30 minutos)
    const cleanupInterval = setInterval(() => {
      const agora = Date.now();
      const umaHora = 60 * 60 * 1000; // 1 hora em milissegundos
      for (const [number, failedCpf] of this.cpfNaoEncontrado.entries()) {
        if (agora - failedCpf.timestamp > umaHora) {
          this.cpfNaoEncontrado.delete(number);
        }
      }
    }, 30 * 60 * 1000); // Executa a cada 30 minutos
    cleanupInterval.unref?.();
  }

  /**
   * Envia texto e marca chat como não lido
   */
  async sendTextUnread(number, text, options = {}) {
    await this.wa.sendText(number, text, { ...options, readchat: false, readmessages: false });
    await this.wa.setChatRead(number, false);
  }

  /**
   * Envia menu e marca chat como não lido
   */
  async sendMenuUnread(number, menuData) {
    const result = await this.wa.sendMenu(number, { ...menuData, readchat: false, readmessages: false });
    await this.wa.setChatRead(number, false);
    return result;
  }

  /**
   * Extrai chave PIX do payload para usar no botão nativo
   * @param {string} payload - Payload PIX completo
   * @returns {object} { pixKey: string, pixType: string } ou null
   */
  extrairChavePixDoPayload(payload) {
    if (!payload || typeof payload !== 'string') {
      return null;
    }

    try {
      // O payload PIX segue o padrão EMV e pode conter informações sobre a chave
      // Exemplo: 00020101021226830014BR.GOV.BCB.PIX...
      
      // PRIORIDADE 1: Procura por padrões no payload que são comuns em QR codes PIX
      // Procura por /v2/[código] primeiro (comum em QR codes dinâmicos)
      // O código pode ser hexadecimal (a-f0-9) e ter 32 ou mais caracteres
      const v2Match = payload.match(/\/v2\/([a-f0-9]{32,})/i);
      if (v2Match && v2Match[1]) {
        return { pixKey: v2Match[1], pixType: 'EVP' };
      }
      
      // Tenta também sem restrição de tamanho mínimo (caso o código seja menor)
      const v2MatchFlex = payload.match(/\/v2\/([a-z0-9-]+)/i);
      if (v2MatchFlex && v2MatchFlex[1].length >= 10) {
        return { pixKey: v2MatchFlex[1], pixType: 'EVP' };
      }

      // PRIORIDADE 2: CPF - mas NÃO pega números do início do payload EMV
      // O payload EMV começa com "00" e tem códigos de identificação, então ignora os primeiros caracteres
      // Procura CPF mais adiante no payload (após "BR.GOV.BCB.PIX" ou similar)
      const payloadSemInicio = payload.replace(/^00\d{20,}/, ''); // Remove início do payload EMV
      const cpfMatch = payloadSemInicio.match(/\d{11}/);
      if (cpfMatch) {
        const cpf = cpfMatch[0];
        // Valida se parece ser um CPF válido (não começa com 00, não todos iguais)
        if (!cpf.startsWith('00') && cpf !== '00000000000' && !/^(\d)\1{10}$/.test(cpf)) {
          return { pixKey: cpf, pixType: 'CPF' };
        }
      }

      // PRIORIDADE 3: CNPJ - também ignora início do payload EMV
      const cnpjMatch = payloadSemInicio.match(/\d{14}/);
      if (cnpjMatch) {
        const cnpj = cnpjMatch[0];
        // Valida se parece ser um CNPJ válido
        if (!cnpj.startsWith('00') && cnpj !== '00000000000000' && !/^(\d)\1{13}$/.test(cnpj)) {
          return { pixKey: cnpj, pixType: 'CNPJ' };
        }
      }

      // EMAIL: padrão de email no payload
      const emailMatch = payload.match(/([a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+\.[a-zA-Z0-9_-]+)/);
      if (emailMatch) {
        return { pixKey: emailMatch[1], pixType: 'EMAIL' };
      }

      // PHONE: número de telefone (10 ou 11 dígitos após código do país)
      // Formato: +55 seguido de 10 ou 11 dígitos
      const phoneMatch = payload.match(/\+?55(\d{10,11})/);
      if (phoneMatch) {
        return { pixKey: `+55${phoneMatch[1]}`, pixType: 'PHONE' };
      }

      // PRIORIDADE 4: Procura por códigos hexadecimais longos (32+ caracteres) que podem ser IDs de transação
      const hexMatch = payload.match(/([a-f0-9]{32,})/i);
      if (hexMatch) {
        return { pixKey: hexMatch[1], pixType: 'EVP' };
      }

      // Procura por UUIDs no payload
      const uuidMatch = payload.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      if (uuidMatch) {
        return { pixKey: uuidMatch[1], pixType: 'EVP' };
      }

      // Como último recurso, retorna null (não usa payload completo como chave)
      return null;
    } catch (error) {
      return null;
    }
  }

  /**
   * Processa resposta da API e extrai payload e imagem do QR Code PIX
   * @param {object} apiResponse - Resposta da API do ISPBOX
   * @returns {object} { payload: string, imageBase64: string }
   */
  parsePixPayload(apiResponse) {
    // Extrai objeto de dados (pode estar em response.data ou direto)
    const obj = apiResponse && apiResponse.data ? apiResponse.data : apiResponse;
    
    let payload = null;
    let imageBase64 = null;
    
    if (!obj) return { payload, imageBase64 };

    // Busca payload (código PIX) em diferentes campos possíveis
    // Prioriza 'payload' que é o campo correto retornado pela API
    const payloadCandidates = [
      'pixPayload', 'payload', 'emv',
      'qrcode', 'qrCode', 'qr_code',
      'codigo', 'chave', 'copyPaste', 'copiaecola', 'copiaECola'
    ];
    
    for (const key of payloadCandidates) {
      if (typeof obj[key] === 'string' && obj[key].length > 10) {
        payload = obj[key];
        break;
      }
    }
    

    // Busca imagem base64 em diferentes campos possíveis
    // PRIORIDADE: base64 (campo correto que vem da API)
    const imageCandidates = [
      'base64', 'imagem', 'imagemQrcode', 'image', 'imageBase64'
    ];
    
    for (const key of imageCandidates) {
      if (typeof obj[key] === 'string' && obj[key].length > 100) {
        // Verifica se já tem header data:image
        const hasHeader = obj[key].startsWith('data:image');
        imageBase64 = hasHeader 
          ? obj[key] 
          : `data:image/png;base64,${obj[key]}`;
        break;
      }
    }
    

    return { payload, imageBase64 };
  }

  /**
   * Garante que temos uma imagem de QR Code PIX
   * Se API retornou imagem, usa ela. Se não, gera manualmente usando biblioteca qrcode.
   * @param {object} apiResponse - Resposta da API do ISPBOX
   * @returns {Promise<object>} { payload: string, buffer: Buffer, base64: string }
   */
  async garantirQRCodePIX(apiResponse) {
    // 1. Processar resposta da API
    const { payload, imageBase64 } = this.parsePixPayload(apiResponse);
    
    let qrCodeBuffer = null;
    let qrCodeBase64 = null;
    
    // 2. Se API retornou imagem, usar ela DIRETAMENTE (o base64 já é uma imagem de QR code)
    if (imageBase64) {
      // Converter base64 para Buffer (caso precise para salvar arquivo)
      let base64Data = imageBase64;
      if (base64Data.includes(',')) {
        // Remove header "data:image/png;base64," para converter para Buffer
        base64Data = base64Data.split(',')[1];
      }
      
      qrCodeBuffer = Buffer.from(base64Data, 'base64');
      // Usa o base64 COMPLETO com header (data:image/png;base64,...) para enviar como imagem
      qrCodeBase64 = imageBase64;
    }
    // 3. Se não veio imagem mas tem payload, gerar manualmente
    else if (payload) {
      try {
        // Importar biblioteca qrcode
        const QRCode = await import('qrcode');
        
        // Gerar QR Code a partir do payload usando biblioteca qrcode
        qrCodeBuffer = await QRCode.default.toBuffer(payload, {
          type: 'png',
          width: 500,
          margin: 2,
          color: {
            dark: '#000000',  // Cor do QR Code
            light: '#FFFFFF'  // Cor do fundo
          },
          errorCorrectionLevel: 'M'
        });
        
        // Gerar também como base64 com header
        qrCodeBase64 = await QRCode.default.toDataURL(payload, {
          type: 'image/png',
          width: 500,
          margin: 2,
          color: {
            dark: '#000000',
            light: '#FFFFFF'
          },
          errorCorrectionLevel: 'M'
        });
        
      } catch (qrcodeError) {
        throw qrcodeError;
      }
    }
    else {
      throw new Error('Nenhum dado válido retornado pela API para gerar QR Code');
    }
    
    return {
      payload: payload,           // Código PIX para copiar/colar
      buffer: qrCodeBuffer,       // Buffer da imagem PNG
      base64: qrCodeBase64        // Base64 com header "data:image/png;base64,..."
    };
  }

  /**
   * Localiza cobrança no estado (id pode vir como string ou número)
   */
  buscarCobrancaNoEstado(state) {
    if (!state?.cobrancaId || !Array.isArray(state.cobrancas)) return null;
    return state.cobrancas.find(c => String(c.id) === String(state.cobrancaId)) || null;
  }

  /**
   * Obtém pixPayload da cobrança no estado ou consulta a API
   */
  async obterDadosPix(state) {
    const cobrancaLocal = this.buscarCobrancaNoEstado(state);
    let pixPayload =
      cobrancaLocal?.pixPayload ||
      cobrancaLocal?.payload ||
      cobrancaLocal?.emv ||
      null;

    let valor = cobrancaLocal?.valorParaPagamento ?? cobrancaLocal?.valor ?? null;
    let cobranca = cobrancaLocal;

    if (!pixPayload) {
      const dados = await this.paymentsApi.gerarQrcodePix(state.clienteId, state.servicosId, state.cobrancaId);
      pixPayload = dados?.payload || dados?.pixPayload || null;
      cobranca = dados?.cobranca || cobrancaLocal;
      valor = valor ?? cobranca?.valorParaPagamento ?? cobranca?.valor ?? null;
    }

    return { pixPayload, valor, cobranca };
  }

  /**
   * Envia PIX ao cliente: QR code primeiro, depois copia e cola
   */
  async enviarPixParaCliente(number, pixPayload, valorFormatado) {
    await this.sendTextUnread(
      number,
      `*PIX Gerado com Sucesso!*\n\n💰 *Valor:* R$ ${valorFormatado}`
    );

    try {
      const qrCodeResult = await this.garantirQRCodePIX({ payload: pixPayload });
      if (qrCodeResult?.base64) {
        await this.wa.sendMedia(
          number,
          'image',
          qrCodeResult.base64,
          '📱 *Escaneie o QR code para pagar*'
        );
      }
    } catch {
      // QR opcional — copia e cola já foi enviado
    }

    await this.sendTextUnread(
      number,
      '👇 *Ou copie e cole no app do banco (Pix copia e cola):*'
    );
    await this.sendTextUnread(number, pixPayload);

    await this.sendTextUnread(
      number,
      '✅ Após o pagamento sua rede será liberada automaticamente\n\n🔧 Caso não volte a conexão, reinicie os equipamentos'
    );
  }

  /**
   * Detecta saudações na mensagem (mesmo no meio de uma frase)
   * @param {string} text - Texto da mensagem
   * @returns {boolean} true se contém saudação
   */
  detectarSaudacao(text) {
    if (!text || typeof text !== 'string') {
      return false;
    }
    
    const saudacoes = [
      'oi', 'oii', 'oiii', 'olá', 'ola', 'ola!', 'olá!',
      'bom dia', 'bomdia', 'bom dia!', 'bomdia!', 'bom diaa', 'bomdiaa',
      'boa tarde', 'boatarde', 'boa tarde!', 'boatarde!',
      'boa noite', 'boanoite', 'boa noite!', 'boanoite!',
      'e aí', 'e ai', 'e aí?', 'e ai?', 'eae', 'e aê',
      'opa', 'opa!', 'eita', 'eita!',
      'salve', 'salve!', 'fala', 'fala!', 'fala aí', 'fala ai'
    ];
    
    const textLower = text.toLowerCase().trim();
    
    // Verifica se o texto é exatamente uma saudação
    if (saudacoes.includes(textLower)) {
      return true;
    }
    
    // Verifica se contém alguma saudação no início ou no meio da frase
    for (const saudacao of saudacoes) {
      // Verifica no início da frase
      if (textLower.startsWith(saudacao + ' ') || textLower.startsWith(saudacao + '!') || textLower.startsWith(saudacao + '?')) {
        return true;
      }
      
      // Verifica no meio da frase (com espaço antes e depois, ou pontuação)
      const regex = new RegExp(`(^|\\s)${saudacao.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|!|\\?|$|\\.|,|:)`, 'i');
      if (regex.test(textLower)) {
        return true;
      }
    }
    
    return false;
  }

  /**
   * Normaliza número de telefone
   */
  normalizePhone(number) {
    // Verifica se o número existe
    if (!number) {
      return null;
    }
    
    // Converte para string se necessário
    const phoneStr = String(number);
    
    // Remove caracteres não numéricos
    let phone = phoneStr.replace(/\D/g, '');
    
    // Se não começar com código do país, assume Brasil (55)
    if (phone && !phone.startsWith('55')) {
      phone = '55' + phone;
    }
    
    return phone;
  }

  /**
   * Handler para mensagem recebida
   */
  async handleMessage(message) {
    // Extrai o número de origem de diferentes formatos possíveis
    let fromRaw = message.from || message.key?.remoteJid || message.fromNumber || message.number || message.sender || message.chatid || message.sender_pn;

    // Aceita mensagens de contatos (@s.whatsapp.net) e contas empresariais (@lid)
    // Ignora APENAS grupos (@g.us)
    if (fromRaw && typeof fromRaw === 'string') {
      const fromString = String(fromRaw);

      // Se for grupo, nem processa
      if (fromString.includes('@g.us')) {
        return;
      }

      // Se o número vem no formato WhatsApp (ex: 557591121519@s.whatsapp.net ou 557591121519@lid),
      // extrai apenas os números antes do @
      if (fromString.includes('@')) {
        fromRaw = fromString.split('@')[0];
      }
    }
    
    const from = this.normalizePhone(fromRaw);
    
    if (!from) {
      return; // Não processa se não tiver número
    }
    
    const isButtonClick = !!message.buttonOrListid;
    const incomingText = isButtonClick
      ? String(message.buttonOrListid).trim()
      : String(message.body || message.text || message.content || message.message?.conversation || message.message?.extendedTextMessage?.text || '').trim();
    const text = incomingText.toLowerCase();
    
    const messageType = message.type || message.messageType;

    if (isPedidoDeCancelamento(text)) {
      return await this.encaminharPedidoCancelamento(from);
    }

    if (text === 'menu' || text === 'inicio' || text === 'voltar ao menu') {
      this.pagamentoState.delete(from);
      this.cpfNaoEncontrado.delete(from);
      return await this.sendMenu(from);
    }

    const paymentState = this.pagamentoState.get(from);
    if (paymentState) {
      if (text === 'atendente' || text === 'falar com atendente') {
        this.pagamentoState.delete(from);
        this.cpfNaoEncontrado.delete(from);
        return await this.handleAtendente(from, text);
      }

      if (text === 'fatura' || text === 'pagamento') {
        return await this.handleFatura(from, text);
      }

      if (paymentState.etapa === 'cpf') {
        if (paymentState.intencao === 'verificar_pagamento') {
          return await this.processarVerificacaoPagamento(from, incomingText);
        }
        return await this.processarCpfPagamento(from, incomingText);
      }

      if (paymentState.etapa === 'cobranca') {
        return await this.processarEscolhaCobranca(from, text);
      }

      if (paymentState.etapa === 'pagamento') {
        if (text === 'pix' || text === '1') {
          return await this.processarPagamentoPix(from);
        }
        if (text === 'boleto' || text === '2') {
          return await this.processarBoleto(from);
        }
        await this.sendTextUnread(from, 'Escolha *PIX* ou *boleto* para continuar.');
        return;
      }
    }

    // Comandos do bot (inclui IDs dos botões interativos)
    if (text === '1' || text === 'fatura' || text === 'boleto' || text === 'pagamento' || (isButtonClick && text.startsWith('1'))) {
      return await this.handleFatura(from, text);
    }

    // Suporte Técnico - verifica várias variações possíveis
    if (text === '2' || text === 'suporte' || text === 'suporte técnico' || text === 'suporte tecnico' || text === 'abrir chamado' || text === 'chamado' || (isButtonClick && text.startsWith('2'))) {
      return await this.handleSuporte(from, text);
    }

    // Submenu de Suporte Técnico (apenas cliques em botão)
    if (isButtonClick) {
      if (text === 'internet_lenta' || text === 'internet lenta' || text === 'lenta') {
        return await this.handleInternetLenta(from, text);
      }

      if (text === 'sem_conexao' || text === 'sem conexão' || text === 'sem conexao' || text === 'sem internet') {
        return await this.handleSemConexao(from, text);
      }

      if (text === 'ja_paguei' || text === 'já paguei' || text === 'ja paguei' || text === 'paguei') {
        return await this.handleJaPaguei(from, text);
      }

      if (text === 'atendente' || text === 'falar com atendente') {
        return await this.handleAtendente(from, text);
      }

      if (text === 'planos' || text === 'nossos planos' || text === 'planos disponíveis' || text === 'preços') {
        return await this.handlePlanos(from, text);
      }

      // Submenu de Planos - Assinar (apenas cliques)
      if (text === 'assinar_200' || text === 'assinar plano 200' || text === 'plano 200') {
        return await this.handleAssinar200(from, text);
      }

      if (text === 'assinar_300' || text === 'assinar plano 300' || text === 'plano 300') {
        return await this.handleAssinar300(from, text);
      }

      if (text === 'assinar_500' || text === 'assinar plano 500' || text === 'plano 500') {
        return await this.handleAssinar500(from, text);
      }

    }

    // Comandos de texto permitidos (sem necessidade de botão)
    if (text === '3' || text === 'atendente' || text === 'falar com atendente' || text === 'atendimento') {
      return await this.handleAtendente(from, text);
    }

    if (text === '4' || text === 'planos' || text === 'nossos planos' || text === 'planos disponíveis' || text === 'preços') {
      return await this.handlePlanos(from, text);
    }

    return await this.responderComHaiku(from, incomingText);
  }

  async responderComHaiku(number, text) {
    if (!this.haikuAgent) {
      console.error('Agente Haiku não está configurado.');
      await this.sendTextUnread(number, 'Desculpe, não consigo responder agora. Tente novamente mais tarde.');
      return;
    }

    let resultado;
    try {
      resultado = await this.haikuAgent.routeMessage(number, text);
    } catch (error) {
      console.error('Falha ao consultar o agente Haiku:', error?.message || error);
      await this.sendTextUnread(number, 'Desculpe, estou com dificuldade para responder agora. Tente novamente mais tarde ou fale com nossa equipe no próximo horário de atendimento.');
      return;
    }

    switch (resultado.intent) {
      case 'payment':
        return await this.handleFatura(number, text);
      case 'payment_status':
        return await this.handleJaPaguei(number);
      case 'cancel_request':
        return await this.encaminharPedidoCancelamento(number);
      case 'human':
        return await this.handleAtendente(number, text);
      case 'support':
      case 'general':
        if (!resultado.reply) {
          await this.sendTextUnread(number, 'Pode me contar um pouco mais sobre o que você precisa?');
          return;
        }
        return await this.sendTextUnread(number, resultado.reply);
      default:
        console.error('Agente Haiku retornou uma intenção desconhecida.');
        await this.sendTextUnread(number, 'Desculpe, não consegui entender sua solicitação. Tente novamente mais tarde.');
    }
  }

  /**
   * Envia menu principal interativo (botões - aparecem diretamente)
   */
  async sendMenu(number) {
    const menuData = {
      type: 'button',
      text: 'Olá! Como posso ajudá-lo hoje?\n\nEscolha uma opção:',
      footerText: 'ZC NET - Seu provedor de internet',
      choices: [
        'Pagamento|fatura',
        '🔧 Suporte Técnico|suporte',
        '👤 Falar com Atendente|atendente',
        '📦 Nossos Planos|planos'
      ],
      readchat: true,
      readmessages: true
    };

    try {
      const result = await this.wa.sendMenu(number, menuData);
      // Marca o chat como não lido após enviar o menu
      await this.wa.setChatRead(number, false);
      return result;
    } catch (error) {
      // Se falhar, envia menu de texto simples como fallback
      const menuTexto = `Olá! Como posso ajudá-lo hoje?

Digite o *número* da opção desejada:

*1* ou *fatura* - Pagamento
*2* ou *suporte* - 🔧 Suporte Técnico
*3* ou *atendente* - 👤 Falar com Atendente
*4* ou *planos* - 📦 Nossos Planos

_Digite MENU a qualquer momento para voltar_`;

      await this.wa.sendText(number, menuTexto, { readchat: false, readmessages: false });
      await this.wa.setChatRead(number, false);
    }
  }

  /**
   * Handler para Suporte Técnico - Mostra submenu
   */
  async handleSuporte(number, message) {
    const menuData = {
      type: 'button',
      text: '🔧 *Suporte Técnico*\n\nQual problema você está enfrentando?',
      footerText: 'ZC NET',
      choices: [
        '🐌 Internet Lenta|internet_lenta',
        '📵 Sem Conexão|sem_conexao',
        'Já Paguei|ja_paguei',
        'Voltar ao Menu|menu'
      ],
      readchat: false,
      readmessages: false
    };

    try {
      const result = await this.wa.sendMenu(number, menuData);
      // Marca o chat como não lido após enviar o menu
      await this.wa.setChatRead(number, false);
      return result;
    } catch (error) {
      // Fallback para texto
      const menuTexto = `🔧 *Suporte Técnico*

Qual problema você está enfrentando?

*1* - 🐌 Internet Lenta
*2* - 📵 Sem Conexão
*3* - Já Paguei
*0* - Voltar ao Menu`;

      await this.wa.sendText(number, menuTexto);
      return await this.sendVoltarMenu(number);
    }
  }

  /**
   * Handler para Internet Lenta - Mostra submenu
   */
  async handleInternetLenta(number, message) {
    const menuData = {
      type: 'button',
      text: '🐌 *Internet Lenta*\n\nSiga as instruções abaixo:\n\nDesligue e ligue os equipamentos, aguarde alguns minutos e teste a conexão.',
      footerText: 'ZC NET',
      choices: [
        '👤 Falar com Atendente|atendente',
        'Voltar ao Menu Principal|menu'
      ],
      readchat: false,
      readmessages: false
    };

    try {
      const result = await this.wa.sendMenu(number, menuData);
      // Marca o chat como não lido após enviar o menu
      await this.wa.setChatRead(number, false);
      return result;
    } catch (error) {
      // Fallback para texto
      const menuTexto = `🐌 *Internet Lenta*

Siga as instruções abaixo:

Desligue e ligue os equipamentos, aguarde alguns minutos e teste a conexão.

*1* - 👤 Falar com Atendente
*0* - Voltar ao Menu Principal`;

      await this.sendTextUnread(number, menuTexto);
      return await this.sendVoltarMenu(number);
    }
  }

  /**
   * Handler para Sem Conexão - Mostra submenu
   */
  async handleSemConexao(number, message) {
    const menuData = {
      type: 'button',
      text: '📵 *Sem Conexão*\n\n*Verificações iniciais:*\n\nVerifique se o roteador está ligado\nVeja se os LEDs estão piscando normalmente\nReinicie o roteador\n\nSe não voltou sua conexão:',
      footerText: 'ZC NET',
      choices: [
        '👤 Falar com Atendente|atendente',
        'Voltar ao Menu Principal|menu'
      ],
      readchat: false,
      readmessages: false
    };

    try {
      const result = await this.wa.sendMenu(number, menuData);
      // Marca o chat como não lido após enviar o menu
      await this.wa.setChatRead(number, false);
      return result;
    } catch (error) {
      // Fallback para texto
      const menuTexto = `📵 *Sem Conexão*

*Verificações iniciais:*

Verifique se o roteador está ligado
Veja se os LEDs estão piscando normalmente
Reinicie o roteador

Se não voltou sua conexão:

*1* - 👤 Falar com Atendente
*0* - Voltar ao Menu Principal`;

      await this.sendTextUnread(number, menuTexto);
      return await this.sendVoltarMenu(number);
    }
  }

  /**
   * Solicita CPF para consultar se o pagamento já foi baixado no sistema.
   */
  async handleJaPaguei(number) {
    this.pagamentoState.set(number, { etapa: 'cpf', intencao: 'verificar_pagamento' });
    return await this.sendTextUnread(
      number,
      'Claro, vou conferir a baixa no sistema. Para localizar seu cadastro, informe o CPF do titular com 11 números.',
    );
  }

  /**
   * Handler para Falar com Atendente
   */
  async handleAtendente(number, message) {
    const response = 'Este bot não consegue registrar nem encaminhar sua solicitação. A equipe humana não atende aos fins de semana; fale com nossa equipe no próximo horário de atendimento. Se estiver falando no fim de semana, retome o contato no próximo dia útil.';

    await this.sendTextUnread(number, response);
    // Envia botão para voltar ao menu
    return await this.sendVoltarMenu(number);
  }

  async encaminharPedidoCancelamento(number) {
    this.pagamentoState.delete(number);
    this.cpfNaoEncontrado.delete(number);
    await this.sendTextUnread(
      number,
      'Entendo que você esteja insatisfeito. Não consigo concluir ou encaminhar cancelamentos pelo bot. A equipe humana não atende aos fins de semana; fale com nossa equipe no próximo horário de atendimento. Se estiver falando no fim de semana, retome o contato no próximo dia útil. Se preferir, posso tentar ajudar com o problema da conexão por aqui.',
    );
    return await this.sendVoltarMenu(number);
  }

  /**
   * Handler para Nossos Planos - Mostra submenu
   */
  async handlePlanos(number, message) {
    const planosTexto = `📦 *NOSSOS PLANOS*

💎 *PLANO 200 MEGAS*
💰 A partir de R$ 69,99/mês
⚡ 200 Megas de velocidade
📶 Roteador incluso
🆘 Suporte 24/7

⭐ *PLANO 300 MEGAS* 🏆 *MAIS POPULAR*
💰 A partir de R$ 84,99/mês
⚡ 300 Megas de velocidade
📶 Roteador incluso
📺 TV + Filmes e Séries
🆘 Suporte 24/7

👑 *PLANO 500 MEGAS*
💰 A partir de R$ 110,00/mês
⚡ 500 Megas de velocidade
📶 Roteador incluso
📺 TV + Filmes e Séries
🎬 Premiere incluso
⭐ Suporte prioritário

Escolha o plano ideal para você! 👇`;

    const menuData = {
      type: 'button',
      text: planosTexto,
      footerText: 'ZC NET - Sua conexão com o futuro',
      choices: [
        '💎 Assinar Plano 200|assinar_200',
        '⭐ Assinar Plano 300|assinar_300',
        '👑 Assinar Plano 500|assinar_500',
        'Voltar ao Menu|menu'
      ],
      readchat: true,
      readmessages: true
    };

    try {
      const result = await this.wa.sendMenu(number, menuData);
      return result;
    } catch (error) {
      // Fallback para texto
      await this.sendTextUnread(number, planosTexto);
      const menuTexto = `\n\n*Escolha uma opção:*
*1* - ✅ Assinar Plano 200
*2* - ✅ Assinar Plano 300
*3* - ✅ Assinar Plano 500
*0* - Voltar ao Menu`;

      await this.sendTextUnread(number, menuTexto);
      return await this.sendVoltarMenu(number);
    }
  }

  /**
   * Handler para Assinar Plano 200
   */
  async handleAssinar200(number, message) {
    const response = `✅ *PLANO SELECIONADO*

💎 *PLANO 200 MEGAS*
💰 Valor: R$ 69,99/mês

📋 *Benefícios inclusos:*
⚡ 200 Megas de velocidade
📶 Roteador incluso
🆘 Suporte 24/7

⏳ Em breve um atendente entrará em contato para finalizar a contratação!`;

    await this.sendTextUnread(number, response);
    return await this.sendVoltarMenu(number);
  }

  /**
   * Handler para Assinar Plano 300
   */
  async handleAssinar300(number, message) {
    const response = `✅ *PLANO SELECIONADO*

⭐ *PLANO 300 MEGAS* 🏆 *MAIS POPULAR*
💰 Valor: R$ 84,99/mês

📋 *Benefícios inclusos:*
⚡ 300 Megas de velocidade
📶 Roteador incluso
📺 TV + Filmes e Séries
🆘 Suporte 24/7

⏳ Em breve um atendente entrará em contato para finalizar a contratação!`;

    await this.sendTextUnread(number, response);
    return await this.sendVoltarMenu(number);
  }

  /**
   * Handler para Assinar Plano 500
   */
  async handleAssinar500(number, message) {
    const response = `✅ *PLANO SELECIONADO*

👑 *PLANO 500 MEGAS*
💰 Valor: R$ 110,00/mês

📋 *Benefícios inclusos:*
⚡ 500 Megas de velocidade
📶 Roteador incluso
📺 TV + Filmes e Séries
🎬 Premiere incluso
⭐ Suporte prioritário

⏳ Em breve um atendente entrará em contato para finalizar a contratação!`;

    await this.sendTextUnread(number, response);
    return await this.sendVoltarMenu(number);
  }

  /**
   * Envia botão para voltar ao menu
   */
  async sendVoltarMenu(number) {
    const menuButton = {
      type: 'button',
      text: 'Deseja voltar ao menu principal?',
      footerText: 'ZC NET',
      choices: [
        'Voltar ao Menu|menu'
      ],
      readchat: false,
      readmessages: false
    };

    try {
      const result = await this.wa.sendMenu(number, menuButton);
      // Marca o chat como não lido após enviar o menu
      await this.wa.setChatRead(number, false);
      return result;
    } catch (error) {
      // Fallback: apenas texto
      await this.wa.sendText(number, '\n💡 Digite *MENU* para voltar ao menu principal.', { readchat: false, readmessages: false });
      await this.wa.setChatRead(number, false);
    }
  }

  /**
   * Inicia o fluxo de pagamento pelo WhatsApp.
   */
  async handleFatura(number, message) {
    this.pagamentoState.delete(number);
    this.cpfNaoEncontrado.delete(number);
    this.pagamentoState.set(number, { etapa: 'cpf' });
    return await this.sendTextUnread(
      number,
      '💳 *Consultar pagamento*\n\nDigite o CPF do titular com 11 números para localizar as cobranças pendentes.\n\nDigite *menu* para cancelar.',
    );
  }

  /**
   * Processa CPF informado e busca cliente
   */
  async processarCpfPagamento(number, cpf) {
    try {
      if (!this.paymentsApi) {
        await this.sendTextUnread(number, '❌ Serviço de pagamento temporariamente indisponível.');
        this.pagamentoState.delete(number);
        return await this.sendVoltarMenu(number);
      }

      const state = this.pagamentoState.get(number);
      if (!state) {
        return; // Estado foi removido, não processa
      }

      const cpfLimpo = String(cpf).replace(/\D/g, '');
      if (cpfLimpo.length !== 11) {
        await this.sendTextUnread(
          number,
          '❌ O CPF precisa ter 11 números. Envie novamente ou digite *menu* para cancelar.',
        );
        return;
      }

      await this.sendTextUnread(number, '🔍 Consultando informações...');

      const cliente = await this.paymentsApi.buscarClientePorCpf(cpfLimpo);
      
      // REGRA 4: CPF válido mas não encontrado → responder apenas UMA vez "CPF não encontrado"
      if (!cliente) {
        // Marca flag de erro e atualiza estado
        state.erroCpfNaoEncontrado = true;
        state.erroCpfFormato = false; // Reset erro de formato
        this.pagamentoState.set(number, state);
        
        // REGRA 5: Nunca repetir mensagens de erro (usar flags/lock no estado)
        // Só envia mensagem se ainda não foi enviada para este CPF
        const falhaAnterior = this.cpfNaoEncontrado.get(number);
        if (!falhaAnterior || falhaAnterior.cpf !== cpfLimpo) {
          await this.sendTextUnread(number, '❌ Cliente não encontrado com este CPF.\n\nPor favor, verifique o CPF informado ou entre em contato com nosso atendimento.');
          this.cpfNaoEncontrado.set(number, { cpf: cpfLimpo, timestamp: Date.now() });
        }
        // Mantém o estado para permitir que cliente tente outro CPF (REGRA 6)
        return await this.sendVoltarMenu(number);
      }
      
      // REGRA 8: Ao encontrar CPF válido e existente, avançar o fluxo normalmente
      // Se encontrou o cliente, reseta todas as flags de erro
      state.erroCpfFormato = false;
      state.erroCpfNaoEncontrado = false;
      this.cpfNaoEncontrado.delete(number);


      // Busca serviços do cliente
      const servicos = await this.paymentsApi.listarServicos(cliente.id);
      
      
      if (!servicos || servicos.length === 0) {
        await this.sendTextUnread(number, '❌ Nenhum serviço encontrado para este cliente.');
        this.pagamentoState.delete(number);
        return await this.sendVoltarMenu(number);
      }

      // Usa o primeiro serviço (geralmente Internet)
      const servico = servicos[0];
      // Pega o tipo do serviço (INTERNET, TELEFONE, etc)
      const tipoServico = servico.tipoServico || servico.tipo || 'INTERNET';

      // Busca cobranças pendentes
      const cobrancas = await this.paymentsApi.listarCobrancas(cliente.id, servico.id);
      
      // Garante que cobrancas é um array
      if (!cobrancas || !Array.isArray(cobrancas)) {
        await this.sendTextUnread(number, '❌ Erro ao buscar cobranças. Por favor, tente novamente mais tarde.');
        this.pagamentoState.delete(number);
        return await this.sendVoltarMenu(number);
      }
      
      // Filtra apenas cobranças NÃO PAGAS conforme documentação
      // Critério: dataPagamento === null OU dataPagamento === undefined OU dataPagamento === ''
      const cobrancasPendentes = cobrancas.filter(c => {
        if (!c || !c.id) {
          return false; // Ignora cobranças inválidas
        }

        // Verifica campo dataPagamento (pode vir em diferentes formatos)
        const dataPagamento = c.dataPagamento || c.data_pagamento || c.dataPagamentoReal || c.data_pagamento_real;
        
        // Se tem data de pagamento válida (não vazia, não null, não undefined), está pago (exclui)
        if (dataPagamento !== null && dataPagamento !== undefined && dataPagamento !== '' && String(dataPagamento).trim() !== '') {
          return false;
        }

        // Verificação adicional: status indica pago? (mais flexível)
        const statusDescricao = (c.statusDescricao || c.status_descricao || c.status || '').toLowerCase();
        const statusNormalizado = statusDescricao.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        const explicitamentePendente = /\b(?:nao pago|em aberto|pendente)\b/.test(statusNormalizado);
        // Só exclui se o status claramente indica pago
        if (!explicitamentePendente && /\b(?:pago|quitado|liquidado)\b/.test(statusNormalizado)) {
          return false; // Status indica pago, exclui
        }
        
        // Não exclui por "cancelado" pois pode ser cancelado mas ainda pendente de pagamento

        // Se passou nas verificações, é não paga
        return true;
      });
      
      if (cobrancasPendentes.length === 0) {
        await this.sendTextUnread(number, '✅ Nenhuma cobrança pendente encontrada.\n\nVocê está em dia! 🎉');
        this.pagamentoState.delete(number);
        return await this.sendVoltarMenu(number);
      }

      // Ordena cobranças pendentes por data de vencimento (mais antigas primeiro)
      cobrancasPendentes.sort((a, b) => {
        const dataVencA = a.dataVencimento || a.data_vencimento || a.vencimento;
        const dataVencB = b.dataVencimento || b.data_vencimento || b.vencimento;
        
        // Se uma não tem data, coloca no final
        if (!dataVencA && !dataVencB) return 0;
        if (!dataVencA) return 1;
        if (!dataVencB) return -1;
        
        // Converte para Date e compara
        const dateA = new Date(dataVencA);
        const dateB = new Date(dataVencB);
        
        return dateA.getTime() - dateB.getTime(); // Ordem crescente (mais antiga primeiro)
      });

      // Salva estado e mostra cobranças (inclui nome do cliente e tipo do serviço no estado)
      const nomeCliente = cliente.nome || cliente.razaoSocial || 'Cliente';
      this.pagamentoState.set(number, {
        etapa: 'cobranca',
        clienteId: cliente.id,
        servicosId: servico.id,
        tipoServico: tipoServico,
        cpf: cpf,
        nomeCliente: nomeCliente,
        cobrancas: cobrancasPendentes
      });

      // Mostra cobranças disponíveis com nome do cliente
      let mensagem = `💰 *Cobranças Pendentes*\n\n`;
      mensagem += `👤 *Cliente:* ${nomeCliente}\n\n`;
      
      cobrancasPendentes.forEach((cob, index) => {
        // Pega data de vencimento (pode vir em diferentes formatos)
        const dataVencimento = cob.dataVencimento || cob.data_vencimento || cob.vencimento;
        const vencimento = dataVencimento 
          ? new Date(dataVencimento).toLocaleDateString('pt-BR')
          : 'Não informado';
        
        const descricao = cob.descricao || cob.descricaoServico || 'Cobrança';
        const valor = parseFloat(cob.valor || 0).toFixed(2).replace('.', ',');
        
        mensagem += `*${index + 1}.* ${descricao}\n`;
        mensagem += `   💵 R$ ${valor}\n`;
        mensagem += `   Vencimento: ${vencimento}\n\n`;
      });

      mensagem += `Escolha uma opção para pagar:`;

      const menuData = {
        type: 'button',
        text: mensagem,
        footerText: 'ZC NET',
        choices: []
      };

      // Adiciona opções de cobranças (máximo 3 primeiras) com data de vencimento
      const cobrancasParaMenu = cobrancasPendentes.slice(0, 3);
      cobrancasParaMenu.forEach((cob, index) => {
        const valorFormatado = parseFloat(cob.valor).toFixed(2).replace('.', ',');
        // Pega data de vencimento para exibir na opção
        const dataVencimento = cob.dataVencimento || cob.data_vencimento || cob.vencimento;
        const vencimento = dataVencimento 
          ? new Date(dataVencimento).toLocaleDateString('pt-BR')
          : 'Data não informada';
        
        menuData.choices.push(`R$ ${valorFormatado} - Venc: ${vencimento}|cobranca_${index}`);
      });

      menuData.choices.push('Voltar ao Menu|menu');
      menuData.readchat = false;
      menuData.readmessages = false;

      try {
        const result = await this.wa.sendMenu(number, menuData);
        await this.wa.setChatRead(number, false);
        return result;
      } catch (error) {
        // Fallback para texto
        let texto = mensagem + '\n\n';
        cobrancasParaMenu.forEach((cob, index) => {
          const valorFormatado = parseFloat(cob.valor).toFixed(2).replace('.', ',');
          const dataVencimento = cob.dataVencimento || cob.data_vencimento || cob.vencimento;
          const vencimento = dataVencimento 
            ? new Date(dataVencimento).toLocaleDateString('pt-BR')
            : 'Data não informada';
          texto += `*${index + 1}* - Pagar R$ ${valorFormatado} - Venc: ${vencimento}\n`;
        });
        texto += `*0* - Voltar ao Menu`;
        
        await this.sendTextUnread(number, texto);
        return await this.sendVoltarMenu(number);
      }

    } catch (error) {
      await this.sendTextUnread(number, '❌ Erro ao consultar pagamentos. Por favor, tente novamente mais tarde.');
      this.pagamentoState.delete(number);
      return await this.sendVoltarMenu(number);
    }
  }

  async processarVerificacaoPagamento(number, cpf) {
    const state = this.pagamentoState.get(number);
    if (!state) return;

    const cpfLimpo = String(cpf).replace(/\D/g, '');
    if (cpfLimpo.length !== 11) {
      await this.sendTextUnread(
        number,
        'O CPF precisa ter 11 números. Envie novamente ou digite *menu* para cancelar.',
      );
      return;
    }

    if (!this.paymentsApi) {
      this.pagamentoState.delete(number);
      await this.sendTextUnread(number, 'A consulta de pagamentos está temporariamente indisponível. Tente novamente mais tarde.');
      return;
    }

    await this.sendTextUnread(number, '🔍 Vou consultar as baixas registradas no sistema. Isso não valida comprovantes enviados por foto ou arquivo.');

    try {
      const cliente = await this.paymentsApi.buscarClientePorCpf(cpfLimpo);
      if (!cliente) {
        await this.sendTextUnread(number, 'Não localizei um cadastro com esse CPF. Confira os números e tente novamente, ou fale com nossa equipe no próximo horário de atendimento.');
        return;
      }

      const servicos = await this.paymentsApi.listarServicos(cliente.id);
      if (!Array.isArray(servicos) || servicos.length === 0) {
        this.pagamentoState.delete(number);
        await this.sendTextUnread(number, 'Não encontrei serviços vinculados a esse cadastro para verificar o pagamento. Fale com nossa equipe no próximo horário de atendimento.');
        return;
      }

      const cobrancas = [];
      for (const servico of servicos) {
        const resultado = await this.paymentsApi.listarCobrancas(cliente.id, servico.id);
        if (!Array.isArray(resultado)) {
          throw new Error('A API do ZCNET retornou uma lista de cobranças inválida.');
        }
        cobrancas.push(...resultado);
      }

      this.pagamentoState.delete(number);
      if (cobrancas.some(cobrancaEstaPaga)) {
        await this.sendTextUnread(
          number,
          'Encontrei ao menos uma cobrança marcada como paga no seu cadastro. Isso não confirma necessariamente um comprovante específico ou uma fatura recente. Se sua conexão ainda não voltou, reinicie o modem e o roteador e aguarde alguns minutos; se continuar sem acesso, fale com nossa equipe no próximo dia útil.',
        );
      } else {
        await this.sendTextUnread(
          number,
          'Ainda não encontrei uma baixa confirmada para as cobranças do seu cadastro. Um comprovante enviado aqui não permite confirmar nem dar baixa automaticamente. Guarde o comprovante e fale com nossa equipe no próximo horário de atendimento; no fim de semana, no próximo dia útil. Não faça outro pagamento antes de confirmar a situação.',
        );
      }
      return await this.sendVoltarMenu(number);
    } catch (error) {
      console.error('Falha ao consultar baixas de pagamento:', error?.response?.status || error?.name || 'erro');
      await this.sendTextUnread(number, 'Não consegui concluir a consulta agora e não confirmei nenhuma baixa. Tente novamente mais tarde ou fale com nossa equipe no próximo horário de atendimento.');
    }
  }

  /**
   * Processa escolha de cobrança e mostra opções de pagamento
   */
  async processarEscolhaCobranca(number, text) {
    const state = this.pagamentoState.get(number);
    if (!state || !state.cobrancas) {
      this.pagamentoState.delete(number);
      return await this.handleFatura(number, '');
    }

    // Extrai índice da cobrança
    let cobrancaIndex = -1;
    if (text.startsWith('cobranca_')) {
      cobrancaIndex = parseInt(text.replace('cobranca_', ''));
    } else if (text.match(/^\d+$/)) {
      cobrancaIndex = parseInt(text) - 1;
    }

    if (cobrancaIndex < 0 || cobrancaIndex >= state.cobrancas.length) {
      await this.sendTextUnread(number, '❌ Opção inválida. Por favor, escolha uma das opções disponíveis.');
      return;
    }

    const cobranca = state.cobrancas[cobrancaIndex];
    
    // Atualiza o estado mantendo todos os dados anteriores
    state.cobrancaId = cobranca.id;
    state.etapa = 'pagamento';
    
    // Atualiza o estado no Map explicitamente
    this.pagamentoState.set(number, state);

    // Busca formas de pagamento disponíveis
    try {
      const tipoServico = state.tipoServico || 'INTERNET';
      const formasPagamento = await this.paymentsApi.listarFormasPagamento(state.clienteId, state.servicosId, tipoServico);
      
      const valorFormatado = parseFloat(cobranca.valor).toFixed(2).replace('.', ',');
      // Pega data de vencimento (pode vir em diferentes formatos)
      const dataVencimento = cobranca.dataVencimento || cobranca.data_vencimento || cobranca.vencimento;
      const vencimento = dataVencimento 
        ? new Date(dataVencimento).toLocaleDateString('pt-BR')
        : 'Data não informada';
      
      const nomeCliente = state.nomeCliente || 'Cliente';

      let mensagem = `*Pagamento*\n\n`;
      mensagem += `👤 *Cliente:* ${nomeCliente}\n`;
      mensagem += `*Cobrança:* ${cobranca.descricao || cobranca.descricaoServico || 'Cobrança'}\n`;
      mensagem += `*Valor:* R$ ${valorFormatado}\n`;
      mensagem += `*Vencimento:* ${vencimento}\n\n`;
      mensagem += `Escolha a forma de pagamento:`;

      const menuData = {
        type: 'button',
        text: mensagem,
        footerText: 'ZC NET',
        choices: []
      };

      // Adiciona opções de pagamento baseado nas formas disponíveis
      // Garante que formasPagamento é um array
      const formasArray = Array.isArray(formasPagamento) ? formasPagamento : [];
      
      // Verifica se tem PIX (pode vir como string ou objeto)
      const temPix = formasArray.includes('PIX') || 
                     formasArray.includes('pix') ||
                     formasArray.some(f => {
                       if (typeof f === 'string') return f.toUpperCase().includes('PIX');
                       if (typeof f === 'object' && f !== null) {
                         return (f.tipo || f.nome || f.forma || '').toUpperCase().includes('PIX');
                       }
                       return false;
                     });
      
      // Verifica se tem BOLETO (pode vir como string ou objeto)
      const temBoleto = formasArray.includes('BOLETO') || 
                        formasArray.includes('boleto') ||
                        formasArray.some(f => {
                          if (typeof f === 'string') return f.toUpperCase().includes('BOLETO');
                          if (typeof f === 'object' && f !== null) {
                            return (f.tipo || f.nome || f.forma || '').toUpperCase().includes('BOLETO');
                          }
                          return false;
                        });
      
      if (temPix) {
        menuData.choices.push('Pagar com PIX|pix');
      }
      if (temBoleto) {
        menuData.choices.push('📄 Gerar Boleto|boleto');
      }
      
      // Se não encontrou nenhuma forma, oferece pelo menos PIX e BOLETO como padrão
      if (!temPix && !temBoleto) {
        menuData.choices.push('Pagar com PIX|pix');
        menuData.choices.push('📄 Gerar Boleto|boleto');
      }
      
      menuData.choices.push('Voltar ao Menu|menu');
      menuData.readchat = false;
      menuData.readmessages = false;

      try {
        const result = await this.wa.sendMenu(number, menuData);
        await this.wa.setChatRead(number, false);
        return result;
      } catch (error) {
        // Fallback
        let texto = mensagem + '\n\n';
        texto += `*1* - Pagar com PIX\n`;
        texto += `*2* - 📄 Gerar Boleto\n`;
        texto += `*0* - Voltar ao Menu`;
        await this.sendTextUnread(number, texto);
        return await this.sendVoltarMenu(number);
      }

    } catch (error) {
      await this.sendTextUnread(number, '❌ Erro ao carregar formas de pagamento.');
      this.pagamentoState.delete(number);
      return await this.sendVoltarMenu(number);
    }
  }

  /**
   * Processa pagamento PIX
   */
  async processarPagamentoPix(number) {
    const state = this.pagamentoState.get(number);
    
    // Verifica se tem estado válido com clienteId e servicosId
    if (!state || !state.clienteId || !state.servicosId) {
      this.pagamentoState.delete(number);
      return await this.handleFatura(number, '');
    }

    // Se não tem cobrancaId mas tem cobranças disponíveis, verifica se pode usar a primeira
    if (!state.cobrancaId && state.cobrancas && state.cobrancas.length > 0) {
      // Se tem apenas uma cobrança, usa ela automaticamente
      if (state.cobrancas.length === 1) {
        state.cobrancaId = state.cobrancas[0].id;
      } else {
        // Se tem múltiplas cobranças, precisa escolher uma - mostra menu de cobranças
        let mensagem = `💰 *Escolha uma cobrança para pagar com PIX*\n\n`;
        mensagem += `👤 *Cliente:* ${state.nomeCliente || 'Cliente'}\n\n`;
        
        state.cobrancas.forEach((cob, index) => {
          const dataVencimento = cob.dataVencimento || cob.data_vencimento || cob.vencimento;
          const vencimento = dataVencimento 
            ? new Date(dataVencimento).toLocaleDateString('pt-BR')
            : 'Não informado';
          const descricao = cob.descricao || cob.descricaoServico || 'Cobrança';
          const valor = parseFloat(cob.valor || 0).toFixed(2).replace('.', ',');
          
          mensagem += `*${index + 1}.* ${descricao}\n`;
          mensagem += `   💵 R$ ${valor}\n`;
          mensagem += `   Vencimento: ${vencimento}\n\n`;
        });
        
        mensagem += `Escolha uma opção:`;
        
        const menuData = {
          type: 'button',
          text: mensagem,
          footerText: 'ZC NET',
          choices: []
        };
        
        // Adiciona opções de cobranças (máximo 3 primeiras)
        const cobrancasParaMenu = state.cobrancas.slice(0, 3);
        cobrancasParaMenu.forEach((cob, index) => {
          const valorFormatado = parseFloat(cob.valor).toFixed(2).replace('.', ',');
          const dataVencimento = cob.dataVencimento || cob.data_vencimento || cob.vencimento;
          const vencimento = dataVencimento 
            ? new Date(dataVencimento).toLocaleDateString('pt-BR')
            : 'Data não informada';
          
          menuData.choices.push(`R$ ${valorFormatado} - Venc: ${vencimento}|cobranca_${index}`);
        });
        
        menuData.choices.push('Voltar ao Menu|menu');
        
        await this.sendMenuUnread(number, menuData);
        return;
      }
    }

    // Se ainda não tem cobrancaId após tentar resolver, mostra mensagem
    if (!state.cobrancaId) {
      await this.sendTextUnread(number, '⚠️ Nenhuma cobrança disponível para gerar o PIX.');
      this.pagamentoState.delete(number);
      return await this.sendVoltarMenu(number);
    }

    try {
      await this.sendTextUnread(number, '⏳ Gerando o PIX...');

      const { pixPayload, valor } = await this.obterDadosPix(state);

      if (!pixPayload || pixPayload.length < 20) {
        await this.sendTextUnread(number, '❌ PIX não disponível para esta cobrança. Tente o boleto ou fale com o atendimento.');
        this.pagamentoState.delete(number);
        return await this.sendVoltarMenu(number);
      }

      const valorFormatado = parseFloat(valor || 0).toFixed(2).replace('.', ',');
      await this.enviarPixParaCliente(number, pixPayload, valorFormatado);

      this.pagamentoState.delete(number);
      return await this.sendVoltarMenu(number);

    } catch (error) {
      await this.sendTextUnread(number, '❌ Erro ao gerar QR Code PIX. Por favor, tente novamente.');
      this.pagamentoState.delete(number);
      return await this.sendVoltarMenu(number);
    }
  }

  /**
   * Processa geração de boleto
   */
  async processarBoleto(number) {
    const state = this.pagamentoState.get(number);
    
    // Verifica se tem estado válido
    if (!state) {
      return await this.handleFatura(number, '');
    }

    // Se não tem cobrancaId, mas está na etapa 'cobranca', precisa escolher uma cobrança primeiro
    if (!state.cobrancaId && state.etapa === 'cobranca') {
      await this.sendTextUnread(number, '❌ Por favor, escolha uma cobrança para gerar o boleto.');
      return;
    }

    // Se não tem cobrancaId e não está na etapa correta, volta para início
    if (!state.cobrancaId) {
      this.pagamentoState.delete(number);
      return await this.handleFatura(number, '');
    }

    // Verifica se tem dados necessários
    if (!state.clienteId || !state.servicosId) {
      this.pagamentoState.delete(number);
      return await this.handleFatura(number, '');
    }

    try {
      await this.sendTextUnread(number, '⏳ Gerando boleto e PIX...');

      // Gera PDF do boleto
      const pdf = await this.paymentsApi.gerarPdfBoleto(state.clienteId, state.servicosId, state.cobrancaId);
      
      if (!pdf) {
        await this.sendTextUnread(number, '❌ Erro ao gerar boleto. Tente novamente mais tarde.');
        this.pagamentoState.delete(number);
        return await this.sendVoltarMenu(number);
      }

      const cobranca = this.buscarCobrancaNoEstado(state);
      const valorFormatado = parseFloat(cobranca?.valor || cobranca?.valorParaPagamento || 0)
        .toFixed(2)
        .replace('.', ',');

      // Envia APENAS o PDF do boleto como documento
      try {
        // Envia o PDF do boleto como documento (SEM caption/mensagem)
        let pdfBase64 = null;
        
        // Verifica diferentes formatos de retorno do PDF
        if (typeof pdf === 'string') {
          // Se retornar direto como string base64
          pdfBase64 = pdf;
        } else if (pdf && pdf.base64) {
          pdfBase64 = pdf.base64;
        } else if (pdf && pdf.pdf) {
          pdfBase64 = pdf.pdf;
        } else if (pdf && pdf.data) {
          pdfBase64 = pdf.data;
        }
        
        if (pdfBase64) {
          const pdfDataUri = pdfBase64.startsWith('data:') 
            ? pdfBase64 
            : `data:application/pdf;base64,${pdfBase64}`;
          
          // Envia PDF SEM caption (vazio)
          await this.wa.sendMedia(
            number,
            'document',
            pdfDataUri,
            '',
            { docName: `boleto_${state.cobrancaId}.pdf` }
          );
        } else if (pdf && pdf.url) {
          // Envia PDF SEM caption (vazio)
          await this.wa.sendMedia(
            number,
            'document',
            pdf.url,
            '',
            { docName: `boleto_${state.cobrancaId}.pdf` }
          );
        } else {
          await this.sendTextUnread(number, '❌ Erro: PDF do boleto não disponível. Por favor, tente novamente.');
          this.pagamentoState.delete(number);
          return await this.sendVoltarMenu(number);
        }

        // Envia mensagem separada após o PDF
        const mensagem = `📄 *Boleto Gerado!*

💰 *Valor:* R$ ${valorFormatado}

✅ Após o pagamento sua rede será liberada automaticamente

🔧 Caso não volte a conexão, reinicie os equipamentos`;

        await this.sendTextUnread(number, mensagem);

        this.pagamentoState.delete(number);
        return await this.sendVoltarMenu(number);
      } catch (error) {
        await this.sendTextUnread(number, '❌ Erro ao enviar boleto. Por favor, tente novamente.');
        this.pagamentoState.delete(number);
        return await this.sendVoltarMenu(number);
      }
      
      this.pagamentoState.delete(number);
      return await this.sendVoltarMenu(number);

    } catch (error) {
      await this.sendTextUnread(number, '❌ Erro ao gerar boleto. Por favor, tente novamente.');
      // Não deleta o estado em caso de erro, para permitir tentar novamente
      return await this.sendVoltarMenu(number);
    }
  }

  /**
   * Resposta para comando desconhecido
   */
  async sendUnknownCommand(number) {
    const response = `❓ Não entendi o comando. 

Digite *MENU* ou *OI* para ver as opções disponíveis.`;

    await this.sendTextUnread(number, response);
    // Envia botão para voltar ao menu
    return await this.sendVoltarMenu(number);
  }
}


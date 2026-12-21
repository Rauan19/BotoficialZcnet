import express from 'express';
import dotenv from 'dotenv';
import { timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EvolutionClient, parseWebhook } from './src/evolution.js';
import { BotHandlers } from './src/handlers.js';
import { ZcnetApiClient } from './src/zcnet-api.js';
import { ClaudeHaikuAgent } from './src/claude-haiku-agent.js';
import { WhisperCppTranscriber } from './src/audio-transcriber.js';
import {
  BusinessHoursStore,
  isWithinBusinessHours,
  validateBusinessHours,
} from './src/business-hours.js';

const BOT_DIR = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(BOT_DIR, '.env') });

const app = express();
app.use(express.json({ limit: '10mb' }));

// Evolution API
const EVOLUTION_URL = process.env.EVOLUTION_URL;
const EVOLUTION_API_KEY = process.env.EVOLUTION_API_KEY;
// Opcional: instância padrão quando o webhook não informar a instância
const EVOLUTION_INSTANCE = process.env.EVOLUTION_INSTANCE || null;
// Opcional: só atende estas instâncias (separadas por vírgula). Vazio = todas que chamarem o webhook.
// Útil quando há dois bots na mesma Evolution, cada um com seus aparelhos.
const ALLOWED_INSTANCES = (process.env.EVOLUTION_INSTANCES || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
// Opcional: atende toda instância que começa com este prefixo (mesmo prefixo do painel, ex.: zc_)
const INSTANCE_PREFIX = process.env.EVOLUTION_INSTANCE_PREFIX || '';
const PORT = process.env.PORT || 3020;
const scheduleFile = process.env.BOT_SCHEDULE_PATH
  ? path.resolve(BOT_DIR, process.env.BOT_SCHEDULE_PATH)
  : path.join(BOT_DIR, 'data', 'business-hours.json');
const businessHours = new BusinessHoursStore(scheduleFile);
const scheduleAdminPassword = process.env.BOT_SCHEDULE_ADMIN_PASSWORD || '';

const isAllowedInstance = (name) =>
  (!ALLOWED_INSTANCES.length && !INSTANCE_PREFIX) ||
  ALLOWED_INSTANCES.includes(name) ||
  (INSTANCE_PREFIX !== '' && name.startsWith(INSTANCE_PREFIX));

if (!EVOLUTION_URL || !EVOLUTION_API_KEY) {
  console.error('Defina EVOLUTION_URL e EVOLUTION_API_KEY no .env');
  process.exit(1);
}

const ZCNET_API_URL = process.env.ZCNET_API_URL;
const ZCNET_BOT_API_TOKEN = process.env.ZCNET_BOT_API_TOKEN;

if (!ZCNET_API_URL || !ZCNET_BOT_API_TOKEN) {
  console.error('Defina ZCNET_API_URL e ZCNET_BOT_API_TOKEN no .env');
  process.exit(1);
}

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
if (!ANTHROPIC_API_KEY) {
  console.error('Defina ANTHROPIC_API_KEY no .env para habilitar o agente Haiku');
  process.exit(1);
}

const evolution = new EvolutionClient(EVOLUTION_URL, EVOLUTION_API_KEY, EVOLUTION_INSTANCE);
const zcnetApi = new ZcnetApiClient(ZCNET_API_URL, ZCNET_BOT_API_TOKEN);
const haikuAgent = new ClaudeHaikuAgent(ANTHROPIC_API_KEY, {
  model: process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
});
const audioTranscriber = new WhisperCppTranscriber();
const botHandlers = new BotHandlers(
  evolution,
  zcnetApi,
  haikuAgent,
  () => new Date(),
  process.env.ZCNET_SALES_WHATSAPP,
  audioTranscriber,
);

app.get('/', (req, res) => {
  res.json({
    status: 'online',
    service: 'Bot Provedor Evolution',
    allowedInstances: ALLOWED_INSTANCES.length || INSTANCE_PREFIX ? { names: ALLOWED_INSTANCES, prefix: INSTANCE_PREFIX } : 'todas',
    timestamp: new Date().toISOString()
  });
});

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function requireScheduleAdmin(req, res, next) {
  if (scheduleAdminPassword.length < 16) {
    return res.status(503).json({
      success: false,
      error: 'Configure BOT_SCHEDULE_ADMIN_PASSWORD com pelo menos 16 caracteres no .env.',
    });
  }

  const authorization = req.get('authorization') || '';
  const match = /^Basic\s+(.+)$/i.exec(authorization);
  let username = '';
  let password = '';
  if (match) {
    const decoded = Buffer.from(match[1], 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator >= 0) {
      username = decoded.slice(0, separator);
      password = decoded.slice(separator + 1);
    }
  }

  if (username !== 'admin' || !safeEqual(password, scheduleAdminPassword)) {
    res.set('WWW-Authenticate', 'Basic realm="Horários do bot", charset="UTF-8"');
    return res.status(401).send('Autenticação administrativa necessária.');
  }

  return next();
}

app.get('/admin/horarios', requireScheduleAdmin, (_req, res) => {
  res.sendFile(path.join(BOT_DIR, 'public', 'business-hours.html'));
});

app.get('/admin/api/horarios', requireScheduleAdmin, (_req, res) => {
  res.json(businessHours.get());
});

app.put('/admin/api/horarios', requireScheduleAdmin, (req, res) => {
  let schedule;
  try {
    schedule = validateBusinessHours(req.body);
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }

  try {
    res.json(businessHours.save(schedule));
  } catch (error) {
    console.error('Erro ao salvar horários do bot:', error.message);
    res.status(500).json({ success: false, error: 'Não foi possível salvar os horários.' });
  }
});

// Instâncias da Evolution e se estão conectadas
app.get('/status', async (req, res) => {
  try {
    res.json({ success: true, instances: await evolution.getStatus() });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Evita processar a mesma mensagem duas vezes (a Evolution pode reenviar)
const processedMessages = new Map();
const CACHE_TTL = 60000;
setInterval(() => {
  const now = Date.now();
  for (const [key, timestamp] of processedMessages.entries()) {
    if (now - timestamp > CACHE_TTL) processedMessages.delete(key);
  }
}, 60000);

// Webhook da Evolution (evento MESSAGES_UPSERT)
app.post('/webhook', async (req, res) => {
  // Responde logo: a Evolution não precisa esperar o bot terminar de conversar.
  res.status(200).json({ success: true });

  try {
    const msg = parseWebhook(req.body);
    if (!msg) return;

    if (!isAllowedInstance(msg.instance)) return;

    const dedupeKey = `${msg.instance}:${msg.messageId ?? `${msg.remoteJid}:${Date.now()}`}`;
    if (processedMessages.has(dedupeKey)) return;
    processedMessages.set(dedupeKey, Date.now());

    const schedule = businessHours.get();
    if (!isWithinBusinessHours(schedule)) return;

    // Tudo que o handler enviar daqui sai pela instância que recebeu a mensagem.
    botHandlers.haikuAgent = schedule.aiEnabled ? haikuAgent : null;
    await evolution.runWithContext({ instance: msg.instance, replyTo: msg.replyTo }, () =>
      botHandlers.handleMessage({
        from: msg.remoteJid,
        body: msg.buttonId || msg.text,
        text: (msg.buttonId || msg.text).toLowerCase(),
        buttonOrListid: msg.buttonId,
        senderName: msg.senderName,
        audioMessage: msg.audioMessage,
      })
    );
  } catch (error) {
    console.error('Erro ao processar webhook:', error.message);
  }
});

// Mensagem de teste: POST /send-test { instance?, number, message }
app.post('/send-test', async (req, res) => {
  try {
    const { instance, number, message } = req.body;
    if (!number || !message) {
      return res.status(400).json({ success: false, error: 'Número e mensagem são obrigatórios' });
    }
    const result = await evolution.runWithContext({ instance: instance || EVOLUTION_INSTANCE, replyTo: String(number) }, () =>
      evolution.sendText(number, message)
    );
    res.json({ success: true, result });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`Bot rodando na porta ${PORT}`);
  console.log(`Evolution: ${EVOLUTION_URL}`);
  console.log(`Instâncias atendidas: nomes=[${ALLOWED_INSTANCES.join(', ')}] prefixo=${INSTANCE_PREFIX || '-'}`);
});

process.on('unhandledRejection', (error) => {
  console.error('unhandledRejection:', error?.message || error);
});

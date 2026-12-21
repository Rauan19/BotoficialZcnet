import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const DAYS = [
  { key: 'mon', label: 'Segunda-feira', weekday: 'Monday' },
  { key: 'tue', label: 'Terça-feira', weekday: 'Tuesday' },
  { key: 'wed', label: 'Quarta-feira', weekday: 'Wednesday' },
  { key: 'thu', label: 'Quinta-feira', weekday: 'Thursday' },
  { key: 'fri', label: 'Sexta-feira', weekday: 'Friday' },
  { key: 'sat', label: 'Sábado', weekday: 'Saturday' },
  { key: 'sun', label: 'Domingo', weekday: 'Sunday' },
];

const WEEKDAY_INDEX = new Map(DAYS.map(({ weekday }, index) => [weekday, index]));
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export const DEFAULT_BUSINESS_HOURS = Object.freeze({
  enabled: false,
  aiEnabled: true,
  timezone: 'America/Sao_Paulo',
  days: Object.freeze({
    mon: Object.freeze({ enabled: true, start: '09:00', end: '17:00' }),
    tue: Object.freeze({ enabled: true, start: '09:00', end: '17:00' }),
    wed: Object.freeze({ enabled: true, start: '09:00', end: '17:00' }),
    thu: Object.freeze({ enabled: true, start: '09:00', end: '17:00' }),
    fri: Object.freeze({ enabled: true, start: '09:00', end: '17:00' }),
    sat: Object.freeze({ enabled: false, start: '09:00', end: '17:00' }),
    sun: Object.freeze({ enabled: false, start: '09:00', end: '17:00' }),
  }),
});

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function validateBusinessHours(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Configuração de horário inválida.');
  }
  if (typeof input.enabled !== 'boolean') {
    throw new Error('Informe se o controle de horário está ativado.');
  }
  if (input.aiEnabled != null && typeof input.aiEnabled !== 'boolean') {
    throw new Error('Informe se o agente de IA está ativado.');
  }
  if (!input.days || typeof input.days !== 'object' || Array.isArray(input.days)) {
    throw new Error('Configure os horários de cada dia.');
  }

  const days = {};
  for (const { key } of DAYS) {
    const day = input.days[key];
    if (!day || typeof day !== 'object' || typeof day.enabled !== 'boolean') {
      throw new Error(`Configuração inválida para ${key}.`);
    }
    if (
      typeof day.start !== 'string' ||
      typeof day.end !== 'string' ||
      !TIME_PATTERN.test(day.start) ||
      !TIME_PATTERN.test(day.end)
    ) {
      throw new Error(`Informe horários válidos para ${key}.`);
    }
    if (day.enabled && day.start === day.end) {
      throw new Error(`O início e o fim não podem ser iguais em ${key}.`);
    }
    days[key] = { enabled: day.enabled, start: day.start, end: day.end };
  }

  return {
    enabled: input.enabled,
    aiEnabled: input.aiEnabled ?? true,
    timezone: 'America/Sao_Paulo',
    days,
  };
}

function timeInMinutes(time) {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

function localTime(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return {
    weekday: WEEKDAY_INDEX.get(values.weekday),
    minutes: Number(values.hour) * 60 + Number(values.minute),
  };
}

export function isWithinBusinessHours(schedule, date = new Date()) {
  if (!schedule.enabled) return true;

  const { weekday, minutes } = localTime(date, schedule.timezone);
  const currentDay = DAYS[weekday]?.key;
  if (!currentDay) return false;

  const today = schedule.days[currentDay];
  if (today.enabled) {
    const start = timeInMinutes(today.start);
    const end = timeInMinutes(today.end);
    if (start < end && minutes >= start && minutes < end) return true;
    if (start > end && minutes >= start) return true;
  }

  const previousDay = DAYS[(weekday + DAYS.length - 1) % DAYS.length].key;
  const previous = schedule.days[previousDay];
  if (!previous.enabled) return false;

  const previousStart = timeInMinutes(previous.start);
  const previousEnd = timeInMinutes(previous.end);
  return previousStart > previousEnd && minutes < previousEnd;
}

export class BusinessHoursStore {
  constructor(filePath) {
    this.filePath = path.resolve(filePath);
    this.schedule = this.load();
  }

  load() {
    try {
      return validateBusinessHours(JSON.parse(readFileSync(this.filePath, 'utf8')));
    } catch (error) {
      if (error.code === 'ENOENT') return clone(DEFAULT_BUSINESS_HOURS);
      throw new Error(`Não foi possível carregar os horários do bot: ${error.message}`);
    }
  }

  get() {
    return clone(this.schedule);
  }

  save(input) {
    const schedule = validateBusinessHours(input);
    const directory = path.dirname(this.filePath);
    mkdirSync(directory, { recursive: true });

    const temporaryPath = `${this.filePath}.${process.pid}.tmp`;
    try {
      writeFileSync(temporaryPath, `${JSON.stringify(schedule, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(temporaryPath, this.filePath);
    } catch (error) {
      throw new Error(`Não foi possível salvar os horários do bot: ${error.message}`);
    }

    this.schedule = schedule;
    return this.get();
  }
}

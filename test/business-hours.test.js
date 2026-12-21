import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BusinessHoursStore,
  DEFAULT_BUSINESS_HOURS,
  isWithinBusinessHours,
  validateBusinessHours,
} from '../src/business-hours.js';

function scheduleWithMondayOvernight() {
  const schedule = structuredClone(DEFAULT_BUSINESS_HOURS);
  schedule.enabled = true;
  schedule.days.mon = { enabled: true, start: '17:30', end: '07:20' };
  return schedule;
}

test('allows an overnight schedule to continue into the following weekday', () => {
  const schedule = scheduleWithMondayOvernight();

  assert.equal(isWithinBusinessHours(schedule, new Date('2026-12-21T17:29:00-03:00')), false);
  assert.equal(isWithinBusinessHours(schedule, new Date('2026-12-21T17:30:00-03:00')), true);
  assert.equal(isWithinBusinessHours(schedule, new Date('2026-12-22T07:19:00-03:00')), true);
  assert.equal(isWithinBusinessHours(schedule, new Date('2026-12-22T07:20:00-03:00')), false);
});

test('does not restrict the bot until the schedule is enabled', () => {
  const schedule = structuredClone(DEFAULT_BUSINESS_HOURS);

  assert.equal(isWithinBusinessHours(schedule, new Date('2026-12-20T03:00:00Z')), true);
});

test('rejects invalid and ambiguous enabled ranges', () => {
  const equalTimes = scheduleWithMondayOvernight();
  equalTimes.days.mon = { enabled: true, start: '07:20', end: '07:20' };
  assert.throws(() => validateBusinessHours(equalTimes), /não podem ser iguais/);

  const invalidTime = scheduleWithMondayOvernight();
  invalidTime.days.mon.start = '25:00';
  assert.throws(() => validateBusinessHours(invalidTime), /horários válidos/);
});

test('persists schedule updates and loads them after creating a new store', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'bot-hours-'));
  const filePath = path.join(directory, 'hours.json');
  try {
    const store = new BusinessHoursStore(filePath);
    const schedule = scheduleWithMondayOvernight();
    schedule.aiEnabled = false;
    store.save(schedule);

    const reloaded = new BusinessHoursStore(filePath);
    assert.deepEqual(reloaded.get(), validateBusinessHours(schedule));
    assert.equal(reloaded.get().aiEnabled, false);
    assert.equal(
      isWithinBusinessHours(reloaded.get(), new Date('2026-12-22T07:19:00-03:00')),
      true,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

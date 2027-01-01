import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Timer } from '../../src/core/timer';
import { clock } from '../../src/core/util';

const golden = JSON.parse(readFileSync(join(process.env.TSVESYNC_ROOT ?? process.cwd(), 'test/fixtures/shared/golden.json'), 'utf8'));
const realNow = clock.now;
let now = 0;
beforeEach(() => { now = 1_000_000; clock.now = () => now; });
afterEach(() => { clock.now = realNow; });

const make = (extra = {}) => new Timer({ timerDuration: 100, action: 'off', ...extra });

describe('Timer matches pyvesync', () => {
  for (const s of golden.timer) {
    it(s.name, () => {
      now = s.now;
      const t: any = new Timer(s.options);
      assert.equal(t.id, s.id);
      assert.equal(t.timerDuration, s.options.timerDuration);
      assert.equal(t.action, s.options.action);
      for (const [i, step] of s.steps.entries()) {
        now = step.now;
        if (step.op !== 'wait') t[step.op]();
        if (!step.expect) continue;
        const got = { timeRemaining: t.timeRemaining, running: t.running, done: t.done, paused: t.paused, status: t.status };
        assert.deepEqual(got, step.expect, `step ${i} (${step.op})`);
      }
    });
  }
});

describe('Timer', () => {
  // Ported from pyvesync tests/test_timer.py
  it('starts at creation time', () => {
    const t = new Timer({ timerDuration: 7200, action: 'off', remaining: 7200 });
    now += 60;
    assert.equal(t.timeRemaining, 7140);
    assert.equal(t.running, true);
  });
  it('defaults to id 1 and the full duration', () => {
    const t = make({ remaining: null });
    assert.equal(t.id, golden.const.constants.DEFAULT_TIMER_ID);
    assert.equal(t.timeRemaining, 100);
    assert.equal(t.status, 'active');
  });
  it('counts from the whole second it was created in', () => {
    now += 0.75;
    const t = make();
    assert.equal(t.timeRemaining, 99);
  });
  it('serializes its public view', () => {
    const t = make({ id: 4 });
    now += 25;
    assert.deepEqual(JSON.parse(JSON.stringify(t)), { id: 4, timerDuration: 100, action: 'off', timeRemaining: 75, status: 'active' });
    t.pause();
    assert.equal(t.toJSON().status, 'paused');
    t.end();
    assert.deepEqual(t.toJSON(), { id: 4, timerDuration: 100, action: 'off', timeRemaining: 0, status: 'done' });
  });
});

import assert from 'node:assert/strict';
import { describe } from 'node:test';
import { Timer } from '../../src/core/timer';
import { clock, type Json } from '../../src/core/util';
import {
  FAMILIES, NOW, OFFLINE_CODE, build, caseId, caseRunner, commandNamed, envelope, errorBody, freezeClock, loaded as loadedRaw, modelsOf,
  ready, run, serve, statusFields, transportError, type KnownIssues, type Model, type RecordedCall, type Rig,
} from '../helpers/devices';

// Known bugs, run as todo. Keys: `<check> <className> <model> [<detail>]`; `*` and `{a,b}` allowed. Delete when fixed.
const KNOWN_ISSUES: KnownIssues = {};

const check = caseRunner(KNOWN_ISSUES);
freezeClock();

/** Drivers whose timer list cannot be read, so refreshTimer() only manages the locally known timer. */
const LOCAL_ONLY: Record<string, string> = {
  VeSyncOutlet7A: 'the 7A timer list is a bare array the transport drops (docs/divergences/outlet.md)',
};

const stale = () => new Timer({ id: 77, timerDuration: 9000, action: 'off', remaining: 8000 });

/** Fixture status with the countdown field set, or null if the model has none. */
function withCountdown(model: Model, left: number): Json | null {
  const body = structuredClone(model.details);
  const inner = statusFields(body);
  if ('timerRemain' in inner) inner.timerRemain = left;
  else if (inner.extension && 'timer_remain' in inner.extension) inner.extension.timer_remain = left;
  else return null;
  return body;
}

/** A loaded device whose next refreshTimer() has to ask the device. */
async function loaded(model: Model): Promise<Rig> {
  const rig = await loadedRaw(model);
  rig.dev._statusTimer = null;
  return rig;
}

async function poll(rig: Rig, left: number): Promise<void> {
  rig.m.answer(withCountdown(rig.model, left));
  assert.equal(await rig.dev.update(), true);
  rig.m.reset();
}

function recordedRead(model: Model): RecordedCall {
  const cmd = commandNamed(model, 'getTimer');
  assert.ok(cmd, 'no recorded getTimer call');
  return cmd.samples[0].step.calls[0];
}

for (const family of FAMILIES) {
  describe(`timers: ${family}`, () => {
    for (const model of modelsOf(family)) {
      const c = (id: string, name: string, fn: () => unknown) => check(caseId(id, model), `${model.model}: ${name}`, fn);
      const probe = build(model).dev;

      if (!probe.supportsTimer || probe.timerInStatus) {
        c('passive', 'refreshTimer() returns the known timer without a request', async () => {
          const { m, dev } = await loaded(model);
          const saved = dev.lastResponse;
          assert.equal(await dev.refreshTimer(), dev.state.timer);
          const t = (dev.state.timer = stale());
          assert.equal(await dev.refreshTimer(), t);
          assert.equal(m.calls.length, 0);
          assert.equal(dev.lastResponse, saved);
        });
        if (!probe.supportsTimer && withCountdown(model, 0)) {
          c('passive-clear', 'a zero countdown in the status clears the timer', async () => {
            const rig = await loadedRaw(model);
            rig.dev.state.timer = stale();
            await poll(rig, 0);
            assert.equal(await rig.dev.refreshTimer(), null);
            assert.equal(rig.m.calls.length, 0);
          });
        }
        if (model.className === 'VeSyncTowerFan') {
          c('passive-advance', 'advances a known timer from the status countdown without a request', async () => {
            const rig = await loadedRaw(model);
            rig.dev.state.timer = stale();
            await poll(rig, 7990);
            const t = await rig.dev.refreshTimer();
            assert.deepEqual([t.id, t.timerDuration, t.timeRemaining], [77, 9000, 7990]);
            await poll(rig, 500);
            assert.equal((await rig.dev.refreshTimer()).timeRemaining, 500);
            assert.equal(rig.m.calls.length, 0);
          });
        }
        continue;
      }

      if (LOCAL_ONLY[model.className]) {
        c('local', 'refreshTimer() keeps a locally set timer until it expires', async () => {
          const cmd = commandNamed(model, 'setTimer')!;
          const rig = await ready(cmd);
          assert.equal(await run(rig, cmd, rig.sample), true);
          const t = rig.dev.state.timer;
          const saved = rig.dev.lastResponse;
          rig.m.reset();
          assert.equal(await rig.dev.refreshTimer(), t);
          assert.equal(rig.dev.lastResponse, saved);
          try {
            clock.now = () => NOW + t.timerDuration + 1;
            assert.equal(await rig.dev.refreshTimer(), null);
            assert.equal(rig.dev.state.timer, null);
          } finally { clock.now = () => NOW; }
          assert.equal(rig.m.calls.length, 0);
        });
        continue;
      }

      if (withCountdown(model, 0)) {
        if (probe.statusLagSeconds > 0) {
          c('hint-lag', 'distrusts a lagging countdown after a local timer change', async () => {
            const rig = await loadedRaw(model);
            await rig.dev.refreshTimer();
            rig.dev.state.timer = stale();
            await poll(rig, 0);
            serve(rig, [recordedRead(model)]);
            assert.ok((await rig.dev.refreshTimer()) instanceof Timer);
            assert.equal(rig.m.calls.length, 1);
            try {
              clock.now = () => NOW + probe.statusLagSeconds + 1;
              await poll(rig, 0);
              assert.equal(await rig.dev.refreshTimer(), null);
              assert.equal(rig.m.calls.length, 0);
            } finally { clock.now = () => NOW; }
          });
          c('hint-lag-early', 'distrusts it also when the change came before the first read or a direct refresh', async () => {
            const early = build(model);
            early.dev.state.timer = stale();
            const direct = await loadedRaw(model);
            await direct.dev.refreshTimer();
            direct.dev.state.timer = stale();
            serve(direct, [recordedRead(model)]);
            assert.ok((await direct.dev.refreshTimer()) instanceof Timer);
            for (const rig of [early, direct]) {
              await poll(rig, 0);
              serve(rig, [recordedRead(model)]);
              assert.ok((await rig.dev.refreshTimer()) instanceof Timer);
              assert.equal(rig.m.calls.length, 1);
            }
          });
        }
        c('hint-none', 'trusts a zero countdown in the status', async () => {
          const rig = await loadedRaw(model);
          rig.dev._seenTimer = rig.dev.state.timer = stale();
          await poll(rig, 0);
          assert.equal(await rig.dev.refreshTimer(), null);
          assert.equal(rig.dev.state.timer, null);
          assert.equal(rig.m.calls.length, 0);
        });
        c('hint-known', 'advances a known timer from the status countdown', async () => {
          const rig = await loadedRaw(model);
          rig.dev._seenTimer = rig.dev.state.timer = stale();
          await poll(rig, 7990);
          const t = await rig.dev.refreshTimer();
          assert.deepEqual([t.id, t.timerDuration, t.timeRemaining], [77, 9000, 7990]);
          assert.equal(rig.m.calls.length, 0);
        });
        c('hint-new', 'looks up an unknown timer seen in the status', async () => {
          const rig = await loadedRaw(model);
          await poll(rig, 500);
          serve(rig, [recordedRead(model)]);
          assert.ok((await rig.dev.refreshTimer()) instanceof Timer);
          assert.equal(rig.m.calls.length, 1);
        });
        c('hint-fallback', 'keeps the status countdown when the lookup fails', async () => {
          const rig = await loadedRaw(model);
          await poll(rig, 500);
          rig.m.answer(errorBody(model));
          const t = await rig.dev.refreshTimer();
          assert.equal(t.timeRemaining, 500);
        });
        c('hint-stale', 'ignores the status countdown after a later timer change', async () => {
          const rig = await loadedRaw(model);
          await poll(rig, 0);
          rig.dev.state.timer = stale();
          serve(rig, [recordedRead(model)]);
          assert.ok((await rig.dev.refreshTimer()) instanceof Timer);
          assert.equal(rig.m.calls.length, 1);
          await poll(rig, 0);
          try {
            clock.now = () => NOW + 120;
            serve(rig, [recordedRead(model)]);
            assert.ok((await rig.dev.refreshTimer()) instanceof Timer);
            assert.equal(rig.m.calls.length, 1);
          } finally { clock.now = () => NOW; }
        });
      }

      c('find', 'finds a running timer', async () => {
        const rig = await loaded(model);
        const call = recordedRead(model);
        const item: Json = statusFields(call.response!).timers[0];
        rig.dev.state.timer = null;
        rig.dev.state.deviceStatus = 'off';
        serve(rig, [call]);
        const t = await rig.dev.refreshTimer();
        assert.equal(rig.dev.state.deviceStatus, 'off', 'reading the timer changed the power state');
        assert.ok(t instanceof Timer, 'no timer returned');
        assert.equal(rig.dev.state.timer, t);
        assert.equal(rig.m.calls.length, 1);
        assert.equal(t.id, Number(item.id ?? item.timerID));
        assert.equal(t.action, 'off');
        assert.ok(t.running, `timer is ${t.status}`);
        assert.ok(t.timeRemaining > 0 && t.timeRemaining <= t.timerDuration);
      });

      c('replace', 'replaces a stale timer with the reported one', async () => {
        const rig = await loaded(model);
        const old = (rig.dev.state.timer = stale());
        serve(rig, [recordedRead(model)]);
        const t = await rig.dev.refreshTimer();
        assert.ok(t instanceof Timer);
        assert.notEqual(t.id, old.id);
      });

      c('clear', 'clears a stale timer', async () => {
        const { m, dev } = await loaded(model);
        const empties: unknown[] = model.protocol === 'v1' ? [[], null] : [[]];
        for (const timers of empties) {
          dev.state.timer = stale();
          m.answer(envelope(model, { timers }));
          assert.equal(await dev.refreshTimer(), null, `timers: ${JSON.stringify(timers)}`);
          assert.equal(dev.state.timer, null);
          assert.equal(m.calls.length, 1);
        }
      });

      c('keep', 'keeps the known timer when the read fails', async () => {
        const { m, dev } = await loaded(model);
        const failures: (Json | null)[] = [errorBody(model), errorBody(model, OFFLINE_CODE, 'device offline'), null, { code: 0, result: null }];
        if (model.protocol === 'v2') failures.push({ code: 0, result: { code: 11000000, msg: 'error', result: {} } });
        for (const body of failures) {
          const t = (dev.state.timer = stale());
          m.answer(body);
          assert.equal(await dev.refreshTimer(), t, JSON.stringify(body));
          assert.equal(dev.state.timer, t);
          assert.equal(dev.state.connectionStatus, 'online');
        }
      });

      c('transport', 'keeps the known timer and rethrows on a transport error', async () => {
        const { m, dev } = await loaded(model);
        const saved = dev.lastResponse;
        const t = (dev.state.timer = stale());
        const err = transportError();
        m.failWith = err;
        await assert.rejects(dev.refreshTimer(), (e) => e === err);
        assert.equal(dev.state.timer, t);
        assert.equal(dev.lastResponse, saved);
      });

      c('restore', 'restores lastResponse', async () => {
        const rig = await loaded(model);
        const saved = rig.dev.lastResponse;
        assert.ok(saved);
        serve(rig, [recordedRead(model)]);
        await rig.dev.refreshTimer();
        assert.equal(rig.dev.lastResponse, saved);
        for (const body of [envelope(model, { timers: [] }), errorBody(model), null]) {
          rig.m.answer(body);
          await rig.dev.refreshTimer();
          assert.equal(rig.dev.lastResponse, saved, JSON.stringify(body));
        }
        rig.dev.lastResponse = null;
        rig.m.answer(errorBody(model));
        await rig.dev.refreshTimer();
        assert.equal(rig.dev.lastResponse, null);
      });

      c('roundtrip', 'a timer set through the driver can be cleared', async () => {
        const cmd = commandNamed(model, 'setTimer');
        assert.ok(cmd, 'no recorded setTimer call');
        const rig = await ready(cmd);
        assert.equal(await run(rig, cmd, rig.sample), true);
        assert.ok(rig.dev.state.timer instanceof Timer);
        assert.ok(rig.dev.state.timer.running, 'a new timer should be running');
        rig.m.answer(model.success);
        assert.equal(await rig.dev.clearTimer(), true);
        assert.equal(rig.dev.state.timer, null);
      });
    }
  });
}

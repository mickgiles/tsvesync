import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseErrorCode } from '../../src/core/errors';
import { isDict, type Json } from '../../src/core/util';
import { contractSuite, diff, rewriteTrace } from '../helpers/contract';

// docs/divergences/fryer.md: an offline code with `result: null` marks the CS158 offline.
const correct = rewriteTrace('CS158 goes offline on an offline code (docs/divergences/fryer.md)', (trace) => {
  if (trace.className !== 'VeSyncAirFryer158') return;
  let forced = false;
  for (const step of trace.steps as Json[]) {
    const r = step.calls[0]?.response;
    step.state ??= {};
    const read = step.method === 'getDetails' || step.method === 'update';
    if (read && !step.error && isDict(r) && 'result' in r && !isDict(r.result)) {
      const info = parseErrorCode(r);
      if (info.code !== 0 && !info.deviceOnline) forced = true;
    } else if ('connectionStatus' in step.state || (!step.error && step.calls.length && isDict(r) && parseErrorCode(r).deviceOnline && (read ? isDict(r.result) : true))) {
      if (forced && !('connectionStatus' in step.state) && !read) step.state.connectionStatus = 'online';
      forced = false;
    }
    if (forced) step.state.connectionStatus = 'offline';
  }
});

contractSuite('fryer', { correct });

it('compares time fields without extra slack', () => {
  for (const key of ['cookSetTime', 'preheatSetTime', 'startTs', 'appointmentTs', 'timeRemaining']) {
    const errors: string[] = [];
    diff({ [key]: 11 }, { [key]: 10 }, 'call[0].body', 1e-6, errors);
    assert.deepEqual(errors, [`call[0].body.${key}: got 11, want 10`]);
  }
});

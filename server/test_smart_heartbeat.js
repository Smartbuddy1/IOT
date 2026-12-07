import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
  isOutgoingCommand,
  extractStatusFromMessage,
  pingMachineStatus,
  sendSetMachineIdAndConfirm,
  invalidateMachineCache,
} from './src/services/mqttService.js';
import {
  runHeartbeatCheck,
  resetHeartbeatMonitorState,
} from './src/services/heartbeatService.js';
import { verifyMachineLiveForPayment } from './src/controllers/transactionController.js';

/**
 * In-memory simulator mimicking the `machines` and `device_live_status` tables
 * over a multi-minute timeline to backtest wave gaps, SIM resets, and power cuts.
 */
function createMockDb(initialMachines) {
  // Each entry: { machine_id, status, ageSeconds }
  const state = initialMachines.map((m) => ({ ...m }));
  const updates = [];

  const dbPool = {
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();

      // Stage 1 query: silent between PING_AFTER_SECONDS and OFFLINE_AFTER_SECONDS
      if (normalized.includes('>= NOW() - INTERVAL ? SECOND')) {
        const [pingAfter, offlineAfter] = params;
        const rows = state
          .filter(
            (m) =>
              !['inactive', 'offline'].includes(m.status) &&
              m.ageSeconds !== null &&
              m.ageSeconds > pingAfter &&
              m.ageSeconds <= offlineAfter
          )
          .map((m) => ({ machine_id: m.machine_id }));
        return [rows];
      }

      // Stage 2 query: beyond OFFLINE_AFTER_SECONDS or missing device_live_status
      if (normalized.includes('< NOW() - INTERVAL ? SECOND')) {
        const [offlineAfter] = params;
        const rows = state
          .filter(
            (m) =>
              !['inactive', 'offline'].includes(m.status) &&
              (m.ageSeconds === null || m.ageSeconds > offlineAfter)
          )
          .map((m) => ({ machine_id: m.machine_id }));
        return [rows];
      }

      // Stage 2 UPDATE machines SET status = 'inactive'
      if (normalized.startsWith("UPDATE machines SET status = 'inactive'")) {
        const [ids] = params;
        updates.push(ids);
        for (const m of state) {
          if (ids.includes(m.machine_id)) {
            m.status = 'inactive';
          }
        }
        return [{ affectedRows: ids.length }];
      }

      // UPI freshness check
      if (normalized.includes('TIMESTAMPDIFF(SECOND')) {
        const [machineId] = params;
        const found = state.find((m) => m.machine_id === machineId);
        return [[{ age_seconds: found ? found.ageSeconds : null }]];
      }

      throw new Error(`Unexpected SQL in mock DB: ${normalized}`);
    },
  };

  return { dbPool, state, updates };
}

test('isOutgoingCommand filters server command echoes but allows PCB telemetry', () => {
  assert.equal(isOutgoingCommand('SBE2T770,status?'), true);
  assert.equal(isOutgoingCommand('SBE2T770,GET_PARAMETERS'), true);
  assert.equal(isOutgoingCommand('SBE2T770,pay_success'), true);
  assert.equal(isOutgoingCommand('SBE2T770,SET_PARAMETERS,ready,Button,0,En,5,3,5,5'), true);
  assert.equal(isOutgoingCommand('SBE2T770,OUTPUT_SET,1,0,0,0,0,0,0,0,0,0,0'), true);
  assert.equal(isOutgoingCommand('901,SET_MACHINE_ID:SBE2T50'), true);

  assert.equal(isOutgoingCommand('SBE2T770,ready'), false);
  assert.equal(isOutgoingCommand('SBE2T770,ready,Button,1,En,6,3,5,5'), false);
  assert.equal(isOutgoingCommand('SBE2T769,busy,Coin,1'), false);
  assert.equal(isOutgoingCommand('SBE2T12,water_low'), false);
  assert.equal(isOutgoingCommand('SBE2T12,maintenance'), false);
});

test('extractStatusFromMessage parses ready, busy, maintenance, and water alerts', () => {
  assert.equal(extractStatusFromMessage('SBE2T770,ready'), 'ready');
  assert.equal(extractStatusFromMessage('SBE2T770,ready,Button,1,En,6,3,5,5'), 'ready');
  assert.equal(extractStatusFromMessage('SBE2T769,busy,Coin,1'), 'busy');
  assert.equal(extractStatusFromMessage('SBE2T46,maintenance'), 'maintenance');
  assert.equal(extractStatusFromMessage('SBE2T11,ready,water_low'), 'water_low');
  assert.equal(extractStatusFromMessage('SBE2T11,water_normal'), 'water_normal');
});

test('NEW_ID confirmation extracts status and invalidateMachineCache runs cleanly', () => {
  const newIdMsg = 'NEW_ID:SBE2T70,SBE2T615,ready,Coin_UPI,5,En,5,5,5,11';
  assert.equal(isOutgoingCommand(newIdMsg), false);
  assert.equal(extractStatusFromMessage(newIdMsg), 'ready');
  assert.doesNotThrow(() => invalidateMachineCache('SBE2T612'));
});

test('pingMachineStatus ignores self-echo and resolves on actual PCB reply', async () => {
  const emitter = new EventEmitter();
  const sent = [];

  const promise = pingMachineStatus('SBE2T774', 500, {
    emitter,
    connectedFn: () => true,
    publishFn: (topic, msg) => {
      sent.push({ topic, msg });
      setTimeout(() => {
        // Simulated broker echo of outgoing command (must be ignored)
        emitter.emit('message', { topic: 'smartbuddy', message: 'SBE2T774,status?' });
        // Simulated reply from another machine (must be ignored)
        emitter.emit('message', { topic: 'smartbuddy', message: 'SBE2T12,busy,Coin,1' });
        // Simulated real PCB reply
        emitter.emit('message', { topic: 'smartbuddy', message: 'SBE2T774,ready' });
      }, 20);
      return true;
    },
  });

  const res = await promise;
  assert.deepEqual(sent, [{ topic: 'smartbuddy', msg: 'SBE2T774,status?' }]);
  assert.equal(res.responded, true);
  assert.equal(res.status, 'ready');
  assert.equal(res.message, 'SBE2T774,ready');
});

test('sendSetMachineIdAndConfirm retries once when first attempt misses and resolves on NEW_ID', async () => {
  const emitter = new EventEmitter();
  let attempts = 0;

  const res = await sendSetMachineIdAndConfirm('SBE2T612', 'SBE2T72', {
    timeoutMs: 60,
    retryDelayMs: 20,
    emitter,
    connectedFn: () => true,
    publishFn: (_topic, msg) => {
      attempts += 1;
      assert.equal(msg, 'SBE2T612,SET_MACHINE_ID:SBE2T72');
      if (attempts === 2) {
        setTimeout(() => {
          emitter.emit('message', {
            topic: 'smartbuddy',
            message: 'NEW_ID:SBE2T72,SBE2T612,ready,Coin_UPI,5,En,5,5,11,11',
          });
        }, 15);
      }
      return true;
    },
  });

  assert.equal(attempts, 2);
  assert.equal(res.confirmed, true);
  assert.ok(res.message.startsWith('NEW_ID:SBE2T72'));
});

test('sendSetMachineIdAndConfirm returns confirmed:false when PCB ignores both attempts', async () => {
  const emitter = new EventEmitter();
  let attempts = 0;

  const res = await sendSetMachineIdAndConfirm('SBE2T612', 'SBE2T72', {
    timeoutMs: 40,
    retryDelayMs: 15,
    emitter,
    connectedFn: () => true,
    publishFn: () => {
      attempts += 1;
      return true;
    },
  });

  assert.equal(attempts, 2);
  assert.equal(res.confirmed, false);
  assert.equal(res.reason, 'timeout');
});

test('pingMachineStatus times out cleanly when PCB power is off', async () => {
  const emitter = new EventEmitter();
  const res = await pingMachineStatus('SBE2T999', 80, {
    emitter,
    connectedFn: () => true,
    publishFn: () => true,
  });
  assert.equal(res.responded, false);
  assert.equal(res.reason, 'timeout');
});

test('Backtest: 14-machine wave gap (120s-180s) stays ready via status? probe; >240s power cut turns inactive', async () => {
  resetHeartbeatMonitorState();

  const waveIds = [
    'SBE2T774', 'SBE2T773', 'SBE2T772', 'SBE2T16', 'SBE2T775',
    'SBE2T771', 'SBE2T544', 'SBE2T542', 'SBE2T12', 'SBE2T11',
    'SBE2T17', 'SBE2T15', 'SBE2T14', 'SBE2T769',
  ];

  // Simulate t = 110s after last wave (e.g., 04:15:31 -> 04:17:21):
  // All 14 machines missed 1 cycle, plus SBE2T543 is fresh (20s), plus SBE2T999 has power cut (250s).
  const { dbPool, state } = createMockDb([
    ...waveIds.map((id) => ({ machine_id: id, status: 'ready', ageSeconds: 110 })),
    { machine_id: 'SBE2T543', status: 'ready', ageSeconds: 20 },
    { machine_id: 'SBE2T999', status: 'ready', ageSeconds: 250 },
    { machine_id: 'SBE2T100', status: 'inactive', ageSeconds: 5000 },
  ]);

  const published = [];
  const cleared = [];
  const baseTime = 1_700_000_000_000;

  // Tick 1 at t = 110s
  const r1 = await runHeartbeatCheck({
    dbPool,
    connectedFn: () => true,
    publishFn: (topic, msg) => {
      published.push({ topic, msg });
      return true;
    },
    clearCacheFn: (id) => cleared.push(id),
    now: baseTime,
    staggerMs: 0, // synchronous for deterministic test
  });

  // All 14 wave machines should be probed, NONE marked inactive! Only SBE2T999 (>240s) goes inactive.
  assert.equal(r1.pinged.length, 14);
  assert.deepEqual(r1.offlined, ['SBE2T999']);
  assert.deepEqual(cleared, ['SBE2T999']);
  assert.equal(published.length, 14);
  for (const id of waveIds) {
    const m = state.find((x) => x.machine_id === id);
    assert.equal(m.status, 'ready');
  }

  // Tick 2 just 3 seconds later: cooldown prevents re-pinging the 14 machines
  const r2 = await runHeartbeatCheck({
    dbPool,
    connectedFn: () => true,
    publishFn: (topic, msg) => {
      published.push({ topic, msg });
      return true;
    },
    clearCacheFn: (id) => cleared.push(id),
    now: baseTime + 3000,
    staggerMs: 0,
  });
  assert.equal(r2.pinged.length, 0);
  assert.equal(published.length, 14);

  // Tick 3 when MQTT broker is disconnected: must skip completely and not offline anything
  for (const m of state) {
    if (m.machine_id === 'SBE2T543') m.ageSeconds = 300;
  }
  const r3 = await runHeartbeatCheck({
    dbPool,
    connectedFn: () => false,
    publishFn: () => true,
    clearCacheFn: () => {},
    now: baseTime + 70_000,
    staggerMs: 0,
  });
  assert.equal(r3.skipped, true);
  assert.equal(state.find((x) => x.machine_id === 'SBE2T543').status, 'ready');
});

test('verifyMachineLiveForPayment protects UPI payments during power cut while adding 0 delay for fresh machines', async () => {
  const { dbPool } = createMockDb([
    { machine_id: 'SBE2T770', status: 'ready', ageSeconds: 25 },
    { machine_id: 'SBE2T769', status: 'ready', ageSeconds: 140 },
    { machine_id: 'SBE2T46', status: 'ready', ageSeconds: 150 },
    { machine_id: 'SBE2T999', status: 'ready', ageSeconds: 160 },
  ]);

  let pingCalled = false;
  const fresh = await verifyMachineLiveForPayment('SBE2T770', {
    dbPool,
    pingFn: async () => {
      pingCalled = true;
      return { responded: true, status: 'ready' };
    },
  });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.skippedPing, true);
  assert.equal(pingCalled, false);

  const staleButAlive = await verifyMachineLiveForPayment('SBE2T769', {
    dbPool,
    pingFn: async () => ({ responded: true, status: 'ready' }),
  });
  assert.equal(staleButAlive.ok, true);
  assert.equal(staleButAlive.skippedPing, false);

  const staleButBusy = await verifyMachineLiveForPayment('SBE2T46', {
    dbPool,
    pingFn: async () => ({ responded: true, status: 'busy' }),
  });
  assert.equal(staleButBusy.ok, false);
  assert.equal(staleButBusy.reasonCode, 'busy_attempt');

  const powerCut = await verifyMachineLiveForPayment('SBE2T999', {
    dbPool,
    pingFn: async () => ({ responded: false, reason: 'timeout' }),
  });
  assert.equal(powerCut.ok, false);
  assert.equal(powerCut.reasonCode, 'offline_attempt');
});

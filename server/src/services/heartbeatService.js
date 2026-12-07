import pool from '../config/db.js';
import { publishMessage, isMqttConnected, clearMachineStatusCache } from './mqttService.js';

const PING_AFTER_SECONDS = parseInt(process.env.HEARTBEAT_PING_SECONDS, 10) || 90;
const OFFLINE_AFTER_SECONDS = parseInt(process.env.HEARTBEAT_TIMEOUT_SECONDS, 10) || 240;
const PING_COOLDOWN_MS = 60 * 1000;
const STAGGER_DELAY_MS = 200;

// Track last `status?` probe time per machine to avoid spamming PCBs
const lastPingedAt = {};
let isChecking = false;

export const resetHeartbeatMonitorState = () => {
  for (const key in lastPingedAt) {
    delete lastPingedAt[key];
  }
  isChecking = false;
};

/**
 * Check online machines in two stages:
 * 1) Between PING_AFTER_SECONDS (90s) and OFFLINE_AFTER_SECONDS (240s), send a staggered `<id>,status?` probe.
 * 2) Beyond OFFLINE_AFTER_SECONDS (240s) with no response, mark machines as `inactive`.
 */
export const runHeartbeatCheck = async ({
  dbPool = pool,
  connectedFn = isMqttConnected,
  publishFn = publishMessage,
  clearCacheFn = clearMachineStatusCache,
  now = Date.now(),
  staggerMs = STAGGER_DELAY_MS,
} = {}) => {
  if (!connectedFn()) {
    return { skipped: true, reason: 'mqtt_disconnected', pinged: [], offlined: [] };
  }

  const pinged = [];
  let offlined = [];

  // Stage 1: Probe silent machines before marking them inactive
  const [silentMachines] = await dbPool.query(
    `SELECT m.machine_id
     FROM machines m
     WHERE m.status NOT IN ('inactive', 'offline')
     AND EXISTS (SELECT 1 FROM device_live_status d WHERE d.machine_id = m.machine_id)
     AND (SELECT MAX(last_updated) FROM device_live_status d WHERE d.machine_id = m.machine_id) < NOW() - INTERVAL ? SECOND
     AND (SELECT MAX(last_updated) FROM device_live_status d WHERE d.machine_id = m.machine_id) >= NOW() - INTERVAL ? SECOND`,
    [PING_AFTER_SECONDS, OFFLINE_AFTER_SECONDS]
  );

  let delayIdx = 0;
  for (const row of silentMachines) {
    const machineId = row.machine_id;
    if (now - (lastPingedAt[machineId] || 0) < PING_COOLDOWN_MS) {
      continue;
    }
    lastPingedAt[machineId] = now;
    pinged.push(machineId);

    const delay = staggerMs > 0 ? delayIdx * staggerMs : 0;
    delayIdx += 1;

    if (delay === 0) {
      publishFn('smartbuddy', `${machineId},status?`, { silent: true });
    } else {
      setTimeout(() => {
        if (connectedFn()) {
          publishFn('smartbuddy', `${machineId},status?`, { silent: true });
        }
      }, delay);
    }
  }

  // Stage 2: Mark machines that have not responded past OFFLINE_AFTER_SECONDS as inactive
  const [offlineMachines] = await dbPool.query(
    `SELECT m.machine_id
     FROM machines m
     WHERE m.status NOT IN ('inactive', 'offline')
     AND (
       NOT EXISTS (SELECT 1 FROM device_live_status d WHERE d.machine_id = m.machine_id)
       OR
       (SELECT MAX(last_updated) FROM device_live_status d WHERE d.machine_id = m.machine_id) < NOW() - INTERVAL ? SECOND
     )`,
    [OFFLINE_AFTER_SECONDS]
  );

  if (offlineMachines.length > 0) {
    offlined = offlineMachines.map((m) => m.machine_id);
    await dbPool.query(
      `UPDATE machines SET status = 'inactive' WHERE machine_id IN (?)`,
      [offlined]
    );
    for (const id of offlined) {
      clearCacheFn(id);
      delete lastPingedAt[id];
    }
  }

  // Cleanup old probe timestamps
  for (const key in lastPingedAt) {
    if (now - lastPingedAt[key] > 10 * 60 * 1000) {
      delete lastPingedAt[key];
    }
  }

  return { skipped: false, pinged, offlined };
};

export const startHeartbeatMonitor = () => {
  console.log(
    `💓 Smart Heartbeat Monitor started: probing with status? at ${PING_AFTER_SECONDS}s, marking inactive at ${OFFLINE_AFTER_SECONDS}s.`
  );

  setInterval(async () => {
    if (isChecking) return;
    isChecking = true;
    try {
      await runHeartbeatCheck();
    } catch (error) {
      // Silently catch to avoid log spam on short intervals
    } finally {
      isChecking = false;
    }
  }, 3000);
};

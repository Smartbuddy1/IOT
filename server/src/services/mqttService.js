import mqtt from 'mqtt';
import pool from '../config/db.js';
import dotenv from 'dotenv';
import { EventEmitter } from 'events';

export const mqttEmitter = new EventEmitter();

dotenv.config();

let client = null;

// In-memory cache to prevent spamming the database with UPDATE machines SET status='active'
// Every time a machine sends a message, we only update the DB once per minute.
const activeMachineCache = {};

// Cache last reported machine status to avoid redundant DB writes on every identical heartbeat
const lastMachineStatusCache = {};

// Cache for Telemetry Parameters to prevent redundant database writes
const paramCache = {};

// Memory leak prevention: Clean up old inactive cache entries every 6 hours
setInterval(() => {
  const now = Date.now();
  for (const key in activeMachineCache) {
    if (now - activeMachineCache[key] > 24 * 60 * 60 * 1000) {
      delete activeMachineCache[key];
      delete lastMachineStatusCache[key];
    }
  }
  for (const key in liveIOCache) {
    if (now - liveIOCache[key].timestamp > 24 * 60 * 60 * 1000) {
      delete liveIOCache[key];
    }
  }
  for (const key in paramCache) {
    if (now - (activeMachineCache[key] || 0) > 24 * 60 * 60 * 1000) {
      delete paramCache[key];
    }
  }
}, 6 * 60 * 60 * 1000).unref();

// Cache for Live IO Diagnostics
export const liveIOCache = {};

export const getLiveIOState = (machineId) => {
  return liveIOCache[machineId] || null;
};

export const isMqttConnected = () => Boolean(client && client.connected);

export const clearMachineStatusCache = (machineId) => {
  if (machineId) {
    delete lastMachineStatusCache[machineId];
  }
};

/**
 * Clear all in-memory caches for a machine ID (used on delete or hardware ID merge).
 */
export const invalidateMachineCache = (machineId) => {
  if (!machineId) return;
  delete activeMachineCache[machineId];
  delete lastMachineStatusCache[machineId];
  delete paramCache[machineId];
  delete liveIOCache[machineId];
};

const OUTGOING_CMD_MARKERS = [
  'SET_PARAMETERS',
  'OUTPUT_SET',
  'SET_MACHINE_ID:',
  ',status?',
  ',GET_PARAMETERS',
  ',pay_success',
];

export const isOutgoingCommand = (msgStr) =>
  typeof msgStr === 'string' && OUTGOING_CMD_MARKERS.some((marker) => msgStr.includes(marker));

/**
 * Parse a hardware status keyword from an incoming MQTT message string,
 * prioritizing `water_low` if present anywhere in the message.
 */
export const extractStatusFromMessage = (msgStr) => {
  if (!msgStr || typeof msgStr !== 'string') return null;
  const parts = msgStr.split(',');
  let foundStatus = null;
  for (let i = 1; i < parts.length; i++) {
    const s = parts[i].trim().toLowerCase();
    if (['water_low', 'water low', 'waterlow', 'low_water', 'low water', 'wl', 'low', 'empty'].includes(s)) {
      return 'water_low';
    }
    if (['water_normal', 'waternormal', 'water_ok', 'waterok', 'water_full', 'waterfull', 'normal'].includes(s)) {
      foundStatus = 'water_normal';
    } else if (!foundStatus && ['ready', 'busy', 'maintenance', 'active', 'idle', 'offline', 'error', 'failed', 'online'].includes(s)) {
      foundStatus = (s === 'active' || s === 'idle' || s === 'online') ? 'ready' : s;
    }
  }
  return foundStatus;
};

/**
 * Insert or update device_live_status in a single logical operation.
 */
const upsertDeviceLiveStatus = (machineId, fields = {}) => {
  const keys = Object.keys(fields);
  const setClauses = keys.map((k) => `${k} = ?`);
  setClauses.push('last_updated = NOW()');
  const updateValues = [...keys.map((k) => fields[k]), machineId];

  pool
    .query(`UPDATE device_live_status SET ${setClauses.join(', ')} WHERE machine_id = ?`, updateValues)
    .then(([result]) => {
      if (result && result.affectedRows === 0) {
        const cols = ['machine_id', ...keys, 'last_updated'];
        const placeholders = ['?', ...keys.map(() => '?'), 'NOW()'];
        pool
          .query(
            `INSERT INTO device_live_status (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`,
            [machineId, ...keys.map((k) => fields[k])]
          )
          .catch(() => {});
      }
    })
    .catch((e) => {
      console.error('DB Error:', e.message);
    });
};

export const initializeMqtt = () => {
  const brokerUrl = process.env.MQTT_BROKER_URL || 'mqtt://127.0.0.1:1883';
  const options = {
    username: process.env.MQTT_USERNAME || 'Trifrnd',
    password: process.env.MQTT_PASSWORD || 'Smart_Trifrnd',
    connectTimeout: 4000,
    reconnectPeriod: 5000,
  };

  console.log(`Connecting to MQTT Broker at ${brokerUrl}...`);
  client = mqtt.connect(brokerUrl, options);

  client.on('connect', () => {
    console.log('✅ Connected to MQTT Broker successfully!');
    // Subscribe to machine topics
    client.subscribe('machines/#', (err) => {
      if (!err) {
        console.log('📡 Subscribed to machines/#');
      } else {
        console.error('❌ Failed to subscribe to machines/#:', err.message);
      }
    });

    // Also subscribe to aarya topic
    client.subscribe('aarya', (err) => {
      if (!err) {
        console.log('📡 Subscribed to aarya');
      }
    });

    // Subscribe to smartbuddy topic (used by hardware)
    client.subscribe('smartbuddy', (err) => {
      if (!err) {
        console.log('📡 Subscribed to smartbuddy'); // Forced update for git
      }
    });
  });

  client.on('message', async (topic, message) => {
    const msgStr = message.toString();

    try {
      // Discard outgoing commands echoed back to the server before logging or emitting
      if (isOutgoingCommand(msgStr)) {
        return;
      }

      console.log(`📩 MQTT Message: [${topic}] -> ${msgStr}`);
      mqttEmitter.emit('message', { topic, message: msgStr });

      // 1. Save all logs to mqtt_messages table (Fire and forget, don't await to avoid blocking)
      pool.query(
        'INSERT INTO mqtt_messages (topic, message) VALUES (?, ?)',
        [topic, msgStr]
      ).catch(e => console.error('Failed to log MQTT message:', e.message));

      // 2. Extract machine ID and payload
      let machineId = null;
      let payload = {};
      let reportedStatus = null;
      let hardwareParams = null;

      if (topic.startsWith('machines/') || topic.startsWith('smartbuddy/devices/')) {
        machineId = topic.split('/').pop(); // Extract from topic
      }
      
      // Try parsing JSON payload or comma-separated string
      try {
        if (msgStr.includes('{')) {
          payload = JSON.parse(msgStr);
          if (payload.machine_id) machineId = payload.machine_id;
          if (payload.device_id) machineId = payload.device_id;
          if (payload.status || payload.state) {
            const s = String(payload.status || payload.state).trim().toLowerCase();
            if (['ready', 'busy', 'maintenance', 'active', 'idle', 'offline', 'error', 'failed', 'online', 'water_low', 'water low', 'waterlow', 'low_water', 'low water', 'water_normal', 'waternormal', 'water_ok', 'waterok', 'water_full', 'waterfull', 'normal', 'wl', 'low', 'empty'].includes(s)) {
              reportedStatus = (s === 'active' || s === 'idle' || s === 'online') ? 'ready' : (s === 'waterlow' || s === 'water low' || s === 'low_water' || s === 'low water' || s === 'wl' || s === 'low' || s === 'empty') ? 'water_low' : (s === 'water_normal' || s === 'waternormal' || s === 'water_ok' || s === 'waterok' || s === 'water_full' || s === 'waterfull' || s === 'normal') ? 'water_normal' : s;
            }
          }
        } else if (msgStr.includes(',')) {
          // Hardware sends comma separated string like: SBE2T100,ready,Coin_UPI,5,En,5,5,11,11
          // Or transactions like: SBE2T101,busy,Coin,5
          const parts = msgStr.split(',');
          if (parts.length > 0) {
            machineId = parts[0].trim(); // First part is usually the Machine ID
            
            // Handle IO_STAT payload
            if (parts.length > 1 && parts[1].trim() === 'IO_STAT') {
              if (parts.length >= 22) {
                liveIOCache[machineId] = {
                  timestamp: Date.now(),
                  states: {
                    // Inputs
                    'PB Coin': parts[2] === '1',
                    'PB Flush': parts[3] === '1',
                    'RFID Push Button': parts[4] === '1', // PB-RFID
                    'Emergency Internal Push Button': parts[5] === '1', // PB-EXTRA
                    'Door Limit Switch': parts[6] === '1', // LIMIT-SWITCH
                    'Water Level Sensor': parts[7] === '1', // WLL-IN
                    'Coin Acceptor': parts[8] === '1', // EXT-IN1
                    'Emergency External Push Button': parts[9] === '1', // EXT-IN2
                    'PIR Sensor': parts[10] === '1', // PIR
                    
                    // Outputs
                    'Strike Lock': parts[11] === '1',
                    'Buzzer': parts[12] === '1',
                    'Coin Acceptor Control': parts[13] === '1',
                    'Flush Valve': parts[14] === '1',
                    'Sprinkler Valve': parts[15] === '1',
                    'Floor Valve': parts[16] === '1',
                    'Motor (0.5 HP)': parts[17] === '1',
                    'Red Indicator': parts[18] === '1',
                    'Green Indicator': parts[19] === '1',
                    'Exhaust Fan': parts[20] === '1',
                    'Electronic Lighting Module': parts[21] === '1'
                  }
                };
              }
              return; // IO_STAT doesn't contain status keywords, we can skip further comma-separated parsing
            }
            
            // Handle COIN_RECV payload
            if (parts.length >= 3 && parts[1].trim() === 'COIN_RECV') {
              const coinValue = parseInt(parts[2].trim(), 10) || 0;
              if (!liveIOCache[machineId]) {
                liveIOCache[machineId] = { timestamp: Date.now(), states: {}, coinsReceived: 0 };
              }
              // Accumulate coins received during this diagnostic session
              liveIOCache[machineId].coinsReceived = (liveIOCache[machineId].coinsReceived || 0) + coinValue;
              liveIOCache[machineId].timestamp = Date.now();
              return; // Skip further parsing
            }

            // Scan all parts of the comma-separated string for status and water level keywords
            reportedStatus = extractStatusFromMessage(msgStr);
            
            // Handle Transactions: e.g. SBE2T101,busy,Coin,5 or SBE2T101,busy,Button
            if (parts.length >= 3 && parts[1].trim().toLowerCase() === 'busy') {
              const paymentMode = parts[2].trim();
              const isFree = paymentMode.toLowerCase() === 'button' || paymentMode.toLowerCase() === 'free';
              const amount = parts.length >= 4 ? parseFloat(parts[3].trim()) : 0;
              
              if (isFree || (!isNaN(amount) && amount > 0)) {
                const transAmt = isFree ? 0 : amount;
                const transMode = isFree ? 'free' : paymentMode.toLowerCase();
                const payId = isFree ? 'free' : paymentMode.toLowerCase();
                
                pool.query(
                  'INSERT INTO trans (machin_id, trans_amt, trans_mode, pay_id, status, date_time) VALUES (?, ?, ?, ?, ?, NOW())',
                  [machineId, transAmt, transMode, payId, 'success']
                ).then(() => {
                  console.log(`✅ Transaction saved for ${machineId}: ${transAmt} via ${transMode}`);
                }).catch(e => { 
                  console.error('❌ Failed to insert trans:', e.message); 
                });
              }
            }

            // Handle Full Telemetry / Parameters Feedback (e.g. SBE2T770,ready,Coin_UPI,1,En,10,5,5,4)
            if (parts.length >= 7 && parts[1].trim().toLowerCase() !== 'busy') {
              const modeRaw = parts[2] ? parts[2].trim() : 'Coin';
              const usesAmt = !isNaN(parseInt(parts[3], 10)) ? parseInt(parts[3].trim(), 10) : null;
              const wallClean = parts[4] ? parts[4].trim() : 'En';
              const seatsNum = parts[5] !== undefined && !isNaN(parseInt(parts[5].trim(), 10)) ? parseInt(parts[5].trim(), 10) : null;
              const flushTime = parts[6] !== undefined && !isNaN(parseInt(parts[6].trim(), 10)) ? parseInt(parts[6].trim(), 10) : null;
              const floorTime = parts[7] !== undefined && !isNaN(parseInt(parts[7].trim(), 10)) ? parseInt(parts[7].trim(), 10) : null;
              const wallTime = parts[8] !== undefined && !isNaN(parseInt(parts[8].trim(), 10)) ? parseInt(parts[8].trim(), 10) : null;

              if (usesAmt !== null) {
                const modeLower = modeRaw.toLowerCase();
                const hasCoin = modeLower.includes('coin');
                const hasUpi = modeLower.includes('upi');
                const isFree = modeLower.includes('button') || modeLower.includes('free');
                
                const valFree = isFree ? 'Yes' : 'No';
                const valCoin = valFree === 'Yes' ? 'No' : (hasCoin ? 'Yes' : 'No');
                const valUpi = valFree === 'Yes' ? 'No' : (hasUpi ? 'Yes' : 'No');
                let modeVal = 'Coin';
                if (valFree === 'Yes') modeVal = 'Free';
                else if (valCoin === 'Yes' && valUpi === 'Yes') modeVal = 'Coin+UPI';
                else if (valCoin === 'Yes' && valUpi === 'No') modeVal = 'Coin';
                else if (valCoin === 'No' && valUpi === 'Yes') modeVal = 'UPI';

                hardwareParams = {
                  paramKey: parts.slice(2, 9).join(','),
                  modeVal,
                  valFree,
                  valCoin,
                  valUpi,
                  usesAmt,
                  wallClean,
                  seatsNum,
                  flushTime,
                  floorTime,
                  wallTime
                };
              }
            }
          }
        } else if (msgStr.length > 0 && msgStr.length < 20) {
          machineId = msgStr.trim();
        }
      } catch(e) {
        console.log("Error parsing payload:", e.message);
      }

      // 3. Update the live machine status in the 'machines' table
      if (machineId) {
        // Handle NEW_ID:<id> confirmation messages so the target machine becomes ready immediately
        if (machineId.startsWith('NEW_ID:')) {
          const confirmedId = machineId.slice('NEW_ID:'.length).trim();
          if (!confirmedId || !/^[a-zA-Z0-9_-]+$/.test(confirmedId)) {
            return;
          }
          machineId = confirmedId;
          if (!reportedStatus) {
            reportedStatus = 'ready';
          }
        }

        // Validation: Machine ID must only contain letters, numbers, hyphens, or underscores
        const isValidId = /^[a-zA-Z0-9_-]+$/.test(machineId);
        if (!isValidId) {
          console.log(`⚠️ Ignored invalid machine ID (likely an AT command): ${machineId}`);
          return; // Stop processing this message
        }

        // Auto-register machine ONLY if not seen before and not in DB (prevents duplicates when machine_id lacks UNIQUE index)
        if (!activeMachineCache[machineId]) {
          activeMachineCache[machineId] = Date.now(); // Synchronous lock to prevent concurrent race conditions
          pool.query("SELECT id FROM machines WHERE machine_id = ? LIMIT 1", [machineId]).then(([rows]) => {
            if (rows && rows.length === 0) {
              pool.query("INSERT INTO machines (machine_id, status) VALUES (?, 'ready')", [machineId]).catch(() => {});
            }
          }).catch(() => {});
        }

        // OPTIMIZATION: Update DB immediately when status changes, throttle identical status writes to once per 30s
        const now = Date.now();
        if (reportedStatus) {
          activeMachineCache[machineId] = now;
          const cached = lastMachineStatusCache[machineId];
          const statusChanged = !cached || cached.status !== reportedStatus || (now - cached.updatedAt) > 30000;

          if (reportedStatus === 'water_low') {
            if (statusChanged) {
              lastMachineStatusCache[machineId] = { status: 'water_low', updatedAt: now };
              pool.query("UPDATE machines SET status = 'water_low' WHERE machine_id = ?", [machineId]).catch(e => { console.error('DB Error:', e.message); });
            }
          } else if (reportedStatus === 'water_normal') {
            if (statusChanged) {
              lastMachineStatusCache[machineId] = { status: 'ready', updatedAt: now };
              pool.query("UPDATE machines SET status = 'ready' WHERE machine_id = ?", [machineId]).catch(e => { console.error('DB Error:', e.message); });
            }
          } else if (statusChanged) {
            lastMachineStatusCache[machineId] = { status: reportedStatus, updatedAt: now };
            // For regular heartbeats (ready/busy/maintenance), do NOT overwrite if machine is currently in water_low alert!
            pool.query(
              "UPDATE machines SET status = ? WHERE machine_id = ? AND status != 'water_low'",
              [reportedStatus, machineId]
            ).catch(e => { console.error('DB Error:', e.message); });
          }
        } else if (!activeMachineCache[machineId] || (now - activeMachineCache[machineId]) > 5000) {
          activeMachineCache[machineId] = now;
          // If no specific status was reported in this message, mark ready if it was previously offline or failed
          pool.query(
            "UPDATE machines SET status = 'ready' WHERE machine_id = ? AND status IN ('offline', 'failed', 'inactive')",
            [machineId]
          ).catch(e => { console.error('DB Error:', e.message); });
        }

        // Auto-sync hardware parameters if telemetry arrived and changed
        if (hardwareParams && paramCache[machineId] !== hardwareParams.paramKey) {
          paramCache[machineId] = hardwareParams.paramKey;
          pool.query(`
            UPDATE machines SET 
              mode = ?, 
              free = ?, 
              coin = ?, 
              upi = ?, 
              uses_amt = ?, 
              wall_clean = ?, 
              seats = COALESCE(?, seats), 
              flush_time = COALESCE(?, flush_time), 
              floor_time = COALESCE(?, floor_time), 
              wall_time = COALESCE(?, wall_time)
            WHERE machine_id = ?
          `, [
            hardwareParams.modeVal,
            hardwareParams.valFree,
            hardwareParams.valCoin,
            hardwareParams.valUpi,
            hardwareParams.usesAmt,
            hardwareParams.wallClean,
            hardwareParams.seatsNum,
            hardwareParams.flushTime,
            hardwareParams.floorTime,
            hardwareParams.wallTime,
            machineId
          ]).then(() => {
            console.log(`🔄 Hardware parameters auto-synced for ${machineId}: mode=${hardwareParams.modeVal}, fee=₹${hardwareParams.usesAmt}, flush=${hardwareParams.flushTime}s, floor=${hardwareParams.floorTime}s, wall=${hardwareParams.wallTime}s, seats=${hardwareParams.seatsNum}`);
          }).catch(e => console.error(`❌ Parameter auto-sync failed for ${machineId}:`, e.message));
        }

        // 4. Update device_live_status ONCE per incoming MQTT message
        if (Object.keys(payload).length > 0) {
          const water_level = reportedStatus === 'water_low' ? 'LOW' : reportedStatus === 'water_normal' ? 'NORMAL' : (payload.water_level || payload.waterLevel || '0');
          upsertDeviceLiveStatus(machineId, {
            water_level,
            pir_sensor: payload.pir || payload.pir_sensor || '0',
            door_lock: payload.door || payload.door_lock || '0',
            pb_coin: payload.pb_coin || payload.coin || '0',
            pb_flush: payload.pb_flush || payload.flush || '0',
          });
        } else if (reportedStatus === 'water_low') {
          upsertDeviceLiveStatus(machineId, { water_level: 'LOW' });
        } else if (reportedStatus === 'water_normal') {
          upsertDeviceLiveStatus(machineId, { water_level: 'NORMAL' });
        } else {
          upsertDeviceLiveStatus(machineId);
        }
      }
    } catch (err) {
      console.error('❌ Failed to save MQTT log to DB:', err.message);
    }
  });

  client.on('error', (err) => {
    console.error('❌ MQTT Broker Connection Error:', err.message);
    // Do not throw the error to prevent Node.js crash
  });

  client.on('offline', () => {
    console.warn('⚠️ MQTT Broker went offline. Awaiting automatic reconnect...');
  });

  client.on('reconnect', () => {
    console.log('🔄 MQTT Broker attempting to reconnect...');
  });

  client.on('close', () => {
    console.log('⚠️ MQTT Broker connection closed');
  });
};

export const publishMessage = (topic, message, { silent = false } = {}) => {
  if (!client || !client.connected) {
    console.error('❌ Cannot publish: MQTT client not connected');
    return false;
  }
  client.publish(topic, message, { qos: 0 }, (err) => {
    if (err) {
      console.error(`❌ Failed to publish to [${topic}]:`, err.message);
    } else if (!silent) {
      console.log(`📤 Published to [${topic}]: ${message}`);
    }
  });
  return true;
};

const waitForMqttMatch = (
  matcher,
  topic,
  payload,
  timeoutMs,
  { publishFn = publishMessage, connectedFn = isMqttConnected, emitter = mqttEmitter } = {}
) => {
  return new Promise((resolve) => {
    if (!connectedFn()) {
      return resolve({ matched: false, reason: 'mqtt_disconnected' });
    }

    let settled = false;
    const cleanup = () => {
      emitter.off('message', listener);
      clearTimeout(timer);
    };

    const listener = (data) => {
      const msg = data?.message || '';
      if (isOutgoingCommand(msg) || !matcher(msg)) return;
      settled = true;
      cleanup();
      resolve({ matched: true, message: msg });
    };

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve({ matched: false, reason: 'timeout' });
      }
    }, timeoutMs);

    emitter.on('message', listener);
    const published = publishFn(topic, payload);
    if (!published) {
      settled = true;
      cleanup();
      resolve({ matched: false, reason: 'publish_failed' });
    }
  });
};

/**
 * Send a live `<machineId>,status?` probe and wait up to `timeoutMs` for the PCB reply.
 */
export const pingMachineStatus = async (machineId, timeoutMs = 3000, deps = {}) => {
  const res = await waitForMqttMatch(
    (msg) => msg.startsWith(`${machineId},`),
    'smartbuddy',
    `${machineId},status?`,
    timeoutMs,
    deps
  );
  if (!res.matched) {
    return { responded: false, reason: res.reason };
  }
  return {
    responded: true,
    status: extractStatusFromMessage(res.message),
    message: res.message,
  };
};

/**
 * Publish `<oldId>,SET_MACHINE_ID:<targetId>` and wait for `NEW_ID:<targetId>` confirmation
 * (with 1 automatic retry in case the PCB modem buffer was busy).
 */
export const sendSetMachineIdAndConfirm = async (
  oldId,
  targetId,
  { timeoutMs = 4000, retryDelayMs = 1500, ...deps } = {}
) => {
  const isConfirmed = (msg) =>
    msg === `NEW_ID:${targetId}` ||
    msg.startsWith(`NEW_ID:${targetId},`) ||
    msg.startsWith(`${targetId},`);

  const first = await waitForMqttMatch(
    isConfirmed,
    'smartbuddy',
    `${oldId},SET_MACHINE_ID:${targetId}`,
    timeoutMs,
    deps
  );
  if (first.matched || first.reason === 'mqtt_disconnected' || first.reason === 'publish_failed') {
    return { confirmed: first.matched, reason: first.reason, message: first.message };
  }

  await new Promise((r) => setTimeout(r, retryDelayMs));
  const second = await waitForMqttMatch(
    isConfirmed,
    'smartbuddy',
    `${oldId},SET_MACHINE_ID:${targetId}`,
    timeoutMs,
    deps
  );
  return { confirmed: second.matched, reason: second.reason, message: second.message };
};

export const notifyMachineBusy = (machineId) => {
  if (machineId) {
    const now = Date.now();
    activeMachineCache[machineId] = now;
    lastMachineStatusCache[machineId] = { status: 'busy', updatedAt: now };
  }
};


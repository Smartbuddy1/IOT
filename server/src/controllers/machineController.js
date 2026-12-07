import pool from '../config/db.js';
import { publishMessage, mqttEmitter, pingMachineStatus, sendSetMachineIdAndConfirm, invalidateMachineCache } from '../services/mqttService.js';

export const getMachines = async (req, res) => {
  const { role, name } = req.user;

  try {
    let query = 'SELECT * FROM machines WHERE 1=1';
    let params = [];

    if (req.query?.include_unassigned !== 'true') {
      query += " AND client_name IS NOT NULL AND TRIM(client_name) != '' AND TRIM(client_name) != 'Unassigned'";
    }

    const userRole = (role || '').toString().trim().toLowerCase();

    let assignedProject = req.user.assigned_project;
    let assignedClient = req.user.assigned_client;
    
    if (userRole === 'field_tech' && (!assignedProject || !assignedClient)) {
      const [[tech]] = await pool.query('SELECT assigned_project, assigned_client FROM tblusers WHERE id = ?', [req.user.id]);
      if (tech) {
        assignedProject = tech.assigned_project || assignedProject;
        assignedClient = tech.assigned_client || assignedClient;
      }
    }

    if (userRole === 'client') {
      query += ' AND client_name = ?';
      params.push(name);
    } else if (userRole === 'field_tech') {
      if (assignedProject) {
        query += ' AND project_name = ?';
        params.push(assignedProject);
      } else if (assignedClient) {
        query += ' AND client_name = ?';
        params.push(assignedClient);
      } else {
        query += ' AND 1=0';
      }
    } else if (userRole === 'maintenance_head' && req.user.assigned_state) {
      query += ' AND state = ?';
      params.push(req.user.assigned_state);
    }

    query += ' ORDER BY id DESC';

    const [machines] = await pool.query(query, params);
    res.json({ success: true, machines });
  } catch (error) {
    console.error('Fetch machines error:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
};

export const getMachineById = async (req, res) => {
  const { id } = req.params;

  try {
    const [machines] = await pool.query('SELECT * FROM machines WHERE id = ? OR machine_id = ? LIMIT 1', [id, id]);
    if (machines.length === 0) {
      return res.status(404).json({ success: false, message: 'Machine not found' });
    }
    res.json({ success: true, machine: machines[0] });
  } catch (error) {
    console.error('Fetch machine details error:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
};

/**
 * Build the CSV SET_PARAMETERS MQTT payload expected by the PCB firmware.
 */
const buildSetParametersPayload = ({
  machine_id,
  status,
  uses_amt,
  wall_clean,
  seats,
  flush_time,
  floor_time,
  wall_time,
  free,
  coin,
  upi,
  smart_card,
  digital_token,
}) => {
  const modes = [];
  if (coin === 'Yes') modes.push('Coin');
  if (upi === 'Yes') modes.push('UPI');
  if (free === 'Yes') modes.push('Button');
  if (smart_card === 'Yes') modes.push('SmartCard');
  if (digital_token === 'Yes') modes.push('DigitalToken');
  const modeStr = modes.length === 0 ? 'Button' : modes.slice(0, 3).join('_');

  const rawStatus = (status || 'ready').toLowerCase();
  const hardwareStatus = ['active', 'online', 'inactive', 'offline', 'failed'].includes(rawStatus) ? 'ready' : rawStatus;
  const valSeats = seats !== null && seats !== undefined && seats !== '' ? seats : 0;
  const valWallTime = wall_time !== null && wall_time !== undefined && wall_time !== '' ? wall_time : 0;
  const valWallClean = wall_clean || 'En';
  const valUsesAmt = (free === 'Yes') ? 0 : (uses_amt !== null && uses_amt !== undefined && uses_amt !== '' ? uses_amt : 5);
  const valFlush = flush_time !== null && flush_time !== undefined && flush_time !== '' ? flush_time : 5;
  const valFloor = floor_time !== null && floor_time !== undefined && floor_time !== '' ? floor_time : 5;

  return [
    machine_id,
    "SET_PARAMETERS",
    hardwareStatus,
    modeStr,
    valUsesAmt,
    valWallClean,
    valSeats,
    valFlush,
    valFloor,
    valWallTime
  ].join(',');
};

/**
 * Re-point dependent tables from old_machine_id to target_machine_id.
 * Uses IGNORE + cleanup for tables with UNIQUE constraints when merging into an existing machine.
 */
const cascadeMachineIdReferences = async (conn, oldMachineId, targetMachineId, isMerge = false) => {
  if (!oldMachineId || oldMachineId === targetMachineId) return;

  await conn.query('UPDATE datatest SET machine_id = ? WHERE machine_id = ?', [targetMachineId, oldMachineId]);
  await conn.query('UPDATE machine_logs SET machine_id = ? WHERE machine_id = ?', [targetMachineId, oldMachineId]);
  await conn.query('UPDATE maintenance_logs SET machine_id = ? WHERE machine_id = ?', [targetMachineId, oldMachineId]);
  await conn.query('UPDATE maintenance_tickets SET machine_id = ? WHERE machine_id = ?', [targetMachineId, oldMachineId]);
  await conn.query('UPDATE trans SET machin_id = ? WHERE machin_id = ?', [targetMachineId, oldMachineId]);

  if (isMerge) {
    await conn.query('UPDATE IGNORE tech_allocations SET machine_id = ? WHERE machine_id = ?', [targetMachineId, oldMachineId]);
    await conn.query('DELETE FROM tech_allocations WHERE machine_id = ?', [oldMachineId]);
    await conn.query('DELETE FROM device_live_status WHERE machine_id = ?', [oldMachineId]);
  } else {
    await conn.query('UPDATE device_live_status SET machine_id = ? WHERE machine_id = ?', [targetMachineId, oldMachineId]);
    await conn.query('UPDATE tech_allocations SET machine_id = ? WHERE machine_id = ?', [targetMachineId, oldMachineId]);
  }
};

export const createMachine = async (req, res) => {
  const { machine_id, client_name, state, district, city, address, inst_address, project_name, po_date, dispatch_date, installation_date, status, wall_clean, seats, flush_time, floor_time, wall_time, uses_amt, free, coin, upi, smart_card, digital_token, gps_lat, gps_lng, toilet_type } = req.body;

  if (!machine_id) {
    return res.status(400).json({ success: false, message: 'Machine ID is required' });
  }

  // Convert empty strings to NULL for dates
  const poDate = po_date ? po_date : null;
  const dispatchDate = dispatch_date ? dispatch_date : null;
  const installationDate = installation_date ? installation_date : null;
  
  // Convert ints
  const usesAmt = (free === 'Yes') ? 0 : ((uses_amt !== undefined && uses_amt !== null && uses_amt !== '') ? parseInt(uses_amt) : 5);
  const seatsNum = seats ? parseInt(seats) : null;
  const flushTime = flush_time ? parseInt(flush_time) : 5;
  const floorTime = floor_time ? parseInt(floor_time) : 5;
  const wallTime = wall_time ? parseInt(wall_time) : null;

  const valFree = (free === 'Yes') ? 'Yes' : 'No';
  const valCoin = (valFree === 'Yes') ? 'No' : ((coin === 'Yes') ? 'Yes' : 'No');
  const valUpi = (valFree === 'Yes') ? 'No' : ((upi === 'Yes') ? 'Yes' : 'No');
  let modeVal = 'Coin';
  if (valFree === 'Yes') modeVal = 'Free';
  else if (valCoin === 'Yes' && valUpi === 'Yes') modeVal = 'Coin+UPI';
  else if (valCoin === 'Yes' && valUpi === 'No') modeVal = 'Coin';
  else if (valCoin === 'No' && valUpi === 'Yes') modeVal = 'UPI';

  try {
    const [result] = await pool.query(
      `INSERT INTO machines (machine_id, client_name, state, district, city, address, inst_address, project_name, po_date, dispatch_date, installation_date, status, wall_clean, seats, flush_time, floor_time, wall_time, uses_amt, free, coin, upi, smart_card, digital_token, mode, gps_lat, gps_lng, toilet_type) 
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        machine_id, client_name || null, state || '', district || '', city || '', address || '', inst_address || null, project_name || null, 
        poDate, dispatchDate, installationDate, status || 'ready', wall_clean || 'En', seatsNum, 
        flushTime, floorTime, wallTime, usesAmt, valFree, valCoin, valUpi, smart_card || 'No', digital_token || 'No', modeVal,
        gps_lat || null, gps_lng || null, toilet_type || 'Unisex'
      ]
    );

    // Initial status log in machine_logs
    await pool.query(
      'INSERT INTO machine_logs (machine_id, status, start_time) VALUES (?, ?, NOW())',
      [machine_id, status || 'ready']
    );

    res.json({ success: true, message: 'Machine created successfully!', machineDbId: result.insertId });
  } catch (error) {
    console.error('Create machine error:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
  }
};

export const updateMachine = async (req, res) => {
  const { id } = req.params;
  const {
    machine_id, client_name, state, district, city, address, inst_address, project_name,
    po_date, dispatch_date, installation_date, status, wall_clean, seats, flush_time,
    floor_time, wall_time, uses_amt, free, coin, upi, smart_card, digital_token, gps_lat, gps_lng, toilet_type
  } = req.body;

  // Convert empty strings to NULL for dates
  const poDate = po_date || null;
  const dispatchDate = dispatch_date || null;
  const installationDate = installation_date || null;

  // Convert ints
  const usesAmt = (free === 'Yes') ? 0 : ((uses_amt !== undefined && uses_amt !== null && uses_amt !== '') ? parseInt(uses_amt) : 5);
  const seatsNum = seats ? parseInt(seats) : null;
  const flushTime = flush_time ? parseInt(flush_time) : 5;
  const floorTime = floor_time ? parseInt(floor_time) : 5;
  const wallTime = wall_time ? parseInt(wall_time) : null;

  const valFree = (free === 'Yes') ? 'Yes' : 'No';
  const valCoin = (valFree === 'Yes') ? 'No' : ((coin === 'Yes') ? 'Yes' : 'No');
  const valUpi = (valFree === 'Yes') ? 'No' : ((upi === 'Yes') ? 'Yes' : 'No');
  let modeVal = 'Coin';
  if (valFree === 'Yes') modeVal = 'Free';
  else if (valCoin === 'Yes' && valUpi === 'Yes') modeVal = 'Coin+UPI';
  else if (valCoin === 'Yes' && valUpi === 'No') modeVal = 'Coin';
  else if (valCoin === 'No' && valUpi === 'Yes') modeVal = 'UPI';

  try {
    // 1. Fetch current status & settings for logging and MQTT check
    const [oldRows] = await pool.query('SELECT * FROM machines WHERE id = ? LIMIT 1', [id]);
    if (oldRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Machine not found' });
    }
    const old = oldRows[0];

    // Ensure new machine_id is unique if it changed
    if (machine_id && machine_id !== old.machine_id) {
      const [existing] = await pool.query('SELECT id FROM machines WHERE machine_id = ? LIMIT 1', [machine_id]);
      if (existing.length > 0) {
        return res.status(400).json({ success: false, message: 'This Machine ID is already in use by another machine.' });
      }
    }

    // 2. Perform database update
    await pool.query(
      `UPDATE machines SET 
        machine_id = ?, client_name = ?, state = ?, district = ?, city = ?, address = ?, inst_address = ?, project_name = ?, 
        po_date = ?, dispatch_date = ?, installation_date = ?, status = ?, wall_clean = ?, seats = ?, flush_time = ?, 
        floor_time = ?, wall_time = ?, uses_amt = ?, free = ?, coin = ?, upi = ?, smart_card = ?, digital_token = ?, mode = ?,
        gps_lat = ?, gps_lng = ?, toilet_type = ? 
       WHERE id = ?`,
      [
        machine_id, client_name || null, state || '', district || '', city || '', address || '', inst_address || null, project_name || null,
        poDate, dispatchDate, installationDate, status || 'ready', wall_clean || 'En', seatsNum, flushTime,
        floorTime, wallTime, usesAmt, valFree, valCoin, valUpi, smart_card || 'No', digital_token || 'No', modeVal,
        gps_lat || null, gps_lng || null, toilet_type || 'Unisex', id
      ]
    );

    // Cascade update to other tables to maintain data integrity if machine_id was changed
    if (old.machine_id && old.machine_id !== machine_id) {
      await cascadeMachineIdReferences(pool, old.machine_id, machine_id, false);
      
      // Also send the SET_MACHINE_ID command to the PCB so it knows its new identity
      publishMessage('smartbuddy', `${old.machine_id},SET_MACHINE_ID:${machine_id}`);
    }

    // 3. Status logging on change
    if (old.status !== status) {
      // Close active log
      await pool.query(
        'UPDATE machine_logs SET end_time = NOW() WHERE machine_id = ? AND end_time IS NULL',
        [old.machine_id]
      );
      // Open new log
      await pool.query(
        'INSERT INTO machine_logs (machine_id, status, start_time) VALUES (?, ?, NOW())',
        [machine_id, status]
      );
    }

    // 4. Send MQTT config if anything changed
    const isChanged = (
      old.machine_id !== machine_id ||
      old.status !== status ||
      old.uses_amt !== usesAmt ||
      old.wall_clean !== wall_clean ||
      old.seats !== seatsNum ||
      old.flush_time !== flushTime ||
      old.floor_time !== floorTime ||
      old.wall_time !== wallTime ||
      old.free !== free ||
      old.coin !== coin ||
      old.upi !== upi ||
      old.smart_card !== smart_card ||
      old.digital_token !== digital_token
    );

    if (isChanged) {
      const payloadString = buildSetParametersPayload({
        machine_id,
        status,
        uses_amt: usesAmt,
        wall_clean,
        seats: seatsNum,
        flush_time: flushTime,
        floor_time: floorTime,
        wall_time: wallTime,
        free,
        coin,
        upi,
        smart_card,
        digital_token,
      });

      console.log(`Publishing settings for machine ${machine_id}...`);

      // Avoid SIM module serial buffer clash if SET_MACHINE_ID was just sent
      if (old.machine_id && old.machine_id !== machine_id) {
        setTimeout(() => {
          publishMessage('smartbuddy', payloadString);
        }, 1500);
      } else {
        // Publish directly to 'smartbuddy' (Single topic only to prevent SIM module hang)
        publishMessage('smartbuddy', payloadString);
      }
    }

    res.json({ success: true, message: 'Machine updated successfully!' });
  } catch (error) {
    console.error('Update machine error:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
};

export const deleteMachine = async (req, res) => {
  const { id } = req.params;

  try {
    const [machines] = await pool.query('SELECT machine_id FROM machines WHERE id = ? LIMIT 1', [id]);
    let deletedMachineId = null;
    if (machines.length > 0) {
      deletedMachineId = machines[0].machine_id;
      // Delete logs
      await pool.query('DELETE FROM machine_logs WHERE machine_id = ?', [deletedMachineId]);
    }
    await pool.query('DELETE FROM machines WHERE id = ?', [id]);
    if (deletedMachineId) {
      invalidateMachineCache(deletedMachineId);
    }
    res.json({ success: true, message: 'Machine deleted successfully!' });
  } catch (error) {
    console.error('Delete machine error:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
};

export const getUnassignedMachines = async (req, res) => {
  try {
    const role = req.user.role;
    let query = "SELECT * FROM machines WHERE client_name IS NULL OR client_name = ''";
    let params = [];

    if ((role === 'Maintenance_Head' || role === 'Field_Tech') && req.user.assigned_state) {
      query += ' AND state = ?';
      params.push(req.user.assigned_state);
    }
    
    query += ' ORDER BY id DESC';
    const [machines] = await pool.query(query, params);
    
    // Return both 'data' and 'machines' fields to satisfy different frontend page parsers
    res.json({ success: true, data: machines, machines: machines });
  } catch (error) {
    console.error('Fetch unassigned machines error:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
};

export const requestMachineStatus = async (req, res) => {
  const { id } = req.params; // id is the machine_id (string)

  try {
    // Publish the status? command
    const published = publishMessage('smartbuddy', `${id},status?`);
    
    if (!published) {
      return res.status(503).json({ success: false, message: 'MQTT Broker not connected. Cannot send command to PCB.' });
    }

    // Publish GET_PARAMETERS slightly after to avoid serial buffer overflow on PCB
    setTimeout(() => {
      publishMessage('smartbuddy', `${id},GET_PARAMETERS`);
    }, 200);

    const messages = [];

    // Setup listener to wait for response
    const listener = (data) => {
      // Check if message is from this machine (it starts with machine ID)
      if (data.message.startsWith(`${id},`)) {
        messages.push(data.message);
        // If we received 2 messages (one for status?, one for GET_PARAMETERS), resolve early
        if (messages.length >= 2) {
          clearTimeout(timeoutId);
          mqttEmitter.off('message', listener);
          res.json({ success: true, message: messages.join('\n') });
        }
      }
    };

    mqttEmitter.on('message', listener);

    // Timeout after 4 seconds to collect responses
    const timeoutId = setTimeout(() => {
      mqttEmitter.off('message', listener);
      if (messages.length > 0) {
        res.json({ success: true, message: messages.join('\n') });
      } else {
        res.status(504).json({ success: false, message: 'Machine not responding' });
      }
    }, 4000);

  } catch (error) {
    console.error('Request status error:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
};

export const changeHardwareId = async (req, res) => {
  const { id } = req.params;
  const { new_machine_id, link_existing } = req.body;
  const targetMachineId = typeof new_machine_id === 'string' ? new_machine_id.trim() : '';

  if (!targetMachineId) {
    return res.status(400).json({ success: false, message: 'New Machine ID is required.' });
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(targetMachineId)) {
    return res.status(400).json({ success: false, message: 'Machine ID may only contain letters, numbers, hyphens, and underscores.' });
  }

  try {
    const [rows] = await pool.query('SELECT * FROM machines WHERE id = ? LIMIT 1', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Machine not found in DB.' });
    }
    
    const old_machine_id = rows[0].machine_id;
    const [existing] = await pool.query('SELECT * FROM machines WHERE machine_id = ? LIMIT 1', [targetMachineId]);

    if (link_existing) {
      if (targetMachineId === old_machine_id) {
        return res.status(400).json({ success: false, message: 'Source and target Machine ID cannot be the same.' });
      }
      if (existing.length === 0) {
        return res.status(404).json({ success: false, message: `Target machine "${targetMachineId}" does not exist. Use standard New ID mode instead.` });
      }

      const targetMachine = existing[0];

      // Safety guard: never allow linking onto a physical PCB that is currently live/online in the field
      const [liveTarget] = await pool.query(
        'SELECT last_updated FROM device_live_status WHERE machine_id = ? AND last_updated >= NOW() - INTERVAL 3 MINUTE LIMIT 1',
        [targetMachineId]
      );
      if (liveTarget.length > 0) {
        return res.status(409).json({
          success: false,
          message: `Target machine "${targetMachineId}" is currently ONLINE on another PCB. Verify or power off the target machine before linking.`
        });
      }

      // Verify the source PCB is actually powered ON and responding on MQTT before deleting/merging its DB row
      const sourcePing = await pingMachineStatus(old_machine_id, 3500);
      if (!sourcePing.responded) {
        if (sourcePing.reason === 'mqtt_disconnected' || sourcePing.reason === 'publish_failed') {
          return res.status(503).json({ success: false, message: 'MQTT Broker not connected. Cannot reach PCB.' });
        }
        return res.status(504).json({
          success: false,
          message: `PCB "${old_machine_id}" is offline or not responding. Power ON the PCB and make sure it is online before linking.`
        });
      }

      // Give the SIM module time to finish its `ready` publish before sending SET_MACHINE_ID
      await new Promise((r) => setTimeout(r, 1500));

      const idConfirm = await sendSetMachineIdAndConfirm(old_machine_id, targetMachineId, {
        timeoutMs: 4000,
        retryDelayMs: 1500,
      });
      if (!idConfirm.confirmed) {
        if (idConfirm.reason === 'mqtt_disconnected' || idConfirm.reason === 'publish_failed') {
          return res.status(503).json({ success: false, message: 'MQTT Broker not connected. Cannot change ID on PCB.' });
        }
        return res.status(504).json({
          success: false,
          message: `PCB "${old_machine_id}" did not confirm NEW_ID:${targetMachineId}. Database was not modified; please try again.`
        });
      }

      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        await cascadeMachineIdReferences(conn, old_machine_id, targetMachineId, true);
        await conn.query('DELETE FROM machines WHERE id = ?', [id]);
        await conn.commit();
      } catch (txErr) {
        await conn.rollback();
        throw txErr;
      } finally {
        conn.release();
      }

      invalidateMachineCache(old_machine_id);
      invalidateMachineCache(targetMachineId);

      // Sync the pre-registered machine's saved parameters to the newly reprogrammed PCB
      const paramsPayload = buildSetParametersPayload(targetMachine);
      setTimeout(() => {
        publishMessage('smartbuddy', paramsPayload);
      }, 1500);

      return res.json({
        success: true,
        message: `PCB "${old_machine_id}" linked to existing machine "${targetMachineId}" successfully!`
      });
    }

    // Standard mode: ensure target machine_id is not already in use
    if (targetMachineId !== old_machine_id && existing.length > 0) {
      return res.status(400).json({ success: false, message: 'This Machine ID is already in use by another machine.' });
    }

    const published = publishMessage('smartbuddy', `${old_machine_id},SET_MACHINE_ID:${targetMachineId}`);
    if (!published) {
      return res.status(503).json({ success: false, message: 'MQTT Broker not connected. Cannot change ID on PCB.' });
    }

    await pool.query('UPDATE machines SET machine_id = ? WHERE id = ?', [targetMachineId, id]);
    await cascadeMachineIdReferences(pool, old_machine_id, targetMachineId, false);
    invalidateMachineCache(old_machine_id);
    invalidateMachineCache(targetMachineId);

    res.json({ success: true, message: `Hardware ID updated to ${targetMachineId}` });
  } catch (error) {
    console.error('Change hardware ID error:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
};

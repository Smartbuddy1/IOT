import pool from '../config/db.js';
import Razorpay from 'razorpay';
import { publishMessage, notifyMachineBusy, pingMachineStatus } from '../services/mqttService.js';
import dotenv from 'dotenv';


dotenv.config();

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID || 'rzp_test_RB30ml3UlLynEq',
  key_secret: process.env.RAZORPAY_KEY_SECRET || '9jgUTLJZqWiz2E1AiXQVw1K9'
});

export const getTransactions = async (req, res) => {
  const { role, name } = req.user;
  const { machine_id, client_name, start_date, end_date, page = 1, limit = 50, search = '' } = req.query;

  try {
    let baseQuery = `
      FROM trans t
      LEFT JOIN machines m ON t.machin_id = m.machine_id
      WHERE 1=1
    `;
    let params = [];

    // Role-based visibility
    if (role === 'Client') {
      baseQuery += ' AND m.client_name = ?';
      params.push(name);
    } else if (client_name) {
      baseQuery += ' AND m.client_name = ?';
      params.push(client_name);
    }

    if (machine_id) {
      // Frontend might send 'SBE2T101 (Client Name)', so we extract just the ID part
      const cleanMachineId = machine_id.split(' ')[0].trim();
      baseQuery += ' AND t.machin_id = ?';
      params.push(cleanMachineId);
    }

    if (start_date) {
      baseQuery += ' AND DATE(t.date_time) >= ?';
      params.push(start_date);
    }

    if (end_date) {
      baseQuery += ' AND DATE(t.date_time) <= ?';
      params.push(end_date);
    }

    if (search) {
      baseQuery += ' AND (t.machin_id LIKE ? OR m.client_name LIKE ? OR m.project_name LIKE ? OR t.trans_id LIKE ?)';
      const searchParam = `%${search}%`;
      params.push(searchParam, searchParam, searchParam, searchParam);
    }

    // Get total count concurrently for performance
    const countPromise = pool.query(`SELECT COUNT(*) AS total ${baseQuery}`, params);

    // Apply pagination
    const offset = (page - 1) * limit;
    const queryParams = [...params, Number(limit), Number(offset)];

    const query = `
      SELECT t.*, m.client_name, m.project_name 
      ${baseQuery}
      ORDER BY t.id DESC 
      LIMIT ? OFFSET ?
    `;
    
    const dataPromise = pool.query(query, queryParams);

    const [[[{ total }]], [transactions]] = await Promise.all([countPromise, dataPromise]);

    res.json({ 
      success: true, 
      transactions,
      pagination: {
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    console.error('Fetch transactions error:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
};

export const verifyMachineLiveForPayment = async (
  machineId,
  { dbPool = pool, pingFn = pingMachineStatus, freshThresholdSeconds = 60, pingTimeoutMs = 3000 } = {}
) => {
  const [rows] = await dbPool.query(
    'SELECT TIMESTAMPDIFF(SECOND, MAX(last_updated), NOW()) AS age_seconds FROM device_live_status WHERE machine_id = ?',
    [machineId]
  );
  const ageSeconds = rows?.[0]?.age_seconds;

  if (ageSeconds !== null && ageSeconds !== undefined && Number(ageSeconds) <= freshThresholdSeconds) {
    return { ok: true, skippedPing: true };
  }

  const ping = await pingFn(machineId, pingTimeoutMs);
  if (!ping.responded) {
    return {
      ok: false,
      reasonCode: 'offline_attempt',
      message: '⚠️ Machine is currently offline or not responding. Payment disabled.',
    };
  }
  if (ping.status === 'busy') {
    return {
      ok: false,
      reasonCode: 'busy_attempt',
      message: '❌ Machine is busy, try after some time.',
    };
  }
  if (ping.status === 'maintenance') {
    return {
      ok: false,
      reasonCode: 'maintenance_attempt',
      message: '⚠️ Machine is in maintenance. Payment cannot be processed.',
    };
  }
  if (['offline', 'failed', 'error'].includes(ping.status)) {
    return {
      ok: false,
      reasonCode: 'offline_attempt',
      message: '⚠️ Machine is offline or unavailable. Payment disabled.',
    };
  }
  return { ok: true, skippedPing: false, liveStatus: ping.status };
};

export const createRazorpayOrder = async (req, res) => {
  const { machine_id, amount } = req.body;

  if (!machine_id || !amount) {
    return res.status(400).json({ success: false, message: 'Machine ID and Amount are required' });
  }

  try {
    // 1. Check machine status and payment mode configuration
    const [machines] = await pool.query('SELECT status, upi, coin, mode, free FROM machines WHERE machine_id = ? LIMIT 1', [machine_id]);
    if (machines.length === 0) {
      return res.status(404).json({ success: false, message: 'Machine not found' });
    }

    const m = machines[0];

    // Check if machine is set to Coin Mode Only or Free Mode where UPI is disabled
    const isUpiDisabled = 
      String(m.upi).toLowerCase().trim() === 'no' || 
      String(m.mode).toLowerCase().trim() === 'coin' ||
      (String(m.coin).toLowerCase().trim() === 'yes' && String(m.upi).toLowerCase().trim() !== 'yes');

    if (isUpiDisabled) {
      await pool.query(
        `INSERT INTO trans (machin_id, trans_amt, pay_id, trans_id, mobile, status, date_time) VALUES (?, ?, 'coin_only_mode', ?, '9999999999', 'failed', NOW())`,
        [machine_id, amount || 5, `failed_${Date.now()}`]
      );
      return res.status(400).json({ 
        success: false, 
        message: '⚠️ Online UPI payment is disabled for this machine (Coin Mode Only).' 
      });
    }

    if (m.free === 'Yes' || (m.mode && m.mode.toLowerCase().trim() === 'free')) {
      return res.status(400).json({ 
        success: false, 
        message: '🆓 This machine is Free to use (Button Operated). No online payment required.' 
      });
    }

    const status = m.status?.toLowerCase()?.trim();
    // Block payment if machine is not in a ready/active/idle state (Whitelist approach)
    if (status === 'ready' || status === 'active' || status === 'idle' || status === 'online') {
      // If last heartbeat is older than 60s, verify the PCB is truly powered on via live `status?` probe
      const liveCheck = await verifyMachineLiveForPayment(machine_id);
      if (!liveCheck.ok) {
        await pool.query(
          `INSERT INTO trans (machin_id, trans_amt, pay_id, trans_id, mobile, status, date_time) VALUES (?, ?, ?, ?, ?, 'failed', NOW())`,
          [machine_id, amount || 5, liveCheck.reasonCode, `failed_${Date.now()}`, '9999999999']
        );
        return res.status(400).json({ success: false, message: liveCheck.message });
      }
    } else {
      let reasonMsg = '⚠️ Machine is offline or unavailable. Payment disabled.';
      let reasonCode = 'offline_attempt';
      if (status === 'busy') {
        reasonMsg = '❌ Machine is busy, try after some time.';
        reasonCode = 'busy_attempt';
      } else if (status === 'maintenance' || status === 'in maintenance' || status === 'under maintenance') {
        reasonMsg = '⚠️ Machine is in maintenance. Payment cannot be processed.';
        reasonCode = 'maintenance_attempt';
      }
      // Log failed transaction attempt in database so it shows on Dashboard and Transactions table
      await pool.query(
        `INSERT INTO trans (machin_id, trans_amt, pay_id, trans_id, mobile, status, date_time) VALUES (?, ?, ?, ?, ?, 'failed', NOW())`,
        [machine_id, amount || 5, reasonCode, `failed_${Date.now()}`, '9999999999']
      );
      return res.status(400).json({ success: false, message: reasonMsg });
    }

    // 2. Create Razorpay order
    const paisaAmount = Math.round(parseFloat(amount) * 100);
    const options = {
      amount: paisaAmount,
      currency: 'INR',
      receipt: `receipt_${machine_id}_${Date.now()}`,
      payment_capture: 1
    };

    const order = await razorpay.orders.create(options);

    res.json({
      success: true,
      key: process.env.RAZORPAY_KEY_ID || 'rzp_test_RB30ml3UlLynEq',
      amount: paisaAmount,
      order_id: order.id,
      machine_id
    });
  } catch (error) {
    console.error('Razorpay order creation error:', error);
    res.status(500).json({ success: false, message: 'Failed to create payment order' });
  }
};

import crypto from 'crypto';

export const saveTransaction = async (req, res) => {
  const { machine_id, amount, pay_id, order_id, razorpay_signature, mobile, status } = req.body;

  if (!machine_id || !amount || !status) {
    return res.status(400).json({ success: false, message: 'Missing transaction details' });
  }

  // Security: Verify Razorpay signature if it's a success transaction
  if (status === 'success') {
    if (!order_id || !pay_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Payment verification details missing' });
    }

    const secret = process.env.RAZORPAY_KEY_SECRET || '9jgUTLJZqWiz2E1AiXQVw1K9';
    const generated_signature = crypto
      .createHmac('sha256', secret)
      .update(order_id + '|' + pay_id)
      .digest('hex');

    if (generated_signature !== razorpay_signature) {
      return res.status(403).json({ success: false, message: 'Invalid payment signature. Transaction rejected.' });
    }
  }

  try {
    // 1. STRICT CHECK: If transaction is SUCCESS, verify machine status before triggering door
    if (status === 'success') {
      const [machines] = await pool.query('SELECT status, upi, coin, mode, free FROM machines WHERE machine_id = ? LIMIT 1', [machine_id]);
      if (machines.length === 0) {
        return res.status(404).json({ success: false, message: 'Machine not found' });
      }

      const m = machines[0];
      const isUpiDisabled = 
        m.upi === 'No' || 
        m.upi === 'no' ||
        (m.mode && m.mode.toLowerCase().trim() === 'coin' && m.upi !== 'Yes') ||
        (m.coin === 'Yes' && (m.upi === 'No' || m.upi === 'no'));

      if (isUpiDisabled) {
        return res.status(400).json({ 
          success: false, 
          message: '⚠️ Online UPI payment is disabled for this machine (Coin Mode Only).' 
        });
      }

      const currentStatus = m.status?.toLowerCase()?.trim();
      if (currentStatus === 'busy') {
        return res.status(400).json({ success: false, message: '❌ Machine is currently busy. Cannot trigger door.' });
      } else if (currentStatus === 'maintenance' || currentStatus === 'in maintenance' || currentStatus === 'under maintenance') {
        return res.status(400).json({ success: false, message: '⚠️ Machine is in maintenance. Cannot trigger door.' });
      } else if (currentStatus !== 'ready' && currentStatus !== 'active' && currentStatus !== 'idle' && currentStatus !== 'online') {
        return res.status(400).json({ success: false, message: '⚠️ Machine is offline or unavailable. Cannot trigger door.' });
      }
    }

    // 2. Insert into database (always save both success and failed transactions!)
    await pool.query(
      `INSERT INTO trans (machin_id, trans_amt, pay_id, trans_id, mobile, status, date_time) 
       VALUES (?, ?, ?, ?, ?, ?, NOW())`,
      [machine_id, amount, pay_id || '', order_id || '', mobile || '9999999999', status]
    );

    // 3. If status is success, trigger MQTT activation signal and set machine status to busy
    if (status === 'success') {
      // Set machine status to 'busy' in DB immediately so new payment attempts are blocked
      await pool.query('UPDATE machines SET status = ? WHERE machine_id = ?', ['busy', machine_id]);
      notifyMachineBusy(machine_id);

      console.log(`Triggering machine activation for ${machine_id} on topic [smartbuddy]...`);
      // Send EXACTLY ONE SINGLE command line to smartbuddy topic with ',pay_success' command as specified by IoT Sir so PCB opens door instantly
      publishMessage('smartbuddy', `${machine_id},pay_success`);
    }

    res.json({ success: true, message: 'Transaction saved and machine triggered successfully!' });
  } catch (error) {
    console.error('Save transaction error:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
};


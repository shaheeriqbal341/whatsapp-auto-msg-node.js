import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { createConnection } from 'mysql2/promise';
import makeWASocket, { useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason, makeCacheableSignalKeyStore } from '@whiskeysockets/baileys';
import qrcodeTerminal from 'qrcode-terminal';
import QRCode from 'qrcode';
import Pino from 'pino';

dotenv.config();

// Prevent server crash on unhandled errors
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());

// MySQL Connection Pool
let pool = null;

async function initDatabase() {
  try {
    const { createPool } = await import('mysql2/promise');
    pool = createPool({
      host: process.env.DB_HOST || 'localhost',
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
      database: process.env.DB_NAME || 'allied_tajar',
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 0
    });
    // Test connection
    await pool.execute('SELECT 1');
    console.log('✅ Database connected successfully!');
  } catch (error) {
    console.warn('⚠️ Database connection failed:', error.message);
    console.warn('API endpoints will return errors until database is available.');
    pool = null;
  }
}

// Initialize WhatsApp Socket
let sock = null;
let isWhatsAppReady = false;
let currentQrDataUrl = null;

async function initWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState('./auth_info_baileys');
  const { version, isLatest } = await fetchLatestBaileysVersion();
  console.log(`📦 Baileys version: ${version.join('.')}, isLatest: ${isLatest}`);

  sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, Pino({ level: 'silent' }))
    },
    logger: Pino({ level: 'silent' }),
    // Increase timeout for slow connections
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    // Retry options for better stability
    retryRequestDelayMs: 5000,
    maxMsgRetryCount: 5,
    // Mark as online
    markOnlineOnConnect: true,
  });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\n=== SCAN THIS QR CODE WITH YOUR OFFICIAL WHATSAPP ===');
      qrcodeTerminal.generate(qr, { small: true });
      console.log('====================================================\n');
      try {
        currentQrDataUrl = await QRCode.toDataURL(qr);
      } catch (err) {
        console.error('Failed to generate QR Data URL:', err);
      }
    }

    if (connection === 'open') {
      console.log('✅ WhatsApp connected successfully!');
      isWhatsAppReady = true;
      currentQrDataUrl = null;
    }

    if (connection === 'close') {
      const error = lastDisconnect?.error;
      const statusCode = error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log('WhatsApp connection closed:', error, 'Reconnecting:', shouldReconnect);
      isWhatsAppReady = false;

      // Only clear auth on explicit logout, not on network errors
      if (statusCode === DisconnectReason.loggedOut) {
        // Clear stale auth data on forced logout AND reset state so QR appears on next scan
        console.log('Logged out - clearing auth directory and resetting state...');
        try {
          fs.rmSync('./auth_info_baileys', { recursive: true, force: true });
        } catch (e) {
          console.error('Failed to clear auth:', e);
        }
        // Reset state so QR code appears on next scan
        isWhatsAppReady = false;
        currentQrDataUrl = null;

        // After logout, re-initialize WhatsApp to generate a fresh QR code for next scan
        console.log('Re-initializing WhatsApp for new QR code after logout...');
        setTimeout(initWhatsApp, 3000);
      } else if (shouldReconnect) {
        // If not logged out, just reconnect without fresh QR (use saved auth)
        console.log('Reconnecting with saved authentication...');
        setTimeout(initWhatsApp, 5000);
      }
    }
  });

  sock.ev.on('creds.update', saveCreds);

  // Debug: listen for all socket events
  sock.ev.on('messages.upsert', (m) => {
    console.log('📨 Message upsert:', JSON.stringify(m, null, 2));
  });

  sock.ev.on('messages.update', (m) => {
    console.log('📝 Message update:', JSON.stringify(m, null, 2));
  });

  sock.ev.on('message-receipt.update', (m) => {
    console.log('✅ Message receipt:', JSON.stringify(m, null, 2));
  });

  sock.ev.on('presence.update', (m) => {
    console.log('👤 Presence update:', m);
  });
}

// Load WhatsApp message template from database
let messageTemplate = null;

async function loadMessageTemplate() {
  try {
    const [rows] = await pool.execute(
      'SELECT `value` FROM `settings` WHERE `key` = ?',
      ['whatsapp_payout_template']
    );
    if (rows.length > 0) {
      messageTemplate = rows[0].value;
      console.log('✅ Message template loaded from database');
    } else {
      // Fallback to default template
      messageTemplate = `*Allied Tajar Payout Alert*\n\nAssalam-o-Alaikum {{employee_name}},\n\nAap ko Rs. {{amount}} ka payout receive hua hai.\n\nDate: {{date}}\n\nShukriya,\nAllied Tajar Team`;
      console.log('⚠️ Using default message template (not found in database)');
    }
  } catch (error) {
    console.error('Error loading message template:', error);
    messageTemplate = `*Allied Tajar Payout Alert*\n\nAssalam-o-Alaikum {{employee_name}},\n\nAap ko Rs. {{amount}} ka payout receive hua hai.\n\nDate: {{date}}\n\nShukriya,\nAllied Tajar Team`;
  }
}

async function sendWhatsAppMessage(phoneNumber, message) {
  if (!sock || !isWhatsAppReady || !sock.user) {
    throw new Error('WhatsApp not connected. Please scan QR code first.');
  }

  // Clean phone number: keep only digits
  let cleanNumber = phoneNumber.replace(/\D/g, '');
  if (cleanNumber.startsWith('0')) {
    cleanNumber = '92' + cleanNumber.slice(1);
  } else if (!cleanNumber.startsWith('92')) {
    cleanNumber = '92' + cleanNumber;
  }

  // Direct JID format for Pakistan numbers
  const jid = `${cleanNumber}@s.whatsapp.net`;
  console.log(`📱 Sending to JID: ${jid}`);
  console.log(`🔌 Socket state: user=${!!sock.user}, ready=${isWhatsAppReady}, ws=${sock.ws?.readyState}`);

  try {
    // Use transaction for more reliable message sending
    const result = await sock.sendMessage(jid, {
      text: message,
      linkPreview: false
    });
    console.log(`✅ Message sent to ${cleanNumber} (${jid}):`, result);
    return true;
  } catch (error) {
    console.error(`❌ Failed to send message to ${cleanNumber}:`, error);

    // Check if it's a specific Baileys error we can handle
    if (error?.output?.statusCode === 408 || error?.output?.statusCode === 405) {
      console.log('⚠️ Connection issue detected, socket may need reconnection');
      isWhatsAppReady = false;
    }

    // Try alternative: use onWhatsApp to resolve JID
    console.log('🔄 Trying alternative send method via onWhatsApp...');
    try {
      const results = await sock.onWhatsApp(cleanNumber);
      console.log('📋 onWhatsApp results:', JSON.stringify(results, null, 2));

      if (results && results.length > 0 && results[0]?.exists) {
        const { jid: resolvedJid } = results[0];
        console.log(`📱 Resolved JID: ${resolvedJid}`);
        const result2 = await sock.sendMessage(resolvedJid, {
          text: message,
          linkPreview: false
        });
        console.log(`✅ Message sent via resolved JID:`, result2);
        return true;
      } else {
        throw new Error('Number not on WhatsApp');
      }
    } catch (altError) {
      console.error(`❌ Alternative send also failed:`, altError);
      throw error; // Throw original error
    }
  }
}

// API Routes

// Get all employees
app.get('/api/employees', async (req, res) => {
  try {
    const [rows] = await pool.execute('SELECT id, name, role, whatsapp_number FROM employees ORDER BY id ASC');
    res.json(rows);
  } catch (error) {
    console.error('Error fetching employees:', error);
    res.status(500).json({ error: 'Failed to fetch employees' });
  }
});

// Add new employee
app.post('/api/employees', async (req, res) => {
  try {
    const { name, role, whatsapp_number } = req.body;

    if (!name || !whatsapp_number) {
      return res.status(400).json({ error: 'Name and WhatsApp number are required' });
    }

    const [result] = await pool.execute(
      'INSERT INTO employees (name, role, whatsapp_number) VALUES (?, ?, ?)',
      [name, role || 'Employee', whatsapp_number]
    );

    res.status(201).json({ id: result.insertId, name, role: role || 'Employee', whatsapp_number });
  } catch (error) {
    console.error('Error adding employee:', error);
    res.status(500).json({ error: 'Failed to add employee' });
  }
});

// Send payout notification
app.post('/api/send-payout', async (req, res) => {
  try {
    const { employeeId, amount } = req.body;

    if (!employeeId || !amount) {
      return res.status(400).json({ error: 'Employee ID and amount are required' });
    }

    // Get employee details
    const [employees] = await pool.execute(
      'SELECT id, name, whatsapp_number FROM employees WHERE id = ?',
      [employeeId]
    );

    if (employees.length === 0) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    const employee = employees[0];

    // Build message from template
    const currentDate = new Date().toLocaleDateString('en-GB');
    const message = (messageTemplate || `*Allied Tajar Payout Alert*\n\nAssalam-o-Alaikum {{employee_name}},\n\nAap ko Rs. {{amount}} ka payout receive hua hai.\n\nDate: {{date}}\n\nShukriya,\nAllied Tajar Team`)
      .replace('{{employee_name}}', employee.name)
      .replace('{{amount}}', amount)
      .replace('{{date}}', currentDate);

    // Ensure the socket is still open
    if (!sock || sock.user === undefined) {
      throw new Error('WhatsApp connection lost. Please reconnect.');
    }

    // Send WhatsApp message
    await sendWhatsAppMessage(employee.whatsapp_number, message);

    // Save transaction record
    await pool.execute(
      'INSERT INTO transactions (employee_id, amount, message) VALUES (?, ?, ?)',
      [employeeId, amount, message]
    );

    res.json({ success: true, message: 'Payout sent successfully' });
  } catch (error) {
    console.error('Error sending payout:', error);
    res.status(500).json({ error: error.message || 'Failed to send payout' });
  }
});

// Check WhatsApp status
app.get('/api/whatsapp-status', (req, res) => {
  res.json({ connected: isWhatsAppReady });
});

// Get current QR code
app.get('/api/qr-code', (req, res) => {
  if (currentQrDataUrl) {
    res.json({ qrCode: currentQrDataUrl, status: 'disconnected' });
  } else if (isWhatsAppReady) {
    res.json({ qrCode: null, status: 'connected', message: 'WhatsApp is already connected. No QR code needed.' });
  } else {
    res.status(404).json({ error: 'QR code not available. Please try again.', status: 'unknown' });
  }
});

// Logout from WhatsApp
app.post('/api/logout', async (req, res) => {
  try {
    if (sock) {
      await sock.logout();
    }
    res.json({ success: true, message: 'Logged out successfully. New QR code will be generated.' });
  } catch (error) {
    console.error('Logout error:', error);
    res.status(500).json({ error: 'Failed to logout' });
  }
});

// Get WhatsApp message template
app.get('/api/message-template', async (req, res) => {
  try {
    const [rows] = await pool.execute(
      'SELECT `value` FROM `settings` WHERE `key` = ?',
      ['whatsapp_payout_template']
    );
    if (rows.length > 0) {
      res.json({ template: rows[0].value });
    } else {
      res.json({ template: `*Allied Tajar Payout Alert*\n\nAssalam-o-Alaikum {{employee_name}},\n\nAap ko Rs. {{amount}} ka payout receive hua hai.\n\nDate: {{date}}\n\nShukriya,\nAllied Tajar Team` });
    }
  } catch (error) {
    console.error('Error fetching message template:', error);
    res.status(500).json({ error: 'Failed to fetch message template' });
  }
});

// Update WhatsApp message template
app.put('/api/message-template', async (req, res) => {
  try {
    const { template } = req.body;

    if (!template) {
      return res.status(400).json({ error: 'Template is required' });
    }

    // Validate template has required placeholders
    const requiredPlaceholders = ['{{employee_name}}', '{{amount}}', '{{date}}'];
    const missing = requiredPlaceholders.filter(p => !template.includes(p));
    if (missing.length > 0) {
      return res.status(400).json({
        error: `Template must contain placeholders: ${missing.join(', ')}`
      });
    }

    await pool.execute(
      'UPDATE `settings` SET `value` = ? WHERE `key` = ?',
      [template, 'whatsapp_payout_template']
    );

    // Reload template into memory
    await loadMessageTemplate();

    res.json({ success: true, message: 'Message template updated successfully' });
  } catch (error) {
    console.error('Error updating message template:', error);
    res.status(500).json({ error: 'Failed to update message template' });
  }
});

// Get transactions with optional date range filter
app.get('/api/transactions', async (req, res) => {
  try {
    const { from, to, search } = req.query;

    let query = `
      SELECT
        t.id,
        t.employee_id,
        t.amount,
        t.message,
        t.sent_at,
        e.name as employee_name,
        e.role as employee_role,
        e.whatsapp_number
      FROM transactions t
      JOIN employees e ON t.employee_id = e.id
    `;
    const params = [];

    if (from || to) {
      query += ' WHERE ';
      const conditions = [];
      if (from) {
        conditions.push('DATE(t.sent_at) >= ?');
        params.push(from);
      }
      if (to) {
        conditions.push('DATE(t.sent_at) <= ?');
        params.push(to);
      }
      if (search) {
        conditions.push('(e.name LIKE ? OR e.whatsapp_number LIKE ?)');
        params.push(`%${search}%`, `%${search}%`);
      }
      query += conditions.join(' AND ');
    } else if (search) {
      query += ' WHERE ';
      query += '(e.name LIKE ? OR e.whatsapp_number LIKE ?)';
      params.push(`%${search}%`, `%${search}%`);
    }

    query += ' ORDER BY t.sent_at DESC';

    const [rows] = await pool.execute(query, params);
    res.json(rows);
  } catch (error) {
    console.error('Error fetching transactions:', error);
    res.status(500).json({ error: 'Failed to fetch transactions' });
  }
});

// Update employee
app.put('/api/employees/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, role, whatsapp_number } = req.body;

    if (!name || !whatsapp_number) {
      return res.status(400).json({ error: 'Name and WhatsApp number are required' });
    }

    const [result] = await pool.execute(
      'UPDATE employees SET name = ?, role = ?, whatsapp_number = ? WHERE id = ?',
      [name, role || 'Employee', whatsapp_number, id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    res.json({ success: true, message: 'Employee updated successfully' });
  } catch (error) {
    console.error('Error updating employee:', error);
    res.status(500).json({ error: 'Failed to update employee' });
  }
});

// Delete employee
app.delete('/api/employees/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const [result] = await pool.execute(
      'DELETE FROM employees WHERE id = ?',
      [id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    res.json({ success: true, message: 'Employee deleted successfully' });
  } catch (error) {
    console.error('Error deleting employee:', error);
    res.status(500).json({ error: 'Failed to delete employee' });
  }
});

// Start server
async function startServer() {
  await initDatabase();
  await loadMessageTemplate();
  app.listen(PORT, async () => {
    console.log(`🚀 Server running on http://localhost:${PORT}`);
    await initWhatsApp();
  });
}

export default app;
startServer();

// Graceful shutdown
process.on('SIGINT', async () => {
  console.log('\nShutting down...');
  if (sock) await sock.logout();
  await pool.end();
  process.exit(0);
});
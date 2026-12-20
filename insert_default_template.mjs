import mysql from 'mysql2/promise';

async function insertDefaultTemplate() {
  const pool = mysql.createPool({
    host: 'localhost',
    user: 'root',
    password: '',
    database: 'allied_tajar'
  });

  const defaultTemplate = `*Allied Tajar Payout Alert*

Assalam-o-Alaikum {{employee_name}},

Aap ko Rs. {{amount}} ka payout receive hua hai.

Date: {{date}}

Shukriya,
Allied Tajar Team`;

  const query = `
    INSERT INTO \`settings\` (\`key\`, \`value\`, \`description\`)
    VALUES ('whatsapp_payout_template', ?, 'WhatsApp payout notification message template')
    ON DUPLICATE KEY UPDATE \`value\` = VALUES(\`value\`), \`description\` = VALUES(\`description\`)
  `;

  try {
    await pool.query(query, [defaultTemplate]);
    console.log('Default template inserted successfully!');
  } catch (error) {
    console.error('Error inserting default template:', error);
  } finally {
    await pool.end();
  }
}

insertDefaultTemplate();
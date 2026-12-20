const mysql = require('mysql2/promise');

async function createSettingsTable() {
  const pool = mysql.createPool({
    host: 'localhost',
    user: 'root',
    password: '',
    database: 'allied_tajar'
  });

  const query = `
    CREATE TABLE IF NOT EXISTS \`settings\` (
      \`id\` INT AUTO_INCREMENT PRIMARY KEY,
      \`key\` VARCHAR(100) NOT NULL UNIQUE,
      \`value\` TEXT,
      \`description\` VARCHAR(255),
      \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `;

  try {
    await pool.query(query);
    console.log('Settings table created successfully!');
  } catch (error) {
    console.error('Error creating settings table:', error);
  } finally {
    await pool.end();
  }
}

createSettingsTable();
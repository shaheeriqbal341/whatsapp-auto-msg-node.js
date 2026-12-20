-- Allied Tajar Database Schema
-- Run this in your MySQL database

CREATE DATABASE IF NOT EXISTS allied_tajar;
USE allied_tajar;

-- Employees table
CREATE TABLE IF NOT EXISTS employees (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  role VARCHAR(50) DEFAULT 'Employee',
  whatsapp_number VARCHAR(20) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Transactions table (to track payouts)
CREATE TABLE IF NOT EXISTS transactions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  employee_id INT NOT NULL,
  amount DECIMAL(10, 2) NOT NULL,
  message TEXT,
  sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

-- Sample data for testing
INSERT INTO employees (name, role, whatsapp_number) VALUES
('Ahmed Ali', 'Manager', '3001234567'),
('Fatima Khan', 'Accountant', '3012345678'),
('Mohammad Hassan', 'Sales Executive', '3023456789');
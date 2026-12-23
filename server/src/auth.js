const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const config = require('./config');
const { getDb } = require('./db');

function signToken(user) {
  return jwt.sign(
    { sub: user.id, email: user.email, name: user.name, role: user.role },
    config.jwtSecret,
    { expiresIn: '7d' }
  );
}

function sanitizeUser(row) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    createdAt: row.created_at,
  };
}

function authenticateToken(req, res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const token = header.slice(7).trim();
  try {
    const payload = jwt.verify(token, config.jwtSecret);
    const db = getDb();
    const user = db.prepare('SELECT id, email, name, role, created_at FROM users WHERE id = ?').get(payload.sub);
    if (!user) {
      return res.status(401).json({ error: 'Invalid user' });
    }
    req.user = sanitizeUser(user);
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function optionalAuth(req, _res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return next();
  }
  try {
    const payload = jwt.verify(header.slice(7).trim(), config.jwtSecret);
    const db = getDb();
    const user = db.prepare('SELECT id, email, name, role, created_at FROM users WHERE id = ?').get(payload.sub);
    if (user) req.user = sanitizeUser(user);
  } catch {
    // Ignore invalid optional token
  }
  return next();
}

function requireAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin role required' });
  }
  return next();
}

function signup({ email, password, name }) {
  if (!email || !password || !name) {
    const err = new Error('email, password, and name are required');
    err.status = 400;
    throw err;
  }
  const normalizedEmail = String(email).trim().toLowerCase();
  if (!normalizedEmail.includes('@') || String(password).length < 6) {
    const err = new Error('Valid email and password (min 6 chars) are required');
    err.status = 400;
    throw err;
  }
  const db = getDb();
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
  if (existing) {
    const err = new Error('Email already registered');
    err.status = 409;
    throw err;
  }
  const id = `user-${crypto.randomUUID()}`;
  const hash = bcrypt.hashSync(String(password), 10);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (id, email, password_hash, name, role, created_at)
     VALUES (?, ?, ?, ?, 'fan', ?)`
  ).run(id, normalizedEmail, hash, String(name).trim(), now);

  const user = { id, email: normalizedEmail, name: String(name).trim(), role: 'fan', created_at: now };
  return { token: signToken(user), user: sanitizeUser(user) };
}

function login({ email, password }) {
  if (!email || !password) {
    const err = new Error('email and password are required');
    err.status = 400;
    throw err;
  }
  const normalizedEmail = String(email).trim().toLowerCase();
  const db = getDb();
  const row = db.prepare('SELECT * FROM users WHERE email = ?').get(normalizedEmail);
  if (!row || !bcrypt.compareSync(String(password), row.password_hash)) {
    const err = new Error('Invalid email or password');
    err.status = 401;
    throw err;
  }
  const user = sanitizeUser(row);
  return { token: signToken(row), user };
}

module.exports = {
  authenticateToken,
  optionalAuth,
  requireAdmin,
  signup,
  login,
  signToken,
};

// লগইন ও টোকেন যাচাই (JWT) + প্রথমবার পাসওয়ার্ড ছাড়া প্রবেশ + পাসওয়ার্ড সেট/বদলানো
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const db = require('./db');

const router = express.Router();

const FIRST_TIME_SENTINEL = '__FIRST_TIME_NO_PASSWORD__';

// ডামি হ্যাশ: ইউজার না থাকলেও একই সময় লাগে, তাই কে আছে কে নেই তা সময় মেপে বোঝা যায় না
const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', 10);

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'অনেকবার চেষ্টা হয়েছে, ১৫ মিনিট পরে আবার চেষ্টা করুন।' },
});

// অ্যাপের জন্য হালকা লিমিট (পাসওয়ার্ড ব্রুটফোর্স ঠেকাতে)
const appLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'অনেকবার চেষ্টা হয়েছে, একটু পরে আবার চেষ্টা করুন।' },
});

// টোকেন তৈরি (একই ফরম্যাট সব লগইনে)
function makeToken(user) {
  return jwt.sign(
    { sub: user.id, username: user.username, role: user.role },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
  );
}

// ---------- ইউজারনেম+পাসওয়ার্ড লগইন (অ্যাডমিন/অপারেটরের জন্য) ----------

// POST /api/auth/login  { "username": "...", "password": "..." }
router.post('/login', loginLimiter, async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      return res.status(400).json({ error: 'ইউজারনেম ও পাসওয়ার্ড দিন।' });
    }

    const result = await db.query('SELECT * FROM users WHERE username = $1', [username.trim()]);
    const user = result.rows[0];
    const ok = bcrypt.compareSync(password, user ? user.password_hash : DUMMY_HASH);

    if (!user || !ok) {
      return res.status(401).json({ error: 'ইউজারনেম অথবা পাসওয়ার্ড ভুল।' });
    }

    const token = makeToken(user);
    res.json({ token, user: { id: user.id, username: user.username, role: user.role } });
  } catch (err) {
    console.error('login error:', err);
    res.status(500).json({ error: 'লগইন করা যায়নি।' });
  }
});

// ---------- অ্যাপের পাসওয়ার্ড অবস্থা যাচাই ----------
// শুধু ইউজার অ্যাপের ভেতর থেকে পাসওয়ার্ড সেট করলেই ('user_password_active' = 'true') পাসওয়ার্ড চালু হবে;
// এর আগ পর্যন্ত প্রথমবার পাসওয়ার্ড ছাড়াই সরাসরি ঢোকা যাবে।
async function getUserActivePasswordHash() {
  const r = await db.query(
    "SELECT key, value FROM settings WHERE key IN ('app_password_hash', 'user_password_active')"
  );
  const map = {};
  for (const row of r.rows) {
    map[row.key] = row.value;
  }
  if (map.user_password_active === 'true' && map.app_password_hash) {
    return map.app_password_hash;
  }
  return null;
}

const APP_USER = { id: 0, username: 'app', role: 'operator' };

// GET /api/auth/status — অ্যাপে ইউজার কোনো পাসওয়ার্ড সেট করেছেন কিনা তা জানায়
router.get('/status', async (req, res) => {
  try {
    const storedHash = await getUserActivePasswordHash();
    res.json({ hasPassword: Boolean(storedHash) });
  } catch (err) {
    console.error('auth status error:', err);
    res.status(500).json({ error: 'সার্ভারের অবস্থা যাচাই করা যায়নি।' });
  }
});

// POST /api/auth/app-login  { "password": "..." }
router.post('/app-login', appLoginLimiter, async (req, res) => {
  try {
    const { password } = req.body || {};
    const storedHash = await getUserActivePasswordHash();

    // প্রথমবার (ইউজার এখনো কোনো পাসওয়ার্ড সেট করেননি): পাসওয়ার্ড ছাড়াই টোকেন দেওয়া হবে
    if (!storedHash) {
      const token = jwt.sign(
        { sub: APP_USER.id, username: APP_USER.username, role: APP_USER.role },
        process.env.JWT_SECRET,
        { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
      );
      return res.json({ token, user: APP_USER, firstTime: true });
    }

    // ইউজার পাসওয়ার্ড সেট করে থাকলে সঠিক পাসওয়ার্ড ছাড়া ঢোকা যাবে না
    if (typeof password !== 'string' || !password || password === FIRST_TIME_SENTINEL) {
      return res.status(401).json({ error: 'পাসওয়ার্ড দিন।', passwordRequired: true });
    }

    const ok = bcrypt.compareSync(password, storedHash);
    if (!ok) {
      return res.status(401).json({ error: 'পাসওয়ার্ড ভুল।' });
    }

    const token = jwt.sign(
      { sub: APP_USER.id, username: APP_USER.username, role: APP_USER.role },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
    );
    res.json({ token, user: APP_USER, firstTime: false });
  } catch (err) {
    console.error('app-login error:', err);
    res.status(500).json({ error: 'লগইন করা যায়নি।' });
  }
});

// ---------- প্রতিটি সুরক্ষিত রাউটের আগে বসে ----------
// Authorization: Bearer <token>
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');

  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ error: 'লগইন করা প্রয়োজন।' });
  }

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.user = { id: payload.sub, username: payload.username, role: payload.role };
    next();
  } catch (err) {
    return res.status(401).json({ error: 'টোকেন সঠিক নয় অথবা মেয়াদ শেষ, আবার লগইন করুন।' });
  }
}

// ---------- বর্তমান পাসওয়ার্ড যাচাই (লক অপশন বা পাসওয়ার্ড বদলানোর আগে) ----------
// POST /api/auth/verify-password  { "password": "..." }
router.post('/verify-password', requireAuth, async (req, res) => {
  try {
    const storedHash = await getUserActivePasswordHash();

    // এখনো কোনো পাসওয়ার্ড সেট না থাকলে সরাসরি অনুমতি দেবে
    if (!storedHash) {
      return res.json({ ok: true, noPasswordSet: true });
    }

    const { password } = req.body || {};
    if (typeof password !== 'string' || !password) {
      return res.status(400).json({ error: 'পাসওয়ার্ড দিন।' });
    }

    const ok = bcrypt.compareSync(password, storedHash);
    if (!ok) {
      return res.status(401).json({ error: 'পাসওয়ার্ড ভুল।' });
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('verify-password error:', err);
    res.status(500).json({ error: 'পাসওয়ার্ড যাচাই করা যায়নি।' });
  }
});

// ---------- পাসওয়ার্ড সেট করা বা বদলানো ----------
// POST /api/auth/change-password  { "currentPassword": "...", "newPassword": "..." }
router.post('/change-password', requireAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (typeof newPassword !== 'string' || newPassword.length < 6) {
      return res.status(400).json({ error: 'নতুন পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে।' });
    }

    const storedHash = await getUserActivePasswordHash();

    // আগে থেকে ইউজার পাসওয়ার্ড সেট করে থাকলে বর্তমান পাসওয়ার্ড মিলিয়ে নিতে হবে
    if (storedHash) {
      if (typeof currentPassword !== 'string' || !currentPassword) {
        return res.status(400).json({ error: 'বর্তমান পাসওয়ার্ড দিন।' });
      }
      const ok = bcrypt.compareSync(currentPassword, storedHash);
      if (!ok) {
        return res.status(401).json({ error: 'বর্তমান পাসওয়ার্ড ভুল।' });
      }
    }

    const newHash = bcrypt.hashSync(newPassword, 10);
    await db.query(
      "INSERT INTO settings (key, value) VALUES ('app_password_hash', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [newHash]
    );
    await db.query(
      "INSERT INTO settings (key, value) VALUES ('user_password_active', 'true') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"
    );

    const token = jwt.sign(
      { sub: APP_USER.id, username: APP_USER.username, role: APP_USER.role },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
    );
    res.json({ ok: true, token });
  } catch (err) {
    console.error('change-password error:', err);
    res.status(500).json({ error: 'পাসওয়ার্ড বদলানো যায়নি।' });
  }
});

// নির্দিষ্ট ভূমিকা (যেমন admin) ছাড়া ঢুকতে না দেওয়া
function requireRole(role) {
  return (req, res, next) => {
    if (!req.user || req.user.role !== role) {
      return res.status(403).json({ error: 'এই কাজের অনুমতি আপনার নেই।' });
    }
    next();
  };
}

module.exports = { router, requireAuth, requireRole };

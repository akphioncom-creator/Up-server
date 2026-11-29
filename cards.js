const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const db = require('./db');
const { upload, removePhoto, UPLOAD_DIR } = require('./upload');
const { requireRole } = require('./auth');
const face = require('./face');

const router = express.Router();
const MARRIED = 'বিবাহিত';
const DEFAULT_VECTOR_DIM = Number(face && face.DESCRIPTOR_DIM) || 128;

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const toEnglishDigits = (text) =>
  String(text || '').replace(/[০-৯]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x09e6 + 48));

// কার্ডের ইভেন্ট সংরক্ষণের টেবিল না থাকলে স্বয়ংক্রিয়ভাবে তৈরি করে নেবে
let eventsTableReady = false;
async function ensureCardEventsTable() {
  if (eventsTableReady) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS card_events (
      id         SERIAL PRIMARY KEY,
      card_code  TEXT NOT NULL,
      action     TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_card_events_code ON card_events(card_code);
  `);
  eventsTableReady = true;
}

// ভেক্টরকে যাচাই ও L2-normalize করা
function normalizeFaceVector(rawVector) {
  let vec = rawVector;
  if (typeof vec === 'string') {
    const trimmed = vec.trim();
    if (!trimmed) return null;
    try {
      vec = JSON.parse(trimmed);
    } catch (_) {
      return null;
    }
  }
  if (!Array.isArray(vec) || vec.length !== DEFAULT_VECTOR_DIM) {
    return null;
  }
  const nums = vec.map((n) => Number(n));
  if (nums.some((n) => !Number.isFinite(n))) {
    return null;
  }

  let sumSq = 0;
  for (let i = 0; i < nums.length; i += 1) {
    sumSq += nums[i] * nums[i];
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return null;

  return nums.map((n) => n / norm);
}

// ফ্লোট অ্যারে থেকে PostgreSQL BYTEA উপযোগী Buffer তৈরি
function vectorToBuffer(normalized) {
  if (!normalized) return null;
  if (face && typeof face.toBlob === 'function') {
    return face.toBlob(normalized);
  }
  return Buffer.from(new Float32Array(normalized).buffer);
}

// PostgreSQL BYTEA Buffer থেকে ফ্লোট অ্যারে ফেরত আনা
function bufferToVector(buf) {
  if (!buf) return null;
  if (face && typeof face.fromBlob === 'function') {
    return face.fromBlob(buf);
  }
  const floatArr = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
  return Array.from(floatArr);
}

// দুই ভেক্টরের মধ্যে Euclidean দূরত্ব হিসাব করা
function calcVectorDistance(a, b) {
  if (face && typeof face.distance === 'function') {
    return face.distance(a, b);
  }
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    const diff = a[i] - b[i];
    sum += diff * diff;
  }
  return Math.sqrt(sum);
}

// অ্যাপ থেকে পাঠানো ফেস ভেক্টর (JSON অ্যারে বা JSON স্ট্রিং) কে Buffer এ রূপান্তর
function parseFaceVector(body) {
  const normalized = normalizeFaceVector(body && body.faceVector);
  if (normalized) {
    return vectorToBuffer(normalized);
  }
  return null;
}

// ডাটাবেসের সারি থেকে অ্যাপের জন্য পূর্ণাঙ্গ কার্ড অবজেক্ট তৈরি
function toCard(row) {
  return {
    id: row.client_id || String(row.id),
    uniqueCode: row.unique_code,
    name: row.name,
    fatherName: row.father_name || '',
    motherName: row.mother_name || '',
    phone: row.phone,
    nid: row.nid,
    dob: row.dob || '',
    age: row.age,
    ageText: row.age_text || '',
    gender: row.gender || '',
    maritalStatus: row.marital_status || '',
    spouseNid: row.spouse_nid || '',
    occupation: row.occupation || '',
    socialStatus: row.social_status || '',
    areaType: row.area_type || '',
    areaName: row.area_name || '',
    ward: row.ward || '',
    village: row.village || '',
    upazila: row.upazila || '',
    district: row.district || '',
    photoUrl: row.photo ? `/api/cards/${row.unique_code}/photo` : '',
    hasFace: Boolean(row.face_vector),
    scannedAt: row.scanned_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// মোট ও স্ক্যান হওয়া কার্ডের হিসাব
async function getScanSummaryCounts() {
  const res = await db.query(`
    SELECT
      COUNT(*)::int AS total,
      COUNT(scanned_at)::int AS scanned
    FROM cards
  `);
  return {
    total: res.rows[0] ? res.rows[0].total : 0,
    scanned: res.rows[0] ? res.rows[0].scanned : 0,
  };
}

// GET /api/cards — সকল কার্ডের তালিকা (পাতা ধরে ও সার্চসহ)
router.get('/', async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
    const offset = (page - 1) * limit;
    const rawQ = str(req.query.q);
    const digitQ = toEnglishDigits(rawQ);

    let whereSql = '';
    const params = [];

    if (rawQ) {
      params.push(`%${digitQ}%`, `%${rawQ}%`);
      whereSql = `WHERE nid ILIKE $1 OR unique_code ILIKE $1 OR phone ILIKE $1 OR name ILIKE $2`;
    }

    const countRes = await db.query(`SELECT COUNT(*)::int AS total FROM cards ${whereSql}`, params);
    const total = countRes.rows[0] ? countRes.rows[0].total : 0;

    const listParams = [...params, limit, offset];
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const listRes = await db.query(
      `SELECT * FROM cards ${whereSql} ORDER BY created_at DESC, id DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      listParams
    );

    return res.json({
      items: listRes.rows.map(toCard),
      total,
      page,
      limit,
    });
  } catch (err) {
    console.error('GET /api/cards error:', err);
    return res.status(500).json({ error: 'তালিকা আনা যায়নি।' });
  }
});

// POST /api/cards — নতুন কার্ড তৈরি ও মুখের ভেক্টর সংরক্ষণ
router.post('/', upload.single('photo'), async (req, res) => {
  const photoName = req.file ? req.file.filename : '';
  let body = req.body || {};

  try {
    if (body.data) {
      body = typeof body.data === 'string' ? JSON.parse(body.data) : body.data;
    }

    let faceVectorBuffer = parseFaceVector(body);

    // যদি অ্যাপ থেকে ভেক্টর না আসে কিন্তু ছবি আপলোড হয়ে থাকে এবং সার্ভারে ফেস মডেল চালু থাকে, তবে সার্ভার থেকেই ভেক্টর বের করবে
    if (!faceVectorBuffer && req.file && face && typeof face.extractFromFile === 'function') {
      try {
        const extracted = await face.extractFromFile(req.file.path);
        const normalized = normalizeFaceVector(extracted);
        if (normalized) {
          faceVectorBuffer = vectorToBuffer(normalized);
        }
      } catch (extractErr) {
        console.warn('Server-side face extraction skipped:', extractErr.message);
      }
    }

    const cleanNid = toEnglishDigits(str(body.nid));
    const clientId = str(body.clientId) || null;

    if (!cleanNid) {
      removePhoto(photoName);
      return res.status(400).json({ error: 'এনআইডি নম্বর দিন।' });
    }

    // একই clientId আগে থেকেই সেভ হয়ে থাকলে ডুপ্লিকেট না বানিয়ে প্রয়োজনে ভেক্টর আপডেট করে আগেরটিই ফেরত দেওয়া
    if (clientId) {
      const clientRes = await db.query('SELECT * FROM cards WHERE client_id = $1 LIMIT 1', [clientId]);
      if (clientRes.rows.length > 0) {
        removePhoto(photoName);
        let existingRow = clientRes.rows[0];
        if (faceVectorBuffer && !existingRow.face_vector) {
          const upd = await db.query(
            'UPDATE cards SET face_vector = $1, updated_at = $2 WHERE id = $3 RETURNING *',
            [faceVectorBuffer, new Date().toISOString(), existingRow.id]
          );
          if (upd.rows[0]) existingRow = upd.rows[0];
        }
        return res.status(200).json({ card: toCard(existingRow), duplicate: true });
      }
    }

    // এনআইডি চেক
    const nidRes = await db.query('SELECT unique_code FROM cards WHERE nid = $1 LIMIT 1', [cleanNid]);
    if (nidRes.rows.length > 0) {
      removePhoto(photoName);
      return res.status(409).json({
        error: 'এই এনআইডি দিয়ে কার্ড আগেই তৈরি করা আছে।',
        uniqueCode: nidRes.rows[0].unique_code,
      });
    }

    const code = String(crypto.randomInt(100000000000, 1000000000000));
    const now = str(body.createdAt) || new Date().toISOString();
    const updatedNow = new Date().toISOString();
    const createdBy = req.user && Number.isInteger(req.user.id) && req.user.id > 0 ? req.user.id : null;

    const result = await db.query(
      `INSERT INTO cards (
        unique_code, client_id, nid, name, father_name, mother_name, phone, dob, age, age_text,
        gender, marital_status, spouse_nid, occupation, social_status, area_type, area_name, ward,
        village, upazila, district, photo, face_vector, created_at, updated_at, created_by
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26) RETURNING *`,
      [
        code,
        clientId,
        cleanNid,
        str(body.name),
        str(body.fatherName),
        str(body.motherName),
        str(body.phone),
        str(body.dob),
        body.age === '' || body.age === undefined || body.age === null ? null : Number(body.age),
        str(body.ageText),
        str(body.gender),
        str(body.maritalStatus),
        str(body.maritalStatus) === MARRIED ? toEnglishDigits(str(body.spouseNid)) : str(body.spouseNid),
        str(body.occupation),
        str(body.socialStatus),
        str(body.areaType),
        str(body.areaName),
        str(body.ward),
        str(body.village),
        str(body.upazila),
        str(body.district),
        photoName,
        faceVectorBuffer,
        now,
        updatedNow,
        createdBy,
      ]
    );

    return res.status(201).json({ card: toCard(result.rows[0]) });
  } catch (err) {
    removePhoto(photoName);
    console.error('POST /api/cards error:', err);
    return res.status(500).json({ error: 'কার্ড তৈরি করা যায়নি।' });
  }
});

// PUT /api/cards/:code/face-vector — এডিট করা ছবির ভেক্টর আলাদাভাবে সার্ভারে সেভ বা আপডেট করা
router.put('/:code/face-vector', async (req, res) => {
  try {
    const code = toEnglishDigits(str(req.params.code));
    const faceVectorBuffer = parseFaceVector(req.body);
    if (!code || !faceVectorBuffer) {
      return res.status(400).json({ error: 'সঠিক মুখের ভেক্টর পাওয়া যায়নি।' });
    }

    const updated = await db.query(
      'UPDATE cards SET face_vector = $1, updated_at = $2 WHERE unique_code = $3 RETURNING *',
      [faceVectorBuffer, new Date().toISOString(), code]
    );

    if (updated.rows.length === 0) {
      return res.status(404).json({ error: 'কার্ড পাওয়া যায়নি।' });
    }

    return res.json({ ok: true, card: toCard(updated.rows[0]) });
  } catch (err) {
    console.error('PUT /api/cards/:code/face-vector error:', err);
    return res.status(500).json({ error: 'ভেক্টর সংরক্ষণ করা যায়নি।' });
  }
});

// GET /api/cards/check-nid/:nid — এনআইডি নম্বর সার্ভারে আগেই আছে কিনা দেখা
router.get('/check-nid/:nid', async (req, res) => {
  try {
    const cleanNid = toEnglishDigits(str(req.params.nid));
    if (!cleanNid) {
      return res.json({ exists: false });
    }
    const result = await db.query('SELECT unique_code FROM cards WHERE nid = $1 LIMIT 1', [cleanNid]);
    return res.json({
      exists: result.rows.length > 0,
      uniqueCode: result.rows[0] ? result.rows[0].unique_code : null,
    });
  } catch (err) {
    console.error('GET /api/cards/check-nid error:', err);
    return res.status(500).json({ error: 'এনআইডি যাচাই করা যায়নি।' });
  }
});

// GET /api/cards/scans/summary — মোট ও স্ক্যান হওয়া কার্ডের সংখ্যা
router.get('/scans/summary', async (req, res) => {
  try {
    const summary = await getScanSummaryCounts();
    return res.json(summary);
  } catch (err) {
    console.error('GET /api/cards/scans/summary error:', err);
    return res.status(500).json({ error: 'অগ্রগতি আনা যায়নি।' });
  }
});

// POST /api/cards/scans/reset — নতুন দফা শুরু (সবার স্ক্যান চিহ্ন মুছে ফেলা)
router.post('/scans/reset', async (req, res) => {
  try {
    const result = await db.query('UPDATE cards SET scanned_at = NULL WHERE scanned_at IS NOT NULL');
    return res.json({ ok: true, cleared: result.rowCount || 0 });
  } catch (err) {
    console.error('POST /api/cards/scans/reset error:', err);
    return res.status(500).json({ error: 'রিস্টার্ট করা যায়নি।' });
  }
});

// POST /api/cards/face-search — অ্যাপ থেকে আসা ভেক্টর দিয়ে সার্চ ও ডিটেক্ট করা
router.post('/face-search', upload.none(), async (req, res) => {
  try {
    const incomingVector = normalizeFaceVector(req.body && req.body.faceVector);
    if (!incomingVector) {
      return res.status(400).json({ error: 'ভেক্টর সঠিক নয়।' });
    }

    const rows = (await db.query('SELECT * FROM cards WHERE face_vector IS NOT NULL')).rows;
    let best = null;

    for (const row of rows) {
      const stored = bufferToVector(row.face_vector);
      if (!stored) continue;
      const d = calcVectorDistance(incomingVector, stored);
      if (best === null || d < best.distance) best = { distance: d, row };
    }

    const maxThreshold = Number(face && face.MATCH_DISTANCE) || 0.6;
    if (!best || best.distance > maxThreshold) {
      return res.json({ match: false, message: 'মিল পাওয়া যায়নি।' });
    }

    const alreadyScanned = Boolean(best.row.scanned_at);
    if (!alreadyScanned) {
      const scannedAt = new Date().toISOString();
      await db.query('UPDATE cards SET scanned_at = $1 WHERE id = $2', [scannedAt, best.row.id]);
      best.row.scanned_at = scannedAt;
    }

    return res.json({
      match: true,
      status: alreadyScanned ? 'duplicate' : 'success',
      card: toCard(best.row),
      distance: best.distance,
    });
  } catch (err) {
    console.error('POST /api/cards/face-search error:', err);
    return res.status(500).json({ error: 'সার্চে সমস্যা হয়েছে।' });
  }
});

// GET /api/cards/:code/photo — ব্যক্তির ছবি (লগইন টোকেনসহ)
router.get('/:code/photo', async (req, res) => {
  try {
    const code = toEnglishDigits(str(req.params.code));
    const result = await db.query('SELECT photo FROM cards WHERE unique_code = $1 LIMIT 1', [code]);
    if (result.rows.length === 0 || !result.rows[0].photo) {
      return res.status(404).json({ error: 'ছবি পাওয়া যায়নি।' });
    }

    const safeFileName = path.basename(String(result.rows[0].photo));
    const resolvedUploadDir = path.resolve(UPLOAD_DIR);
    const fullPath = path.resolve(resolvedUploadDir, safeFileName);

    if (!fullPath.startsWith(resolvedUploadDir + path.sep) || !fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'ছবি পাওয়া যায়নি।' });
    }

    return res.sendFile(fullPath, (sendErr) => {
      if (sendErr && !res.headersSent) {
        res.status(404).json({ error: 'ছবি পাওয়া যায়নি।' });
      }
    });
  } catch (err) {
    console.error('GET /api/cards/:code/photo error:', err);
    return res.status(500).json({ error: 'ছবি আনা যায়নি।' });
  }
});

// GET /api/cards/:code/history — কার্ডের ইতিহাস দেখা
router.get('/:code/history', async (req, res) => {
  try {
    await ensureCardEventsTable();
    const code = toEnglishDigits(str(req.params.code));
    const result = await db.query(
      'SELECT id, action, created_at FROM card_events WHERE card_code = $1 ORDER BY created_at DESC LIMIT 50',
      [code]
    );
    return res.json({ events: result.rows });
  } catch (err) {
    console.error('GET /api/cards/:code/history error:', err);
    return res.status(500).json({ error: 'ইতিহাস আনা যায়নি।' });
  }
});

// POST /api/cards/:code/events — কার্ড খোলা বা সেভ করার ইভেন্ট সংরক্ষণ
router.post('/:code/events', async (req, res) => {
  try {
    await ensureCardEventsTable();
    const code = toEnglishDigits(str(req.params.code));
    const action = str(req.body && req.body.action);
    if (!code || !action) {
      return res.status(400).json({ error: 'তথ্য অসম্পূর্ণ।' });
    }
    await db.query('INSERT INTO card_events (card_code, action) VALUES ($1, $2)', [code, action]);
    return res.json({ ok: true });
  } catch (err) {
    console.error('POST /api/cards/:code/events error:', err);
    return res.status(500).json({ error: 'ইভেন্ট সংরক্ষণ করা যায়নি।' });
  }
});

// POST /api/cards/:code/scan — কিউআর কোড স্ক্যান যাচাই ও চিহ্ন বসানো
router.post('/:code/scan', async (req, res) => {
  try {
    const code = toEnglishDigits(str(req.params.code));
    const result = await db.query('SELECT * FROM cards WHERE unique_code = $1 LIMIT 1', [code]);

    if (result.rows.length === 0) {
      const summary = await getScanSummaryCounts();
      return res.json({ status: 'notfound', summary });
    }

    const row = result.rows[0];
    if (row.scanned_at) {
      const summary = await getScanSummaryCounts();
      return res.json({
        status: 'duplicate',
        card: toCard(row),
        summary,
      });
    }

    const scannedAt = new Date().toISOString();
    const updated = await db.query(
      'UPDATE cards SET scanned_at = $1, updated_at = $1 WHERE id = $2 RETURNING *',
      [scannedAt, row.id]
    );
    const summary = await getScanSummaryCounts();

    return res.json({
      status: 'success',
      card: toCard(updated.rows[0]),
      summary,
    });
  } catch (err) {
    console.error('POST /api/cards/:code/scan error:', err);
    return res.status(500).json({ error: 'কার্ড যাচাই করা যায়নি।' });
  }
});

// GET /api/cards/:code — নির্দিষ্ট কার্ডের তথ্য
router.get('/:code', async (req, res) => {
  try {
    const code = toEnglishDigits(str(req.params.code));
    const result = await db.query('SELECT * FROM cards WHERE unique_code = $1 LIMIT 1', [code]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'কার্ড পাওয়া যায়নি।' });
    }
    return res.json({ card: toCard(result.rows[0]) });
  } catch (err) {
    console.error('GET /api/cards/:code error:', err);
    return res.status(500).json({ error: 'কার্ড আনা যায়নি।' });
  }
});

// DELETE /api/cards/:code — কার্ড মুছে ফেলা
router.delete('/:code', async (req, res) => {
  try {
    const code = toEnglishDigits(str(req.params.code));
    const result = await db.query('DELETE FROM cards WHERE unique_code = $1 RETURNING photo', [code]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'কার্ড পাওয়া যায়নি।' });
    }
    if (result.rows[0].photo) {
      removePhoto(result.rows[0].photo);
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/cards/:code error:', err);
    return res.status(500).json({ error: 'মুছে ফেলা যায়নি।' });
  }
});

module.exports = router;

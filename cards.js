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
const MIN_VECTOR_DIM = 32;
const MAX_VECTOR_DIM = 2048;

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const toEnglishDigits = (text) =>
  String(text || '').replace(/[০-৯]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x09e6 + 48));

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
  if (!Array.isArray(vec) || vec.length < MIN_VECTOR_DIM || vec.length > MAX_VECTOR_DIM) {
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

function vectorToBuffer(normalized) {
  if (!normalized) return null;
  if (face && typeof face.toBlob === 'function') {
    const blob = face.toBlob(normalized);
    if (Buffer.isBuffer(blob) && blob.length > 0) return blob;
  }
  return Buffer.from(new Float32Array(normalized).buffer);
}

function bufferToVector(buf) {
  if (!buf) return null;

  if (Array.isArray(buf)) {
    return normalizeFaceVector(buf);
  }

  if (typeof buf === 'string') {
    const trimmed = buf.trim();
    if (!trimmed) return null;
    const parsedJson = normalizeFaceVector(trimmed);
    if (parsedJson) return parsedJson;

    if (trimmed.startsWith('\\x') || trimmed.startsWith('0x')) {
      const hexPart = trimmed.replace(/^(\\x|0x)/i, '');
      if (hexPart.length % 2 === 0) {
        const hexBuf = Buffer.from(hexPart, 'hex');
        return bufferToVector(hexBuf);
      }
    }
    return null;
  }

  if (Buffer.isBuffer(buf)) {
    if (buf.length === 0) return null;
    if (buf[0] === 91) {
      const asText = buf.toString('utf8');
      const parsedJson = normalizeFaceVector(asText);
      if (parsedJson) return parsedJson;
    }

    let arr = null;
    if (face && typeof face.fromBlob === 'function') {
      arr = face.fromBlob(buf);
    }
    if (!Array.isArray(arr) || arr.length === 0) {
      const alignedBytes = Uint8Array.from(buf);
      const floatArr = new Float32Array(
        alignedBytes.buffer,
        0,
        Math.floor(alignedBytes.byteLength / 4)
      );
      arr = Array.from(floatArr);
    }
    return normalizeFaceVector(arr);
  }

  return null;
}

function compareVectors(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return { similarityPercent: 0, distance: Infinity };
  }
  let dot = 0;
  let sumSqDiff = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    const diff = a[i] - b[i];
    sumSqDiff += diff * diff;
  }
  const clampedDot = Math.max(0, Math.min(1, dot));
  const similarityPercent = Math.round(clampedDot * 1000) / 10;
  const distance = Math.sqrt(sumSqDiff);
  return { similarityPercent, distance };
}

function parseFaceVector(body) {
  const candidate = body && (body.faceVector !== undefined ? body.faceVector : body.vector);
  const normalized = normalizeFaceVector(candidate);
  if (normalized) {
    return { normalized, buffer: vectorToBuffer(normalized) };
  }
  return null;
}

function toCard(row) {
  const decodedVec = bufferToVector(row.face_vector);
  const roundedVec = decodedVec
    ? decodedVec.map((n) => Number(n.toFixed(6)))
    : null;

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
    hasFace: Boolean(roundedVec),
    vectorLength: roundedVec ? roundedVec.length : 0,
    faceVector: roundedVec,
    scannedAt: row.scanned_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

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

// POST /api/cards — নতুন কার্ড তৈরি (একই এনআইডি নম্বর দ্বিতীয়বার গ্রহণ করা হবে না)
router.post('/', upload.single('photo'), async (req, res) => {
  const photoName = req.file ? req.file.filename : '';
  let body = req.body || {};

  try {
    if (body.data) {
      body = typeof body.data === 'string' ? JSON.parse(body.data) : body.data;
    }

    const cleanNid = toEnglishDigits(str(body.nid));
    const clientId = str(body.clientId) || null;

    if (!cleanNid) {
      removePhoto(photoName);
      return res.status(400).json({ error: 'এনআইডি নম্বর দিন।' });
    }

    // এনআইডি নম্বর আগে থেকেই সার্ভারে থাকলে দ্বিতীয়বার গ্রহণ করা হবে না
    const nidRes = await db.query('SELECT unique_code FROM cards WHERE nid = $1 LIMIT 1', [cleanNid]);
    if (nidRes.rows.length > 0) {
      removePhoto(photoName);
      return res.status(409).json({
        error: 'এই এনআইডি নম্বরটি আগেই সার্ভারে নিবন্ধিত আছে। দ্বিতীয়বার গ্রহণ করা হবে না।',
        uniqueCode: nidRes.rows[0].unique_code,
      });
    }

    let parsedVec = parseFaceVector(body);
    let faceVectorBuffer = parsedVec ? parsedVec.buffer : null;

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

    const card = toCard(result.rows[0]);
    return res.status(201).json({
      card,
      hasFace: card.hasFace,
      vectorLength: card.vectorLength,
    });
  } catch (err) {
    removePhoto(photoName);
    if (err && err.code === '23505') {
      return res.status(409).json({
        error: 'এই এনআইডি নম্বরটি আগেই সার্ভারে নিবন্ধিত আছে। দ্বিতীয়বার গ্রহণ করা হবে না।',
      });
    }
    console.error('POST /api/cards error:', err);
    return res.status(500).json({ error: 'কার্ড তৈরি করা যায়নি।' });
  }
});

router.post('/face-bind', async (req, res) => {
  try {
    const rawKey = str(
      req.body && (req.body.nidOrCode || req.body.nid || req.body.uniqueCode || req.body.code)
    );
    const cleanInput = toEnglishDigits(rawKey);
    const parsedVec = parseFaceVector(req.body);

    if (!cleanInput || !parsedVec) {
      return res.status(400).json({ error: 'সঠিক এনআইডি/কোড বা মুখের ভেক্টর পাওয়া যায়নি।' });
    }

    const updated = await db.query(
      'UPDATE cards SET face_vector = $1, updated_at = $2 WHERE nid = $3 OR unique_code = $3 RETURNING *',
      [parsedVec.buffer, new Date().toISOString(), cleanInput]
    );

    if (updated.rows.length === 0) {
      return res.status(404).json({ error: 'এই এনআইডি বা কার্ড কোডে কোনো নিবন্ধিত কার্ড পাওয়া যায়নি।' });
    }

    const card = toCard(updated.rows[0]);
    return res.json({
      ok: true,
      card,
      hasFace: card.hasFace,
      vectorLength: card.vectorLength,
    });
  } catch (err) {
    console.error('POST /api/cards/face-bind error:', err);
    return res.status(500).json({ error: 'ভেক্টর সংরক্ষণ করা যায়নি।' });
  }
});

router.put('/by-nid/:nid/face-vector', async (req, res) => {
  try {
    const cleanInput = toEnglishDigits(str(req.params.nid));
    const parsedVec = parseFaceVector(req.body);
    if (!cleanInput || !parsedVec) {
      return res.status(400).json({ error: 'সঠিক এনআইডি/কোড বা মুখের ভেক্টর পাওয়া যায়নি।' });
    }

    const updated = await db.query(
      'UPDATE cards SET face_vector = $1, updated_at = $2 WHERE nid = $3 OR unique_code = $3 RETURNING *',
      [parsedVec.buffer, new Date().toISOString(), cleanInput]
    );

    if (updated.rows.length === 0) {
      return res.status(404).json({ error: 'এই এনআইডি বা কার্ড কোডে কোনো নিবন্ধিত কার্ড পাওয়া যায়নি।' });
    }

    const card = toCard(updated.rows[0]);
    return res.json({
      ok: true,
      card,
      hasFace: card.hasFace,
      vectorLength: card.vectorLength,
    });
  } catch (err) {
    console.error('PUT /api/cards/by-nid/:nid/face-vector error:', err);
    return res.status(500).json({ error: 'ভেক্টর সংরক্ষণ করা যায়নি।' });
  }
});

router.put('/:code/face-vector', async (req, res) => {
  try {
    const code = toEnglishDigits(str(req.params.code));
    const parsedVec = parseFaceVector(req.body);
    if (!code || !parsedVec) {
      return res.status(400).json({ error: 'সঠিক মুখের ভেক্টর পাওয়া যায়নি।' });
    }

    const updated = await db.query(
      'UPDATE cards SET face_vector = $1, updated_at = $2 WHERE unique_code = $3 RETURNING *',
      [parsedVec.buffer, new Date().toISOString(), code]
    );

    if (updated.rows.length === 0) {
      return res.status(404).json({ error: 'কার্ড পাওয়া যায়নি।' });
    }

    const card = toCard(updated.rows[0]);
    return res.json({
      ok: true,
      card,
      hasFace: card.hasFace,
      vectorLength: card.vectorLength,
    });
  } catch (err) {
    console.error('PUT /api/cards/:code/face-vector error:', err);
    return res.status(500).json({ error: 'ভেক্টর সংরক্ষণ করা যায়নি।' });
  }
});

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

router.get('/scans/summary', async (req, res) => {
  try {
    const summary = await getScanSummaryCounts();
    return res.json(summary);
  } catch (err) {
    console.error('GET /api/cards/scans/summary error:', err);
    return res.status(500).json({ error: 'অগ্রগতি আনা যায়নি।' });
  }
});

router.post('/scans/reset', async (req, res) => {
  try {
    const result = await db.query('UPDATE cards SET scanned_at = NULL WHERE scanned_at IS NOT NULL');
    return res.json({ ok: true, cleared: result.rowCount || 0 });
  } catch (err) {
    console.error('POST /api/cards/scans/reset error:', err);
    return res.status(500).json({ error: 'রিস্টার্ট করা যায়নি।' });
  }
});

router.post('/face-search', upload.none(), async (req, res) => {
  try {
    const incomingVector = normalizeFaceVector(req.body && req.body.faceVector);
    if (!incomingVector) {
      return res.status(400).json({ error: 'ভেক্টর সঠিক নয়।' });
    }

    const rows = (await db.query('SELECT * FROM cards WHERE face_vector IS NOT NULL')).rows;
    let best = null;
    let validDecodedCount = 0;

    for (const row of rows) {
      const stored = bufferToVector(row.face_vector);
      if (!stored) continue;
      validDecodedCount += 1;

      const { similarityPercent, distance } = compareVectors(incomingVector, stored);
      if (best === null || similarityPercent > best.similarityPercent) {
        best = { similarityPercent, distance, row };
      }
    }

    const bestSimilarity = best ? best.similarityPercent : 0;

    if (!best || bestSimilarity < 50) {
      return res.json({
        match: false,
        reason: 'not_registered',
        similarityPercent: bestSimilarity,
        totalVectors: validDecodedCount,
        message: 'এটি সার্ভারে নিবন্ধিত নয়',
      });
    }

    if (bestSimilarity < 65) {
      return res.json({
        match: false,
        reason: 'low_confidence',
        similarityPercent: bestSimilarity,
        totalVectors: validDecodedCount,
        message: `মুখের মিল ${bestSimilarity}% পাওয়া গেছে (কমপক্ষে ৬৫% মিল প্রয়োজন)।`,
      });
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
      similarityPercent: bestSimilarity,
      totalVectors: validDecodedCount,
      distance: best.distance,
    });
  } catch (err) {
    console.error('POST /api/cards/face-search error:', err);
    return res.status(500).json({ error: 'সার্চে সমস্যা হয়েছে।' });
  }
});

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

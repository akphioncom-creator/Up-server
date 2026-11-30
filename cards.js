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
const FACE_MATCH_THRESHOLD = 55; // ৫৫% বা তার বেশি মিললে ভেরিফাই সফল হবে
const VECTOR_CACHE_TTL_MS = 5 * 60 * 1000; // ৫ মিনিট পরপর ব্যাকগ্রাউন্ডে ক্যাশ রিফ্রেশ হবে

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const toEnglishDigits = (text) =>
  String(text || '').replace(/[০-৯]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x09e6 + 48));

let supportTablesReady = false;
let cachedRoundNumber = null;

// ইন-মেমোরি ফেস ভেক্টর ক্যাশ (একসাথে ৫০+ ইউজারের চাপ সামলানোর জন্য)
// Map<number, { id: number, uniqueCode: string, vector: Float32Array }>
const faceVectorCache = new Map();
let vectorCacheLoadedAt = 0;
let vectorCacheLoadPromise = null;

async function ensureSupportTables() {
  if (supportTablesReady) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS card_events (
      id         SERIAL PRIMARY KEY,
      card_code  TEXT NOT NULL,
      action     TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_card_events_code ON card_events(card_code);

    CREATE TABLE IF NOT EXISTS scan_rounds (
      id              SERIAL PRIMARY KEY,
      round_number    INTEGER NOT NULL,
      total_cards     INTEGER NOT NULL DEFAULT 0,
      scanned_count   INTEGER NOT NULL DEFAULT 0,
      unscanned_count INTEGER NOT NULL DEFAULT 0,
      scanned_items   JSONB NOT NULL DEFAULT '[]'::jsonb,
      reset_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_scan_rounds_round ON scan_rounds(round_number DESC);

    INSERT INTO settings (key, value)
    VALUES ('current_scan_round', '1')
    ON CONFLICT (key) DO NOTHING;
  `);
  supportTablesReady = true;
}

async function getCurrentScanRound() {
  if (Number.isFinite(cachedRoundNumber) && cachedRoundNumber > 0) {
    return cachedRoundNumber;
  }
  await ensureSupportTables();
  const res = await db.query(`SELECT value FROM settings WHERE key = 'current_scan_round' LIMIT 1`);
  const parsed = res.rows[0] ? parseInt(res.rows[0].value, 10) : 1;
  cachedRoundNumber = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
  return cachedRoundNumber;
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
  if (!Array.isArray(vec) && !(vec instanceof Float32Array)) {
    return null;
  }
  if (vec.length < MIN_VECTOR_DIM || vec.length > MAX_VECTOR_DIM) {
    return null;
  }

  const len = vec.length;
  const nums = new Array(len);
  let sumSq = 0;

  for (let i = 0; i < len; i += 1) {
    const n = Number(vec[i]);
    if (!Number.isFinite(n)) return null;
    nums[i] = n;
    sumSq += n * n;
  }

  const norm = Math.sqrt(sumSq);
  if (norm === 0) return null;

  for (let i = 0; i < len; i += 1) {
    nums[i] /= norm;
  }
  return nums;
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

  if (Array.isArray(buf) || buf instanceof Float32Array) {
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
    if ((!Array.isArray(arr) && !(arr instanceof Float32Array)) || arr.length === 0) {
      const alignedBytes = Uint8Array.from(buf);
      arr = new Float32Array(
        alignedBytes.buffer,
        0,
        Math.floor(alignedBytes.byteLength / 4)
      );
    }
    return normalizeFaceVector(arr);
  }

  return null;
}

// ক্যাশে একটি কার্ডের ভেক্টর যুক্ত বা আপডেট করা
function upsertVectorInCache(rowId, uniqueCode, normalizedVector) {
  const id = Number(rowId);
  if (!Number.isFinite(id) || id <= 0 || !normalizedVector) return;
  faceVectorCache.set(id, {
    id,
    uniqueCode: String(uniqueCode || ''),
    vector: Float32Array.from(normalizedVector),
  });
}

// ক্যাশ থেকে ডিলিট হওয়া কার্ড সরিয়ে ফেলা
function removeVectorFromCacheByCode(uniqueCode) {
  const target = String(uniqueCode || '').trim();
  if (!target) return;
  for (const [id, entry] of faceVectorCache.entries()) {
    if (entry.uniqueCode === target) {
      faceVectorCache.delete(id);
      break;
    }
  }
}

// ডাটাবেজ থেকে সব ফেস ভেক্টর একবার লোড করে ইন-মেমোরি ক্যাশ তৈরি করা (Concurrent-safe)
async function ensureFaceVectorCache(forceRefresh = false) {
  const now = Date.now();
  if (
    !forceRefresh &&
    vectorCacheLoadedAt > 0 &&
    now - vectorCacheLoadedAt < VECTOR_CACHE_TTL_MS
  ) {
    return;
  }

  if (vectorCacheLoadPromise) {
    await vectorCacheLoadPromise;
    return;
  }

  vectorCacheLoadPromise = (async () => {
    try {
      const res = await db.query(
        'SELECT id, unique_code, face_vector FROM cards WHERE face_vector IS NOT NULL'
      );
      const nextMap = new Map();
      for (let i = 0; i < res.rows.length; i += 1) {
        const row = res.rows[i];
        const decoded = bufferToVector(row.face_vector);
        if (!decoded) continue;
        const id = Number(row.id);
        nextMap.set(id, {
          id,
          uniqueCode: String(row.unique_code || ''),
          vector: Float32Array.from(decoded),
        });
      }
      faceVectorCache.clear();
      for (const [k, v] of nextMap.entries()) {
        faceVectorCache.set(k, v);
      }
      vectorCacheLoadedAt = Date.now();
    } finally {
      vectorCacheLoadPromise = null;
    }
  })();

  await vectorCacheLoadPromise;
}

// দ্রুত কোসাইন সিমিলারিটি ও দূরত্ব গণনা (Float32Array অপ্টিমাইজড)
function compareVectorsFast(a, b) {
  if (!a || !b || a.length !== b.length) {
    return { similarityPercent: 0, distance: Infinity };
  }
  let dot = 0;
  let sumSqDiff = 0;
  const len = a.length;
  for (let i = 0; i < len; i += 1) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    const diff = va - vb;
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
  const isScanned = Boolean(row.scanned_at);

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
    isScanned,
    scanStatus: isScanned ? 'scanned' : 'unscanned',
    scannedAt: row.scanned_at,
    scanCount: Number(row.scan_count || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function getScanSummaryCounts() {
  const [currentRound, res] = await Promise.all([
    getCurrentScanRound(),
    db.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(scanned_at)::int AS scanned
      FROM cards
    `),
  ]);
  const total = res.rows[0] ? res.rows[0].total : 0;
  const scanned = res.rows[0] ? res.rows[0].scanned : 0;
  return {
    total,
    scanned,
    unscanned: Math.max(0, total - scanned),
    currentRound,
  };
}

// GET /api/cards — তালিকা আনা (scanStatus = 'all' | 'scanned' | 'unscanned' ফিল্টারসহ)
router.get('/', async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
    const offset = (page - 1) * limit;
    const rawQ = str(req.query.q);
    const digitQ = toEnglishDigits(rawQ);
    const scanStatus = str(req.query.scanStatus || req.query.status).toLowerCase();

    const conditions = [];
    const params = [];

    if (rawQ) {
      params.push(`%${digitQ}%`, `%${rawQ}%`);
      const idx1 = params.length - 1;
      const idx2 = params.length;
      conditions.push(
        `(nid ILIKE $${idx1} OR unique_code ILIKE $${idx1} OR phone ILIKE $${idx1} OR name ILIKE $${idx2})`
      );
    }

    if (scanStatus === 'scanned') {
      conditions.push(`scanned_at IS NOT NULL`);
    } else if (scanStatus === 'unscanned' || scanStatus === 'pending' || scanStatus === 'normal') {
      conditions.push(`scanned_at IS NULL`);
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const listParams = [...params, limit, offset];
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const [countRes, listRes, summary] = await Promise.all([
      db.query(`SELECT COUNT(*)::int AS total FROM cards ${whereSql}`, params),
      db.query(
        `SELECT * FROM cards ${whereSql} ORDER BY created_at DESC, id DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        listParams
      ),
      getScanSummaryCounts(),
    ]);

    const total = countRes.rows[0] ? countRes.rows[0].total : 0;

    return res.json({
      items: listRes.rows.map(toCard),
      total,
      page,
      limit,
      summary,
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

    const nidRes = await db.query('SELECT unique_code FROM cards WHERE nid = $1 LIMIT 1', [cleanNid]);
    if (nidRes.rows.length > 0) {
      removePhoto(photoName);
      return res.status(409).json({
        error: 'এই এনআইডি নম্বরটি আগেই সার্ভারে নিবন্ধিত আছে। দ্বিতীয়বার গ্রহণ করা হবে না।',
        uniqueCode: nidRes.rows[0].unique_code,
      });
    }

    const parsedVec = parseFaceVector(body);
    let normalizedVec = parsedVec ? parsedVec.normalized : null;
    let faceVectorBuffer = parsedVec ? parsedVec.buffer : null;

    if (!faceVectorBuffer && req.file && face && typeof face.extractFromFile === 'function') {
      try {
        const extracted = await face.extractFromFile(req.file.path);
        const normalized = normalizeFaceVector(extracted);
        if (normalized) {
          normalizedVec = normalized;
          faceVectorBuffer = vectorToBuffer(normalized);
        }
      } catch (extractErr) {
        console.warn('Server-side face extraction skipped:', extractErr.message);
      }
    }

    const code = String(crypto.randomInt(100000000000, 1000000000000));
    const now = str(body.createdAt) || new Date().toISOString();
    const updatedNow = new Date().toISOString();
    const createdBy =
      req.user && Number.isInteger(req.user.id) && req.user.id > 0 ? req.user.id : null;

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
        str(body.maritalStatus) === MARRIED
          ? toEnglishDigits(str(body.spouseNid))
          : str(body.spouseNid),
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

    const insertedRow = result.rows[0];
    if (normalizedVec) {
      upsertVectorInCache(insertedRow.id, insertedRow.unique_code, normalizedVec);
    }

    const card = toCard(insertedRow);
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

    const updatedRow = updated.rows[0];
    upsertVectorInCache(updatedRow.id, updatedRow.unique_code, parsedVec.normalized);

    const card = toCard(updatedRow);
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

    const updatedRow = updated.rows[0];
    upsertVectorInCache(updatedRow.id, updatedRow.unique_code, parsedVec.normalized);

    const card = toCard(updatedRow);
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

    const updatedRow = updated.rows[0];
    upsertVectorInCache(updatedRow.id, updatedRow.unique_code, parsedVec.normalized);

    const card = toCard(updatedRow);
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

// স্ক্যান অগ্রগতি: মোট, স্ক্যান হয়েছে, স্ক্যান হয়নি এবং বর্তমান দফা নম্বর
router.get('/scans/summary', async (req, res) => {
  try {
    const summary = await getScanSummaryCounts();
    return res.json(summary);
  } catch (err) {
    console.error('GET /api/cards/scans/summary error:', err);
    return res.status(500).json({ error: 'অগ্রগতি আনা যায়নি।' });
  }
});

// কোন কার্ডগুলো স্ক্যান করা হয়েছে এবং কোনগুলো এখনো স্ক্যান করা হয়নি তার পূর্ণ তালিকা সার্ভার থেকে আনা
router.get('/scans/lists', async (req, res) => {
  try {
    const [summary, scannedRes, unscannedRes] = await Promise.all([
      getScanSummaryCounts(),
      db.query(`
        SELECT unique_code, nid, name, phone, area_type, area_name, ward, scanned_at, scan_count
        FROM cards
        WHERE scanned_at IS NOT NULL
        ORDER BY scanned_at DESC
      `),
      db.query(`
        SELECT unique_code, nid, name, phone, area_type, area_name, ward, created_at, scan_count
        FROM cards
        WHERE scanned_at IS NULL
        ORDER BY created_at DESC, id DESC
      `),
    ]);

    const scanned = scannedRes.rows.map((r) => ({
      uniqueCode: r.unique_code,
      nid: r.nid,
      name: r.name,
      phone: r.phone,
      areaType: r.area_type || '',
      areaName: r.area_name || '',
      ward: r.ward || '',
      isScanned: true,
      scannedAt: r.scanned_at,
      scanCount: Number(r.scan_count || 0),
    }));

    const unscanned = unscannedRes.rows.map((r) => ({
      uniqueCode: r.unique_code,
      nid: r.nid,
      name: r.name,
      phone: r.phone,
      areaType: r.area_type || '',
      areaName: r.area_name || '',
      ward: r.ward || '',
      isScanned: false,
      scannedAt: null,
      scanCount: Number(r.scan_count || 0),
    }));

    return res.json({
      ok: true,
      summary,
      scanned,
      unscanned,
    });
  } catch (err) {
    console.error('GET /api/cards/scans/lists error:', err);
    return res.status(500).json({ error: 'স্ক্যান তালিকা আনা যায়নি।' });
  }
});

// রিসেট দেওয়ার পর আগের দফাগুলোর যেসব তথ্য সার্ভারে সংরক্ষিত আছে তা দেখার রুট
router.get('/scans/rounds', async (req, res) => {
  try {
    await ensureSupportTables();
    const [currentRound, result] = await Promise.all([
      getCurrentScanRound(),
      db.query(`
        SELECT id, round_number, total_cards, scanned_count, unscanned_count, scanned_items, reset_at
        FROM scan_rounds
        ORDER BY round_number DESC, id DESC
        LIMIT 50
      `),
    ]);

    const rounds = result.rows.map((r) => ({
      id: r.id,
      roundNumber: r.round_number,
      totalCards: r.total_cards,
      scannedCount: r.scanned_count,
      unscannedCount: r.unscanned_count,
      scannedItems: Array.isArray(r.scanned_items) ? r.scanned_items : [],
      resetAt: r.reset_at,
    }));

    return res.json({
      ok: true,
      currentRound,
      rounds,
    });
  } catch (err) {
    console.error('GET /api/cards/scans/rounds error:', err);
    return res.status(500).json({ error: 'আগের দফার তথ্য আনা যায়নি।' });
  }
});

// নতুন দফা শুরু (রিসেট): আগের দফার স্ক্যানকৃত সব তথ্য সার্ভারে সংরক্ষণ করে সব কার্ড আবার স্বাভাবিক (unscanned) করা
router.post('/scans/reset', async (req, res) => {
  try {
    await ensureSupportTables();
    const currentRound = await getCurrentScanRound();

    const [scannedRes, totalRes] = await Promise.all([
      db.query(`
        SELECT unique_code, nid, name, phone, area_type, area_name, ward, scanned_at
        FROM cards
        WHERE scanned_at IS NOT NULL
        ORDER BY scanned_at ASC
      `),
      db.query(`SELECT COUNT(*)::int AS total FROM cards`),
    ]);

    const scannedRows = scannedRes.rows;
    const totalCards = totalRes.rows[0] ? totalRes.rows[0].total : 0;
    const scannedCount = scannedRows.length;
    const unscannedCount = Math.max(0, totalCards - scannedCount);

    const archivedItems = scannedRows.map((r) => ({
      uniqueCode: r.unique_code,
      nid: r.nid,
      name: r.name,
      phone: r.phone,
      areaType: r.area_type || '',
      areaName: r.area_name || '',
      ward: r.ward || '',
      scannedAt: r.scanned_at,
    }));

    const resetAt = new Date().toISOString();

    const archiveRes = await db.query(
      `INSERT INTO scan_rounds (round_number, total_cards, scanned_count, unscanned_count, scanned_items, reset_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       RETURNING id, round_number, total_cards, scanned_count, unscanned_count, reset_at`,
      [currentRound, totalCards, scannedCount, unscannedCount, JSON.stringify(archivedItems), resetAt]
    );

    const result = await db.query(
      'UPDATE cards SET scanned_at = NULL, updated_at = $1 WHERE scanned_at IS NOT NULL',
      [resetAt]
    );

    const nextRound = currentRound + 1;
    await db.query(
      `INSERT INTO settings (key, value)
       VALUES ('current_scan_round', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [String(nextRound)]
    );
    cachedRoundNumber = nextRound;

    const summary = await getScanSummaryCounts();

    return res.json({
      ok: true,
      cleared: result.rowCount || 0,
      archivedRound: archiveRes.rows[0],
      summary,
    });
  } catch (err) {
    console.error('POST /api/cards/scans/reset error:', err);
    return res.status(500).json({ error: 'রিস্টার্ট করা যায়নি।' });
  }
});

// ইন-মেমোরি ভেক্টর ক্যাশ + অ্যাটমিক ডুপ্লিকেট লক দিয়ে দ্রুত ফেস ভেরিফিকেশন
router.post('/face-search', upload.none(), async (req, res) => {
  try {
    const incomingNormalized = normalizeFaceVector(req.body && req.body.faceVector);
    if (!incomingNormalized) {
      return res.status(400).json({ error: 'ভেক্টর সঠিক নয়।' });
    }
    const incomingFloat = Float32Array.from(incomingNormalized);

    await ensureFaceVectorCache(false);

    let best = null;
    const totalVectors = faceVectorCache.size;

    for (const entry of faceVectorCache.values()) {
      const { similarityPercent, distance } = compareVectorsFast(incomingFloat, entry.vector);
      if (best === null || similarityPercent > best.similarityPercent) {
        best = {
          similarityPercent,
          distance,
          id: entry.id,
          uniqueCode: entry.uniqueCode,
        };
      }
    }

    const bestSimilarity = best ? best.similarityPercent : 0;

    if (!best || bestSimilarity < 45) {
      return res.json({
        match: false,
        reason: 'not_registered',
        similarityPercent: bestSimilarity,
        totalVectors,
        message: 'এটি সার্ভারে নিবন্ধিত নয়',
      });
    }

    if (bestSimilarity < FACE_MATCH_THRESHOLD) {
      return res.json({
        match: false,
        reason: 'low_confidence',
        similarityPercent: bestSimilarity,
        totalVectors,
        message: `মুখের মিল ${bestSimilarity}% পাওয়া গেছে (কমপক্ষে ${FACE_MATCH_THRESHOLD}% মিল প্রয়োজন)।`,
      });
    }

    await ensureSupportTables();
    const scannedAt = new Date().toISOString();

    // অ্যাটমিক স্ক্যান লক: একসাথে ৫০ জন স্ক্যান করলেও একই ব্যক্তি দুইবার success হবে না
    const atomicClaim = await db.query(
      `UPDATE cards
       SET scanned_at = $1, scan_count = COALESCE(scan_count, 0) + 1, updated_at = $1
       WHERE id = $2 AND scanned_at IS NULL
       RETURNING *`,
      [scannedAt, best.id]
    );

    if (atomicClaim.rows.length > 0) {
      const claimedRow = atomicClaim.rows[0];
      await db.query(
        'INSERT INTO card_events (card_code, action) VALUES ($1, $2)',
        [claimedRow.unique_code, 'face_scanned']
      );
      const summary = await getScanSummaryCounts();
      return res.json({
        match: true,
        status: 'success',
        card: toCard(claimedRow),
        summary,
        similarityPercent: bestSimilarity,
        totalVectors,
        distance: best.distance,
      });
    }

    // আগেই স্ক্যান হয়ে থাকলে কার্ডের বর্তমান তথ্য নিয়ে duplicate দেখানো
    const existingRes = await db.query('SELECT * FROM cards WHERE id = $1 LIMIT 1', [best.id]);
    if (existingRes.rows.length === 0) {
      faceVectorCache.delete(best.id);
      return res.json({
        match: false,
        reason: 'not_registered',
        similarityPercent: 0,
        totalVectors: faceVectorCache.size,
        message: 'এটি সার্ভারে নিবন্ধিত নয়',
      });
    }

    const summary = await getScanSummaryCounts();
    return res.json({
      match: true,
      status: 'duplicate',
      card: toCard(existingRes.rows[0]),
      summary,
      similarityPercent: bestSimilarity,
      totalVectors,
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
    await ensureSupportTables();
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
    await ensureSupportTables();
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

// অ্যাটমিক স্ক্যান লকসহ QR কোড যাচাই
router.post('/:code/scan', async (req, res) => {
  try {
    await ensureSupportTables();
    const code = toEnglishDigits(str(req.params.code));
    if (!code) {
      const summary = await getScanSummaryCounts();
      return res.json({ status: 'notfound', summary });
    }

    const scannedAt = new Date().toISOString();

    // একসাথে একাধিক ফোন একই কার্ড স্ক্যান করলে কেবল প্রথমটিই scanned_at বসাতে পারবে
    const atomicClaim = await db.query(
      `UPDATE cards
       SET scanned_at = $1, scan_count = COALESCE(scan_count, 0) + 1, updated_at = $1
       WHERE unique_code = $2 AND scanned_at IS NULL
       RETURNING *`,
      [scannedAt, code]
    );

    if (atomicClaim.rows.length > 0) {
      await db.query(
        'INSERT INTO card_events (card_code, action) VALUES ($1, $2)',
        [code, 'qr_scanned']
      );
      const summary = await getScanSummaryCounts();
      return res.json({
        status: 'success',
        card: toCard(atomicClaim.rows[0]),
        summary,
      });
    }

    // আপডেট না হলে কার্ডটি আগেই স্ক্যান হয়েছে অথবা ডাটাবেজে নেই
    const result = await db.query('SELECT * FROM cards WHERE unique_code = $1 LIMIT 1', [code]);
    const summary = await getScanSummaryCounts();

    if (result.rows.length === 0) {
      return res.json({ status: 'notfound', summary });
    }

    return res.json({
      status: 'duplicate',
      card: toCard(result.rows[0]),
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
    removeVectorFromCacheByCode(code);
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

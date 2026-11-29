// মূল সার্ভার ফাইল: চালু করতে npm start
require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const db = require('./db');

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
  console.error('ত্রুটি: .env ফাইলে কমপক্ষে ৩২ অক্ষরের JWT_SECRET দিন (.env.example দেখুন)।');
  process.exit(1);
}

const { router: authRouter, requireAuth } = require('./auth');
const cardsRouter = require('./cards');
const verifyRouter = require('./verify');
const face = require('./face'); // পুরনো ফলব্যাক মডিউল (এখন মোবাইল অ্যাপের MobileFaceNet ভেক্টর সরাসরি ব্যবহৃত হবে)

const app = express();

// রেন্ডার বা ক্লাউড প্রক্সির পেছনে রেট লিমিট সঠিকভাবে কাজ করার জন্য ট্রাস্ট প্রক্সি সেট করা হলো
app.set('trust proxy', 1);

app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// মোবাইল অ্যাপের জন্য CORS লাগে না; শুধু ওয়েব থেকে ডাকলে CORS_ORIGIN দিন
const origins = (process.env.CORS_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
if (origins.length) app.use(cors({ origin: origins }));

app.use(express.json({ limit: '2mb' }));

// ============================================================================
// অন-ডিভাইস MobileFaceNet ১২৮-মাত্রার বায়োমেট্রিক ফেস ভেক্টর ইঞ্জিন (PostgreSQL)
// ============================================================================

const VECTOR_DIM = 128;
let faceVectorColumnType = 'jsonb'; // 'jsonb' | 'array' | 'text'
let hasScannedAtColumn = true;

// db মডিউল থেকে নিরাপদে SQL কুয়েরি চালানো
function runQuery(text, params = []) {
  if (db && typeof db.query === 'function') {
    return db.query(text, params);
  }
  if (db && db.pool && typeof db.pool.query === 'function') {
    return db.pool.query(text, params);
  }
  throw new Error('ডাটাবেজ query ফাংশন পাওয়া যায়নি।');
}

// ইনকামিং ভেক্টর যাচাই ও L2-normalize করা
function sanitizeAndNormalizeVector(raw) {
  if (!raw) return null;
  let arr = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      arr = JSON.parse(trimmed);
    } catch (_) {
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        arr = trimmed.slice(1, -1).split(',').map((s) => Number(s.trim()));
      } else {
        return null;
      }
    }
  }
  if (!Array.isArray(arr) || arr.length !== VECTOR_DIM) return null;

  const nums = arr.map((v) => Number(v));
  if (nums.some((v) => !Number.isFinite(v))) return null;

  let sumSq = 0;
  for (let i = 0; i < VECTOR_DIM; i += 1) {
    sumSq += nums[i] * nums[i];
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return null;

  return nums.map((v) => Number((v / norm).toFixed(6)));
}

// ডাটাবেজের কলাম টাইপ অনুযায়ী ভেক্টর ফরম্যাট করা
function formatVectorForDb(vector) {
  if (faceVectorColumnType === 'array') {
    return vector;
  }
  return JSON.stringify(vector);
}

// দুটি ১২৮-মাত্রার ভেক্টরের মধ্যে কোসাইন সিমিলারিটি (-1 থেকে +1) হিসাব করা
function computeCosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB)) return 0;
  if (vecA.length !== VECTOR_DIM || vecB.length !== VECTOR_DIM) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < VECTOR_DIM; i += 1) {
    const a = Number(vecA[i]) || 0;
    const b = Number(vecB[i]) || 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }

  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// ডাটাবেজের row থেকে অ্যাপের উপযোগী কার্ড অবজেক্ট তৈরি
function mapCardRowToClient(row) {
  const vec = sanitizeAndNormalizeVector(row.face_vector);
  const uniqueCode = row.unique_code || row.uniqueCode || '';
  return {
    id: row.id,
    uniqueCode,
    name: row.name || '',
    fatherName: row.father_name || '',
    motherName: row.mother_name || '',
    nid: row.nid || '',
    phone: row.phone || '',
    dob: row.dob || '',
    age: row.age !== undefined ? row.age : null,
    ageText: row.age_text || '',
    gender: row.gender || '',
    maritalStatus: row.marital_status || '',
    spouseNid: row.spouse_nid || '',
    occupation: row.occupation || '',
    socialStatus: row.social_status || '',
    areaType: row.area_type || '',
    areaName: row.area_name || '',
    ward: row.ward || '',
    village: row.village || row.area_name || '',
    upazila: row.upazila || '',
    district: row.district || '',
    photoUrl: row.photo_url || (uniqueCode ? `/api/cards/${uniqueCode}/photo` : null),
    scannedAt: row.scanned_at || null,
    createdAt: row.created_at || null,
    hasFace: Boolean(vec),
    faceVector: vec,
  };
}

// সার্ভার চালুর সময় PostgreSQL-এ face_vector কলাম ও তার টাইপ নিশ্চিত করা
async function ensureFaceVectorSchema() {
  await runQuery(`
    ALTER TABLE cards
    ADD COLUMN IF NOT EXISTS face_vector JSONB;
  `);

  const colRes = await runQuery(`
    SELECT column_name, data_type
    FROM information_schema.columns
    WHERE table_name = 'cards'
      AND column_name IN ('face_vector', 'scanned_at');
  `);

  hasScannedAtColumn = false;
  for (const row of colRes.rows || []) {
    if (row.column_name === 'face_vector') {
      const dt = String(row.data_type || '').toLowerCase();
      if (dt === 'array') faceVectorColumnType = 'array';
      else if (dt.includes('json')) faceVectorColumnType = 'jsonb';
      else faceVectorColumnType = 'text';
    }
    if (row.column_name === 'scanned_at') {
      hasScannedAtColumn = true;
    }
  }
  console.log(`AI ফেস ভেক্টর কলাম প্রস্তুত (type=${faceVectorColumnType}, scanned_at=${hasScannedAtColumn})`);
}

// নির্দিষ্ট uniqueCode-এ ভেক্টর সেভ/আপডেট করা
async function saveVectorByUniqueCode(uniqueCode, vector) {
  const dbVal = formatVectorForDb(vector);
  const castSql = faceVectorColumnType === 'jsonb' ? '$1::jsonb' : '$1';
  const result = await runQuery(
    `UPDATE cards
     SET face_vector = ${castSql}
     WHERE unique_code = $2
     RETURNING *`,
    [dbVal, uniqueCode]
  );
  return result.rows && result.rows[0] ? result.rows[0] : null;
}

// এনআইডি অথবা uniqueCode দিয়ে ভেক্টর সেভ/আপডেট করা
async function saveVectorByNidOrCode(nidOrCode, vector) {
  const dbVal = formatVectorForDb(vector);
  const castSql = faceVectorColumnType === 'jsonb' ? '$1::jsonb' : '$1';
  const result = await runQuery(
    `UPDATE cards
     SET face_vector = ${castSql}
     WHERE nid = $2 OR unique_code = $2
     RETURNING *`,
    [dbVal, nidOrCode]
  );
  return result.rows && result.rows[0] ? result.rows[0] : null;
}

// রিকোয়েস্ট বডি থেকে ভেক্টর পড়া
function extractVectorFromBody(body) {
  if (!body) return null;
  const raw =
    body.faceVector !== undefined
      ? body.faceVector
      : body.face_vector !== undefined
      ? body.face_vector
      : body.vector;
  return sanitizeAndNormalizeVector(raw);
}

// হ্যান্ডলার ১: কার্ড কোড দিয়ে ভেক্টর সেভ/আপডেট করা
async function handleSaveVectorByCode(req, res) {
  try {
    const code = String(req.params.code || (req.body && req.body.uniqueCode) || '').trim();
    const vector = extractVectorFromBody(req.body);

    if (!code) {
      return res.status(400).json({ ok: false, error: 'কার্ড কোড দেওয়া হয়নি।', message: 'কার্ড কোড দেওয়া হয়নি।' });
    }
    if (!vector) {
      return res.status(400).json({ ok: false, error: 'সঠিক ১২৮-মাত্রার ফেস ভেক্টর পাওয়া যায়নি।', message: 'সঠিক ১২৮-মাত্রার ফেস ভেক্টর পাওয়া যায়নি।' });
    }

    const updatedRow = await saveVectorByUniqueCode(code, vector);
    if (!updatedRow) {
      return res.status(404).json({ ok: false, error: 'এই কার্ড কোডে কোনো কার্ড পাওয়া যায়নি।', message: 'এই কার্ড কোডে কোনো কার্ড পাওয়া যায়নি।' });
    }

    const card = mapCardRowToClient(updatedRow);
    console.log(`[FaceVector] কার্ড কোড ${code}-এ নতুন ভেক্টর আপডেট হয়েছে: [${vector.slice(0, 3).join(', ')}...]`);
    return res.json({
      ok: true,
      message: 'AI মুখের ভেক্টর সংরক্ষিত হয়েছে।',
      hasFace: true,
      faceVector: card.faceVector,
      card,
    });
  } catch (err) {
    console.error('Save face vector by code error:', err);
    return res.status(500).json({ ok: false, error: 'সার্ভারে ভেক্টর সংরক্ষণ করতে সমস্যা হয়েছে।', message: 'সার্ভারে ভেক্টর সংরক্ষণ করতে সমস্যা হয়েছে।' });
  }
}

// হ্যান্ডলার ২: এনআইডি নম্বর অথবা কার্ড কোড দিয়ে পুরনো কার্ডে ভেক্টর যুক্ত/আপডেট করা
async function handleBindFaceVector(req, res) {
  try {
    const nidOrCode = String(
      (req.body && (req.body.nidOrCode || req.body.nid || req.body.uniqueCode || req.body.code)) || ''
    ).trim();
    const vector = extractVectorFromBody(req.body);

    if (!nidOrCode) {
      return res.status(400).json({ ok: false, error: 'এনআইডি নম্বর অথবা কার্ড কোড লিখুন।', message: 'এনআইডি নম্বর অথবা কার্ড কোড লিখুন।' });
    }
    if (!vector) {
      return res.status(400).json({ ok: false, error: 'সঠিক ১২৮-মাত্রার ফেস ভেক্টর পাওয়া যায়নি।', message: 'সঠিক ১২৮-মাত্রার ফেস ভেক্টর পাওয়া যায়নি।' });
    }

    const updatedRow = await saveVectorByNidOrCode(nidOrCode, vector);
    if (!updatedRow) {
      return res.status(404).json({
        ok: false,
        error: 'এই এনআইডি বা কার্ড কোডে সার্ভারে কোনো নিবন্ধিত কার্ড পাওয়া যায়নি।',
        message: 'এই এনআইডি বা কার্ড কোডে সার্ভারে কোনো নিবন্ধিত কার্ড পাওয়া যায়নি।',
      });
    }

    const card = mapCardRowToClient(updatedRow);
    console.log(`[FaceVector] NID/Code ${nidOrCode}-এ নতুন ভেক্টর আপডেট হয়েছে: [${vector.slice(0, 3).join(', ')}...]`);
    return res.json({
      ok: true,
      message: 'AI মুখের ভেক্টর কার্ডের সাথে যুক্ত হয়েছে।',
      hasFace: true,
      faceVector: card.faceVector,
      card,
    });
  } catch (err) {
    console.error('Bind face vector error:', err);
    return res.status(500).json({ ok: false, error: 'সার্ভারে ভেক্টর যুক্ত করতে সমস্যা হয়েছে।', message: 'সার্ভারে ভেক্টর যুক্ত করতে সমস্যা হয়েছে।' });
  }
}

// হ্যান্ডলার ৩: ক্যামেরা/গ্যালারির ভেক্টরের সাথে ডাটাবেজের সব ভেক্টর কোসাইন সিমিলারিটি দিয়ে যাচাই করা
async function handleSearchFaceVector(req, res) {
  try {
    const queryVector = extractVectorFromBody(req.body);
    if (!queryVector) {
      return res.status(400).json({ ok: false, error: 'সঠিক ১২৮-মাত্রার ফেস ভেক্টর পাঠানো হয়নি।', message: 'সঠিক ১২৮-মাত্রার ফেস ভেক্টর পাঠানো হয়নি।' });
    }

    const result = await runQuery(`SELECT * FROM cards WHERE face_vector IS NOT NULL`);
    const rows = result.rows || [];

    let bestRow = null;
    let bestSimilarity = -1;
    let validVectorCount = 0;

    for (let i = 0; i < rows.length; i += 1) {
      const savedVector = sanitizeAndNormalizeVector(rows[i].face_vector);
      if (!savedVector) continue;
      validVectorCount += 1;

      const sim = computeCosineSimilarity(queryVector, savedVector);
      if (sim > bestSimilarity) {
        bestSimilarity = sim;
        bestRow = rows[i];
      }
    }

    const similarityPercent =
      bestSimilarity > 0 ? Math.min(100, Math.round(bestSimilarity * 100)) : 0;
    const rawPercent = bestSimilarity > -1 ? Math.round(bestSimilarity * 100) : 0;

    console.log(
      `[FaceSearch] totalVectors=${validVectorCount}, bestCard=${bestRow ? bestRow.name : 'NONE'}, rawSim=${bestSimilarity.toFixed(4)} (${rawPercent}%)`
    );

    // ৫৫% বা তার বেশি মিললে নিবন্ধিত ব্যক্তি হিসেবে শনাক্ত হবে
    if (!bestRow || similarityPercent < 55) {
      return res.json({
        ok: true,
        match: false,
        status: 'notfound',
        similarityPercent,
        rawSimilarityPercent: rawPercent,
        totalVectors: validVectorCount,
        card: null,
      });
    }

    const matchedCard = mapCardRowToClient(bestRow);

    if (hasScannedAtColumn && bestRow.scanned_at) {
      return res.json({
        ok: true,
        match: true,
        status: 'duplicate',
        similarityPercent,
        rawSimilarityPercent: rawPercent,
        totalVectors: validVectorCount,
        card: matchedCard,
      });
    }

    if (hasScannedAtColumn) {
      const nowIso = new Date().toISOString();
      await runQuery(`UPDATE cards SET scanned_at = $1 WHERE id = $2`, [nowIso, bestRow.id]);
      matchedCard.scannedAt = nowIso;
    }

    return res.json({
      ok: true,
      match: true,
      status: 'success',
      similarityPercent,
      rawSimilarityPercent: rawPercent,
      totalVectors: validVectorCount,
      card: matchedCard,
    });
  } catch (err) {
    console.error('Face search error:', err);
    return res.status(500).json({ ok: false, error: 'সার্ভারে মুখ যাচাই করতে সমস্যা হয়েছে।', message: 'সার্ভারে মুখ যাচাই করতে সমস্যা হয়েছে।' });
  }
}

// মিডলওয়্যার: GET /api/cards-এ প্রতিটি কার্ডের সাথে faceVector যুক্ত করা এবং POST/PUT/PATCH /api/cards-এ ভেক্টর সেভ করা
function attachFaceVectorsMiddleware(req, res, next) {
  const isGetList = req.method === 'GET' && (req.path === '/' || req.path === '');
  const isCreateCard = req.method === 'POST' && (req.path === '/' || req.path === '');
  const isUpdateCard =
    (req.method === 'PUT' || req.method === 'PATCH') &&
    req.path.length > 1 &&
    Boolean(extractVectorFromBody(req.body));

  if (!isGetList && !isCreateCard && !isUpdateCard) {
    return next();
  }

  const originalJson = res.json.bind(res);
  res.json = (payload) => {
    (async () => {
      try {
        if ((isCreateCard || isUpdateCard) && payload && typeof payload === 'object') {
          const incomingVec = extractVectorFromBody(req.body);
          const targetCard = payload.card || (payload.uniqueCode ? payload : null);
          const pathCode = req.path.replace(/^\//, '').split('/')[0];
          const createdCode =
            (targetCard && (targetCard.uniqueCode || targetCard.unique_code)) ||
            (isUpdateCard ? pathCode : null);

          if (incomingVec && createdCode) {
            await saveVectorByUniqueCode(String(createdCode), incomingVec);
            if (targetCard) {
              targetCard.hasFace = true;
              targetCard.faceVector = incomingVec;
            }
          }
          return originalJson(payload);
        }

        if (isGetList && payload && typeof payload === 'object') {
          const list = Array.isArray(payload)
            ? payload
            : Array.isArray(payload.items)
            ? payload.items
            : Array.isArray(payload.cards)
            ? payload.cards
            : null;

          if (list && list.length > 0) {
            const codes = list
              .map((it) => it && (it.uniqueCode || it.unique_code))
              .filter(Boolean)
              .map(String);

            if (codes.length > 0) {
              const vecRes = await runQuery(
                `SELECT unique_code, face_vector
                 FROM cards
                 WHERE unique_code = ANY($1::text[])
                   AND face_vector IS NOT NULL`,
                [codes]
              );

              const vecMap = new Map();
              for (const r of vecRes.rows || []) {
                const parsed = sanitizeAndNormalizeVector(r.face_vector);
                if (parsed) vecMap.set(String(r.unique_code), parsed);
              }

              for (let i = 0; i < list.length; i += 1) {
                const item = list[i];
                const code = item && String(item.uniqueCode || item.unique_code || '');
                const vec = code ? vecMap.get(code) || null : null;
                item.faceVector = vec;
                item.hasFace = Boolean(vec);
              }
            }
          }
        }
      } catch (err) {
        console.warn('attachFaceVectorsMiddleware warning:', err.message);
      }
      return originalJson(payload);
    })();
    return res;
  };

  return next();
}

// ============================================================================
// রাউট রেজিস্ট্রেশন
// ============================================================================

app.get('/api/health', (req, res) => res.json({ ok: true }));

app.use('/api/auth', authRouter);          // লগইন
app.use('/api/verify', verifyRouter);      // কিউআর যাচাই (লগইন ছাড়া, সীমিত তথ্য)

// ফেস ভেক্টর সংরক্ষণ ও যাচাইয়ের রাউটসমূহ (লগইন লাগবে)
app.post('/api/face/search', requireAuth, handleSearchFaceVector);
app.post('/api/face/bind', requireAuth, handleBindFaceVector);
app.post('/api/cards/face/search', requireAuth, handleSearchFaceVector);
app.post('/api/cards/search-face', requireAuth, handleSearchFaceVector);
app.post('/api/cards/face/bind', requireAuth, handleBindFaceVector);
app.post('/api/cards/bind-face', requireAuth, handleBindFaceVector);
app.post('/api/cards/:code/face', requireAuth, handleSaveVectorByCode);
app.put('/api/cards/:code/face', requireAuth, handleSaveVectorByCode);
app.patch('/api/cards/:code/face', requireAuth, handleSaveVectorByCode);
app.post('/api/cards/:code/face-vector', requireAuth, handleSaveVectorByCode);
app.put('/api/cards/:code/face-vector', requireAuth, handleSaveVectorByCode);
app.patch('/api/cards/:code/face-vector', requireAuth, handleSaveVectorByCode);

// কার্ডের মূল রাউটার (ভেক্টর অটো-সিঙ্ক মিডলওয়্যারসহ)
app.use('/api/cards', requireAuth, attachFaceVectorsMiddleware, cardsRouter);

app.use((req, res) => res.status(404).json({ error: 'এই ঠিকানা পাওয়া যায়নি।' }));

// সব ত্রুটি এক জায়গায় (ছবি আপলোডের ত্রুটিসহ)
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'ছবি ৩ এমবির বেশি হওয়া যাবে না।' });
  }
  if (err && err.message === 'INVALID_IMAGE_TYPE') {
    return res.status(415).json({ error: 'শুধু JPG, PNG বা WEBP ছবি দেওয়া যাবে।' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'JSON সঠিক নয়।' });
  }
  console.error(err);
  res.status(500).json({ error: 'সার্ভারে একটি সমস্যা হয়েছে।' });
});

const PORT = process.env.PORT || 3000;

db.ready
  .then(() => ensureFaceVectorSchema())
  .then(() => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`সার্ভার চালু আছে: http://localhost:${PORT}`);

      if (process.env.ENABLE_SERVER_FACE_MODEL === 'true' && face && typeof face.warmUp === 'function') {
        face.warmUp()
          .then(() => console.log('মুখের মডেল লোড হয়েছে।'))
          .catch(() => console.warn('মুখের মডেল লোড করা যায়নি।'));
      }
    });
  })
  .catch((err) => {
    console.error('সার্ভার চালু হতে ব্যর্থ:', err);
    process.exit(1);
  });

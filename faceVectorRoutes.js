// faceVectorRoutes.js — PostgreSQL (BYTEA) + Express ১২৮-মাত্রার AI ফেস ভেক্টর সংরক্ষণ ও যাচাই মডিউল

const express = require('express');
const face = require('./face');

const VECTOR_DIM = Number(face && face.DESCRIPTOR_DIM) || 128;
const MATCH_THRESHOLD_PERCENT = 65;

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const toEnglishDigits = (text) =>
  String(text || '').replace(/[০-৯]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x09e6 + 48));

// ইনকামিং ভেক্টর যাচাই ও L2-normalize করা
function sanitizeAndNormalizeVector(raw) {
  if (face && typeof face.normalizeDescriptor === 'function') {
    const norm = face.normalizeDescriptor(raw);
    if (!norm) return null;
    return norm.map((v) => Number(v.toFixed(6)));
  }

  let arr = raw;
  if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw);
    } catch (_) {
      return null;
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

// ভেক্টর অ্যারে থেকে PostgreSQL BYTEA Buffer তৈরি
function vectorToByteaBuffer(normalizedVec) {
  if (!normalizedVec) return null;
  if (face && typeof face.toBlob === 'function') {
    return face.toBlob(normalizedVec);
  }
  return Buffer.from(new Float32Array(normalizedVec).buffer);
}

// ডাটাবেজের BYTEA / Buffer / JSON থেকে ভেক্টর অ্যারে ডিকোড করা
function byteaToVector(rawVal) {
  if (!rawVal) return null;

  if (Array.isArray(rawVal) || typeof rawVal === 'string') {
    return sanitizeAndNormalizeVector(rawVal);
  }

  if (Buffer.isBuffer(rawVal)) {
    if (rawVal.length === 0) return null;
    if (rawVal[0] === 91) {
      const parsedJson = sanitizeAndNormalizeVector(rawVal.toString('utf8'));
      if (parsedJson) return parsedJson;
    }
    const f32 = face && typeof face.fromBlob === 'function' ? face.fromBlob(rawVal) : null;
    if (f32 && f32.length === VECTOR_DIM) {
      return sanitizeAndNormalizeVector(Array.from(f32));
    }
  }

  return null;
}

// দুটি ১২৮-মাত্রার ভেক্টরের মধ্যে কোসাইন সিমিলারিটি (শতাংশে ০-১০০) হিসাব করা
function computeCosineSimilarityPercent(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB)) return 0;
  if (vecA.length !== VECTOR_DIM || vecB.length !== VECTOR_DIM) return 0;

  if (face && typeof face.cosineSimilarityPercent === 'function') {
    return face.cosineSimilarityPercent(vecA, vecB);
  }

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
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(0, Math.min(100, Math.round(sim * 1000) / 10));
}

// PostgreSQL ডাটাবেজে BYTEA face_vector কলাম নিশ্চিত করা
async function ensureFaceVectorSchema(pool) {
  await pool.query(`
    ALTER TABLE cards
    ADD COLUMN IF NOT EXISTS face_vector BYTEA;
  `);
}

// ডাটাবেজের row থেকে অ্যাপের উপযোগী কার্ড অবজেক্ট তৈরি
function mapCardRow(row) {
  const vec = byteaToVector(row.face_vector);
  return {
    id: row.client_id || String(row.id),
    uniqueCode: row.unique_code,
    name: row.name,
    fatherName: row.father_name || '',
    motherName: row.mother_name || '',
    nid: row.nid,
    phone: row.phone,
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
    village: row.village || row.area_name || '',
    upazila: row.upazila || '',
    district: row.district || '',
    photoUrl: row.photo ? `/api/cards/${row.unique_code}/photo` : '',
    scannedAt: row.scanned_at || null,
    createdAt: row.created_at || null,
    hasFace: Boolean(vec),
    vectorLength: vec ? vec.length : 0,
    faceVector: vec,
  };
}

function createFaceVectorRouter(pool, authMiddleware) {
  const router = express.Router();
  const guard = typeof authMiddleware === 'function' ? authMiddleware : (req, res, next) => next();

  // ১. uniqueCode দিয়ে নির্দিষ্ট কার্ডে AI ভেক্টর (BYTEA) সেভ/আপডেট করা
  router.put('/cards/:code/face-vector', guard, async (req, res) => {
    try {
      const code = toEnglishDigits(str(req.params.code));
      const vector = sanitizeAndNormalizeVector(req.body && (req.body.faceVector || req.body.vector));
      const byteaBuf = vectorToByteaBuffer(vector);

      if (!code) {
        return res.status(400).json({ ok: false, message: 'কার্ড কোড দেওয়া হয়নি।' });
      }
      if (!vector || !byteaBuf) {
        return res.status(400).json({ ok: false, message: 'সঠিক ১২৮-মাত্রার ফেস ভেক্টর পাওয়া যায়নি।' });
      }

      const result = await pool.query(
        `UPDATE cards
         SET face_vector = $1, updated_at = $2
         WHERE unique_code = $3
         RETURNING *`,
        [byteaBuf, new Date().toISOString(), code]
      );

      if (result.rowCount === 0) {
        return res.status(404).json({ ok: false, message: 'এই কার্ড কোডে কোনো কার্ড পাওয়া যায়নি।' });
      }

      const card = mapCardRow(result.rows[0]);
      return res.json({
        ok: true,
        message: 'AI মুখের ভেক্টর সংরক্ষিত হয়েছে।',
        card,
        hasFace: card.hasFace,
        vectorLength: card.vectorLength,
      });
    } catch (err) {
      console.error('Save face vector by code error:', err);
      return res.status(500).json({ ok: false, message: 'সার্ভারে ভেক্টর সংরক্ষণ করতে সমস্যা হয়েছে।' });
    }
  });

  // ২. এনআইডি নম্বর অথবা কার্ড কোড দিয়ে পুরনো কার্ডে AI ভেক্টর (BYTEA) সেভ করা
  router.post('/face/bind', guard, async (req, res) => {
    try {
      const rawKey = str(
        req.body && (req.body.nidOrCode || req.body.nid || req.body.uniqueCode || req.body.code)
      );
      const nidOrCode = toEnglishDigits(rawKey);
      const vector = sanitizeAndNormalizeVector(req.body && (req.body.faceVector || req.body.vector));
      const byteaBuf = vectorToByteaBuffer(vector);

      if (!nidOrCode) {
        return res.status(400).json({ ok: false, message: 'এনআইডি নম্বর অথবা কার্ড কোড লিখুন।' });
      }
      if (!vector || !byteaBuf) {
        return res.status(400).json({ ok: false, message: 'সঠিক ১২৮-মাত্রার ফেস ভেক্টর পাওয়া যায়নি।' });
      }

      const result = await pool.query(
        `UPDATE cards
         SET face_vector = $1, updated_at = $2
         WHERE nid = $3 OR unique_code = $3
         RETURNING *`,
        [byteaBuf, new Date().toISOString(), nidOrCode]
      );

      if (result.rowCount === 0) {
        return res.status(404).json({
          ok: false,
          message: 'এই এনআইডি বা কার্ড কোডে সার্ভারে কোনো নিবন্ধিত কার্ড পাওয়া যায়নি।',
        });
      }

      const card = mapCardRow(result.rows[0]);
      return res.json({
        ok: true,
        message: 'AI মুখের ভেক্টর কার্ডের সাথে যুক্ত হয়েছে।',
        card,
        hasFace: card.hasFace,
        vectorLength: card.vectorLength,
      });
    } catch (err) {
      console.error('Bind face vector error:', err);
      return res.status(500).json({ ok: false, message: 'সার্ভারে ভেক্টর যুক্ত করতে সমস্যা হয়েছে।' });
    }
  });

  // ৩. ক্যামেরা/গ্যালারি থেকে পাওয়া ভেক্টরের সাথে ডাটাবেজের সব ভেক্টর মিলিয়ে দেখা
  router.post('/face/search', guard, async (req, res) => {
    try {
      const queryVector = sanitizeAndNormalizeVector(req.body && (req.body.faceVector || req.body.vector));
      if (!queryVector) {
        return res.status(400).json({ ok: false, message: 'সঠিক ১২৮-মাত্রার ফেস ভেক্টর পাঠানো হয়নি।' });
      }

      const result = await pool.query(
        `SELECT * FROM cards WHERE face_vector IS NOT NULL`
      );

      const rows = result.rows || [];
      let bestRow = null;
      let bestSimilarity = 0;
      let validVectorCount = 0;

      for (let i = 0; i < rows.length; i += 1) {
        const savedVector = byteaToVector(rows[i].face_vector);
        if (!savedVector) continue;
        validVectorCount += 1;

        const simPercent = computeCosineSimilarityPercent(queryVector, savedVector);
        if (simPercent > bestSimilarity) {
          bestSimilarity = simPercent;
          bestRow = rows[i];
        }
      }

      if (!bestRow || bestSimilarity < MATCH_THRESHOLD_PERCENT) {
        return res.json({
          ok: true,
          match: false,
          status: bestSimilarity >= 55 ? 'low_confidence' : 'notfound',
          similarityPercent: bestSimilarity,
          totalVectors: validVectorCount,
          card: null,
        });
      }

      const matchedCard = mapCardRow(bestRow);

      // প্রথমবার স্ক্যান হলে scanned_at আপডেট করা, আগেই স্ক্যান হয়ে থাকলে duplicate দেখানো
      if (bestRow.scanned_at) {
        return res.json({
          ok: true,
          match: true,
          status: 'duplicate',
          similarityPercent: bestSimilarity,
          totalVectors: validVectorCount,
          card: matchedCard,
        });
      }

      const nowIso = new Date().toISOString();
      await pool.query(
        `UPDATE cards SET scanned_at = $1, updated_at = $1 WHERE id = $2`,
        [nowIso, bestRow.id]
      );
      matchedCard.scannedAt = nowIso;

      return res.json({
        ok: true,
        match: true,
        status: 'success',
        similarityPercent: bestSimilarity,
        totalVectors: validVectorCount,
        card: matchedCard,
      });
    } catch (err) {
      console.error('Face search error:', err);
      return res.status(500).json({ ok: false, message: 'সার্ভারে মুখ যাচাই করতে সমস্যা হয়েছে।' });
    }
  });

  return router;
}

module.exports = {
  sanitizeAndNormalizeVector,
  vectorToByteaBuffer,
  byteaToVector,
  computeCosineSimilarityPercent,
  ensureFaceVectorSchema,
  mapCardRow,
  createFaceVectorRouter,
};

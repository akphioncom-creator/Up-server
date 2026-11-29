// faceVectorRoutes.js — PostgreSQL (BYTEA) + Express ১২৮-মাত্রার AI ফেস ভেক্টর সংরক্ষণ ও যাচাই মডিউল[span_76](start_span)[span_76](end_span)[span_77](start_span)[span_77](end_span)

const express = require('express');[span_78](start_span)[span_78](end_span)
const face = require('./face');[span_79](start_span)[span_79](end_span)[span_80](start_span)[span_80](end_span)

const VECTOR_DIM = Number(face && face.DESCRIPTOR_DIM) || 128;[span_81](start_span)[span_81](end_span)[span_82](start_span)[span_82](end_span)
const MATCH_THRESHOLD_PERCENT = 65;

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const toEnglishDigits = (text) =>
  String(text || '').replace(/[০-৯]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x09e6 + 48));

// ইনকামিং ভেক্টর যাচাই ও L2-normalize করা[span_83](start_span)[span_83](end_span)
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

  return nums.map((v) => Number((v / norm).toFixed(6)));[span_84](start_span)[span_84](end_span)
}

// ভেক্টর অ্যারে থেকে PostgreSQL BYTEA Buffer তৈরি
function vectorToByteaBuffer(normalizedVec) {
  if (!normalizedVec) return null;
  if (face && typeof face.toBlob === 'function') {
    return face.toBlob(normalizedVec);[span_85](start_span)[span_85](end_span)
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

// PostgreSQL ডাটাবেজে BYTEA face_vector কলাম নিশ্চিত করা[span_86](start_span)[span_86](end_span)[span_87](start_span)[span_87](end_span)
async function ensureFaceVectorSchema(pool) {
  await pool.query(`
    ALTER TABLE cards
    ADD COLUMN IF NOT EXISTS face_vector BYTEA;
  `);[span_88](start_span)[span_88](end_span)[span_89](start_span)[span_89](end_span)
}

// ডাটাবেজের row থেকে অ্যাপের উপযোগী কার্ড অবজেক্ট তৈরি[span_90](start_span)[span_90](end_span)
function mapCardRow(row) {
  const vec = byteaToVector(row.face_vector);
  return {
    id: row.client_id || String(row.id),[span_91](start_span)[span_91](end_span)
    uniqueCode: row.unique_code,[span_92](start_span)[span_92](end_span)
    name: row.name,[span_93](start_span)[span_93](end_span)
    fatherName: row.father_name || '',[span_94](start_span)[span_94](end_span)
    motherName: row.mother_name || '',[span_95](start_span)[span_95](end_span)
    nid: row.nid,[span_96](start_span)[span_96](end_span)
    phone: row.phone,[span_97](start_span)[span_97](end_span)
    dob: row.dob || '',[span_98](start_span)[span_98](end_span)
    age: row.age,[span_99](start_span)[span_99](end_span)
    ageText: row.age_text || '',[span_100](start_span)[span_100](end_span)
    gender: row.gender || '',[span_101](start_span)[span_101](end_span)
    maritalStatus: row.marital_status || '',[span_102](start_span)[span_102](end_span)
    spouseNid: row.spouse_nid || '',[span_103](start_span)[span_103](end_span)
    occupation: row.occupation || '',[span_104](start_span)[span_104](end_span)
    socialStatus: row.social_status || '',[span_105](start_span)[span_105](end_span)
    areaType: row.area_type || '',[span_106](start_span)[span_106](end_span)
    areaName: row.area_name || '',[span_107](start_span)[span_107](end_span)
    ward: row.ward || '',[span_108](start_span)[span_108](end_span)
    village: row.village || row.area_name || '',[span_109](start_span)[span_109](end_span)
    upazila: row.upazila || '',[span_110](start_span)[span_110](end_span)
    district: row.district || '',[span_111](start_span)[span_111](end_span)
    photoUrl: row.photo ? `/api/cards/${row.unique_code}/photo` : '',
    scannedAt: row.scanned_at || null,[span_112](start_span)[span_112](end_span)
    createdAt: row.created_at || null,[span_113](start_span)[span_113](end_span)
    hasFace: Boolean(vec),[span_114](start_span)[span_114](end_span)
    vectorLength: vec ? vec.length : 0,
    faceVector: vec,[span_115](start_span)[span_115](end_span)
  };
}

function createFaceVectorRouter(pool, authMiddleware) {
  const router = express.Router();[span_116](start_span)[span_116](end_span)
  const guard = typeof authMiddleware === 'function' ? authMiddleware : (req, res, next) => next();[span_117](start_span)[span_117](end_span)

  // ১. uniqueCode দিয়ে নির্দিষ্ট কার্ডে AI ভেক্টর (BYTEA) সেভ/আপডেট করা[span_118](start_span)[span_118](end_span)
  router.put('/cards/:code/face-vector', guard, async (req, res) => {
    try {
      const code = toEnglishDigits(str(req.params.code));
      const vector = sanitizeAndNormalizeVector(req.body && (req.body.faceVector || req.body.vector));
      const byteaBuf = vectorToByteaBuffer(vector);

      if (!code) {
        return res.status(400).json({ ok: false, message: 'কার্ড কোড দেওয়া হয়নি।' });[span_119](start_span)[span_119](end_span)
      }
      if (!vector || !byteaBuf) {
        return res.status(400).json({ ok: false, message: 'সঠিক ১২৮-মাত্রার ফেস ভেক্টর পাওয়া যায়নি।' });[span_120](start_span)[span_120](end_span)
      }

      const result = await pool.query(
        `UPDATE cards
         SET face_vector = $1, updated_at = $2
         WHERE unique_code = $3
         RETURNING *`,
        [byteaBuf, new Date().toISOString(), code]
      );

      if (result.rowCount === 0) {
        return res.status(404).json({ ok: false, message: 'এই কার্ড কোডে কোনো কার্ড পাওয়া যায়নি।' });[span_121](start_span)[span_121](end_span)
      }

      const card = mapCardRow(result.rows[0]);
      return res.json({
        ok: true,
        message: 'AI মুখের ভেক্টর সংরক্ষিত হয়েছে।',[span_122](start_span)[span_122](end_span)
        card,
        hasFace: card.hasFace,
        vectorLength: card.vectorLength,
      });
    } catch (err) {
      console.error('Save face vector by code error:', err);[span_123](start_span)[span_123](end_span)
      return res.status(500).json({ ok: false, message: 'সার্ভারে ভেক্টর সংরক্ষণ করতে সমস্যা হয়েছে।' });[span_124](start_span)[span_124](end_span)
    }
  });

  // ২. এনআইডি নম্বর অথবা কার্ড কোড দিয়ে পুরনো কার্ডে AI ভেক্টর (BYTEA) সেভ করা[span_125](start_span)[span_125](end_span)
  router.post('/face/bind', guard, async (req, res) => {
    try {
      const rawKey = str(
        req.body && (req.body.nidOrCode || req.body.nid || req.body.uniqueCode || req.body.code)
      );
      const nidOrCode = toEnglishDigits(rawKey);
      const vector = sanitizeAndNormalizeVector(req.body && (req.body.faceVector || req.body.vector));
      const byteaBuf = vectorToByteaBuffer(vector);

      if (!nidOrCode) {
        return res.status(400).json({ ok: false, message: 'এনআইডি নম্বর অথবা কার্ড কোড লিখুন।' });[span_126](start_span)[span_126](end_span)
      }
      if (!vector || !byteaBuf) {
        return res.status(400).json({ ok: false, message: 'সঠিক ১২৮-মাত্রার ফেস ভেক্টর পাওয়া যায়নি।' });[span_127](start_span)[span_127](end_span)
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
          message: 'এই এনআইডি বা কার্ড কোডে সার্ভারে কোনো নিবন্ধিত কার্ড পাওয়া যায়নি।',[span_128](start_span)[span_128](end_span)
        });
      }

      const card = mapCardRow(result.rows[0]);
      return res.json({
        ok: true,
        message: 'AI মুখের ভেক্টর কার্ডের সাথে যুক্ত হয়েছে।',[span_129](start_span)[span_129](end_span)
        card,
        hasFace: card.hasFace,
        vectorLength: card.vectorLength,
      });
    } catch (err) {
      console.error('Bind face vector error:', err);[span_130](start_span)[span_130](end_span)
      return res.status(500).json({ ok: false, message: 'সার্ভারে ভেক্টর যুক্ত করতে সমস্যা হয়েছে।' });[span_131](start_span)[span_131](end_span)
    }
  });

  // ৩. ক্যামেরা/গ্যালারি থেকে পাওয়া ভেক্টরের সাথে ডাটাবেজের সব ভেক্টর মিলিয়ে দেখা[span_132](start_span)[span_132](end_span)
  router.post('/face/search', guard, async (req, res) => {
    try {
      const queryVector = sanitizeAndNormalizeVector(req.body && (req.body.faceVector || req.body.vector));
      if (!queryVector) {
        return res.status(400).json({ ok: false, message: 'সঠিক ১২৮-মাত্রার ফেস ভেক্টর পাঠানো হয়নি।' });[span_133](start_span)[span_133](end_span)
      }

      const result = await pool.query(
        `SELECT * FROM cards WHERE face_vector IS NOT NULL`
      );[span_134](start_span)[span_134](end_span)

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

      // প্রথমবার স্ক্যান হলে scanned_at আপডেট করা, আগেই স্ক্যান হয়ে থাকলে duplicate দেখানো[span_135](start_span)[span_135](end_span)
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
      console.error('Face search error:', err);[span_136](start_span)[span_136](end_span)
      return res.status(500).json({ ok: false, message: 'সার্ভারে মুখ যাচাই করতে সমস্যা হয়েছে।' });[span_137](start_span)[span_137](end_span)
    }
  });

  return router;
}

module.exports = {
  sanitizeAndNormalizeVector,[span_138](start_span)[span_138](end_span)
  vectorToByteaBuffer,
  byteaToVector,
  computeCosineSimilarityPercent,
  ensureFaceVectorSchema,[span_139](start_span)[span_139](end_span)
  mapCardRow,[span_140](start_span)[span_140](end_span)
  createFaceVectorRouter,[span_141](start_span)[span_141](end_span)
};

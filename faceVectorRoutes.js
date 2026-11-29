// faceVectorRoutes.js — PostgreSQL + Express ১২৮-মাত্রার AI ফেস ভেক্টর সংরক্ষণ ও যাচাই মডিউল

const express = require('express');

const VECTOR_DIM = 128;

// ইনকামিং ভেক্টর যাচাই ও L2-normalize করা
function sanitizeAndNormalizeVector(raw) {
  if (!raw) return null;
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

// PostgreSQL ডাটাবেজে face_vector কলাম নিশ্চিত করা
async function ensureFaceVectorSchema(pool) {
  await pool.query(`
    ALTER TABLE cards
    ADD COLUMN IF NOT EXISTS face_vector JSONB;
  `);
}

// ডাটাবেজের row থেকে অ্যাপের উপযোগী কার্ড অবজেক্ট তৈরি
function mapCardRow(row) {
  const vec = sanitizeAndNormalizeVector(row.face_vector);
  return {
    id: row.id,
    uniqueCode: row.unique_code,
    name: row.name,
    fatherName: row.father_name,
    motherName: row.mother_name,
    nid: row.nid,
    phone: row.phone,
    dob: row.dob,
    age: row.age,
    ageText: row.age_text,
    gender: row.gender,
    maritalStatus: row.marital_status,
    spouseNid: row.spouse_nid,
    occupation: row.occupation,
    socialStatus: row.social_status,
    areaType: row.area_type,
    areaName: row.area_name,
    ward: row.ward,
    village: row.village || row.area_name,
    upazila: row.upazila,
    district: row.district,
    photoUrl: row.photo_url || null,
    scannedAt: row.scanned_at || null,
    createdAt: row.created_at || null,
    hasFace: Boolean(vec),
    faceVector: vec,
  };
}

function createFaceVectorRouter(pool, authMiddleware) {
  const router = express.Router();
  const guard = typeof authMiddleware === 'function' ? authMiddleware : (req, res, next) => next();

  // ১. uniqueCode দিয়ে নির্দিষ্ট কার্ডে AI ভেক্টর সেভ/আপডেট করা
  router.post('/cards/:code/face', guard, async (req, res) => {
    try {
      const code = String(req.params.code || '').trim();
      const vector = sanitizeAndNormalizeVector(req.body && req.body.faceVector);

      if (!code) {
        return res.status(400).json({ ok: false, message: 'কার্ড কোড দেওয়া হয়নি।' });
      }
      if (!vector) {
        return res.status(400).json({ ok: false, message: 'সঠিক ১২৮-মাত্রার ফেস ভেক্টর পাওয়া যায়নি।' });
      }

      const result = await pool.query(
        `UPDATE cards
         SET face_vector = $1::jsonb
         WHERE unique_code = $2
         RETURNING *`,
        [JSON.stringify(vector), code]
      );

      if (result.rowCount === 0) {
        return res.status(404).json({ ok: false, message: 'এই কার্ড কোডে কোনো কার্ড পাওয়া যায়নি।' });
      }

      return res.json({
        ok: true,
        message: 'AI মুখের ভেক্টর সংরক্ষিত হয়েছে।',
        card: mapCardRow(result.rows[0]),
      });
    } catch (err) {
      console.error('Save face vector by code error:', err);
      return res.status(500).json({ ok: false, message: 'সার্ভারে ভেক্টর সংরক্ষণ করতে সমস্যা হয়েছে।' });
    }
  });

  // ২. এনআইডি নম্বর অথবা কার্ড কোড দিয়ে পুরনো কার্ডে AI ভেক্টর সেভ করা
  router.post('/face/bind', guard, async (req, res) => {
    try {
      const nidOrCode = String(
        (req.body && (req.body.nidOrCode || req.body.nid || req.body.uniqueCode)) || ''
      ).trim();
      const vector = sanitizeAndNormalizeVector(req.body && req.body.faceVector);

      if (!nidOrCode) {
        return res.status(400).json({ ok: false, message: 'এনআইডি নম্বর অথবা কার্ড কোড লিখুন।' });
      }
      if (!vector) {
        return res.status(400).json({ ok: false, message: 'সঠিক ১২৮-মাত্রার ফেস ভেক্টর পাওয়া যায়নি।' });
      }

      const result = await pool.query(
        `UPDATE cards
         SET face_vector = $1::jsonb
         WHERE nid = $2 OR unique_code = $2
         RETURNING *`,
        [JSON.stringify(vector), nidOrCode]
      );

      if (result.rowCount === 0) {
        return res.status(404).json({
          ok: false,
          message: 'এই এনআইডি বা কার্ড কোডে সার্ভারে কোনো নিবন্ধিত কার্ড পাওয়া যায়নি।',
        });
      }

      return res.json({
        ok: true,
        message: 'AI মুখের ভেক্টর কার্ডের সাথে যুক্ত হয়েছে।',
        card: mapCardRow(result.rows[0]),
      });
    } catch (err) {
      console.error('Bind face vector error:', err);
      return res.status(500).json({ ok: false, message: 'সার্ভারে ভেক্টর যুক্ত করতে সমস্যা হয়েছে।' });
    }
  });

  // ৩. ক্যামেরা/গ্যালারি থেকে পাওয়া ভেক্টরের সাথে ডাটাবেজের সব ভেক্টর মিলিয়ে দেখা
  router.post('/face/search', guard, async (req, res) => {
    try {
      const queryVector = sanitizeAndNormalizeVector(req.body && req.body.faceVector);
      if (!queryVector) {
        return res.status(400).json({ ok: false, message: 'সঠিক ১২৮-মাত্রার ফেস ভেক্টর পাঠানো হয়নি।' });
      }

      const result = await pool.query(
        `SELECT * FROM cards WHERE face_vector IS NOT NULL`
      );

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

      // ৫৫% বা তার বেশি মিললে নিবন্ধিত ব্যক্তি হিসেবে শনাক্ত হবে
      if (!bestRow || similarityPercent < 55) {
        return res.json({
          ok: true,
          match: false,
          status: 'notfound',
          similarityPercent,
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
          similarityPercent,
          totalVectors: validVectorCount,
          card: matchedCard,
        });
      }

      const nowIso = new Date().toISOString();
      await pool.query(
        `UPDATE cards SET scanned_at = $1 WHERE id = $2`,
        [nowIso, bestRow.id]
      );
      matchedCard.scannedAt = nowIso;

      return res.json({
        ok: true,
        match: true,
        status: 'success',
        similarityPercent,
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
  computeCosineSimilarity,
  ensureFaceVectorSchema,
  mapCardRow,
  createFaceVectorRouter,
};
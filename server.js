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
const face = require('./face'); // মুখের ভেক্টর মডিউল (ডিফল্ট ১২৮-মাত্রার কোসাইন তুলনা ও বাইনারি রূপান্তর)

const app = express();

// রেন্ডার বা ক্লাউড প্রক্সির পেছনে রেট লিমিট সঠিকভাবে কাজ করার জন্য ট্রাস্ট প্রক্সি সেট করা হলো
app.set('trust proxy', 1);

app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// মোবাইল অ্যাপের জন্য CORS লাগে না; শুধু ওয়েব থেকে ডাকলে CORS_ORIGIN দিন
const origins = (process.env.CORS_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
if (origins.length) app.use(cors({ origin: origins }));

app.use(express.json({ limit: '2mb' }));

// ============================================================================
// রাউট রেজিস্ট্রেশন
// ============================================================================

app.get('/api/health', (req, res) => res.json({ ok: true }));

app.use('/api/auth', authRouter);          // লগইন
app.use('/api/verify', verifyRouter);      // কিউআর যাচাই (লগইন ছাড়া, সীমিত তথ্য)

// বিকল্প রুট এলিয়াস: পুরনো বা সংক্ষিপ্ত রুটে রিকোয়েস্ট এলে cards.js-এর মূল রুটে পাঠিয়ে দেবে
app.post('/api/face/search', (req, res) => res.redirect(307, '/api/cards/face-search'));
app.post('/api/face/bind', (req, res) => res.redirect(307, '/api/cards/face-bind'));
app.all('/api/cards/:code/face', (req, res) => {
  res.redirect(307, `/api/cards/${encodeURIComponent(req.params.code)}/face-vector`);
});

// কার্ডের তথ্য, অন-ডিভাইস MobileFaceNet ফেস ভেক্টর (BYTEA) ও প্রতিটি কার্ডের ইতিহাস (লগইন লাগবে)
app.use('/api/cards', requireAuth, cardsRouter);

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
  .then(() => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`সার্ভার চালু আছে: http://localhost:${PORT}`);

      // অন-ডিভাইস MobileFaceNet ভেক্টর সরাসরি ব্যবহৃত হচ্ছে; সার্ভার মডেল কেবল ENABLE_SERVER_FACE_MODEL=true হলে লোড হবে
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

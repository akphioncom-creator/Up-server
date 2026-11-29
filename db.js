// ডাটাবেস (Supabase PostgreSQL): ক্লাউড ডাটাবেজ কানেকশন ও টেবিল সেটআপ[span_60](start_span)[span_60](end_span)
const { Pool } = require('pg');[span_61](start_span)[span_61](end_span)

if (!process.env.DATABASE_URL) {
  console.error(
    'CRITICAL ERROR: DATABASE_URL environment variable is not set! Please set DATABASE_URL in Render Environment settings.'
  );[span_62](start_span)[span_62](end_span)
}

// রেন্ডারের Environment Variable থেকে DATABASE_URL নিয়ে কানেক্ট করবে[span_63](start_span)[span_63](end_span)
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL
    ? { rejectUnauthorized: false } // ক্লাউড ডাটাবেজের সিকিউর কানেকশনের জন্য অত্যন্ত জরুরি[span_64](start_span)[span_64](end_span)
    : false,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});[span_65](start_span)[span_65](end_span)

// নিষ্ক্রিয় বা বিচ্ছিন্ন ক্লায়েন্টের কারণে আনহ্যান্ডেলড এরর থেকে সার্ভার ক্র্যাশ রোধ করবে[span_66](start_span)[span_66](end_span)
pool.on('error', (err) => {
  console.error('Unexpected error on idle PostgreSQL client:', err);[span_67](start_span)[span_67](end_span)
});

// ডাটাবেজ টেবিলগুলো ইনিশিয়ালাইজ করার ফাংশন[span_68](start_span)[span_68](end_span)
async function initDatabase() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL environment variable is missing.');
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id            SERIAL PRIMARY KEY,
      username      TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'operator',
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS cards (
      id             SERIAL PRIMARY KEY,
      unique_code    TEXT NOT NULL UNIQUE,
      client_id      TEXT UNIQUE,
      nid            TEXT NOT NULL UNIQUE,
      name           TEXT NOT NULL,
      father_name    TEXT NOT NULL,
      mother_name    TEXT NOT NULL,
      phone          TEXT NOT NULL,
      dob            TEXT NOT NULL,
      age            INTEGER,
      age_text       TEXT NOT NULL DEFAULT '',
      gender         TEXT NOT NULL,
      marital_status TEXT NOT NULL,
      spouse_nid     TEXT NOT NULL DEFAULT '',
      occupation     TEXT NOT NULL,
      social_status  TEXT NOT NULL,
      area_type      TEXT NOT NULL DEFAULT '',
      area_name      TEXT NOT NULL DEFAULT '',
      scanned_at     TIMESTAMPTZ,
      ward           TEXT NOT NULL,
      village        TEXT NOT NULL,
      upazila        TEXT NOT NULL,
      district       TEXT NOT NULL,
      photo          TEXT NOT NULL DEFAULT '',
      face_vector    BYTEA,
      created_at     TIMESTAMPTZ NOT NULL,
      updated_at     TIMESTAMPTZ NOT NULL,
      created_by     INTEGER REFERENCES users(id)
    );

    CREATE INDEX IF NOT EXISTS idx_cards_name  ON cards(name);
    CREATE INDEX IF NOT EXISTS idx_cards_phone ON cards(phone);

    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);[span_69](start_span)[span_69](end_span)

  // পুরোনো DB তে face_vector কলাম না থাকলে BYTEA হিসেবে যোগ করা (ALTER TABLE)[span_70](start_span)[span_70](end_span)
  await pool.query(`
    ALTER TABLE cards ADD COLUMN IF NOT EXISTS face_vector BYTEA;
  `);[span_71](start_span)[span_71](end_span)

  console.log('Supabase PostgreSQL database tables initialized successfully!');[span_72](start_span)[span_72](end_span)
}

const ready = initDatabase().catch((err) => {
  console.error('Error initializing database tables:', err);[span_73](start_span)[span_73](end_span)
  throw err;
});

// মডিউল হিসেবে query, pool এবং ready এক্সপোর্ট করা হলো যাতে সব ফাইল থেকে সহজে ব্যবহার করা যায়[span_74](start_span)[span_74](end_span)
module.exports = {
  query: (text, params) => pool.query(text, params),
  pool,
  ready,
};[span_75](start_span)[span_75](end_span)

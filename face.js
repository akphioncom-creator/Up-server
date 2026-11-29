// সার্ভারে কোনো মডেল বা Python লাগবে না। ভেক্টর মেলানোর কাজ শুধু এখানে হবে।

const MATCH_DISTANCE = Number(process.env.FACE_MATCH_DISTANCE || 0.5);
const DESCRIPTOR_DIM = 128;

// ইনপুট ভেক্টর যাচাই ও L2-normalize করা
function normalizeDescriptor(rawVector) {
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
  if (!Array.isArray(vec) || vec.length !== DESCRIPTOR_DIM) {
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

// অ্যাপ থেকে পাঠানো অ্যারে (Array) থেকে Buffer বানানো
function toBlob(descriptorArray) {
  const normalized = normalizeDescriptor(descriptorArray);
  if (!normalized || normalized.length !== DESCRIPTOR_DIM) {
    throw new Error('ভেক্টরের মাপ ১২৮ হতে হবে');
  }
  const f32 = Float32Array.from(normalized);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

// ডাটাবেসের Buffer থেকে অ্যারে বানানো
function fromBlob(buf) {
  if (!buf) return new Float32Array(0);
  const copy = Buffer.isBuffer(buf) ? Buffer.from(buf) : Buffer.from(buf);
  const floatCount = Math.floor(copy.byteLength / 4);
  if (floatCount <= 0) return new Float32Array(0);
  return new Float32Array(copy.buffer, copy.byteOffset, floatCount);
}

// দুটি ভেক্টরের দূরত্ব মাপা
function distance(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) {
    throw new Error('ভেক্টরের মাপ মেলেনি');
  }
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    const d = Number(a[i]) - Number(b[i]);
    sum += d * d;
  }
  return Math.sqrt(sum);
}

// দুটি ভেক্টরের কোসাইন সিমিলারিটি (শতাংশে ০-১০০)
function cosineSimilarityPercent(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(0, Math.min(100, Math.round(sim * 1000) / 10));
}

module.exports = {
  normalizeDescriptor,
  toBlob,
  fromBlob,
  distance,
  cosineSimilarityPercent,
  MATCH_DISTANCE,
  DESCRIPTOR_DIM,
};

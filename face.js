// সার্ভারে কোনো মডেল বা Python লাগবে না। ভেক্টর মেলানোর কাজ শুধু এখানে হবে[span_43](start_span)[span_43](end_span)।

const MATCH_DISTANCE = Number(process.env.FACE_MATCH_DISTANCE || 0.5);[span_44](start_span)[span_44](end_span)
const DESCRIPTOR_DIM = 128;[span_45](start_span)[span_45](end_span)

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

// অ্যাপ থেকে পাঠানো অ্যারে (Array) থেকে Buffer বানানো[span_46](start_span)[span_46](end_span)
function toBlob(descriptorArray) {
  const normalized = normalizeDescriptor(descriptorArray);
  if (!normalized || normalized.length !== DESCRIPTOR_DIM) {
    throw new Error('ভেক্টরের মাপ ১২৮ হতে হবে');[span_47](start_span)[span_47](end_span)
  }
  const f32 = Float32Array.from(normalized);[span_48](start_span)[span_48](end_span)
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);[span_49](start_span)[span_49](end_span)
}

// ডাটাবেসের Buffer থেকে অ্যারে বানানো[span_50](start_span)[span_50](end_span)
function fromBlob(buf) {
  if (!buf) return new Float32Array(0);
  const copy = Buffer.isBuffer(buf) ? Buffer.from(buf) : Buffer.from(buf);[span_51](start_span)[span_51](end_span)
  const floatCount = Math.floor(copy.byteLength / 4);
  if (floatCount <= 0) return new Float32Array(0);
  return new Float32Array(copy.buffer, copy.byteOffset, floatCount);
}

// দুটি ভেক্টরের দূরত্ব মাপা[span_52](start_span)[span_52](end_span)
function distance(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) {
    throw new Error('ভেক্টরের মাপ মেলেনি');[span_53](start_span)[span_53](end_span)
  }
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    const d = Number(a[i]) - Number(b[i]);
    sum += d * d;
  }
  return Math.sqrt(sum);[span_54](start_span)[span_54](end_span)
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
  toBlob,[span_55](start_span)[span_55](end_span)
  fromBlob,[span_56](start_span)[span_56](end_span)
  distance,[span_57](start_span)[span_57](end_span)
  cosineSimilarityPercent,
  MATCH_DISTANCE,[span_58](start_span)[span_58](end_span)
  DESCRIPTOR_DIM,[span_59](start_span)[span_59](end_span)
};

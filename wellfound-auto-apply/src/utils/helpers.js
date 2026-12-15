import fs from 'node:fs';
import path from 'node:path';

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function readJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

export function writeJson(filePath, data) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

export function fileExists(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function randomInt(min, max) {
  const a = Math.ceil(min);
  const b = Math.floor(max);
  return Math.floor(Math.random() * (b - a + 1)) + a;
}

export async function humanPause(minMs, maxMs) {
  const ms = randomInt(minMs, maxMs);
  await sleep(ms);
  return ms;
}

export function nowIso() {
  return new Date().toISOString();
}

export function normalizeText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9+.#\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function uniqueStrings(values) {
  const seen = new Set();
  const out = [];
  for (const v of values || []) {
    const key = String(v || '').trim();
    if (!key) continue;
    const norm = key.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(key);
  }
  return out;
}

export function parseSalaryNumber(text) {
  if (!text) return null;
  const cleaned = String(text).toLowerCase().replace(/[, ]/g, '');
  const match = cleaned.match(/(\d+(?:\.\d+)?)(k|l|lac|lakh)?/);
  if (!match) return null;
  let num = Number(match[1]);
  const unit = match[2];
  if (!Number.isFinite(num)) return null;
  if (unit === 'k') num *= 1000;
  if (unit === 'l' || unit === 'lac' || unit === 'lakh') num *= 100000;
  return Math.round(num);
}

export function safeFileStem(name) {
  const cleaned = Array.from(String(name), (ch) => {
    const code = ch.charCodeAt(0);
    if (code < 32) return '_';
    return /[<>:"/\\|?*]/.test(ch) ? '_' : ch;
  }).join('');
  return cleaned.slice(0, 120);
}

export function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

export function toSlug(value) {
  return normalizeText(value).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

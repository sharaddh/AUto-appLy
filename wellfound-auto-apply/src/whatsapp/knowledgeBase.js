import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDir, nowIso, readJson } from '../utils/helpers.js';

const STOPWORDS = new Set(['a', 'an', 'the', 'is', 'are', 'do', 'does', 'you', 'your', 'what', 'when', 'where', 'why', 'how', 'can', 'could', 'please', 'tell', 'me', 'about', 'i', 'to', 'of', 'for', 'in', 'on', 'and', 'or']);

export function normalizeQuestion(text) {
  return String(text || '')
    .toLowerCase()
    .trim()
    .replace(/[?!.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function questionIdFor(text) {
  return crypto.createHash('sha256').update(normalizeQuestion(text), 'utf8').digest('hex');
}

function tokens(text) {
  return normalizeQuestion(text)
    .split(/[^a-z0-9+#.]+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

export class KnowledgeBase {
  constructor(filePath) {
    this.filePath = filePath ? path.resolve(filePath) : null;
    this.entries = new Map();
    this.pending = new Map();
    this._load();
  }

  _load() {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = readJson(this.filePath);
      for (const e of raw.entries || []) this.entries.set(e.id, e);
      for (const p of raw.pending || []) this.pending.set(p.id, p);
    } catch {
      // Corrupt knowledge file must not crash startup; start empty and persist on change.
    }
  }

  _persist() {
    if (!this.filePath) return;
    ensureDir(path.dirname(this.filePath));
    const data = { entries: [...this.entries.values()], pending: [...this.pending.values()] };
    fs.writeFileSync(this.filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  }

  findAnswer(text) {
    const normalized = normalizeQuestion(text);
    if (!normalized) return null;
    for (const entry of this.entries.values()) {
      if (entry.normalized === normalized) {
        entry.hitCount = (entry.hitCount || 0) + 1;
        this._persist();
        return { entry, score: 1 };
      }
    }
    const qTokens = new Set(tokens(text));
    if (!qTokens.size) return null;
    let best = null;
    for (const entry of this.entries.values()) {
      const eTokens = new Set(tokens(entry.question));
      let overlap = 0;
      for (const t of qTokens) if (eTokens.has(t)) overlap++;
      const score = overlap / Math.max(qTokens.size, eTokens.size);
      if (score >= 0.5 && (!best || score > best.score)) best = { entry, score };
    }
    if (best) {
      best.entry.hitCount = (best.entry.hitCount || 0) + 1;
      this._persist();
    }
    return best;
  }

  learn(questionText, answer, { from = null } = {}) {
    const normalized = normalizeQuestion(questionText);
    const id = questionIdFor(questionText);
    const now = nowIso();
    const existing = this.entries.get(id);
    const entry = {
      id,
      question: String(questionText || '').trim(),
      normalized,
      answer: String(answer || '').trim(),
      ...(from ? { learnedFrom: from } : {}),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      hitCount: existing?.hitCount || 0
    };
    this.entries.set(id, entry);
    this.pending.delete(id);
    this._persist();
    return entry;
  }

  addPending({ from = null, text }) {
    const id = questionIdFor(text);
    const existing = this.pending.get(id);
    const item = {
      id,
      from: from || existing?.from || null,
      text: String(text || '').trim(),
      createdAt: existing?.createdAt || nowIso(),
      updatedAt: nowIso(),
      attempts: (existing?.attempts || 0) + 1,
      status: 'pending'
    };
    this.pending.set(id, item);
    this._persist();
    return item;
  }

  getPending(id) {
    return this.pending.get(id) || null;
  }

  listPending() {
    return [...this.pending.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }

  listEntries() {
    return [...this.entries.values()].sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
  }
}

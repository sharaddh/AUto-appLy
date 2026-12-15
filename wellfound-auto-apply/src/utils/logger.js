import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, nowIso } from './helpers.js';

const LEVELS = ['debug', 'info', 'warn', 'error'];

export class Logger {
  constructor({ rootDir, name = 'app', level = 'info' }) {
    this.name = name;
    this.level = level;
    this.levelIndex = Math.max(0, LEVELS.indexOf(level));
    this.logDir = path.resolve(rootDir, 'logs');
    ensureDir(this.logDir);
    this.logFile = path.join(this.logDir, `${name}.log`);
  }

  _write(level, message, meta) {
    if (LEVELS.indexOf(level) < this.levelIndex) return;
    const line = {
      ts: nowIso(),
      level,
      name: this.name,
      msg: message,
      ...(meta ? { meta } : {})
    };
    const text = JSON.stringify(line);
    fs.appendFileSync(this.logFile, text + '\n', 'utf8');
    const pretty = `[${line.ts}] ${level.toUpperCase()} ${message}`;
    if (level === 'error') console.error(pretty, meta ?? '');
    else if (level === 'warn') console.warn(pretty, meta ?? '');
    else console.log(pretty, meta ?? '');
  }

  debug(msg, meta) { this._write('debug', msg, meta); }
  info(msg, meta) { this._write('info', msg, meta); }
  warn(msg, meta) { this._write('warn', msg, meta); }
  error(msg, meta) { this._write('error', msg, meta); }
}

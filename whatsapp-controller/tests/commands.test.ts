import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/domain/commands.js';

describe('command parser', () => {
  it('parses all required commands case-insensitively', () => {
    expect(parseCommand('help')).toEqual({ type: 'HELP' });
    expect(parseCommand('Ping')).toEqual({ type: 'PING' });
    expect(parseCommand('STATUS')).toEqual({ type: 'STATUS' });
    expect(parseCommand('REPORT')).toEqual({ type: 'REPORT' });
    expect(parseCommand('report 2026-12-11')).toEqual({ type: 'REPORT', date: '2026-12-11' });
    expect(parseCommand('TODAY')).toEqual({ type: 'TODAY' });
    expect(parseCommand('PENDING')).toEqual({ type: 'PENDING' });
    expect(parseCommand('JOBS')).toEqual({ type: 'JOBS', limit: 5 });
    expect(parseCommand('jobs 12')).toEqual({ type: 'JOBS', limit: 12 });
    expect(parseCommand('DETAILS 61')).toEqual({ type: 'DETAILS', applicationId: '61' });
    expect(parseCommand('approve app-1_X')).toEqual({ type: 'APPROVE', applicationId: 'app-1_X' });
    expect(parseCommand('REJECT 61')).toEqual({ type: 'REJECT', applicationId: '61' });
    expect(parseCommand('PAUSE')).toEqual({ type: 'PAUSE' });
    expect(parseCommand('RESUME')).toEqual({ type: 'RESUME' });
    expect(parseCommand('QUESTIONS')).toEqual({ type: 'QUESTIONS' });
    expect(parseCommand('ANSWER q1 Yes, I built it with Kubernetes')).toEqual({
      type: 'ANSWER',
      questionId: 'q1',
      answer: 'Yes, I built it with Kubernetes',
    });
  });

  it('explicitly flags APPROVE ALL for rejection (never bulk)', () => {
    expect(parseCommand('APPROVE ALL')).toEqual({ type: 'APPROVE_ALL' });
    expect(parseCommand('approve all')).toEqual({ type: 'APPROVE_ALL' });
  });

  it('rejects invalid arguments strictly', () => {
    expect(parseCommand('APPROVE')).toMatchObject({ type: 'INVALID' });
    expect(parseCommand('APPROVE 61 extra')).toMatchObject({ type: 'INVALID' });
    expect(parseCommand('APPROVE ../etc')).toMatchObject({ type: 'INVALID' });
    expect(parseCommand('JOBS 0')).toMatchObject({ type: 'INVALID' });
    expect(parseCommand('JOBS 21')).toMatchObject({ type: 'INVALID' });
    expect(parseCommand('JOBS abc')).toMatchObject({ type: 'INVALID' });
    expect(parseCommand('REPORT 2026-02-30')).toMatchObject({ type: 'INVALID' });
    expect(parseCommand('REPORT 11-12-2026')).toMatchObject({ type: 'INVALID' });
    expect(parseCommand('STATUS please')).toMatchObject({ type: 'INVALID' });
    expect(parseCommand('ANSWER q1')).toMatchObject({ type: 'INVALID' });
    expect(parseCommand('DETAILS https://evil.example/x')).toMatchObject({ type: 'INVALID' });
  });

  it('unknown text is UNKNOWN (no shell/URL execution surface)', () => {
    expect(parseCommand('rm -rf /')).toMatchObject({ type: 'UNKNOWN' });
    expect(parseCommand('SELECT * FROM jobs')).toMatchObject({ type: 'UNKNOWN' });
    expect(parseCommand('https://example.com')).toMatchObject({ type: 'UNKNOWN' });
    expect(parseCommand('')).toMatchObject({ type: 'UNKNOWN' });
  });
});

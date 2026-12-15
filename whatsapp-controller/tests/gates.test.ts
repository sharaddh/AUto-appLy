import { describe, expect, it } from 'vitest';
import { evaluateApprovalGates } from '../src/domain/gates.js';
import { seedSnapshot } from './helpers.js';

const running = { automationPaused: false, approvalTtlMinutes: 30 };

describe('approval gates (SRD FR-05)', () => {
  it('passes a clean APPLY snapshot', () => {
    const r = evaluateApprovalGates(seedSnapshot(), running);
    expect(r.ok).toBe(true);
    expect(r.isStretch).toBe(false);
  });

  it('passes STRETCH but labels it', () => {
    const r = evaluateApprovalGates(seedSnapshot({ fitVerdict: 'STRETCH' }), running);
    expect(r.ok).toBe(true);
    expect(r.isStretch).toBe(true);
  });

  it('always blocks SKIP', () => {
    const r = evaluateApprovalGates(seedSnapshot({ fitVerdict: 'SKIP' }), running);
    expect(r.ok).toBe(false);
    expect(r.blockers.join(' ')).toMatch(/SKIP/);
  });

  it('blocks stale JD hash and missing hashes', () => {
    expect(evaluateApprovalGates(seedSnapshot({ jdHash: 'sha256:new', preparedJdHash: 'sha256:old' }), running).ok).toBe(false);
    expect(evaluateApprovalGates(seedSnapshot({ preparedJdHash: null }), running).ok).toBe(false);
    expect(evaluateApprovalGates(seedSnapshot({ jdHash: null }), running).ok).toBe(false);
  });

  it('blocks unverified resume, missing resume, and critical blockers', () => {
    expect(evaluateApprovalGates(seedSnapshot({ resume: { name: 'r.pdf', source: 'file-upload', verification: 'unknown' } }), running).ok).toBe(false);
    expect(evaluateApprovalGates(seedSnapshot({ resume: null }), running).ok).toBe(false);
    expect(evaluateApprovalGates(seedSnapshot({ blockers: ['form requires login'] }), running).ok).toBe(false);
  });

  it('blocks already-submitted, wrong status, paused, and expired approvals', () => {
    expect(evaluateApprovalGates(seedSnapshot({ applicationStatus: 'submitted', submittedAt: new Date().toISOString() }), running).ok).toBe(false);
    expect(evaluateApprovalGates(seedSnapshot({ applicationStatus: 'blocked' }), running).ok).toBe(false);
    expect(evaluateApprovalGates(seedSnapshot(), { automationPaused: true, approvalTtlMinutes: 30 }).ok).toBe(false);
    expect(evaluateApprovalGates(seedSnapshot(), { ...running, wellfoundPaused: true }).ok).toBe(false);

    const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const r = evaluateApprovalGates(seedSnapshot({ preparedAt: old }), { ...running, approvalRequestedAt: old });
    expect(r.ok).toBe(false);
    expect(r.blockers.join(' ')).toMatch(/expired/i);
  });

  it('blocks invalid Wellfound session but tolerates unknown (bridge rechecks)', () => {
    expect(evaluateApprovalGates(seedSnapshot({ sessionValid: false }), running).ok).toBe(false);
    const unknown = evaluateApprovalGates(seedSnapshot({ sessionValid: null }), running);
    expect(unknown.ok).toBe(true);
    expect(unknown.checks.find((c) => c.name === 'wellfound_session')?.detail).toMatch(/could not be verified/);
  });

  it('fails closed on missing application', () => {
    expect(evaluateApprovalGates(null, running).ok).toBe(false);
  });
});

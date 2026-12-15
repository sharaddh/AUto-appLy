/**
 * Deterministic WhatsApp command parser (SRD FR-08).
 * No eval / shell / SQL / URL execution — known commands only, strict args.
 * Matching is case-insensitive. `APPROVE ALL` is parsed explicitly so the
 * service can reject it loudly (never treated as bulk approval).
 */

export type ParsedCommand =
  | { type: 'HELP' }
  | { type: 'PING' }
  | { type: 'STATUS' }
  | { type: 'REPORT'; date?: string }
  | { type: 'TODAY' }
  | { type: 'PENDING' }
  | { type: 'JOBS'; limit: number }
  | { type: 'DETAILS'; applicationId: string }
  | { type: 'APPROVE'; applicationId: string }
  | { type: 'APPROVE_ALL' }
  | { type: 'REJECT'; applicationId: string }
  | { type: 'PAUSE' }
  | { type: 'RESUME' }
  | { type: 'QUESTIONS' }
  | { type: 'ANSWER'; questionId: string; answer: string }
  | { type: 'UNKNOWN'; raw: string }
  | { type: 'INVALID'; reason: string; raw: string };

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const COMMAND_HELP = `WhatsApp Controller commands:
HELP — show this help
PING — check the controller is alive
STATUS — automation + WhatsApp session status
REPORT [YYYY-MM-DD] — daily report (default: today)
TODAY — today's report
PENDING — applications awaiting your approval
JOBS [N] — latest discovered jobs (1–20, default 5)
DETAILS <id> — details for one application
APPROVE <id> — approve exactly one application (revalidated before submit)
REJECT <id> — reject exactly one application
PAUSE — pause new submissions (reports still work)
RESUME — resume after health checks
QUESTIONS — open candidate questions
ANSWER <question-id> <your answer> — answer a candidate question

Safety: one approval per application. APPROVE ALL is never accepted.
Reply HELP any time.`;

function invalid(reason: string, raw: string): ParsedCommand {
  return { type: 'INVALID', reason, raw };
}

export function parseCommand(rawText: string): ParsedCommand {
  const raw = String(rawText ?? '').trim();
  if (!raw) return { type: 'UNKNOWN', raw };

  const firstBreak = raw.search(/\s/);
  const verb = (firstBreak === -1 ? raw : raw.slice(0, firstBreak)).toUpperCase();
  const rest = firstBreak === -1 ? '' : raw.slice(firstBreak).trim();
  const tokens = rest ? rest.split(/\s+/) : [];

  const noArg = (cmd: ParsedCommand): ParsedCommand =>
    tokens.length > 0 ? invalid(`${verb} takes no arguments.`, raw) : cmd;

  const oneIdArg = (make: (id: string) => ParsedCommand, usage: string): ParsedCommand => {
    if (tokens.length !== 1 || !tokens[0] || !ID_RE.test(tokens[0])) {
      return invalid(`Usage: ${usage}`, raw);
    }
    return make(tokens[0]);
  };

  switch (verb) {
    case 'HELP':
      return noArg({ type: 'HELP' });
    case 'PING':
      return noArg({ type: 'PING' });
    case 'STATUS':
      return noArg({ type: 'STATUS' });
    case 'TODAY':
      return noArg({ type: 'TODAY' });
    case 'PENDING':
      return noArg({ type: 'PENDING' });
    case 'PAUSE':
      return noArg({ type: 'PAUSE' });
    case 'RESUME':
      return noArg({ type: 'RESUME' });
    case 'QUESTIONS':
      return noArg({ type: 'QUESTIONS' });
    case 'REPORT': {
      if (tokens.length === 0) return { type: 'REPORT' };
      const date = tokens[0]!;
      if (tokens.length > 1 || !DATE_RE.test(date) || Number.isNaN(new Date(`${date}T00:00:00Z`).getTime())) {
        return invalid('Usage: REPORT [YYYY-MM-DD]', raw);
      }
      // Reject impossible dates like 2026-02-30 (JS rolls them over).
      const [y, m, d] = date.split('-').map(Number) as [number, number, number];
      const dt = new Date(Date.UTC(y, m - 1, d));
      if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
        return invalid(`"${date}" is not a real calendar date. Usage: REPORT [YYYY-MM-DD]`, raw);
      }
      return { type: 'REPORT', date };
    }
    case 'JOBS': {
      if (tokens.length === 0) return { type: 'JOBS', limit: 5 };
      if (tokens.length > 1 || !/^\d+$/.test(tokens[0] ?? '')) {
        return invalid('Usage: JOBS [N] where N is 1–20.', raw);
      }
      const n = Number(tokens[0]);
      if (n < 1 || n > 20) return invalid('JOBS limit must be between 1 and 20.', raw);
      return { type: 'JOBS', limit: n };
    }
    case 'DETAILS':
      return oneIdArg((id) => ({ type: 'DETAILS', applicationId: id }), 'DETAILS <id>');
    case 'REJECT':
      return oneIdArg((id) => ({ type: 'REJECT', applicationId: id }), 'REJECT <id>');
    case 'APPROVE': {
      if (tokens.length === 1 && (tokens[0] ?? '').toUpperCase() === 'ALL') {
        return { type: 'APPROVE_ALL' };
      }
      return oneIdArg((id) => ({ type: 'APPROVE', applicationId: id }), 'APPROVE <id>');
    }
    case 'ANSWER': {
      const match = rest.match(/^([A-Za-z0-9_-]{1,64})\s+([\s\S]+)$/);
      if (!match) return invalid('Usage: ANSWER <question-id> <your answer>', raw);
      const answer = (match[2] ?? '').trim();
      if (!answer) return invalid('Usage: ANSWER <question-id> <your answer>', raw);
      if (answer.length > 1000) return invalid('Answer is too long (max 1000 characters).', raw);
      return { type: 'ANSWER', questionId: match[1]!, answer };
    }
    default:
      return { type: 'UNKNOWN', raw };
  }
}

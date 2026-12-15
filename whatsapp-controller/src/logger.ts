import pino from 'pino';

/** Structured logger with secret/phone redaction (SRD: never log secrets or full numbers). */
export function createLogger(level = 'info'): pino.Logger {
  return pino({
    level,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers["x-api-key"]',
        'req.headers["x-webhook-hmac"]',
        'req.headers["x-webhook-secret"]',
        'apiKey',
        'wahaApiKey',
        'wellfoundApiKey',
        'webhookSecret',
        'phone',
        'sender',
        'senderE164',
        'recipient',
        'adminPhone',
        'approvedBy',
      ],
      censor: '[redacted]',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}

export type Logger = pino.Logger;

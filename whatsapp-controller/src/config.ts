import path from 'node:path';
import { z } from 'zod';
import { parsePhoneListStrict } from './domain/phone.js';
import { isValidClockTime, isValidTimezone } from './domain/time.js';

export type WellfoundMode = 'stub' | 'http' | 'dashboard';

export type ControllerConfig = {
  port: number;
  host: string;
  databasePath: string;
  timezone: string;
  dailyReportTime: string;
  approvalTtlMinutes: number;
  outboundMaxRetries: number;
  outboundEnabled: boolean;
  logLevel: string;

  wahaBaseUrl: string;
  wahaApiKey: string;
  wahaSessionName: string;
  wahaWebhookSecret: string;
  controllerWebhookUrl: string;

  admins: string[];
  notificationRecipients: string[];
  wahaSenderPhone: string | null;

  wellfoundMode: WellfoundMode;
  wellfoundBaseUrl: string;
  wellfoundApiKey: string;
};

const boolFromEnv = (v: string | undefined) => v === 'true' || v === '1';

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ControllerConfig {
  const raw = {
    PORT: env.PORT ?? '4310',
    HOST: env.HOST ?? '127.0.0.1',
    DATABASE_PATH: env.DATABASE_PATH ?? './data/controller.sqlite',
    TIMEZONE: env.TIMEZONE ?? 'Asia/Kolkata',
    DAILY_REPORT_TIME: env.DAILY_REPORT_TIME ?? '20:30',
    APPROVAL_TTL_MINUTES: env.APPROVAL_TTL_MINUTES ?? '30',
    OUTBOUND_MAX_RETRIES: env.OUTBOUND_MAX_RETRIES ?? '5',
    LOG_LEVEL: env.LOG_LEVEL ?? 'info',
    WAHA_BASE_URL: env.WAHA_BASE_URL ?? 'http://127.0.0.1:3000',
    WAHA_API_KEY: env.WAHA_API_KEY ?? '',
    WAHA_SESSION_NAME: env.WAHA_SESSION_NAME ?? 'default',
    WAHA_WEBHOOK_SECRET: env.WAHA_WEBHOOK_SECRET ?? '',
    CONTROLLER_WEBHOOK_URL: env.CONTROLLER_WEBHOOK_URL ?? 'http://host.docker.internal:4310/webhooks/waha',
    ADMIN_PHONE_NUMBERS: env.ADMIN_PHONE_NUMBERS ?? '',
    NOTIFICATION_PHONE_NUMBERS: env.NOTIFICATION_PHONE_NUMBERS ?? '',
    WAHA_SENDER_PHONE_E164: env.WAHA_SENDER_PHONE_E164 ?? '',
    WELLFOUND_MODE: env.WELLFOUND_MODE ?? 'dashboard',
    WELLFOUND_BASE_URL: env.WELLFOUND_BASE_URL ?? 'http://127.0.0.1:3141',
    WELLFOUND_API_KEY: env.WELLFOUND_API_KEY ?? '',
    ENABLE_LLM: env.ENABLE_LLM ?? 'false',
  };

  const schema = z.object({
    PORT: z.coerce.number().int().min(1).max(65535),
    HOST: z.string().min(1),
    DATABASE_PATH: z.string().min(1),
    TIMEZONE: z.string().refine(isValidTimezone, 'TIMEZONE must be a valid IANA timezone, e.g. Asia/Kolkata'),
    DAILY_REPORT_TIME: z.string().refine(isValidClockTime, 'DAILY_REPORT_TIME must be HH:MM (24h)'),
    APPROVAL_TTL_MINUTES: z.coerce.number().int().min(1).max(60 * 24 * 30),
    OUTBOUND_MAX_RETRIES: z.coerce.number().int().min(0).max(20),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']),
    WAHA_BASE_URL: z.string().url(),
    WAHA_API_KEY: z.string(),
    WAHA_SESSION_NAME: z.string().min(1),
    WAHA_WEBHOOK_SECRET: z.string(),
    CONTROLLER_WEBHOOK_URL: z.string().min(1),
    ADMIN_PHONE_NUMBERS: z.string(),
    NOTIFICATION_PHONE_NUMBERS: z.string(),
    WAHA_SENDER_PHONE_E164: z.string(),
    WELLFOUND_MODE: z.enum(['stub', 'http', 'dashboard']),
    WELLFOUND_BASE_URL: z.string().url(),
    WELLFOUND_API_KEY: z.string(),
    ENABLE_LLM: z.string(),
  });

  const parsed = schema.parse(raw);

  if (boolFromEnv(parsed.ENABLE_LLM)) {
    // P2 feature, disabled by default. The core must never require a paid LLM.
    throw new Error(
      'ENABLE_LLM=true is not supported in this build (optional local Ollama is a future, disabled-by-default feature). Set ENABLE_LLM=false.',
    );
  }

  const admins = parsePhoneListStrict(parsed.ADMIN_PHONE_NUMBERS, 'ADMIN_PHONE_NUMBERS');
  if (admins.length === 0) {
    throw new Error(
      'ADMIN_PHONE_NUMBERS is empty. Set at least one owner/admin number in E.164 format (e.g. +919876543210). Copy .env.example to .env and fill in your numbers — never commit the real .env.',
    );
  }
  const explicitRecipients = parsePhoneListStrict(parsed.NOTIFICATION_PHONE_NUMBERS, 'NOTIFICATION_PHONE_NUMBERS');
  const notificationRecipients = explicitRecipients.length > 0 ? explicitRecipients : [...admins];

  let wahaSenderPhone: string | null = null;
  if (parsed.WAHA_SENDER_PHONE_E164.trim()) {
    const [n] = parsePhoneListStrict(parsed.WAHA_SENDER_PHONE_E164, 'WAHA_SENDER_PHONE_E164');
    wahaSenderPhone = n ?? null;
    if (wahaSenderPhone && admins.includes(wahaSenderPhone)) {
      throw new Error(
        'WAHA_SENDER_PHONE_E164 must not also be an admin number: the WAHA-paired sender account cannot be its own admin (its messages are ignored via fromMe). Prefer a dedicated/secondary number for WAHA.',
      );
    }
  }

  if (parsed.WELLFOUND_MODE === 'http' && !parsed.WELLFOUND_API_KEY) {
    throw new Error('WELLFOUND_API_KEY is required when WELLFOUND_MODE=http (bridge calls are authenticated).');
  }

  return {
    port: parsed.PORT,
    host: parsed.HOST,
    databasePath: path.resolve(parsed.DATABASE_PATH),
    timezone: parsed.TIMEZONE,
    dailyReportTime: parsed.DAILY_REPORT_TIME,
    approvalTtlMinutes: parsed.APPROVAL_TTL_MINUTES,
    outboundMaxRetries: parsed.OUTBOUND_MAX_RETRIES,
    outboundEnabled: boolFromEnv(env.WHATSAPP_OUTBOUND_ENABLED ?? 'true'),
    logLevel: parsed.LOG_LEVEL,
    wahaBaseUrl: parsed.WAHA_BASE_URL.replace(/\/$/, ''),
    wahaApiKey: parsed.WAHA_API_KEY,
    wahaSessionName: parsed.WAHA_SESSION_NAME,
    wahaWebhookSecret: parsed.WAHA_WEBHOOK_SECRET,
    controllerWebhookUrl: parsed.CONTROLLER_WEBHOOK_URL,
    admins,
    notificationRecipients,
    wahaSenderPhone,
    wellfoundMode: parsed.WELLFOUND_MODE,
    wellfoundBaseUrl: parsed.WELLFOUND_BASE_URL.replace(/\/$/, ''),
    wellfoundApiKey: parsed.WELLFOUND_API_KEY,
  };
}

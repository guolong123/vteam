import { NOTIFICATION_EVENTS } from '../notifications/notification.constants';

export const PLATFORM_EVENT_ID_PREFIX = 'pev';
export const EVENT_DELIVERY_ID_PREFIX = 'evd';

export const PLATFORM_EVENT_TYPES = NOTIFICATION_EVENTS;

export const PLATFORM_EVENT_STATUS = {
  recorded: 'recorded',
} as const;

export const EVENT_DELIVERY_STATUS = {
  pending: 'pending',
  retrying: 'retrying',
  ok: 'ok',
  failed: 'failed',
  dead: 'dead',
} as const;

export const EVENT_DELIVERY_MAX_ATTEMPTS = 5;
export const EVENT_DELIVERY_RETRY_BACKOFF_MS = [
  60_000, 300_000, 1_800_000, 7_200_000, 86_400_000,
] as const;
export const EVENT_DELIVERY_SCAN_INTERVAL_MS = 30_000;
export const EVENT_DELIVERY_BATCH_SIZE = 50;

export const EVENT_BUS_ERRORS = {
  EVENT_NOT_FOUND: 'EVENT_NOT_FOUND',
  DELIVERY_NOT_FOUND: 'DELIVERY_NOT_FOUND',
  CHANNEL_NOT_FOUND: 'CHANNEL_NOT_FOUND',
} as const;

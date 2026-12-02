import { createLogger } from './utils';

const logger = createLogger('geckoTerminalPusher');

const GECKOTERMINAL_INGEST_URL = (process.env.GECKOTERMINAL_INGEST_URL || '').trim();
const GECKOTERMINAL_INGEST_SECRET = (
  process.env.GECKOTERMINAL_INGEST_SECRET ||
  process.env.ADMIN_SECRET ||
  ''
).trim();

const PUSH_TIMEOUT_MS = 10_000;

export interface GeckoTerminalIngestEvent {
  network?: string;
  blockNumber: number;
  blockTimestamp: number;
  txnId: string;
  txnIndex?: number;
  eventIndex: number;
  eventType: 'swap' | 'join' | 'exit';
  pairId: string;
  maker: string;
  amount0In?: string | null;
  amount1In?: string | null;
  amount0Out?: string | null;
  amount1Out?: string | null;
  reserve0?: string;
  reserve1?: string;
}

export interface GeckoTerminalIngestPayload {
  network: string;
  head?: {
    blockNumber: number;
    blockTimestamp: number;
  };
  events?: GeckoTerminalIngestEvent[];
}

export function normalizeHex64(addr: string): string {
  const trimmed = (addr || '').trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.includes('::')) return trimmed;
  const bare = trimmed.startsWith('0x') ? trimmed.slice(2) : trimmed;
  if (!/^[0-9a-f]+$/i.test(bare)) return trimmed;
  return '0x' + bare.padStart(64, '0');
}

export function isGeckoTerminalEnabled(): boolean {
  return Boolean(GECKOTERMINAL_INGEST_URL);
}

export async function pushGeckoTerminalBatch(
  payload: GeckoTerminalIngestPayload,
): Promise<boolean> {
  if (!GECKOTERMINAL_INGEST_URL) {
    return false;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PUSH_TIMEOUT_MS);

  try {
    const response = await fetch(GECKOTERMINAL_INGEST_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(GECKOTERMINAL_INGEST_SECRET
          ? { 'x-admin-secret': GECKOTERMINAL_INGEST_SECRET }
          : {}),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      logger.warn(
        `[GeckoTerminal] Ingest returned ${response.status}: ${errorText.slice(0, 200)}`,
      );
      return false;
    }

    return true;
  } catch (err: any) {
    logger.warn(`[GeckoTerminal] Ingest push failed: ${err?.message || err}`);
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

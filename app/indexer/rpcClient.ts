import 'dotenv/config'
import { createLogger } from './utils'
import { RpcEvent } from './types';
import { fuzzyMatch } from './utils/eventMatching';

const logger = createLogger('rpcClient')

export const SUPRA_RPC_URL_TESTNET = process.env.NEXT_PUBLIC_SUPRA_RPC_URL_TESTNET!
export const SUPRA_RPC_URL_MAINNET = process.env.NEXT_PUBLIC_SUPRA_RPC_URL_MAINNET!
export const CHAIN_ID_SUPRA_TESTNET = process.env.NEXT_PUBLIC_SUPRA_TESTNET ?? 'supra-testnet';
export const CHAIN_ID_SUPRA_MAINNET = process.env.NEXT_PUBLIC_SUPRA_MAINNET ?? 'supra-mainnet';

const SPIKE_AMM_ADDRESS = process.env.NEXT_PUBLIC_SUPRA_AMM_SPIKE_ADDRESS!
const SPIKE_AMM_MODULE = process.env.NEXT_PUBLIC_SUPRA_AMM_SPIKE_PAIR_MODULE!
const DEXLYN_AMM_ADDRESS = process.env.NEXT_PUBLIC_AMM_DEXLYN_ADDRESS!
const DEXLYN_AMM_MODULE = process.env.NEXT_PUBLIC_AMM_DEXLYN_PAIR_MODULE!
const NEXT_PUBLIC_DAO_CONTRACT_ADDRESS = process.env.NEXT_PUBLIC_DAO_CONTRACT_ADDRESS || "0x89f01d4584ce004510de6dc7ad8f3c5de5ec80c96d3c4ba5d71bdfe900899070";
const NEXT_PUBLIC_DAO_ROUTER_ADDRESS = process.env.NEXT_PUBLIC_DAO_ROUTER_ADDRESS || "0x81d6612bb40d99e79fa99114a82953a3a19971b37b147ea269ce4a535288fbb8";

const MAX_RETRIES = 3
const MAX_BLOCK_RANGE = 100 // V3 is very efficient, we can safely fetch 100 blocks
const CONCURRENCY_LIMIT = 5;
const RETRY_DELAY = 2000;

export interface LatestBlockInfo {
  height: number;
  timestamp: number;
}

function normalizeSupraTimestampSec(raw: unknown): number {
  const num = Number(raw || 0);
  if (!Number.isFinite(num) || num <= 0) return Math.floor(Date.now() / 1000);
  if (num > 1e15) return Math.floor(num / 1e6);
  if (num > 1e12) return Math.floor(num / 1e3);
  return Math.floor(num);
}

export async function fetchLatestBlockInfo(rpcUrl: string): Promise<LatestBlockInfo> {
  try {
    // Priority: Use V1 height for real-time tip (Consensus scale).
    const v1Url = rpcUrl.includes('/v1') ? rpcUrl : rpcUrl.replace(/\/rpc\/v3$/, '/rpc/v1');
    const apiUrl = `${v1Url}/block`;

    const response = await fetch(apiUrl)
    if (!response.ok) {
      if (response.status === 429) {
        logger.warn(`Rate limit exceeded while fetching latest block height from ${apiUrl}.`);
      }
      throw new Error(`HTTP error! status: ${response.status} from ${apiUrl}`);
    }
    const data = await response.json()
    const height = Number(data?.header?.height || data?.height || 0);
    const timestamp = normalizeSupraTimestampSec(data?.header?.timestamp ?? data?.timestamp);

    return { height, timestamp };
  } catch (error) {
    logger.error(`Error fetching latest block height from ${rpcUrl}:`, error)
    throw error
  }
}

export async function fetchLatestBlockHeight(rpcUrl: string): Promise<number> {
  const info = await fetchLatestBlockInfo(rpcUrl);
  return info.height;
}

export const EVENT_TYPES_TO_FETCH = [
  // AMM Events
  `${SPIKE_AMM_ADDRESS}::${SPIKE_AMM_MODULE}::SwapEvent`,
  `${SPIKE_AMM_ADDRESS}::${SPIKE_AMM_MODULE}::SyncEvent`,
  `${SPIKE_AMM_ADDRESS}::${SPIKE_AMM_MODULE}::MintEvent`,
  `${SPIKE_AMM_ADDRESS}::${SPIKE_AMM_MODULE}::BurnEvent`,
  `${DEXLYN_AMM_ADDRESS}::${DEXLYN_AMM_MODULE}::SwapEvent`,
  
  // DAO Events
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::petra::DaoCreated`,
  `${NEXT_PUBLIC_DAO_ROUTER_ADDRESS}::dao_setup::StaticDaoActivated`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::jubilee::EpochAdvanced`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::zeal::GaugeCreated`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::restore::BribeDeposited`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::legacy::LockCreated`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::legacy::LockExtended`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::legacy::AmountIncreased`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::legacy::LockMerged`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::legacy::Withdrawn`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::witness::VoteCast`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::witness::LateQuorumExtended`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::legacy::RebaseCompounded`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::restore::BribeRolledOver`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::herald::ProposalCreated`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::anchor::ProposalQueued`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::anchor::ProposalExecuted`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::anchor::ProposalCanceled`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::charter::GuardianUpdated`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::zeal::Voted`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::restore::BribeClaimed`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::harvest::RewardsClaimed`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::sentinel::ProtocolPaused`,
  `${NEXT_PUBLIC_DAO_CONTRACT_ADDRESS}::sentinel::ProtocolUnpaused`,
];

/**
 * Check if an event type matches any target type in EVENT_TYPES_TO_FETCH,
 * using fuzzy address matching (tolerating single-digit vs zero-padded addresses).
 */
export function isTargetEvent(eventType: string): boolean {
  if (!eventType) return false;
  return EVENT_TYPES_TO_FETCH.some((target) => fuzzyMatch(eventType, target));
}

/**
 * Tipos cuyo fallo NO se puede silenciar: si falta uno de estos, el dataset del
 * AMM queda incompleto (swap/ reservas perdidas) y el poller DEBE reintentar el
 * rango en vez de avanzar el cursor.
 *
 * Todos los demás (DAO) son "best-effort": se reenvían a un webhook externo, no
 * se guardan localmente, y un fallo de fetch transitorio no debe bloquear la
 * indexación del AMM. Antes iban todos juntos en un `Promise.all`, así que un
 * solo blip de un tipo DAO (p.ej. `petra::DaoCreated`, que en la mayoría de los
 * rangos no tiene eventos) abortaba el fetch de los swaps y congelaba el poller.
 */
const CRITICAL_EVENT_TYPES = new Set<string>([
  `${SPIKE_AMM_ADDRESS}::${SPIKE_AMM_MODULE}::SwapEvent`,
  `${SPIKE_AMM_ADDRESS}::${SPIKE_AMM_MODULE}::SyncEvent`,
  `${SPIKE_AMM_ADDRESS}::${SPIKE_AMM_MODULE}::MintEvent`,
  `${SPIKE_AMM_ADDRESS}::${SPIKE_AMM_MODULE}::BurnEvent`,
  `${DEXLYN_AMM_ADDRESS}::${DEXLYN_AMM_MODULE}::SwapEvent`,
]);

/**
 * Resultado del fetch: los eventos recolectados y la lista de tipos
 * "best-effort" que fallaron (para poder registrar el hueco y, en el replay de
 * retryJob, NO cerrarlo mientras siga fallando).
 */
export interface FetchBlockEventsResult {
  events: RpcEvent[];
  failedBestEffort: string[];
}

export async function fetchBlockEventsDetailed(
  rpcUrl: string,
  network: string,
  startBlock: number,
  endBlock: number
): Promise<FetchBlockEventsResult> {
  if (endBlock - startBlock > MAX_BLOCK_RANGE) {
    logger.warn(`Requested block range ${startBlock}-${endBlock} exceeds MAX_BLOCK_RANGE ${MAX_BLOCK_RANGE}. Clamping.`)
    endBlock = startBlock + MAX_BLOCK_RANGE
  }

  // Ensure we are using V3 URL for fetching events
  const v3Url = rpcUrl.includes('/v3') ? rpcUrl : rpcUrl.replace(/\/rpc\/v1$/, '/rpc/v3');

  return await fetchEventsByTypesV3(v3Url, network, EVENT_TYPES_TO_FETCH, startBlock, endBlock);
}

/** Compatibilidad: misma firma de antes, devuelve solo los eventos. */
export async function fetchBlockEvents(
  rpcUrl: string,
  network: string,
  startBlock: number,
  endBlock: number
): Promise<RpcEvent[]> {
  return (await fetchBlockEventsDetailed(rpcUrl, network, startBlock, endBlock)).events;
}

async function fetchEventsByTypesV3(
  rpcUrl: string,
  network: string,
  eventTypes: string[],
  startBlock: number,
  endBlock: number
): Promise<FetchBlockEventsResult> {
  const allFetchedEvents: RpcEvent[] = [];

  const singleEventTypeFetch = async (eventType: string): Promise<RpcEvent[]> => {
    let allFetchedForType: RpcEvent[] = [];
    let nextCursor: string | null = null;
    let keepPaginating = true;
    let pagesFetched = 0;
    // Último error de la página, para saber si el fallo terminal fue un 404
    // ("bloque aún no indexado por el API de eventos", es decir lag del RPC y no
    // un lote roto). El poller usa esta marca para NO saltar el rango.
    let lastPageError: any = null;
    const MAX_PAGES_PER_TYPE = 200; // guard anti-bucle (200 páginas × 100 = 20k eventos máx)

    while (keepPaginating) {
      let attempt = 0;
      let successInThisPage = false;

      while (attempt < MAX_RETRIES && !successInThisPage) {
        try {
          const encodedType = encodeURIComponent(eventType);
          const apiUrl: string = nextCursor 
            ? `${rpcUrl}/events/${encodedType}?start=${nextCursor}&limit=100`
            : `${rpcUrl}/events/${encodedType}?start_height=${startBlock}&end_height=${endBlock + 1}&limit=100`;

          const response: any = await fetch(apiUrl);

          if (response.status === 429) {
            const delay = RETRY_DELAY * Math.pow(2, attempt);
            logger.warn(`Rate limit (429) for ${eventType}. Retrying in ${delay / 1000}s...`);
            await sleep(delay);
            attempt++;
            continue;
          }

          if (!response.ok) {
            if (response.status === 404) {
               // 404 en V3 significa que el bloque aún no está indexado en la base de datos de eventos del RPC.
               // Lanzar error obliga al indexador a pausar y reintentar, garantizando no perder eventos.
               throw new Error(`Block not indexed yet by events API (404) for ${eventType}`);
            }
            throw new Error(`HTTP error ${response.status} for ${eventType}`);
          }

          const xSupraCursor: string | null = response.headers.get('x-supra-cursor');
          const responseData = await response.json();

          if (!responseData || !responseData.data || !Array.isArray(responseData.data)) {
            successInThisPage = true;
            keepPaginating = false;
            break;
          }

          const validItems = responseData.data.filter((item: any) => item && item.event && item.event.data);
          let pageHasItemsBeyondEndBlock = false;

          const mappedEvents = validItems.map((item: any): RpcEvent => {
            const ev = item.event;
            let rawTs = Number(ev.data?.timestamp || 0);
            let eventTimestamp: number;
            if (rawTs > 1e15) eventTimestamp = Math.floor(rawTs / 1e6);
            else if (rawTs > 1e12) eventTimestamp = Math.floor(rawTs / 1e3);
            else if (rawTs > 0) eventTimestamp = Math.floor(rawTs);
            else eventTimestamp = Math.floor(Date.now() / 1000);

            return {
              type: ev.type || eventType,
              guid: ev.guid,
              sequence_number: String(ev.sequence_number),
              timestamp: eventTimestamp,
              data: ev.data,
              network: network,
              blockHeight: item.block_height,
              transactionHash: item.transaction_hash,
              processedTransactionHash: '',
              processedSequenceNumber: ''
            };
          });

          const validMappedEvents = mappedEvents.filter((ev: RpcEvent) => {
            if (ev.blockHeight && Number(ev.blockHeight) > endBlock) {
              pageHasItemsBeyondEndBlock = true;
              return false;
            }
            return true;
          });

          allFetchedForType.push(...validMappedEvents);

          // FIX (paginación): seguir paginando mientras la página tenga items EN rango,
          // aunque la página también contenga items más allá del endBlock. Cortar solo
          // si la página quedó íntegramente fuera de rango (página mixta puede tener
          // más items en rango tras el cursor → detenerse aquí causaba pérdida).
          const pageHasInRangeItems = validMappedEvents.length > 0;
          if (xSupraCursor && pageHasInRangeItems && ++pagesFetched < MAX_PAGES_PER_TYPE) {
            nextCursor = xSupraCursor;
          } else {
            keepPaginating = false;
          }

          successInThisPage = true;

        } catch (error: any) {
          lastPageError = error;
          attempt++;
          const delay = RETRY_DELAY * Math.pow(2, attempt);
          if (attempt < MAX_RETRIES) {
             await sleep(delay);
          } else {
             logger.error(`Max retries reached for ${eventType}. Throwing error to abort batch.`);
             const exhausted: any = new Error(`Max retries reached for ${eventType}`);
             // Distinguir "el API todavía no indexó este bloque" (lag del RPC) de
             // un fallo real. El poller NO debe saltar bloques por un 404: esos
             // eventos SÍ van a existir, saltar el rango los perdería.
             exhausted.isNotIndexed = /not indexed|\(404\)|\b404\b/i.test(String(lastPageError?.message || ''));
             throw exhausted;
          }
        }
      }
    }
    return allFetchedForType;
  };

  const failedBestEffort: string[] = [];

  for (let i = 0; i < eventTypes.length; i += CONCURRENCY_LIMIT) {
    const batch = eventTypes.slice(i, i + CONCURRENCY_LIMIT);
    const settled = await Promise.allSettled(
      batch.map(eventType => singleEventTypeFetch(eventType))
    );

    settled.forEach((result, idx) => {
      const eventType = batch[idx];
      if (result.status === 'fulfilled') {
        allFetchedEvents.push(...result.value);
        return;
      }
      // Rechazado.
      if (CRITICAL_EVENT_TYPES.has(eventType)) {
        // AMM: no se puede tragar el fallo. Abortar para que el poller reintente
        // el MISMO rango y no se pierda ningún swap.
        throw result.reason instanceof Error ? result.reason : new Error(String(result.reason));
      }
      // DAO (best-effort): registrar y continuar. El AMM no se ve afectado.
      failedBestEffort.push(eventType);
    });
  }

  if (failedBestEffort.length > 0) {
    const shortTypes = failedBestEffort.map(t => t.split('::').slice(-2).join('::'));
    logger.warn(
      `[fetch] ${failedBestEffort.length} tipo(s) best-effort fallaron en bloques ${startBlock}-${endBlock}. ` +
      `Se omiten para no bloquear el AMM; el llamador decide si registra el rango para replay: ${shortTypes.join(', ')}`
    );
  }

  return { events: allFetchedEvents, failedBestEffort };
}

async function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}
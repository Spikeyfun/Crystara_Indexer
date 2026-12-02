import { sqliteDb, supabaseDb } from '@/lib/prismadb';
import { createLogger } from '@/app/indexer/utils';

const logger = createLogger('sync-rules-from-supabase');

// Anchor candidates. Any candidate missing from tokens_v2 is skipped below
// to avoid FK failures on the SQLite AnchorToken relation.
const HARDCODED_ANCHORS = [
    { tokenAddress: '0x3db05342523bd72817b09f264761a7621eeb21d0960d9676ba5ce14651b17c43', priority: 10, category: 'NATIVE' }, // SUPRA
];

export async function syncAnchorTokensFromSupabaseToSqlite(network: string) {
  logger.info(`[${network}] Starting anchor token sync (V2)...`);
  
  try {
    const tokenAddresses = [...new Set(HARDCODED_ANCHORS.map(at => at.tokenAddress))];

    let tokensFromSupabase: any[] = [];

    if (tokenAddresses.length > 0) {
      logger.info(`[${network}] Found ${tokenAddresses.length} unique tokens associated with anchor tokens. Syncing them first...`);
      
      // 1. Obtener la información completa de los tokens desde Supabase V2
      //    (solo del network solicitado, para que luego exista la FK network+address en SQLite)
      tokensFromSupabase = await supabaseDb.tokensV2.findMany({
        where: { id: { in: tokenAddresses }, network },
      });

      // 2. Sincronizar estos tokens en la base de datos SQLite local
      const tokenSyncPromises = tokensFromSupabase.map((token: any) =>
        sqliteDb.token.upsert({
          where: { network_address: { network: token.network, address: token.id } },
          update: {
            name: token.name,
            symbol: token.symbol,
            decimals: token.decimals,
          },
          create: {
            address: token.id,
            network: token.network,
            name: token.name,
            symbol: token.symbol,
            decimals: token.decimals,
          },
        })
      );
      await Promise.all(tokenSyncPromises);
      logger.info(`[${network}] Successfully synced ${tokensFromSupabase.length} tokens to SQLite.`);
    }

    // 3. Preparar los datos para SQLite, solo con anchors cuyo token exista
    //    realmente en tokens_v2. Si no, la FK AnchorToken -> Token falla
    //    y revierte toda la transacción.
    const availableTokenIds = new Set(tokensFromSupabase.map((token: any) => token.id));
    const missingAnchors = HARDCODED_ANCHORS.filter(
      anchor => !availableTokenIds.has(anchor.tokenAddress)
    );
    if (missingAnchors.length > 0) {
      logger.warn(
        `[${network}] Skipping ${missingAnchors.length} anchor(s) missing from tokens_v2: ` +
        missingAnchors.map(anchor => anchor.tokenAddress).join(', ')
      );
    }

    const sqliteAnchorTokenData = HARDCODED_ANCHORS
      .filter(anchor => availableTokenIds.has(anchor.tokenAddress))
      .map(anchor => ({
        network: network,
        tokenAddress: anchor.tokenAddress,
        priority: anchor.priority,
        category: anchor.category,
      }));

    if (sqliteAnchorTokenData.length === 0) {
      logger.warn(`[${network}] No valid anchor tokens found; keeping existing SQLite anchors unchanged.`);
      return;
    }

    await sqliteDb.$transaction([
      sqliteDb.anchorToken.deleteMany({ where: { network } }),
      sqliteDb.anchorToken.createMany({
        data: sqliteAnchorTokenData,
      }),
    ]);

    logger.info(`[${network}] Successfully synchronized ${sqliteAnchorTokenData.length} anchor tokens to SQLite.`);

  } catch (error) {
    logger.error(`[${network}] Failed to sync anchor tokens to SQLite:`, error);
    throw error;
  }
}
# Incidente 2026-12-03 — Mint/Burn no llegaron a GeckoTerminal

## Resumen

Los eventos `MintEvent` (add liquidity, bloque `60876647`) y `BurnEvent` (remove liquidity,
bloque `60876630`) se ejecutaron on-chain, pero no llegaron al endpoint
`/geckoterminal/events`.

La causa **no fue GeckoTerminal**. El SQLite local del `amm_indexer` quedó bloqueado y todas
las transacciones empezaron a fallar por timeout. Como el `EventTracking` se escribe dentro
de la misma transacción, el rollback también borraba el registro de esos eventos y por eso
nunca se reintentaron ni se armó el batch hacia GeckoTerminal.

## Evidencia en logs

```text
[eventProcessor] ERROR: Transaction for event Tx:0x625216f1...
Type:...::amm_pair::BurnEvent Net:supra-mainnet FAILED and was rolled back.
Error: Operations timed out after `N/A`.
Context: The database failed to respond to a query within the configured timeout
Database: /app/prisma/sqlite/./dev.db

[eventProcessor] ERROR: Transaction for event Tx:0x3bbd19ba...
Type:...::amm_pair::MintEvent Net:supra-mainnet FAILED and was rolled back.
Error: Operations timed out after `N/A`.

[eventProcessor] ERROR: CRITICAL: Could not log the error to EventTracking ...
Logging Error:

[geckoTerminalPusher] WARN: [GeckoTerminal] Ingest push failed: fetch failed
[geckoTerminalPusher] WARN: [GeckoTerminal] Ingest push failed: This operation was aborted
```

Los errores de `fetch failed` / `This operation was aborted` son fallos transitorios de red,
pero el motivo principal fue que la transacción SQLite nunca llegó a completarse ni a ejecutar
el push.

## Causa raíz

La tabla `EventTracking` creció sin límite:

| Métrica | Antes |
| --- | ---: |
| Filas en `EventTracking` | 1,321,227 |
| Tamaño tabla + índices | ~940 MB |
| Tamaño total de `dev.db` | 978 MB |

El cleanup diario borraba swaps y velas OHLC antiguas, pero **nunca tocaba `EventTracking`**.
Con la tabla y sus cinco índices creciendo indefinidamente, SQLite empezó a tardar más que el
timeout de Prisma y a bloquearse en cascada. Afectaba eventos, agregación OHLC y consultas de
`AnchorToken`.

## Recuperación

1. Se reinició `amm_indexer` para liberar el lock.
2. Se hizo replay controlado de los bloques `60876630-60876647`.
3. Se procesaron los 4 eventos del rango:
   - `BurnEvent` + `SyncEvent` (bloque `60876630`)
   - `MintEvent` + `SyncEvent` (bloque `60876647`)
4. Se empujaron correctamente a GeckoTerminal.

Verificación en la API:

```json
{
  "events": [
    {
      "block": { "blockNumber": 60876630 },
      "txnId": "0x625216f1a1033c7c5a717c87b4637b72565599500142fac578f94a16f15a8c2f",
      "eventType": "exit",
      "pairId": "0x50e771ebb2586f595f779bfccba45fef84281db7ae889d06235b5336765e0d25",
      "reserves": { "asset0": "515183.31255856", "asset1": "51.634477" },
      "amount0": "1.74270211",
      "amount1": "0.000174"
    },
    {
      "block": { "blockNumber": 60876647 },
      "txnId": "0x3bbd19ba7badeb7c0fab17d841fa7f6038290647269f998147668ad299f6dd7c",
      "eventType": "join",
      "pairId": "0x50e771ebb2586f595f779bfccba45fef84281db7ae889d06235b5336765e0d25",
      "reserves": { "asset0": "521828.33166399", "asset1": "52.300477" },
      "amount0": "6645.01910543",
      "amount1": "0.666"
    }
  ]
}
```

## Fix aplicado

Commit: `989f7da` — `fix(indexer): prune old EventTracking rows to prevent SQLite lock/timeouts`

Se agregó la poda de `EventTracking` al cleanup diario:

```ts
const deletedEventTracking = await sqliteDb.eventTracking.deleteMany({
  where: {
    processed: true,
    createdAt: { lt: retentionDate }, // 7 días
  },
});
```

También se agregó `deletedEventTracking` a las estadísticas del cleanup.

## Limpieza ejecutada

Con el indexer detenido se ejecutó borrado + `VACUUM`:

| Métrica | Antes | Después |
| --- | ---: | ---: |
| Filas en `EventTracking` | 1,321,227 | 11,468 |
| Tamaño `EventTracking` | ~940 MB | ~2.3 MB |
| Tamaño `dev.db` | 978 MB | 42.7 MB |

Filas borradas: **1,309,760**.

## Verificación final

- `amm_indexer` arriba, sin timeouts ni errores `P1008`.
- Procesando bloques y eventos con normalidad.
- `latest-block` respondiendo en vivo (`60877327` al momento de la verificación).
- `/geckoterminal/events?fromBlock=60876630&toBlock=60876647` devuelve el `exit` y el `join`.
- Sin warnings de `[GeckoTerminal]` después del fix.

## Mejora opcional

SQLite sigue en `journal_mode=delete`. Evaluar `WAL` + `busy_timeout` para mejorar concurrencia,
aunque con `EventTracking` ya acotado no es urgente.

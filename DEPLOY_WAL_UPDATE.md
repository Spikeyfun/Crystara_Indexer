# Actualización SQLite WAL + `busy_timeout` (`c4e5584`)

## Qué cambió
Se habilitó la configuración de concurrencia de SQLite en `lib/prismadb.ts` al inicializar `sqliteDb`:

```sql
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;
```

Esto evita bloqueos (`SQLITE_BUSY` / timeouts) cuando coinciden escrituras del poller (`eventProcessor`) con los crons periódicos (`TaskProcessor` / `executeDbCleanup`), sin cambiar el `.env` ni el esquema de Prisma.

## Qué hacer en el VPS
1. Bajar el cambio de `main`:
   ```bash
   git pull origin main
   ```
2. Reiniciar `amm_indexer` (sin tocar `.env` ni recrear volúmenes):
   ```bash
   pm2 restart amm-indexer
   # o si corre en contenedor Docker:
   docker compose restart
   ```

## Verificación rápida (opcional)
Al arrancar deben verse los archivos `-wal` / `-shm` junto a `prisma/sqlite/dev.db` cuando haya actividad, y `0` errores de bloqueo en los logs.

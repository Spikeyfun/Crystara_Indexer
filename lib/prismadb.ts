import { PrismaClient as PrismaClientSqlite } from '@/prisma/generated/sqlite';
import { PrismaClient as PrismaClientSupabase, OhlcData } from '@/prisma/generated/supabase';

// --- Cliente de SQLite ---
// Usado por el indexador para escritura rápida de datos crudos.
declare global {
  var sqlite: PrismaClientSqlite | undefined;
  var sqlitePragmasApplied: boolean | undefined;
}

const sqliteDb = globalThis.sqlite || new PrismaClientSqlite();
if (process.env.NODE_ENV !== 'production') {
  globalThis.sqlite = sqliteDb;
}

if (!globalThis.sqlitePragmasApplied) {
  globalThis.sqlitePragmasApplied = true;
  (async () => {
    try {
      await sqliteDb.$queryRawUnsafe('PRAGMA journal_mode = WAL;');
      await sqliteDb.$queryRawUnsafe('PRAGMA busy_timeout = 5000;');
      await sqliteDb.$queryRawUnsafe('PRAGMA synchronous = NORMAL;');
    } catch {
      // Non-fatal: e.g. during build-time imports without an active SQLite file.
    }
  })();
}

// --- Cliente de Supabase ---
// Usado por el worker para escribir datos agregados (OHLC) y por la API para leerlos.
declare global {
  var supabase: PrismaClientSupabase | undefined;
}

const supabaseDb = globalThis.supabase || new PrismaClientSupabase();
if (process.env.NODE_ENV !== 'production') {
  globalThis.supabase = supabaseDb;
}

// Exportamos ambas instancias para que puedan ser usadas en la aplicación.
export { sqliteDb, supabaseDb };
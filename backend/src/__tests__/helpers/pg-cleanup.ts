/**
 * @file pg-cleanup.ts
 * @description Helpers explícitos de limpieza en pruebas de integración contra PostgreSQL.
 * Filtra exclusivamente SQLSTATEs esperados de integridad referencial / inmutabilidad (0021)
 * y re-lanza cualquier otro error inesperado.
 */

export const PG_FK_RESTRICT_CODES = ['23001', '23503'] as const;

/**
 * SQLSTATEs esperados al limpiar usuarios de prueba bajo Migration 0021:
 * - 23001 / 23503: ON DELETE RESTRICT desde audit_logs / omr_audit_history
 * - 55000: ON DELETE SET NULL en song_versions.created_by_user_id bloqueado por inmutabilidad de procedencia
 */
export const PG_USER_TEARDOWN_CODES = ['23001', '23503', '55000'] as const;

/**
 * Extrae el SQLSTATE de un error directo de pg o envuelto por Drizzle ORM (`err.cause.code`).
 */
export function extractPgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') {
    return undefined;
  }
  const candidate = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof candidate.code === 'string') {
    return candidate.code;
  }
  if (candidate.cause && typeof candidate.cause.code === 'string') {
    return candidate.cause.code;
  }
  return undefined;
}

/**
 * Ejecuta una operación de limpieza y únicamente tolera los SQLSTATEs esperados declarados
 * en `allowedSqlStates`; cualquier otro fallo de conexión, sintaxis o permiso se re-lanza.
 */
export async function ignoreExpectedPgError<T>(
  operation: Promise<T>,
  allowedSqlStates: readonly string[]
): Promise<T | undefined> {
  try {
    return await operation;
  } catch (err: unknown) {
    const code = extractPgErrorCode(err);
    if (code && allowedSqlStates.includes(code)) {
      return undefined;
    }
    throw err;
  }
}

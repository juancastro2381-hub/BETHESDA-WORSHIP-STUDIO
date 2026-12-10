/**
 * @file env.ts
 * @description Validación estricta con Zod de las variables de entorno para Bethesda Worship Studio (Fase 2A & 2B).
 */

import * as dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Busca el archivo `.env` subiendo desde el directorio actual (funciona en `src/config` y `dist/config`).
 */
export function findDotenvPath(startDir: string = __dirname): string | null {
  let currentDir = path.resolve(startDir);
  for (let i = 0; i < 6; i++) {
    const envCandidate = path.join(currentDir, '.env');
    if (fs.existsSync(envCandidate)) {
      return envCandidate;
    }
    const backendEnvCandidate = path.join(currentDir, 'backend', '.env');
    if (fs.existsSync(backendEnvCandidate)) {
      return backendEnvCandidate;
    }
    // Detener la búsqueda ascendente al alcanzar un marcador de raíz de workspace/paquete
    if (
      fs.existsSync(path.join(currentDir, 'package.json')) ||
      fs.existsSync(path.join(currentDir, '.git'))
    ) {
      break;
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) break;
    currentDir = parentDir;
  }
  return null;
}

dotenv.config();
const resolvedDotenvPath = findDotenvPath(__dirname);
if (resolvedDotenvPath) {
  dotenv.config({ path: resolvedDotenvPath });
}

/**
 * Detecta ejecución real del corredor de pruebas evitando falsos positivos por rutas que contengan "test".
 */
export function detectTestExecution(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  execArgv: readonly string[] = process.execArgv
): boolean {
  if (env.NODE_ENV === 'test' || Boolean(env.NODE_TEST_CONTEXT)) {
    return true;
  }
  if (execArgv.includes('--test') || argv.includes('--test')) {
    return true;
  }
  return argv.slice(1).some((arg) => /\.test\.(?:[cm]?[tj]s)$/i.test(arg));
}

if (detectTestExecution() && process.env.NODE_ENV !== 'test') {
  process.env.NODE_ENV = 'test';
}

const parseEnvBoolean = (defaultValue: boolean) =>
  z.preprocess((val) => {
    if (val === undefined || val === '') return defaultValue;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
      const normalized = val.trim().toLowerCase();
      if (normalized === 'true' || normalized === '1') return true;
      if (normalized === 'false' || normalized === '0') return false;
    }
    return val;
  }, z.boolean());

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().default(3001),
    HOST: z.string().default('0.0.0.0'),
    DATABASE_URL: z.string().url('DATABASE_URL debe ser una URL de conexión PostgreSQL válida'),
    TEST_DATABASE_URL: z.string().url('TEST_DATABASE_URL debe ser una URL de conexión PostgreSQL válida').optional(),
    MIGRATION_DATABASE_URL: z.string().url('MIGRATION_DATABASE_URL debe ser una URL de conexión PostgreSQL válida').optional(),
    CORS_ORIGIN: z.string().default('http://localhost:5173'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    // Fase 2B: Seguridad & Autenticación
    JWT_SECRET: z.string().min(32, 'El secreto JWT debe tener al menos 32 caracteres (256 bits)'),
    COOKIE_SECRET: z.string().min(32, 'El secreto de cookies debe tener al menos 32 caracteres (256 bits)'),
    JWT_ACCESS_EXPIRES_IN: z.string().default('15m'),
    REFRESH_TOKEN_EXPIRES_IN_DAYS: z.coerce.number().default(7),

    // Parámetros de Argon2id
    ARGON2_MEMORY_COST: z.coerce.number().default(65536),
    ARGON2_TIME_COST: z.coerce.number().default(3),
    ARGON2_PARALLELISM: z.coerce.number().default(4),

    // Rate Limiting distribuido (Opcional en desarrollo, requerido en producción multi-instancia)
    REDIS_URL: z.string().url().optional(),

    // Bootstrap Super Admin (Opcional para inicialización)
    INITIAL_SUPERADMIN_EMAIL: z.string().email().optional(),
    INITIAL_SUPERADMIN_PASSWORD: z.string().min(10).optional(),

    // Workstream A: Almacenamiento seguro de audio
    AUDIO_STORAGE_PATH: z.string().default('storage/audio'),
    MAX_AUDIO_FILE_SIZE_BYTES: z.coerce.number().default(50 * 1024 * 1024), // 50MB (Decisión U-03)
    AUDIO_STARTUP_RECOVERY_ENABLED: parseEnvBoolean(true),
    AUDIO_STARTUP_PURGE_CONFIRMED_ORPHANS: parseEnvBoolean(false),

    // Phase 2B.1: Almacenamiento seguro y firma de URLs HMAC (CR-01 Remediation)
    STORAGE_SIGNING_SECRET: z
      .string()
      .min(32, 'STORAGE_SIGNING_SECRET debe tener al menos 32 caracteres (256 bits) para HMAC-SHA256'),

    // GATE 5 Track A (A6 & A8): Control explícito de Swagger y migraciones en producción
    SWAGGER_ENABLED: parseEnvBoolean(false),
    AUTO_RUN_MIGRATIONS: parseEnvBoolean(false),

    // GATE 8: Lista blanca opcional de dominios HTTPS autorizados para ingesta directa de audio
    AUTHORIZED_AUDIO_URL_ALLOWLIST: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === 'test' && !data.TEST_DATABASE_URL) {
      ctx.addIssue({
        code: 'custom',
        message: 'TEST_DATABASE_URL es obligatoria cuando NODE_ENV es "test".',
        path: ['TEST_DATABASE_URL'],
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

function parseEnv(): Env {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    console.error('❌ Error fatal de configuración de variables de entorno:', z.treeifyError(result.error));
    throw new Error('Configuración de entorno inválida.');
  }
  return result.data;
}

export const env = parseEnv();

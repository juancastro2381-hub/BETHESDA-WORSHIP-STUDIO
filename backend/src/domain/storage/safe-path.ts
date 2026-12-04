/**
 * @file safe-path.ts
 * @description Helper compartido para contención estricta de rutas de almacenamiento local,
 * prevención de Path Traversal, bytes nulos, separadores y escapes por enlaces simbólicos.
 */

import fs from 'node:fs';
import path from 'node:path';
import { ValidationError } from '../errors.ts';

/**
 * Crea el directorio base si no existe y retorna su ruta física canonicalizada con `realpathSync`.
 */
export function canonicalizeStorageBaseDir(baseDir: string): string {
  const resolvedBase = path.resolve(process.cwd(), baseDir);
  if (!fs.existsSync(resolvedBase)) {
    fs.mkdirSync(resolvedBase, { recursive: true });
  }
  return fs.realpathSync(resolvedBase);
}

/**
 * Resuelve y valida una clave de almacenamiento plana contra `canonicalBaseDir`,
 * bloqueando valores vacíos, `\0`, `..`, separadores (`/` o `\`), rutas absolutas y symlink escapes.
 */
export function resolveContainedStorageKeyPath(canonicalBaseDir: string, storageKey: string): string {
  if (
    !storageKey ||
    typeof storageKey !== 'string' ||
    storageKey.trim().length === 0 ||
    storageKey.includes('\0')
  ) {
    throw new ValidationError(
      `Violación de seguridad: Intento de Path Traversal o clave inválida detectado en: ${String(storageKey)}`
    );
  }

  if (
    storageKey === '.' ||
    storageKey === '..' ||
    storageKey.includes('..') ||
    storageKey.includes('/') ||
    storageKey.includes('\\') ||
    path.isAbsolute(storageKey) ||
    /^[a-zA-Z]:/.test(storageKey)
  ) {
    throw new ValidationError(
      `Violación de seguridad: Intento de Path Traversal detectado en: ${storageKey}`
    );
  }

  const baseDirWithSep = canonicalBaseDir.endsWith(path.sep)
    ? canonicalBaseDir
    : `${canonicalBaseDir}${path.sep}`;
  const resolvedPath = path.resolve(canonicalBaseDir, storageKey);

  if (!resolvedPath.startsWith(baseDirWithSep)) {
    throw new ValidationError(
      `Violación de seguridad: Intento de Path Traversal detectado en: ${storageKey}`
    );
  }

  const realBase = fs.realpathSync(canonicalBaseDir);
  const realBaseWithSep = realBase.endsWith(path.sep) ? realBase : `${realBase}${path.sep}`;
  const parentDir = path.dirname(resolvedPath);
  if (fs.existsSync(parentDir)) {
    const realParent = fs.realpathSync(parentDir);
    if (realParent !== realBase && !realParent.startsWith(realBaseWithSep)) {
      throw new ValidationError(
        `Violación de seguridad: Intento de Path Traversal en directorio padre para: ${storageKey}`
      );
    }
  }

  const lstat = fs.lstatSync(resolvedPath, { throwIfNoEntry: false });
  if (lstat) {
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(resolvedPath);
    } catch {
      throw new ValidationError(
        `Violación de seguridad: Intento de Path Traversal mediante enlace simbólico inválido en: ${storageKey}`
      );
    }
    if (!realTarget.startsWith(realBaseWithSep)) {
      throw new ValidationError(
        `Violación de seguridad: Intento de Path Traversal mediante enlace simbólico detectado en: ${storageKey}`
      );
    }
  }

  return resolvedPath;
}

/**
 * @file canonical-serializer.ts
 * @description Frontera de serialización y deserialización determinista del modelo canónico (Fase 2A).
 * Delega la validación y serialización pura a `@bethesda/music-core/serialization` y traduce errores
 * al contrato HTTP `InvalidMusicPayloadError`.
 */

import {
  CanonicalMusicPayload,
  type CanonicalMusicPayloadJSON,
  CanonicalSerializationError,
  type CanonicalStatistics,
  deserializeCanonicalPayload,
  extractCanonicalStatistics,
  serializeCanonicalPayload,
} from '@bethesda/music-core/serialization';
import { InvalidMusicPayloadError } from './errors.ts';

export type { CanonicalStatistics };

export class CanonicalSerializer {
  /**
   * Serializa un objeto de dominio `CanonicalMusicPayload` a una estructura JSONB persistible.
   */
  public static serialize(payload: CanonicalMusicPayload): CanonicalMusicPayloadJSON {
    try {
      return serializeCanonicalPayload(payload);
    } catch (error) {
      if (error instanceof CanonicalSerializationError) {
        throw new InvalidMusicPayloadError(error.message, error.details);
      }
      throw new InvalidMusicPayloadError(
        `Fallo durante la serialización del modelo canónico: ${error instanceof Error ? error.message : 'Error desconocido'}`,
        error
      );
    }
  }

  /**
   * Extrae estadísticas cuantitativas del payload canónico para indexación relacional.
   */
  public static extractStatistics(payload: CanonicalMusicPayload): CanonicalStatistics {
    return extractCanonicalStatistics(payload);
  }
}

export class CanonicalDeserializer {
  /**
   * Deserializa una estructura JSONB almacenada en la base de datos a un objeto de dominio
   * `CanonicalMusicPayload` inmutable y validado.
   */
  public static deserialize(input: unknown): CanonicalMusicPayload {
    try {
      return deserializeCanonicalPayload(input);
    } catch (error) {
      if (error instanceof CanonicalSerializationError) {
        throw new InvalidMusicPayloadError(error.message, error.details);
      }
      throw new InvalidMusicPayloadError(
        `Fallo durante la reconstrucción del modelo canónico: ${error instanceof Error ? error.message : 'Error desconocido'}`,
        error
      );
    }
  }
}

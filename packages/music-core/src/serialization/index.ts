/**
 * @file index.ts
 * @description Serialización, deserialización y extracción de estadísticas deterministas
 * del modelo canónico musical.
 */

import {
  CanonicalMusicPayload,
  type CanonicalMusicPayloadJSON,
} from '../canonical-model/canonical-music-payload.ts';
import {
  CanonicalModelValidator,
  type ValidationError,
} from '../canonical-model/validator.ts';
import { MusicCoreError } from '../errors/index.ts';

export {
  CanonicalMusicPayload,
  type CanonicalMusicPayloadJSON,
  CanonicalModelValidator,
};

export interface CanonicalStatistics {
  readonly totalMeasures: number;
  readonly totalNotes: number;
  readonly totalChords: number;
}

export class CanonicalSerializationError extends MusicCoreError {
  public constructor(message: string, details?: ValidationError[] | unknown) {
    super('INVALID_MUSIC_PAYLOAD', message, details);
    this.name = 'CanonicalSerializationError';
  }
}

export function extractCanonicalStatistics(
  payload: CanonicalMusicPayload
): CanonicalStatistics {
  const totalMeasures = payload.measures.length;
  let totalNotes = 0;
  let totalChords = 0;

  for (const measure of payload.measures) {
    totalNotes += measure.getAllNotes().length;
    totalChords += measure.chords.length;
  }

  return {
    totalMeasures,
    totalNotes,
    totalChords,
  };
}

export function serializeCanonicalPayload(
  payload: CanonicalMusicPayload
): CanonicalMusicPayloadJSON {
  if (!payload || !(payload instanceof CanonicalMusicPayload)) {
    throw new CanonicalSerializationError(
      'No se puede serializar un payload canónico nulo o inválido.'
    );
  }

  const validation = CanonicalModelValidator.validate(payload);
  if (!validation.isValid) {
    throw new CanonicalSerializationError(
      'El payload canónico no cumple las reglas de integridad del modelo.',
      validation.errors
    );
  }

  return payload.toJSON();
}

export function deserializeCanonicalPayload(input: unknown): CanonicalMusicPayload {
  if (!input || typeof input !== 'object') {
    throw new CanonicalSerializationError(
      'El JSON recibido para el payload canónico no es un objeto válido.'
    );
  }

  const json = input as CanonicalMusicPayloadJSON;

  if (!json.title || typeof json.title !== 'string') {
    throw new CanonicalSerializationError(
      "El payload canónico carece del atributo obligatorio 'title'."
    );
  }

  if (!json.timeline || typeof json.timeline !== 'object') {
    throw new CanonicalSerializationError(
      "El payload canónico carece de una 'timeline' válida."
    );
  }

  if (!Array.isArray(json.measures)) {
    throw new CanonicalSerializationError(
      "El payload canónico carece de un arreglo de 'measures'."
    );
  }

  try {
    const payload = CanonicalMusicPayload.fromJSON(json);
    const validation = CanonicalModelValidator.validate(payload);
    if (!validation.isValid) {
      throw new CanonicalSerializationError(
        'El payload canónico deserializado falló la validación del modelo:',
        validation.errors
      );
    }
    return payload;
  } catch (error) {
    if (error instanceof CanonicalSerializationError) {
      throw error;
    }
    throw new CanonicalSerializationError(
      `Fallo durante la reconstrucción del modelo canónico: ${error instanceof Error ? error.message : 'Error desconocido'}`,
      error
    );
  }
}

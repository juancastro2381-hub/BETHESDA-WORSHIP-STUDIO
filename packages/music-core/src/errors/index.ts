/**
 * @file index.ts
 * @description Tipos de error y diagnóstico del núcleo de dominio musical puro.
 */

export {
  type ValidationError,
  type ValidationResult,
} from '../canonical-model/validator.ts';
export {
  type Diagnostic,
  type DiagnosticSeverity,
  type DiagnosticSourceLocation,
} from '../ingestion/types.ts';
export { type ConversionDiagnostic } from '../conversion/types.ts';
export { type ProjectionDiagnostic } from '../projection/types.ts';
export { type TabParserDiagnostic } from '../tablature/ascii-tab-parser.ts';

export class MusicCoreError extends Error {
  public readonly code: string;
  public readonly details?: unknown;

  public constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'MusicCoreError';
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

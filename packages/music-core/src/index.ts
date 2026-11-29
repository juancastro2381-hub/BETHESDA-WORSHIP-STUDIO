/**
 * @file index.ts
 * @description Punto de entrada unificado de @bethesda/music-core.
 * Reúne teoría musical pura, modelo canónico, tablatura, proyección,
 * capacidades de formato, ingesta, conversión, serialización y errores de dominio.
 */

export * from './music-theory/index.ts';
export * from './canonical-model/index.ts';
export * from './tablature/index.ts';
export * from './projection/index.ts';
export * from './capabilities/index.ts';
export * from './ingestion/index.ts';
export * from './conversion/index.ts';
export { type DiagnosticSeverity } from './ingestion/types.ts';
export * from './errors/index.ts';
export * from './serialization/index.ts';
export * from './fixtures/index.ts';

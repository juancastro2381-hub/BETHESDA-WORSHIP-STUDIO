/**
 * @file schema.ts
 * @description Definición del esquema relacional y JSONB de PostgreSQL con Drizzle ORM
 * para Bethesda Worship Studio (Fases 2A, 2B & 2C).
 *
 * Mantiene la Estrategia Híbrida (Opción C) de la Fase 2A:
 * - Entidades relacionales para canciones, versiones y fuentes.
 * - JSONB validado para el grafo canónico completo (CanonicalMusicPayload).
 *
 * Incorpora la Arquitectura de Seguridad y RBAC de la Fase 2B:
 * - Tablas: users, refresh_tokens, password_reset_tokens, user_invitations, audit_logs.
 *
 * Incorpora la Gestión Litúrgica y Flujo de Alabanza de la Fase 2C:
 * - Tablas: setlists, setlist_items.
 * - Cero alteración destructiva de tablas existentes.
 */

import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';

// ============================================================================
// ENUMS DE SEGURIDAD (FASE 2B)
// ============================================================================

export const userRoleEnum = pgEnum('user_role', [
  'SUPER_ADMIN',
  'ADMIN',
  'WORSHIP_LEADER',
  'MUSICIAN',
  'VIEWER',
]);

export const accountStatusEnum = pgEnum('account_status', [
  'PENDING_INVITATION',
  'MUST_CHANGE_PASSWORD',
  'ACTIVE',
  'LOCKED',
  'SUSPENDED',
]);

// ============================================================================
// ENUMS DE SETLISTS Y LITURGIA (FASE 2C)
// ============================================================================

export const worshipServiceStatusEnum = pgEnum('worship_service_status', [
  'DRAFT',
  'UPCOMING',
  'ACTIVE',
  'COMPLETED',
  'ARCHIVED',
]);

export const setlistStatusEnum = pgEnum('setlist_status', [
  'PLANNING',
  'ACTIVE',
  'COMPLETED',
  'ARCHIVED',
]);

export const setlistItemTypeEnum = pgEnum('setlist_item_type', [
  'SONG',
  'SERVICE_MOMENT',
]);

export const transitionTypeEnum = pgEnum('transition_type', [
  'SEGUE',
  'CROSSFADE',
  'STOP',
  'MEDLEY',
]);

// ============================================================================
// ENUMS DE PROCESAMIENTO Y OMR (FASE 1A)
// ============================================================================

export const jobTypeEnum = pgEnum('job_type', [
  'OMR_PROCESSING',
  'IMPORT_COMMIT',
  'AUDIO_TRANSCRIPTION',
  'STEM_SEPARATION',
  'CONVERSION',
]);

export const jobStatusEnum = pgEnum('job_status', [
  'PENDING',
  'PROCESSING',
  'REVIEW_REQUIRED',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
]);

export const omrProposalStatusEnum = pgEnum('omr_proposal_status', [
  'DRAFT',
  'PENDING_REVIEW',
  'APPROVED_FOR_IMPORT',
  'REJECTED',
  'COMMITTED',
]);

export const omrActionTypeEnum = pgEnum('omr_action_type', [
  'CREATE_PROPOSAL',
  'UPDATE_MEASURE',
  'APPROVE_MEASURE',
  'FLAG_MEASURE',
  'APPROVE_PROPOSAL',
  'REJECT_PROPOSAL',
  'COMMIT_TO_SONG',
]);

// ============================================================================
// ENTIDADES DE SEGURIDAD Y USUARIOS (FASE 2B)
// ============================================================================

/**
 * Tabla: users
 * Credenciales, perfil y estado de acceso de cada integrante del ministerio.
 */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: varchar('email', { length: 255 }).notNull(),
    passwordHash: varchar('password_hash', { length: 255 }).notNull(),
    firstName: varchar('first_name', { length: 128 }).notNull(),
    lastName: varchar('last_name', { length: 128 }).notNull(),
    role: userRoleEnum('role').notNull().default('MUSICIAN'),
    accountStatus: accountStatusEnum('account_status').notNull().default('ACTIVE'),
    emailVerified: boolean('email_verified').notNull().default(false),
    mfaEnabled: boolean('mfa_enabled').notNull().default(false),
    failedLoginAttempts: integer('failed_login_attempts').notNull().default(0),
    lockoutUntil: timestamp('lockout_until', { withTimezone: true }),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    tokenVersion: integer('token_version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_users_email_unique').on(table.email),
    uniqueIndex('idx_users_email_lower_unique').on(sql`LOWER(${table.email})`),
    index('idx_users_role').on(table.role),
    index('idx_users_status').on(table.accountStatus),
  ]
);

/**
 * Tabla: refresh_tokens
 * Almacenamiento seguro de sesiones persistentes con control de rotación y familias de tokens.
 */
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: varchar('token_hash', { length: 64 }).notNull(), // SHA-256 hex
    familyId: uuid('family_id').notNull(),
    isRevoked: boolean('is_revoked').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    userAgent: varchar('user_agent', { length: 512 }),
    ipAddress: varchar('ip_address', { length: 45 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_refresh_tokens_user_id').on(table.userId),
    index('idx_refresh_tokens_family_id').on(table.familyId),
    uniqueIndex('idx_refresh_tokens_token_hash').on(table.tokenHash),
  ]
);

/**
 * Tabla: password_reset_tokens
 * Tokens criptográficos de un solo uso para restablecimiento seguro de clave.
 */
export const passwordResetTokens = pgTable(
  'password_reset_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: varchar('token_hash', { length: 64 }).notNull(), // SHA-256 hex
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    isUsed: boolean('is_used').notNull().default(false),
    ipAddress: varchar('ip_address', { length: 45 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_password_reset_user_id').on(table.userId),
    uniqueIndex('idx_password_reset_token_hash').on(table.tokenHash),
  ]
);

/**
 * Tabla: user_invitations
 * Invitaciones emitidas por administradores para registro autónomo de contraseñas.
 */
export const userInvitations = pgTable(
  'user_invitations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: varchar('email', { length: 255 }).notNull(),
    tokenHash: varchar('token_hash', { length: 64 }).notNull(), // SHA-256 hex
    role: userRoleEnum('role').notNull().default('MUSICIAN'),
    invitedByUserId: uuid('invited_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    isAccepted: boolean('is_accepted').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_user_invitations_email').on(table.email),
    uniqueIndex('idx_user_invitations_token_hash').on(table.tokenHash),
  ]
);

/**
 * Tabla: audit_logs
 * Registro inmutable de eventos de seguridad y gobernanza ("application-level append-only").
 */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventType: varchar('event_type', { length: 64 }).notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'restrict' }),
    resource: varchar('resource', { length: 128 }),
    ipAddress: varchar('ip_address', { length: 45 }),
    userAgent: text('user_agent'),
    metadata: jsonb('metadata').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_audit_logs_event_type').on(table.eventType),
    index('idx_audit_logs_user_id').on(table.userId),
    index('idx_audit_logs_created_at').on(table.createdAt),
  ]
);

// ============================================================================
// ENTIDADES MUSICALES (FASE 2A CON ATRIBUCIÓN FASE 2B & HARDENING 0021)
// ============================================================================

/**
 * Tabla: songs
 * Identidad estable de la canción y metadatos maestros.
 */
export const songs = pgTable(
  'songs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    title: varchar('title', { length: 255 }).notNull(),
    artist: varchar('artist', { length: 255 }),
    ccliNumber: varchar('ccli_number', { length: 64 }),
    defaultKey: varchar('default_key', { length: 16 }),
    defaultBpm: integer('default_bpm'),
    timeSignature: varchar('time_signature', { length: 16 }),
    status: varchar('status', { length: 32 }).notNull().default('DRAFT'), // 'DRAFT' | 'APPROVED' | 'ARCHIVED'
    currentVersionId: uuid('current_version_id').references((): AnyPgColumn => songVersions.id, {
      onDelete: 'set null',
    }),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    updatedByUserId: uuid('updated_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_songs_title').on(table.title),
    index('idx_songs_artist').on(table.artist),
    index('idx_songs_status').on(table.status),
    index('idx_songs_default_key').on(table.defaultKey),
    index('idx_songs_created_by').on(table.createdByUserId),
    check('songs_status_check', sql`${table.status} IN ('DRAFT', 'APPROVED', 'ARCHIVED')`),
  ]
);

/**
 * Tabla: song_versions
 * Versiones inmutables de contenido musical.
 * Almacena el grafo canónico en JSONB preservando el modelo sin mutaciones.
 */
export const songVersions = pgTable(
  'song_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    songId: uuid('song_id')
      .notNull()
      .references(() => songs.id, { onDelete: 'restrict' }),
    versionNumber: integer('version_number').notNull(),
    name: varchar('name', { length: 255 }).notNull().default('Principal'),
    description: text('description'),
    sourceFormat: varchar('source_format', { length: 32 }).notNull(), // 'MUSIC_XML' | 'CHORD_PRO' | 'INTERNAL'
    canonicalPayload: jsonb('canonical_payload').notNull(), // CanonicalMusicPayloadJSON
    totalMeasures: integer('total_measures').notNull().default(0),
    totalNotes: integer('total_notes').notNull().default(0),
    totalChords: integer('total_chords').notNull().default(0),
    isCurrent: boolean('is_current').notNull().default(false),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_song_versions_song_id').on(table.songId),
    uniqueIndex('idx_song_versions_song_version').on(table.songId, table.versionNumber),
    uniqueIndex('idx_song_versions_single_current')
      .on(table.songId)
      .where(sql`${table.isCurrent} = true`),
    index('idx_song_versions_created_by').on(table.createdByUserId),
  ]
);

/**
 * Tabla: song_sources
 * Procedencia del contenido importado (MusicXML, ChordPro, etc.).
 */
export const songSources = pgTable(
  'song_sources',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    songId: uuid('song_id').references(() => songs.id, { onDelete: 'set null' }),
    versionId: uuid('version_id').references(() => songVersions.id, { onDelete: 'set null' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    sourceType: varchar('source_type', { length: 32 }).notNull(), // 'MUSIC_XML' | 'CHORD_PRO' | 'MIDI' | 'WRITTEN_NOTES' | 'VISUAL_SCORE' | 'AUDIO' | 'VIDEO_URL'
    filename: varchar('filename', { length: 255 }),
    storagePath: text('storage_path'),
    mimeType: varchar('mime_type', { length: 100 }),
    fileSizeBytes: integer('file_size_bytes'),
    checksumSha256: varchar('checksum_sha256', { length: 64 }),
    jobId: uuid('job_id').references(() => backgroundJobs.id, { onDelete: 'set null' }),
    rawContent: text('raw_content'),
    importerName: varchar('importer_name', { length: 64 }).notNull(),
    importerVersion: varchar('importer_version', { length: 32 }).notNull(),
    importedAt: timestamp('imported_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_song_sources_song_id').on(table.songId),
    index('idx_song_sources_version_id').on(table.versionId),
    index('idx_song_sources_user_id').on(table.userId),
    index('idx_song_sources_checksum').on(table.checksumSha256),
    uniqueIndex('idx_song_sources_job_id_unique')
      .on(table.jobId)
      .where(sql`${table.jobId} IS NOT NULL`),
  ]
);

/**
 * Tabla: song_metadata
 * Metadatos complementarios (etiquetas temáticas, notas pastorales/litúrgicas).
 */
export const songMetadata = pgTable(
  'song_metadata',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    songId: uuid('song_id')
      .notNull()
      .references(() => songs.id, { onDelete: 'cascade' }),
    tags: jsonb('tags').notNull().default([]),
    themes: jsonb('themes').notNull().default([]),
    copyright: text('copyright'),
    notes: text('notes'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_song_metadata_song_id').on(table.songId),
    uniqueIndex('idx_song_metadata_song_id_unique').on(table.songId),
  ]
);

/**
 * Tabla: visual_documents
 * Registro persistente en PostgreSQL de documentos visuales subidos (PDF, PNG, JPEG, TIFF, WEBP)
 * para propiedad, prevención IDOR y trazabilidad (Migration 0021 - POD-02 A).
 */
export const visualDocuments = pgTable(
  'visual_documents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    storageKey: varchar('storage_key', { length: 512 }).notNull().unique(),
    filename: varchar('filename', { length: 255 }).notNull(),
    mimeType: varchar('mime_type', { length: 100 }).notNull(),
    fileSizeBytes: integer('file_size_bytes').notNull(),
    checksumSha256: varchar('checksum_sha256', { length: 64 }).notNull(),
    detectedFormat: varchar('detected_format', { length: 32 }).notNull(),
    pageCount: integer('page_count'),
    uploadedByUserId: uuid('uploaded_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    songId: uuid('song_id').references(() => songs.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_visual_documents_uploaded_by').on(table.uploadedByUserId),
    index('idx_visual_documents_song_id').on(table.songId),
    index('idx_visual_documents_checksum').on(table.checksumSha256),
  ]
);

// ============================================================================
// ENTIDADES DE SERVICIOS LITÚRGICOS Y CULTOS (FASE 2C)
// ============================================================================

/**
 * Tabla: worship_services
 * Cultos, reuniones, eventos y celebraciones litúrgicas de la congregación.
 */
export const worshipServices = pgTable(
  'worship_services',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: varchar('name', { length: 255 }).notNull(),
    description: text('description'),
    serviceType: varchar('service_type', { length: 64 }).notNull().default('Culto General'),
    scheduledAt: timestamp('scheduled_at', { withTimezone: true }).notNull(),
    worshipLeaderId: uuid('worship_leader_id').references(() => users.id, { onDelete: 'set null' }),
    notes: text('notes'),
    status: worshipServiceStatusEnum('status').notNull().default('DRAFT'),
    setlistId: uuid('setlist_id').references(() => setlists.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_worship_services_status').on(table.status),
    index('idx_worship_services_scheduled').on(table.scheduledAt),
    index('idx_worship_services_leader').on(table.worshipLeaderId),
    index('idx_worship_services_setlist').on(table.setlistId),
    index('idx_worship_services_type').on(table.serviceType),
  ]
);

// ============================================================================
// ENTIDADES DE SETLISTS Y LITURGIA (FASE 2C)
// ============================================================================

/**
 * Tabla: setlists
 * Estructura de servicios, cultos y listas de alabanza de la congregación.
 */
export const setlists = pgTable(
  'setlists',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    title: varchar('title', { length: 255 }).notNull(),
    scheduledDateTime: timestamp('scheduled_date_time', { withTimezone: true }),
    status: setlistStatusEnum('status').notNull().default('PLANNING'),
    directorUserId: uuid('director_user_id').references(() => users.id, { onDelete: 'set null' }),
    notes: text('notes'),
    isTemplate: boolean('is_template').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_setlists_status').on(table.status),
    index('idx_setlists_scheduled').on(table.scheduledDateTime),
    index('idx_setlists_director').on(table.directorUserId),
    index('idx_setlists_is_template').on(table.isTemplate),
    uniqueIndex('idx_setlists_single_active')
      .on(table.status)
      .where(sql`${table.status} = 'ACTIVE'`),
  ]
);

/**
 * Tabla: setlist_items
 * Elementos ordenados del servicio: Canciones canónicas con sobrescritura litúrgica
 * o momentos litúrgicos de adoración (oración, palabra, ofrendas, ministración).
 */
export const setlistItems = pgTable(
  'setlist_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    setlistId: uuid('setlist_id')
      .notNull()
      .references(() => setlists.id, { onDelete: 'cascade' }),
    sequenceOrder: integer('sequence_order').notNull(),
    itemType: setlistItemTypeEnum('item_type').notNull(),
    // Campos exclusivos para SONG
    songId: uuid('song_id').references(() => songs.id, { onDelete: 'restrict' }),
    targetKey: varchar('target_key', { length: 16 }),
    targetBpm: integer('target_bpm'),
    transitionType: transitionTypeEnum('transition_type').default('STOP'),
    // Campos exclusivos para SERVICE_MOMENT
    momentTitle: varchar('moment_title', { length: 255 }),
    durationMinutes: integer('duration_minutes'),
    musicalKey: varchar('musical_key', { length: 16 }),
    // Notas compartidas de dirección y dinámica
    notesForTeam: text('notes_for_team'),
    // Configuración musical extendida por entrada (Fase 2C)
    preferredInstrument: varchar('preferred_instrument', { length: 64 }),
    preferredTuning: varchar('preferred_tuning', { length: 64 }),
    preferredFormat: varchar('preferred_format', { length: 32 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_setlist_items_setlist_id').on(table.setlistId),
    index('idx_setlist_items_sequence').on(table.setlistId, table.sequenceOrder),
    index('idx_setlist_items_song_id').on(table.songId),
    unique('uq_setlist_items_setlist_sequence').on(table.setlistId, table.sequenceOrder),
    check(
      'setlist_items_type_song_check',
      sql`(${table.itemType} = 'SONG' AND ${table.songId} IS NOT NULL) OR (${table.itemType} = 'SERVICE_MOMENT' AND ${table.songId} IS NULL)`
    ),
  ]
);

// ============================================================================
// ENTIDADES DE PREFERENCIAS DE VISTA (FASE 3A — DEC-02)
// ============================================================================

/**
 * Tabla: user_view_preferences
 * Configuración persistente del atril y formato de lectura por usuario.
 */
export const userViewPreferences = pgTable(
  'user_view_preferences',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    instrumentId: varchar('instrument_id', { length: 64 }).notNull(),
    primaryRepresentation: varchar('primary_representation', { length: 64 }).notNull(),
    secondaryRepresentations: jsonb('secondary_representations')
      .$type<string[]>()
      .notNull()
      .default([]),
    chordNotationSystem: varchar('chord_notation_system', { length: 32 })
      .notNull()
      .default('STANDARD'),
    transpositionSemitones: integer('transposition_semitones').notNull().default(0),
    capoFret: integer('capo_fret').notNull().default(0),
    clefOverride: varchar('clef_override', { length: 32 }),
    preferFlats: boolean('prefer_flats').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_user_view_preferences_user_id').on(table.userId),
    index('idx_user_view_preferences_instrument_id').on(table.instrumentId),
  ]
);

// ============================================================================
// ENTIDADES DE AUDIO Y MULTIMEDIA (WORKSTREAM A)
// ============================================================================

/**
 * Tabla: audio_assets
 * Recursos de audio asociados a canciones (pistas de referencia, grabaciones, stems).
 */
export const audioAssets = pgTable(
  'audio_assets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    songId: uuid('song_id')
      .notNull()
      .references(() => songs.id, { onDelete: 'cascade' }),
    title: varchar('title', { length: 255 }).notNull(),
    filename: varchar('filename', { length: 255 }).notNull(),
    storagePath: varchar('storage_path', { length: 512 }).notNull(),
    mimeType: varchar('mime_type', { length: 64 }).notNull(),
    fileSizeBytes: integer('file_size_bytes').notNull(),
    checksumSha256: varchar('checksum_sha256', { length: 64 }).notNull(),
    durationSeconds: integer('duration_seconds'),
    uploadedByUserId: uuid('uploaded_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_audio_assets_song_id').on(table.songId),
    index('idx_audio_assets_uploaded_by').on(table.uploadedByUserId),
    index('idx_audio_assets_created_at').on(table.createdAt),
    index('idx_audio_assets_song_checksum').on(table.songId, table.checksumSha256),
  ]
);

// ============================================================================
// RELACIONES DRIZZLE ORM
// ============================================================================

export const usersRelations = relations(users, ({ many, one }) => ({
  refreshTokens: many(refreshTokens),
  passwordResetTokens: many(passwordResetTokens),
  invitationsSent: many(userInvitations),
  auditLogs: many(auditLogs),
  createdSongs: many(songs, { relationName: 'creator' }),
  updatedSongs: many(songs, { relationName: 'updater' }),
  createdVersions: many(songVersions),
  directedSetlists: many(setlists),
  viewPreferences: one(userViewPreferences),
  uploadedAudios: many(audioAssets),
}));

export const userViewPreferencesRelations = relations(userViewPreferences, ({ one }) => ({
  user: one(users, {
    fields: [userViewPreferences.userId],
    references: [users.id],
  }),
}));

export const refreshTokensRelations = relations(refreshTokens, ({ one }) => ({
  user: one(users, {
    fields: [refreshTokens.userId],
    references: [users.id],
  }),
}));

export const passwordResetTokensRelations = relations(passwordResetTokens, ({ one }) => ({
  user: one(users, {
    fields: [passwordResetTokens.userId],
    references: [users.id],
  }),
}));

export const userInvitationsRelations = relations(userInvitations, ({ one }) => ({
  invitedBy: one(users, {
    fields: [userInvitations.invitedByUserId],
    references: [users.id],
  }),
}));

export const auditLogsRelations = relations(auditLogs, ({ one }) => ({
  user: one(users, {
    fields: [auditLogs.userId],
    references: [users.id],
  }),
}));

export const songsRelations = relations(songs, ({ many, one }) => ({
  versions: many(songVersions),
  sources: many(songSources),
  metadata: one(songMetadata, {
    fields: [songs.id],
    references: [songMetadata.songId],
  }),
  createdByUser: one(users, {
    fields: [songs.createdByUserId],
    references: [users.id],
    relationName: 'creator',
  }),
  updatedByUser: one(users, {
    fields: [songs.updatedByUserId],
    references: [users.id],
    relationName: 'updater',
  }),
  setlistItems: many(setlistItems),
  audioAssets: many(audioAssets),
}));

export const audioAssetsRelations = relations(audioAssets, ({ one }) => ({
  song: one(songs, {
    fields: [audioAssets.songId],
    references: [songs.id],
  }),
  uploadedByUser: one(users, {
    fields: [audioAssets.uploadedByUserId],
    references: [users.id],
  }),
}));

export const songVersionsRelations = relations(songVersions, ({ one, many }) => ({
  song: one(songs, {
    fields: [songVersions.songId],
    references: [songs.id],
  }),
  sources: many(songSources),
  createdByUser: one(users, {
    fields: [songVersions.createdByUserId],
    references: [users.id],
  }),
}));

export const songSourcesRelations = relations(songSources, ({ one }) => ({
  song: one(songs, {
    fields: [songSources.songId],
    references: [songs.id],
  }),
  version: one(songVersions, {
    fields: [songSources.versionId],
    references: [songVersions.id],
  }),
  user: one(users, {
    fields: [songSources.userId],
    references: [users.id],
  }),
  job: one(backgroundJobs, {
    fields: [songSources.jobId],
    references: [backgroundJobs.id],
  }),
}));

export const songMetadataRelations = relations(songMetadata, ({ one }) => ({
  song: one(songs, {
    fields: [songMetadata.songId],
    references: [songs.id],
  }),
}));

export const worshipServicesRelations = relations(worshipServices, ({ one }) => ({
  worshipLeader: one(users, {
    fields: [worshipServices.worshipLeaderId],
    references: [users.id],
  }),
  setlist: one(setlists, {
    fields: [worshipServices.setlistId],
    references: [setlists.id],
  }),
}));

export const setlistsRelations = relations(setlists, ({ one, many }) => ({
  director: one(users, {
    fields: [setlists.directorUserId],
    references: [users.id],
  }),
  items: many(setlistItems),
  worshipServices: many(worshipServices),
}));

export const setlistItemsRelations = relations(setlistItems, ({ one }) => ({
  setlist: one(setlists, {
    fields: [setlistItems.setlistId],
    references: [setlists.id],
  }),
  song: one(songs, {
    fields: [setlistItems.songId],
    references: [songs.id],
  }),
}));

// ============================================================================
// TIPOS INFERIDOS DRIZZLE ORM (FASE 2C)
// ============================================================================

export type WorshipService = typeof worshipServices.$inferSelect;
export type NewWorshipService = typeof worshipServices.$inferInsert;
export type WorshipServiceStatus = (typeof worshipServiceStatusEnum.enumValues)[number];

export type Setlist = typeof setlists.$inferSelect;
export type NewSetlist = typeof setlists.$inferInsert;
export type SetlistItem = typeof setlistItems.$inferSelect;
export type NewSetlistItem = typeof setlistItems.$inferInsert;
export type SetlistStatus = (typeof setlistStatusEnum.enumValues)[number];
export type SetlistItemType = (typeof setlistItemTypeEnum.enumValues)[number];
export type TransitionType = (typeof transitionTypeEnum.enumValues)[number];

// ============================================================================
// TIPOS INFERIDOS DRIZZLE ORM (FASE 3A — DEC-02)
// ============================================================================

export type UserViewPreferenceEntity = typeof userViewPreferences.$inferSelect;
export type NewUserViewPreferenceEntity = typeof userViewPreferences.$inferInsert;

// ============================================================================
// ENTIDADES DE MULTITRACKS Y MEZCLA (FASE 3C — WORKSTREAM R1)
// ============================================================================

/**
 * Tabla: multitrack_sessions
 * Sesiones de multipistas persistentes asociadas a una canción canónica.
 */
export const multitrackSessions = pgTable(
  'multitrack_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    songId: uuid('song_id')
      .notNull()
      .references(() => songs.id, { onDelete: 'cascade' }),
    title: varchar('title', { length: 255 }).notNull(),
    durationSeconds: integer('duration_seconds').notNull().default(0),
    bpm: integer('bpm').notNull().default(120),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_multitrack_sessions_song_id').on(table.songId),
    index('idx_multitrack_sessions_created_by').on(table.createdByUserId),
  ]
);

/**
 * Tabla: multitrack_tracks
 * Pistas o stems individuales pertenecientes a una sesión de multipistas.
 */
export const multitrackTracks = pgTable(
  'multitrack_tracks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => multitrackSessions.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 255 }).notNull(),
    trackType: varchar('track_type', { length: 64 }).notNull(),
    audioAssetId: uuid('audio_asset_id')
      .notNull()
      .references(() => audioAssets.id, { onDelete: 'cascade' }),
    volume: real('volume').notNull().default(0.8),
    pan: real('pan').notNull().default(0),
    isMuted: boolean('is_muted').notNull().default(false),
    isSolo: boolean('is_solo').notNull().default(false),
    offsetMs: integer('offset_ms').notNull().default(0),
    sortOrder: integer('sort_order').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_multitrack_tracks_session_id').on(table.sessionId),
    index('idx_multitrack_tracks_audio_asset_id').on(table.audioAssetId),
  ]
);

export const multitrackSessionsRelations = relations(multitrackSessions, ({ one, many }) => ({
  song: one(songs, {
    fields: [multitrackSessions.songId],
    references: [songs.id],
  }),
  createdByUser: one(users, {
    fields: [multitrackSessions.createdByUserId],
    references: [users.id],
  }),
  tracks: many(multitrackTracks),
}));

export const multitrackTracksRelations = relations(multitrackTracks, ({ one }) => ({
  session: one(multitrackSessions, {
    fields: [multitrackTracks.sessionId],
    references: [multitrackSessions.id],
  }),
  audioAsset: one(audioAssets, {
    fields: [multitrackTracks.audioAssetId],
    references: [audioAssets.id],
  }),
}));

// ============================================================================
// TIPOS INFERIDOS DRIZZLE ORM (WORKSTREAM A — AUDIO)
// ============================================================================

export type AudioAsset = typeof audioAssets.$inferSelect;
export type NewAudioAsset = typeof audioAssets.$inferInsert;

// ============================================================================
// TIPOS INFERIDOS DRIZZLE ORM (FASE 3C — MULTITRACKS)
// ============================================================================

export type MultitrackSessionRow = typeof multitrackSessions.$inferSelect;
export type NewMultitrackSessionRow = typeof multitrackSessions.$inferInsert;
export type MultitrackTrackRow = typeof multitrackTracks.$inferSelect;
export type NewMultitrackTrackRow = typeof multitrackTracks.$inferInsert;

// ============================================================================
// INFRAESTRUCTURA DE PROCESAMIENTO Y OMR PERSISTENTE (FASE 1A)
// ============================================================================

/**
 * Tabla: background_jobs
 * Registro de tareas en segundo plano para ingesta musical y transcripción.
 */
export const backgroundJobs = pgTable(
  'background_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobType: jobTypeEnum('job_type').notNull(),
    status: jobStatusEnum('status').notNull().default('PENDING'),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    tenantId: varchar('tenant_id', { length: 64 }).notNull().default('bethesda-default'),
    inputRef: varchar('input_ref', { length: 512 }).notNull(),
    outputRef: varchar('output_ref', { length: 512 }),
    progress: integer('progress').notNull().default(0),
    errorCode: varchar('error_code', { length: 64 }),
    errorDetails: jsonb('error_details').notNull().default({}),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    correlationId: varchar('correlation_id', { length: 128 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    leaseOwner: varchar('lease_owner', { length: 255 }),
    leaseToken: varchar('lease_token', { length: 255 }),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    committedSongId: uuid('committed_song_id').references(() => songs.id, { onDelete: 'set null' }),
    // Fase 2B.1: Desacoplamiento de TOAST y almacenamiento externo de salidas
    outputStorageKey: varchar('output_storage_key', { length: 512 }),
    outputChecksumSha256: varchar('output_checksum_sha256', { length: 64 }),
    outputByteLength: integer('output_byte_length'),
    prunedAt: timestamp('pruned_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_background_jobs_job_type').on(table.jobType),
    index('idx_background_jobs_status').on(table.status),
    index('idx_background_jobs_user_id').on(table.userId),
    index('idx_background_jobs_correlation_id').on(table.correlationId),
    index('idx_background_jobs_created_at').on(table.createdAt),
    index('idx_background_jobs_lease_expires').on(table.leaseExpiresAt),
    index('idx_background_jobs_lease_token').on(table.leaseToken),
    uniqueIndex('idx_background_jobs_committed_song_id')
      .on(table.committedSongId)
      .where(sql`${table.committedSongId} IS NOT NULL`),
    index('idx_background_jobs_output_storage_key').on(table.outputStorageKey),
    index('idx_background_jobs_output_checksum').on(table.outputChecksumSha256),
    index('idx_background_jobs_pruned_at').on(table.prunedAt),
  ]
);

// ============================================================================
// CAS DELETION STATE MACHINE & INTENT LOG (FASE 2B.1 REMEDIATION)
// ============================================================================

export const casDeletionStateEnum = pgEnum('cas_deletion_state', [
  'DELETE_PENDING',
  'DELETED',
  'DELETE_FAILED',
  'RETRY_PENDING',
  'RETAINED',
  'CANCELLED',
]);

export const casDeletionIntents = pgTable(
  'cas_deletion_intents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    storageKey: varchar('storage_key', { length: 512 }).notNull().unique(),
    canonicalKey: varchar('canonical_key', { length: 512 }),
    checksumSha256: varchar('checksum_sha256', { length: 64 }),
    jobId: uuid('job_id').references(() => backgroundJobs.id, { onDelete: 'set null' }),
    state: casDeletionStateEnum('state').notNull().default('DELETE_PENDING'),
    primaryDeleted: boolean('primary_deleted').notNull().default(false),
    companionDeleted: boolean('companion_deleted').notNull().default(false),
    primaryError: text('primary_error'),
    companionError: text('companion_error'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    audited: boolean('audited').notNull().default(false),
  },
  (table) => [
    index('idx_cas_deletion_intents_state').on(table.state),
    index('idx_cas_deletion_intents_canonical_key').on(table.canonicalKey),
  ]
);

export type CasDeletionIntentRow = typeof casDeletionIntents.$inferSelect;
export type NewCasDeletionIntentRow = typeof casDeletionIntents.$inferInsert;
export type CasDeletionState =
  | 'DELETE_PENDING'
  | 'DELETED'
  | 'DELETE_FAILED'
  | 'RETRY_PENDING'
  | 'RETAINED'
  | 'CANCELLED';

/**
 * Tabla: omr_proposals
 * Propuestas preliminares generadas por OMR con revisión humana obligatoria (is_ai_draft: true).
 */
export const omrProposals = pgTable(
  'omr_proposals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobId: uuid('job_id').references(() => backgroundJobs.id, { onDelete: 'set null' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    sourceFilename: varchar('source_filename', { length: 255 }).notNull(),
    sourceHash: varchar('source_hash', { length: 64 }).notNull(),
    detectedTitle: varchar('detected_title', { length: 255 }),
    detectedArtist: varchar('detected_artist', { length: 255 }),
    detectedKey: varchar('detected_key', { length: 16 }),
    detectedBpm: integer('detected_bpm'),
    detectedTimeSignature: varchar('detected_time_signature', { length: 16 }),
    overallConfidence: real('overall_confidence').notNull().default(0),
    isAiDraft: boolean('is_ai_draft').notNull().default(true),
    reviewStatus: omrProposalStatusEnum('review_status').notNull().default('DRAFT'),
    rawPayload: jsonb('raw_payload').notNull().default({}),
    canonicalSongId: uuid('canonical_song_id').references(() => songs.id, { onDelete: 'restrict' }),
    audioAssetId: uuid('audio_asset_id').references(() => audioAssets.id, { onDelete: 'set null' }),
    songId: uuid('song_id').references(() => songs.id, { onDelete: 'set null' }),
    casAnalysisKey: text('cas_analysis_key'),
    qualityReport: jsonb('quality_report'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    reviewedByUserId: uuid('reviewed_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  },
  (table) => [
    index('idx_omr_proposals_job_id').on(table.jobId),
    index('idx_omr_proposals_user_id').on(table.userId),
    index('idx_omr_proposals_source_hash').on(table.sourceHash),
    index('idx_omr_proposals_review_status').on(table.reviewStatus),
    index('idx_omr_proposals_created_at').on(table.createdAt),
    uniqueIndex('idx_omr_proposals_canonical_song_id').on(table.canonicalSongId),
    index('idx_omr_proposals_audio_asset_id').on(table.audioAssetId),
    index('idx_omr_proposals_song_id').on(table.songId),
  ]
);

/**
 * Tabla: omr_proposal_measures
 * Compases discretos reconocidos en la propuesta OMR.
 */
export const omrProposalMeasures = pgTable(
  'omr_proposal_measures',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    proposalId: uuid('proposal_id')
      .notNull()
      .references(() => omrProposals.id, { onDelete: 'cascade' }),
    measureNumber: integer('measure_number').notNull(),
    timeSignature: varchar('time_signature', { length: 16 }),
    keySignature: varchar('key_signature', { length: 16 }),
    chordsDetected: jsonb('chords_detected').notNull().default([]),
    notesDetected: jsonb('notes_detected').notNull().default([]),
    lyricsDetected: jsonb('lyrics_detected').notNull().default([]),
    measureConfidence: real('measure_confidence').notNull().default(0),
    flags: jsonb('flags').notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_omr_proposal_measures_proposal_id').on(table.proposalId),
    uniqueIndex('idx_omr_proposal_measures_prop_num').on(table.proposalId, table.measureNumber),
  ]
);

/**
 * Tabla: omr_audit_history
 * Registro inmutable de acciones, decisiones y modificaciones humanas sobre propuestas OMR.
 */
export const omrAuditHistory = pgTable(
  'omr_audit_history',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    proposalId: uuid('proposal_id')
      .notNull()
      .references(() => omrProposals.id, { onDelete: 'restrict' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'restrict' }),
    actionType: omrActionTypeEnum('action_type').notNull(),
    targetMeasure: integer('target_measure'),
    targetTick: integer('target_tick'),
    previousValue: jsonb('previous_value'),
    newValue: jsonb('new_value'),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_omr_audit_history_proposal_id').on(table.proposalId),
    index('idx_omr_audit_history_user_id').on(table.userId),
    index('idx_omr_audit_history_created_at').on(table.createdAt),
  ]
);

// Relaciones Drizzle ORM
export const backgroundJobsRelations = relations(backgroundJobs, ({ one, many }) => ({
  user: one(users, {
    fields: [backgroundJobs.userId],
    references: [users.id],
  }),
  committedSong: one(songs, {
    fields: [backgroundJobs.committedSongId],
    references: [songs.id],
  }),
  proposals: many(omrProposals),
}));

export const omrProposalsRelations = relations(omrProposals, ({ one, many }) => ({
  job: one(backgroundJobs, {
    fields: [omrProposals.jobId],
    references: [backgroundJobs.id],
  }),
  user: one(users, {
    fields: [omrProposals.userId],
    references: [users.id],
  }),
  reviewedByUser: one(users, {
    fields: [omrProposals.reviewedByUserId],
    references: [users.id],
  }),
  measures: many(omrProposalMeasures),
  auditHistory: many(omrAuditHistory),
}));

export const omrProposalMeasuresRelations = relations(omrProposalMeasures, ({ one }) => ({
  proposal: one(omrProposals, {
    fields: [omrProposalMeasures.proposalId],
    references: [omrProposals.id],
  }),
}));

export const omrAuditHistoryRelations = relations(omrAuditHistory, ({ one }) => ({
  proposal: one(omrProposals, {
    fields: [omrAuditHistory.proposalId],
    references: [omrProposals.id],
  }),
  user: one(users, {
    fields: [omrAuditHistory.userId],
    references: [users.id],
  }),
}));

// ============================================================================
// TIPOS INFERIDOS DRIZZLE ORM (FASE 1A — INFRAESTRUCTURA Y OMR)
// ============================================================================

export type VisualDocumentRow = typeof visualDocuments.$inferSelect;
export type NewVisualDocumentRow = typeof visualDocuments.$inferInsert;
export type BackgroundJobRow = typeof backgroundJobs.$inferSelect;
export type NewBackgroundJobRow = typeof backgroundJobs.$inferInsert;
export type OmrProposalRow = typeof omrProposals.$inferSelect;
export type NewOmrProposalRow = typeof omrProposals.$inferInsert;
export type OmrProposalMeasureRow = typeof omrProposalMeasures.$inferSelect;
export type NewOmrProposalMeasureRow = typeof omrProposalMeasures.$inferInsert;
export type OmrAuditHistoryRow = typeof omrAuditHistory.$inferSelect;
export type NewOmrAuditHistoryRow = typeof omrAuditHistory.$inferInsert;




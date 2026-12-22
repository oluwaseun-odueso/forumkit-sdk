import type { MigrationBuilder } from 'node-pg-migrate';

// True once the user edits their own display name, so the host sync in
// POST /auth/session stops overwriting it.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE users
      ADD COLUMN display_name_customised BOOLEAN NOT NULL DEFAULT false
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`ALTER TABLE users DROP COLUMN display_name_customised`);
}

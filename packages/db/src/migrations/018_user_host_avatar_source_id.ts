import type { MigrationBuilder } from 'node-pg-migrate';

// Id of the host-side picture last copied into forum storage, so it is only
// re-downloaded when the host's picture actually changes.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`ALTER TABLE users ADD COLUMN host_avatar_source_id TEXT`);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`ALTER TABLE users DROP COLUMN host_avatar_source_id`);
}

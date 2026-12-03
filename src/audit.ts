import type { Db } from './db/index.js';

export function audit(
  db: Db,
  userId: number | null,
  action: string,
  entity: string,
  entityId: number | null,
  detail: Record<string, unknown> = {},
): void {
  db.prepare('INSERT INTO audit_log (user_id, action, entity, entity_id, detail) VALUES (?, ?, ?, ?, ?)').run(
    userId,
    action,
    entity,
    entityId,
    JSON.stringify(detail),
  );
}

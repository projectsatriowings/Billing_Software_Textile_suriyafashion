import type { Queryable } from '../db/index.ts';

interface UserFkRef {
  tbl: string;
  col: string;
  onDelete: string;
  isNullable: boolean;
}

let cachedUserFks: UserFkRef[] | null = null;

/**
 * Discovers all foreign key columns across the public schema that reference `users(id)`,
 * along with their ON DELETE action and nullability. Cached for process lifetime.
 */
async function getUsersForeignKeys(q: Queryable): Promise<UserFkRef[]> {
  if (cachedUserFks) return cachedUserFks;

  const rows = await q.query<any>(
    `SELECT
       rel.relname AS tbl,
       a.attname AS col,
       c.confdeltype AS on_delete,
       col.is_nullable AS is_nullable
     FROM pg_constraint c
     JOIN pg_class rel ON rel.oid = c.conrelid
     JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
     JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
     JOIN information_schema.columns col
       ON col.table_schema = nsp.nspname
      AND col.table_name = rel.relname
      AND col.column_name = a.attname
     WHERE c.contype = 'f'
       AND c.confrelid = 'public.users'::regclass
       AND nsp.nspname = 'public'`,
  );

  cachedUserFks = rows
    .map((r: any) => ({
      tbl: String(r.tbl),
      col: String(r.col),
      onDelete: String(r.onDelete ?? r.on_delete),
      isNullable: String(r.isNullable ?? r.is_nullable) === 'YES',
    }))
    .filter((r) => /^[a-z_][a-z0-9_]*$/.test(r.tbl) && /^[a-z_][a-z0-9_]*$/.test(r.col));

  return cachedUserFks;
}

export interface DeleteUserTarget {
  id: string;
  name: string;
  branchId?: string | null;
}

/**
 * Safely deletes a user (cashier, manager, counter login, or staff) inside a transaction.
 *
 * 1. Snapshots `cashier_name_snapshot` into `invoices`, `payments`, and `shifts` so receipts
 *    and historical reports preserve the user's name.
 * 2. If no `NOT NULL` foreign-key references point to this user, clears all nullable FK
 *    references and permanently removes the row from `users`.
 * 3. If `NOT NULL` historical ledger records (such as `shifts.user_id`, `cash_movements`,
 *    `day_closings`, or `refund_transactions`) still reference this user, softly deletes
 *    and disables the account while clearing `username` and `email` so credentials can be
 *    reused and historical reports stay intact.
 */
export async function deleteUserSafely(
  q: Queryable,
  tenantId: string,
  user: DeleteUserTarget,
): Promise<{ mode: 'hard_deleted' | 'soft_deleted' }> {
  // 1. Snapshot user name on bills, payments (created_by / received_by / reversed_by), and shifts
  await q.exec(
    'UPDATE invoices SET cashier_name_snapshot = COALESCE(cashier_name_snapshot, ?) WHERE created_by = ?',
    [user.name, user.id],
  );
  await q.exec(
    'UPDATE payments SET cashier_name_snapshot = COALESCE(cashier_name_snapshot, ?) WHERE created_by = ? OR received_by = ? OR reversed_by = ?',
    [user.name, user.id, user.id, user.id],
  );
  await q.exec(
    'UPDATE shifts SET cashier_name_snapshot = COALESCE(cashier_name_snapshot, ?) WHERE user_id = ? OR closed_by = ? OR reviewed_by = ?',
    [user.name, user.id, user.id, user.id],
  );

  // 2. Unassign branch manager link if any
  await q.exec(
    'UPDATE branches SET manager_id = NULL WHERE manager_id = ? AND tenant_id = ?',
    [user.id, tenantId],
  );

  // 3. Check for blocking NOT NULL FK references (on_delete = 'a' NO ACTION or 'r' RESTRICT)
  const fkRefs = (await getUsersForeignKeys(q)).filter((r) => r.onDelete === 'a' || r.onDelete === 'r');
  const nonNullableRefs = fkRefs.filter((r) => !r.isNullable);
  const nullableRefs = fkRefs.filter((r) => r.isNullable);

  let hasNonNullableRefs = false;
  if (nonNullableRefs.length > 0) {
    const checkSql = `SELECT COUNT(*)::int AS cnt FROM (
      ${nonNullableRefs.map((r) => `(SELECT 1 FROM "${r.tbl}" WHERE "${r.col}" = $1 LIMIT 1)`).join('\n      UNION ALL ')}
    ) refs`;
    const checkRow = await q.one<{ cnt: number }>(checkSql, [user.id]);
    hasNonNullableRefs = Number(checkRow?.cnt ?? 0) > 0;
  }

  if (hasNonNullableRefs) {
    await q.exec(
      `UPDATE users
       SET active = false,
           status = 'DISABLED',
           deleted_at = now(),
           branch_id = NULL,
           counter_id = NULL,
           assigned_counter = NULL,
           username = NULL,
           email = NULL,
           updated_at = now()
       WHERE id = ? AND tenant_id = ?`,
      [user.id, tenantId],
    );
    return { mode: 'soft_deleted' };
  }

  // 4. Clear only nullable FK columns that actually reference this user
  if (nullableRefs.length > 0) {
    const matchingSql = nullableRefs
      .map((r) => `(SELECT '${r.tbl}' AS tbl, '${r.col}' AS col FROM "${r.tbl}" WHERE "${r.col}" = $1 LIMIT 1)`)
      .join('\n      UNION ALL ');
    const matching = await q.query<{ tbl: string; col: string }>(matchingSql, [user.id]);
    for (const m of matching) {
      await q.exec(`UPDATE "${m.tbl}" SET "${m.col}" = NULL WHERE "${m.col}" = ?`, [user.id]);
    }
  }

  // 5. Clean up email logs and permanently delete user row
  await q.exec('DELETE FROM email_logs WHERE user_id = ?', [user.id]);
  await q.exec('UPDATE email_logs SET created_by = NULL WHERE created_by = ?', [user.id]);
  await q.exec('DELETE FROM users WHERE id = ? AND tenant_id = ?', [user.id, tenantId]);

  return { mode: 'hard_deleted' };
}

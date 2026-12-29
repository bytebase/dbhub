/**
 * Statement classes, in increasing order of privilege:
 * - read: allowed by the read-only classifier (select/with/explain/show/...)
 * - dml: data modification (insert/update/delete/merge, REPLACE INTO)
 * - ddl: schema modification (create/alter/drop/truncate/rename)
 * - admin: privilege changes plus privilege-gated and server-side-effect
 *   escape hatches (grant/revoke; T-SQL EXEC/sp_executesql/xp_cmdshell and
 *   OPENQUERY & co.; MySQL/MariaDB LOAD_FILE and the GET_LOCK family;
 *   PostgreSQL pg_read_file & co.)
 * - unknown: not classifiable (vacuum, set, call, ...) — ranked above the
 *   named classes because an unclassifiable statement must be treated at
 *   least as cautiously as any known one
 */
const CLASS_SEVERITY = {
  read: 0,
  dml: 1,
  ddl: 2,
  admin: 3,
  unknown: 4,
};

export type StatementClass = keyof typeof CLASS_SEVERITY;

/** The more privileged of two classes. */
export function stricterClass(a: StatementClass, b: StatementClass): StatementClass {
  return CLASS_SEVERITY[b] > CLASS_SEVERITY[a] ? b : a;
}

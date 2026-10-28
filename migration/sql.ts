// SQL literal helper shared by the import and cleanup planners. Values are
// escaped, and non-integers are rejected instead of being silently rounded.
export function sqlValue(value: string | number | null): string {
  if (value === null) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('invalid_sql_number');
    return String(value);
  }
  if (value.includes('\0')) throw new Error('invalid_sql_nul');
  return `'${value.replaceAll("'", "''")}'`;
}

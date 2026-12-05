import type { QueryColumn, QueryResult } from '../types';

function serialize(row: Record<string, unknown>) {
  return JSON.stringify(row, (_, value) => (typeof value === 'bigint' ? value.toString() : value));
}

/**
 * Builds row objects from positional values. A repeated column name (e.g. `u.id, o.id`) gets a
 * numeric suffix, because an object row would otherwise keep only the last value.
 */
export function toRecords(columns: QueryColumn[], values: unknown[][]) {
  const used = new Set<string>();
  const named = columns.map(column => {
    let name = column.name;
    for (let suffix = 2; used.has(name); suffix++) name = `${column.name}_${suffix}`;
    used.add(name);
    return { ...column, name };
  });
  return {
    columns: named,
    rows: values.map(row => Object.fromEntries(named.map(({ name }, index) => [name, row[index]]))),
  };
}

/** Keeps rows until either the row limit or the serialized response size limit is reached. */
export function boundRows(
  rows: Record<string, unknown>[],
  columns: QueryColumn[],
  maxRows: number,
  maxResponseBytes: number,
  durationMs: number,
): QueryResult {
  const kept: Record<string, unknown>[] = [];
  let responseBytes = 2;
  for (const row of rows) {
    const rowBytes = Buffer.byteLength(serialize(row));
    const separatorBytes = kept.length ? 1 : 0;
    if (kept.length >= maxRows || responseBytes + separatorBytes + rowBytes > maxResponseBytes)
      break;
    kept.push(row);
    responseBytes += separatorBytes + rowBytes;
  }
  return {
    columns,
    // BigInt values cannot be sent as JSON, so they are converted to strings.
    rows: kept.map(row => JSON.parse(serialize(row)) as Record<string, unknown>),
    rowCount: kept.length,
    // Reaching maxRows also counts: the SQL was limited to maxRows, so more rows may exist.
    truncated: kept.length < rows.length || kept.length === maxRows,
    durationMs,
  };
}

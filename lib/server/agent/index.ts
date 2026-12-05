import { executeReadOnly, explainError, introspect, tableRowCounts } from '../db';
import { redact, UserFacingError } from '../error';
import {
  detachedJoins,
  enforceRowLimit,
  validateSql,
  type SqlValidation,
} from '../../security/sql-policy';
import type { ConnectionProfile, ModelProfile, QueryResult } from '../../types';
import {
  columnListResult,
  createDraft,
  extractPastedSql,
  isColumnListQuestion,
  isRelationshipQuestion,
  isRowCountQuestion,
  isTableListQuestion,
  relationshipResult,
  rowCountResult,
  looksLikeDatabaseQuestion,
  restrictSchema,
  tableCatalogResult,
  tableHint,
  tableName,
  isGreeting,
  testModelCapabilities,
} from './utils';
import type { AgentEmit, AgentInput, ResumeInput } from './state';
import { createDraftGraph } from './workflow';

/** Tables a query may read: the configured allowlist, or every table the schema exposes. */
async function allowedTables(connection: ConnectionProfile) {
  if (connection.allowedObjects.length) return connection.allowedObjects;
  return (await introspect(connection)).tables.map(tableName);
}

/**
 * Only a configured allowlist needs schema-qualified PostgreSQL SQL. When every discovered table is
 * allowed, an unqualified name can only resolve to a table the user may read anyway.
 */
function requireQualified(connection: ConnectionProfile) {
  return connection.dialect === 'postgresql' && connection.allowedObjects.length > 0;
}

/**
 * Adds the database's verdict to SQL that passed the policy: the row-limited query that would run
 * is planned (not executed), so unknown names, missing quotes and broken joins show before approval.
 */
async function withPlanCheck(
  validation: SqlValidation,
  connection: ConnectionProfile,
): Promise<SqlValidation> {
  if (!validation.valid) return validation;
  const { dialect, maxRows } = connection;
  const error = await explainError(connection, enforceRowLimit(validation.sql, dialect, maxRows));
  if (!error) return validation;
  return {
    ...validation,
    valid: false,
    errors: [`The database rejected the query: ${redact(error)}`],
  };
}

/**
 * Sends SQL to the browser for review. The server keeps no state: the approval card holds the SQL
 * and sends it back with the decision, and it is validated again before anything runs.
 */
function requestApproval(
  runId: string,
  sql: string,
  explanation: string,
  validation: Pick<SqlValidation, 'tables' | 'checks' | 'errors'>,
  emit: AgentEmit,
) {
  if (!validation.errors.length)
    emit({
      type: 'sql.ready',
      sql,
      explanation,
      tables: validation.tables,
      checks: validation.checks,
    });
  emit({ type: 'stage.started', stage: 'Waiting for approval' });
  emit({
    type: 'approval.required',
    runId,
    sql,
    explanation,
    tables: validation.tables,
    checks: validation.checks,
    errors: validation.errors,
  });
}

export async function testModel(profile: ModelProfile) {
  const started = performance.now();
  await testModelCapabilities(profile);
  return {
    ok: true,
    latencyMs: Math.round(performance.now() - started),
    model: profile.model,
    provider: profile.provider,
  };
}

export async function runAgent(input: AgentInput, emit: AgentEmit, signal?: AbortSignal) {
  const runId = crypto.randomUUID();

  emit({ type: 'run.started', runId });
  emit({ type: 'stage.started', stage: 'Understanding question' });
  if (isGreeting(input.question)) {
    emit({ type: 'stage.completed', stage: 'Understanding question' });
    emit({
      type: 'run.completed',
      answer:
        'Hi! 👋\n\nI can help you explore your connected database with read-only queries.\n\nTry asking:\n• How many rows are in each table?\n• Show the five newest users.\n• Which columns does the users table have?',
    });
    return;
  }
  emit({ type: 'stage.completed', stage: 'Understanding question' });

  emit({ type: 'stage.started', stage: 'Reading schema' });
  const schema = await introspect(input.connection);
  emit({ type: 'stage.completed', stage: 'Reading schema' });

  const { dialect, maxRows, maxResponseBytes, allowedObjects: configured } = input.connection;
  const allowed = configured.length ? configured : schema.tables.map(tableName);
  const policy = (sql: string) =>
    validateSql(sql, dialect, allowed, requireQualified(input.connection));
  const availableSchema = restrictSchema(schema, configured);
  const pastedSql = extractPastedSql(input.question);

  if (pastedSql) {
    emit({ type: 'stage.started', stage: 'Checking read-only safety' });
    const validation = policy(pastedSql);
    if (!validation.valid) throw new UserFacingError(validation.errors.join(' '));
    const checked = await withPlanCheck(validation, input.connection);
    emit({ type: 'stage.completed', stage: 'Checking read-only safety' });
    requestApproval(
      runId,
      enforceRowLimit(validation.sql, dialect, maxRows),
      'This is the read-only SQL you provided. Review it before execution.',
      checked,
      emit,
    );
    return;
  }

  if (isRowCountQuestion(input.question)) {
    emit({ type: 'stage.started', stage: 'Reading table statistics' });
    const { estimated, counts } = await tableRowCounts(input.connection, signal);
    emitResult(
      rowCountResult(counts, configured, estimated, maxRows, maxResponseBytes),
      emit,
      estimated
        ? 'Row counts per table, from the database statistics. These are estimates that return instantly; ask for an exact count of a specific table if you need a precise number.'
        : undefined,
    );
    return;
  }

  // Before the table list: "Which tables are related?" is about links, not names.
  if (isRelationshipQuestion(input.question)) {
    emit({ type: 'stage.started', stage: 'Preparing results' });
    const result = relationshipResult(availableSchema, input.question, maxRows, maxResponseBytes);
    emitResult(
      result,
      emit,
      !result.rowCount
        ? 'No foreign keys were found, and none could be inferred from column names such as user_id.'
        : result.rows.some(row => row.source === 'inferred')
          ? 'Links marked "inferred" are guessed from column names such as user_id; the database does not enforce them.'
          : undefined,
    );
    return;
  }

  const columnList = isColumnListQuestion(input.question)
    ? columnListResult(availableSchema, input.question, maxRows, maxResponseBytes)
    : undefined;
  if (columnList) {
    emit({ type: 'stage.started', stage: 'Preparing results' });
    emitResult(columnList, emit);
    return;
  }

  if (isTableListQuestion(input.question)) {
    emit({ type: 'stage.started', stage: 'Preparing results' });
    emitResult(tableCatalogResult(availableSchema, maxRows, maxResponseBytes), emit);
    return;
  }

  emit({ type: 'stage.started', stage: 'Drafting SQL' });
  // Planner statistics (instant on PostgreSQL and MySQL) tell the model which tables are large.
  // SQLite has none, and counting would scan every table, so its tables are sent without sizes.
  const rowCounts =
    dialect === 'sqlite'
      ? undefined
      : await tableRowCounts(input.connection, signal).then(
          sizes => sizes.counts,
          () => undefined,
        );
  const graph = createDraftGraph({
    question: input.question,
    check: async sql => {
      const validation = policy(sql);
      const detached = validation.valid ? detachedJoins(validation.sql, dialect) : [];
      if (!detached.length) return withPlanCheck(validation, input.connection);
      return {
        ...validation,
        valid: false,
        errors: detached.map(
          table =>
            `The ON condition of the join to ${table} uses none of its columns, so every row is paired with every row of ${table} and counts and totals are multiplied. Join it on its own key column.`,
        ),
      };
    },
    generate: rejected =>
      createDraft(input.question, input.model, input.connection, availableSchema, {
        signal,
        history: input.history,
        rejected,
        rowCounts,
      }),
    onRepair: () => emit({ type: 'stage.started', stage: 'Correcting SQL' }),
  });
  const { draft, validation } = await graph.invoke(
    {
      draft: {
        isDatabaseQuestion: true,
        sql: '',
        explanation: '',
        assumptions: [],
      },
      validation: { valid: false, sql: '', tables: [], checks: [], errors: [] },
      repairs: 0,
    },
    { signal },
  );
  if (!draft.isDatabaseQuestion && !looksLikeDatabaseQuestion(input.question)) {
    emit({
      type: 'run.completed',
      answer: `I can help you explore this connected database with read-only queries.\n\nTry asking:\n• How many rows are in each table?\n• Show the five newest users.\n• Which columns does the users table have?\n\n${tableHint(availableSchema)}`,
    });
    return;
  }

  if (!draft.sql.trim()) {
    const explanation =
      draft.explanation.trim() || 'I need a little more detail to create a safe query.';
    emit({
      type: 'run.completed',
      answer: `${explanation}\n\n${tableHint(availableSchema)}`,
    });
    return;
  }

  // Unsafe SQL is never offered. Safe SQL that the database or the join check still rejects after
  // the corrections is shown with the reason, so it can be edited or rejected.
  const safety = policy(draft.sql);
  if (!safety.valid)
    throw new UserFacingError(
      `The generated SQL did not pass the read-only safety check: ${safety.errors.join(' ')}`,
    );

  emit({ type: 'stage.completed', stage: 'Drafting SQL' });
  emit({ type: 'stage.completed', stage: 'Checking read-only safety' });
  requestApproval(
    runId,
    enforceRowLimit(safety.sql, dialect, maxRows),
    draft.explanation,
    validation,
    emit,
  );
}

/**
 * Handles a decision from an approval card. The SQL comes from the browser, so it is always
 * validated here again; nothing unchecked can reach the database.
 */
export async function resumeAgent(input: ResumeInput, emit: AgentEmit, signal?: AbortSignal) {
  const { runId, decision, connection } = input;
  if (decision === 'reject') {
    emit({ type: 'run.completed', answer: 'Query rejected. Nothing was executed.' });
    return;
  }

  const sql = input.sql?.trim();
  if (!sql) throw new UserFacingError('There is no SQL to run. Ask the question again.');
  const { dialect, maxRows } = connection;
  const validation = validateSql(
    sql,
    dialect,
    await allowedTables(connection),
    requireQualified(connection),
  );

  if (decision === 'edit') {
    emit({ type: 'stage.started', stage: 'Checking edited SQL' });
    requestApproval(
      runId,
      validation.valid ? enforceRowLimit(validation.sql, dialect, maxRows) : sql,
      input.explanation ?? '',
      await withPlanCheck(validation, connection),
      emit,
    );
    return;
  }

  if (!validation.valid) throw new UserFacingError(validation.errors.join(' '));
  emit({ type: 'stage.started', stage: 'Executing approved query' });
  const boundedSql = enforceRowLimit(validation.sql, dialect, maxRows);
  let result: QueryResult;
  try {
    result = await executeReadOnly(connection, boundedSql, signal);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    // The database rejected the SQL (unknown column, type mismatch, timeout, ...). Show the
    // approval card again with the reason so the SQL can be edited or rejected.
    const reason =
      error instanceof UserFacingError
        ? error.message
        : `The database could not run this query: ${error instanceof Error ? redact(error.message) : 'Unknown database error.'}`;
    requestApproval(
      runId,
      boundedSql,
      input.explanation ?? '',
      { tables: validation.tables, checks: validation.checks, errors: [reason] },
      emit,
    );
    return;
  }
  emitResult(result, emit);
}

function emitResult(result: QueryResult | undefined, emit: AgentEmit, answer?: string) {
  if (!result) throw new Error('The query completed without a result.');
  emit({ type: 'query.started' });
  emit({ type: 'result.completed', result });
  emit({
    type: 'run.completed',
    // The result card shows the row count (and says when there are none), so only add new text.
    answer: answer ?? '',
  });
}

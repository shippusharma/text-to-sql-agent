import { ChatOpenAI } from '@langchain/openai';
import { z } from 'zod';
import {
  modelProfileSchema,
  type ConnectionProfile,
  type Dialect,
  type ModelProfile,
  type QueryResult,
  type HistoryTurn,
  type SchemaSnapshot,
} from '../../types';
import { matchesAllowedObject } from '../../security/sql-policy';
import type { TableRowCount } from '../db';
import { UserFacingError } from '../error';
import { boundRows } from '../result';
import { buildRepairPrompt, buildSystemPrompt } from './prompts';
import type { Draft } from './state';

// Reasoning models on large schemas can take minutes; the stream's keep-alive holds the connection.
const MODEL_TIMEOUT_MS = 180_000;
// OpenAI reasoning models (o-series, gpt-5 and later) reject any temperature but their default.
const DEFAULT_TEMPERATURE_ONLY = /(?:^|\/)(?:o\d|gpt-[5-9])/i;

const DraftSchema = z.object({
  isDatabaseQuestion: z.boolean(),
  sql: z.string(),
  explanation: z.string(),
  assumptions: z.array(z.string()),
});

const DraftJsonSchema = {
  type: 'object',
  properties: {
    isDatabaseQuestion: { type: 'boolean' },
    sql: { type: 'string' },
    explanation: { type: 'string' },
    assumptions: { type: 'array', items: { type: 'string' } },
  },
  required: ['isDatabaseQuestion', 'sql', 'explanation', 'assumptions'],
  additionalProperties: false,
} as const;

export function looksLikeDatabaseQuestion(question: string) {
  return /\b(data|database|table|tables|column|columns|schema|row|rows|record|records|user|users|count|counts|value|values|recent|latest|newest|oldest|join|joins|relationship|relationships|foreign\s+key)\b/i.test(
    question,
  );
}

export function isGreeting(question: string) {
  return /^(?:hi+|hello+|hey+|namaste|good\s+(?:morning|afternoon|evening))(?:\s+there)?[!.?,\s]*$/i.test(
    question.trim(),
  );
}

export function tableHint(schema: SchemaSnapshot) {
  const names = schema.tables.map(tableName);
  if (!names.length) return 'No user tables were discovered in the connected database.';

  return [`Available tables (${names.length}):`, ...names.map(name => `• ${name}`)].join('\n');
}

export function createModel(profile: ModelProfile) {
  const parsed = modelProfileSchema.parse(profile);
  if (parsed.baseUrl) {
    const allowedHosts = (process.env.ALLOWED_MODEL_HOSTS ?? '')
      .split(',')
      .map(host => host.trim().toLowerCase())
      .filter(Boolean);
    const hostname = new URL(parsed.baseUrl).hostname.toLowerCase();
    if (allowedHosts.length && !allowedHosts.includes(hostname))
      throw new UserFacingError('This model host is not allowed by the server.');
  }
  return new ChatOpenAI({
    apiKey: parsed.apiKey,
    model: parsed.model,
    temperature: DEFAULT_TEMPERATURE_ONLY.test(parsed.model) ? undefined : parsed.temperature,
    timeout: MODEL_TIMEOUT_MS,
    maxRetries: 1,
    configuration: parsed.baseUrl ? { baseURL: parsed.baseUrl } : undefined,
  });
}

function createDraftModel(profile: ModelProfile) {
  return createModel(profile).withStructuredOutput(DraftJsonSchema, {
    method: 'functionCalling',
    name: 'text_to_sql_draft',
  });
}

/** Verifies the structured tool-calling capability used by real SQL-planning requests. */
export async function testModelCapabilities(profile: ModelProfile) {
  const response = await createDraftModel(profile).invoke([
    ['system', 'This is a capability check. Return the requested structured response with no SQL.'],
    ['user', 'Mark this as unrelated to a database and briefly confirm the capability check.'],
  ]);
  DraftSchema.parse(response);
}

export function tableName(table: SchemaSnapshot['tables'][number]) {
  return `${table.schema ? `${table.schema}.` : ''}${table.name}`;
}

export function restrictSchema(schema: SchemaSnapshot, allowedObjects: string[]): SchemaSnapshot {
  if (!allowedObjects.length) return schema;
  const tables = schema.tables.filter(table =>
    matchesAllowedObject(tableName(table), allowedObjects),
  );
  const visibleNames = new Set(tables.map(table => tableName(table)));
  return {
    ...schema,
    tables,
    relationships: schema.relationships.filter(
      relationship =>
        visibleNames.has(
          `${relationship.fromSchema ? `${relationship.fromSchema}.` : ''}${relationship.fromTable}`,
        ) &&
        visibleNames.has(
          `${relationship.toSchema ? `${relationship.toSchema}.` : ''}${relationship.toTable}`,
        ),
    ),
  };
}
export function extractPastedSql(question: string) {
  const trimmed = question.trim();
  const fenced = trimmed.match(/^```(?:sql|postgres(?:ql)?|mysql|sqlite)?\s*([\s\S]*?)\s*```$/i);
  const candidate = stripSqlComments(fenced?.[1]?.trim() ?? trimmed);
  return /^\s*(SELECT|WITH)\b/i.test(candidate) ? candidate : undefined;
}

function stripSqlComments(sql: string) {
  let output = '';
  let quote = '';
  let index = 0;
  while (index < sql.length) {
    const current = sql[index];
    const next = sql[index + 1];
    if (quote) {
      output += current;
      if (current === quote) {
        if (next === quote) {
          output += next;
          index += 2;
          continue;
        }
        quote = '';
      }
      index += 1;
      continue;
    }
    if (current === "'" || current === '"' || current === '`') {
      quote = current;
      output += current;
      index += 1;
      continue;
    }
    if (current === '-' && next === '-') {
      index += 2;
      while (index < sql.length && sql[index] !== '\n') index += 1;
      continue;
    }
    if (current === '/' && next === '*') {
      index += 2;
      while (index < sql.length && !(sql[index] === '*' && sql[index + 1] === '/')) index += 1;
      index += 2;
      continue;
    }
    output += current;
    index += 1;
  }
  return output.trim();
}

export function isTableListQuestion(question: string) {
  const asksAboutRowsOrColumns = /\b(row|rows|record|records|column|columns|data)\b/i.test(
    question,
  );
  return (
    /\b(table|tables|relation|relations)\b/i.test(question) &&
    !asksAboutRowsOrColumns &&
    (/\b(list|show|give|get|which|what|available|all)\b/i.test(question) ||
      /\bhow\s+many\b/i.test(question))
  );
}
export function isRowCountQuestion(question: string) {
  const text = question.toLowerCase();
  const asksCount = /\b(how\s+many|count|counts|number\s+of|size|sizes)\b/.test(text);
  const aboutRows = /\b(rows?|records?|entries)\b/.test(text);
  const everyTable =
    /\b(each|every|all|per)\s+(the\s+)?tables?\b|\btables?\b.*\b(sizes?|row\s+counts?)\b/.test(
      text,
    );
  return asksCount && aboutRows && everyTable;
}

/**
 * Questions about how tables connect ("How are the tables related?"). They are answered from the
 * schema: a query joining every table to show its links is slow and says nothing a foreign key
 * does not. A table or schema must be named, so a column called `relationship` is not caught.
 */
export function isRelationshipQuestion(question: string) {
  return (
    /\b(related|relationships?|connected|linked|foreign\s+keys?|references)\b/i.test(question) &&
    /\b(tables?|schema|foreign\s+keys?)\b/i.test(question) &&
    !/\b(rows?|records?|data|values?)\b/i.test(question)
  );
}

/** "Which columns does the users table have?" Answered from the schema for the tables it names. */
export function isColumnListQuestion(question: string) {
  return (
    /\b(what|which|list|show|get|give)(\s+(me|all|the|are|available))*\s+(columns|fields)\b/i.test(
      question,
    ) && !/\b(rows?|records?|data|values?|nulls?|distinct|count)\b/i.test(question)
  );
}

type CatalogRow = Record<string, unknown> & { schema: string | null };

/** Builds a catalog result, leaving out the schema column when no table has one (SQLite). */
function catalogResult(
  rows: CatalogRow[],
  columns: QueryResult['columns'],
  maxRows: number,
  maxResponseBytes: number,
) {
  if (rows.some(row => row.schema !== null))
    return boundRows(rows, columns, maxRows, maxResponseBytes, 0);
  return boundRows(
    rows.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'schema'))),
    columns.filter(column => column.name !== 'schema'),
    maxRows,
    maxResponseBytes,
    0,
  );
}

export function rowCountResult(
  counts: TableRowCount[],
  allowedObjects: string[],
  estimated: boolean,
  maxRows: number,
  maxResponseBytes: number,
) {
  const visible = allowedObjects.length
    ? counts.filter(count =>
        matchesAllowedObject(
          count.schema ? `${count.schema}.${count.table}` : count.table,
          allowedObjects,
        ),
      )
    : counts;
  const rowsColumn = estimated ? 'estimated_rows' : 'rows';
  return catalogResult(
    visible.map(count => ({ schema: count.schema, table: count.table, [rowsColumn]: count.rows })),
    [
      { name: 'schema', type: 'text' },
      { name: 'table', type: 'text' },
      { name: rowsColumn, type: 'number' },
    ],
    maxRows,
    maxResponseBytes,
  );
}

export function tableCatalogResult(
  schema: SchemaSnapshot,
  maxRows: number,
  maxResponseBytes: number,
) {
  const allRows = schema.tables.map(table => ({
    schema: table.schema ?? null,
    table: table.name,
    columns: table.columns.map(column => column.name).join(', '),
  }));
  return catalogResult(
    allRows,
    [
      { name: 'schema', type: 'text' },
      { name: 'table', type: 'text' },
      { name: 'columns', type: 'text' },
    ],
    maxRows,
    maxResponseBytes,
  );
}

type Relationship = SchemaSnapshot['relationships'][number];
type Table = SchemaSnapshot['tables'][number];

// Keeps very large legacy schemas from flooding the prompt.
const MAX_INFERRED_RELATIONSHIPS = 400;

// Words that cannot be used as a bare name (in PostgreSQL `user` even silently means current_user).
const RESERVED_WORDS = new Set(
  'all analyse analyze and any as asc between both by case check column constraint create cross current_date current_time current_timestamp current_user default desc distinct do else end except false fetch for foreign from full grant group having in index inner intersect interval into is join key leading left like limit natural not null offset on or order outer primary range rank read references right row rows select session_user table then to trailing true union unique user using when where window with'.split(
    ' ',
  ),
);

/**
 * A name as it must be written in SQL. PostgreSQL folds unquoted names to lower case, so a name
 * such as `Doctor` or `firstName` only works quoted; the prompt shows it that way to be copied.
 */
export function sqlName(name: string, dialect: Dialect) {
  const plain = dialect === 'postgresql' ? /^[a-z_][a-z0-9_]*$/ : /^[A-Za-z_][A-Za-z0-9_]*$/;
  if (plain.test(name) && !RESERVED_WORDS.has(name.toLowerCase())) return name;
  const quote = dialect === 'mysql' ? '`' : '"';
  return `${quote}${name.replaceAll(quote, quote + quote)}${quote}`;
}

function qualifiedName(schema: string | undefined, name: string, dialect: Dialect) {
  return `${schema ? `${sqlName(schema, dialect)}.` : ''}${sqlName(name, dialect)}`;
}

function formatRelationship(relationship: Relationship, dialect: Dialect) {
  const from = qualifiedName(relationship.fromSchema, relationship.fromTable, dialect);
  const to = qualifiedName(relationship.toSchema, relationship.toTable, dialect);
  return `${from}.${sqlName(relationship.fromColumn, dialect)} -> ${to}.${sqlName(relationship.toColumn, dialect)}`;
}

/** The entity a key column names: role_id and roleId -> role, userAccountId -> user_account. */
function keyStems(column: string) {
  const stem = /^(.+?)(?:_id|_ID|Id|ID)$/.exec(column)?.[1];
  if (!stem) return [];
  return [
    ...new Set([stem.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase(), stem.toLowerCase()]),
  ];
}

/** Table names a `<stem>_id` column usually points to, e.g. role_id -> role, roles, mas_role. */
function tableNamesFor(stem: string) {
  const plural = stem.endsWith('y') ? `${stem.slice(0, -1)}ies` : `${stem}s`;
  return [stem, plural, `${stem}es`, `mas_${stem}`, `mas_${plural}`, `m_${stem}`, `tbl_${stem}`];
}

/**
 * Many databases (especially older ones) have no foreign keys. This infers likely joins from
 * naming conventions: a `<stem>_id` or `<stem>Id` column links to a table named after the stem,
 * using that table's column of the same name or its `id` column. Columns already covered by a
 * foreign key are skipped.
 */
export function inferRelationships(schema: SchemaSnapshot): Relationship[] {
  const known = new Set(
    schema.relationships.map(relationship =>
      `${relationship.fromSchema ?? ''}.${relationship.fromTable}.${relationship.fromColumn}`.toLowerCase(),
    ),
  );
  const byName = new Map<string, Table[]>();
  for (const table of schema.tables) {
    const key = table.name.toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), table]);
  }

  const inferred: Relationship[] = [];
  for (const table of schema.tables) {
    for (const column of table.columns) {
      const columnName = column.name.toLowerCase();
      const stems = keyStems(column.name);
      if (!stems.length) continue;
      if (known.has(`${table.schema ?? ''}.${table.name}.${column.name}`.toLowerCase())) continue;

      const candidates = stems
        .flatMap(tableNamesFor)
        .flatMap(name => byName.get(name) ?? [])
        .filter(target => target !== table)
        // Prefer a target in the same schema.
        .sort((a, b) => Number(b.schema === table.schema) - Number(a.schema === table.schema));
      for (const target of candidates) {
        const targetColumn =
          target.columns.find(candidate => candidate.name.toLowerCase() === columnName) ??
          target.columns.find(candidate => candidate.name.toLowerCase() === 'id');
        if (!targetColumn) continue;
        inferred.push({
          fromSchema: table.schema,
          fromTable: table.name,
          fromColumn: column.name,
          toSchema: target.schema,
          toTable: target.name,
          toColumn: targetColumn.name,
        });
        break;
      }
      if (inferred.length >= MAX_INFERRED_RELATIONSHIPS) return inferred;
    }
  }
  return inferred;
}

/** The relationship section of the prompt: real foreign keys first, then inferred joins. */
export function relationshipText(schema: SchemaSnapshot, dialect: Dialect) {
  const format = (relationship: Relationship) => formatRelationship(relationship, dialect);
  const sections: string[] = [];
  if (schema.relationships.length)
    sections.push(
      `Foreign keys (enforced by the database):\n${schema.relationships.map(format).join('\n')}`,
    );
  const inferred = inferRelationships(schema);
  if (inferred.length)
    sections.push(
      `Likely relationships inferred from column names (not enforced by the database; use them when they fit the question):\n${inferred.map(format).join('\n')}`,
    );
  return (
    sections.join('\n') ||
    'No relationships were discovered or inferred. Join only on columns whose names and types clearly match, and state the assumed join in the explanation.'
  );
}

/**
 * The schema's links as a result: foreign keys, then links inferred from column names. When the
 * question names tables, only the links of those tables are listed.
 */
export function relationshipResult(
  schema: SchemaSnapshot,
  question: string,
  maxRows: number,
  maxResponseBytes: number,
) {
  const named = new Set(namedTables(schema, question).map(table => table.name.toLowerCase()));
  const fullName = (schemaName: string | undefined, table: string) =>
    schemaName ? `${schemaName}.${table}` : table;
  const rows = [
    ...schema.relationships.map(relationship => ({ relationship, source: 'foreign key' })),
    ...inferRelationships(schema).map(relationship => ({ relationship, source: 'inferred' })),
  ]
    .filter(
      ({ relationship: r }) =>
        !named.size || named.has(r.fromTable.toLowerCase()) || named.has(r.toTable.toLowerCase()),
    )
    .map(({ relationship: r, source }) => ({
      from_table: fullName(r.fromSchema, r.fromTable),
      from_column: r.fromColumn,
      to_table: fullName(r.toSchema, r.toTable),
      to_column: r.toColumn,
      source,
    }));
  return boundRows(
    rows,
    ['from_table', 'from_column', 'to_table', 'to_column', 'source'].map(name => ({
      name,
      type: 'text',
    })),
    maxRows,
    maxResponseBytes,
    0,
  );
}

/** Tables whose name appears as a word in the question. */
function namedTables(schema: SchemaSnapshot, question: string) {
  const words = new Set(question.toLowerCase().match(/\w+/g));
  return schema.tables.filter(table => words.has(table.name.toLowerCase()));
}

/** The columns of the tables a question names, or undefined when it names none. */
export function columnListResult(
  schema: SchemaSnapshot,
  question: string,
  maxRows: number,
  maxResponseBytes: number,
) {
  const tables = namedTables(schema, question);
  if (!tables.length) return undefined;
  return catalogResult(
    tables.flatMap(table =>
      table.columns.map(column => ({
        schema: table.schema ?? null,
        table: table.name,
        column: column.name,
        type: column.type,
      })),
    ),
    ['schema', 'table', 'column', 'type'].map(name => ({ name, type: 'text' })),
    maxRows,
    maxResponseBytes,
  );
}

/**
 * The schema as the model sees it: one line per table with names written as SQL needs them and,
 * when known, the table's approximate size.
 */
export function schemaText(schema: SchemaSnapshot, dialect: Dialect, rowCounts?: TableRowCount[]) {
  const sizes = new Map(
    rowCounts?.map(count => [`${count.schema ?? ''}.${count.table}`, count.rows]),
  );
  return schema.tables
    .map(table => {
      const columns = table.columns
        .map(column => `${sqlName(column.name, dialect)}:${column.type}`)
        .join(', ');
      const rows = sizes.get(`${table.schema ?? ''}.${table.name}`);
      return `${qualifiedName(table.schema, table.name, dialect)}(${columns})${typeof rows === 'number' ? ` ~${rows} rows` : ''}`;
    })
    .join('\n');
}

export type DraftOptions = {
  signal?: AbortSignal;
  /** Earlier questions in this conversation and the SQL that answered them (never results). */
  history?: HistoryTurn[];
  /** A previously rejected attempt, sent back so the model can correct it. */
  rejected?: { sql: string; errors: string[] };
  /** Approximate rows per table, shown to the model next to each table. */
  rowCounts?: TableRowCount[];
};

export async function createDraft(
  question: string,
  modelProfile: ModelProfile,
  connection: ConnectionProfile,
  schema: SchemaSnapshot,
  { signal, rejected, history, rowCounts }: DraftOptions = {},
): Promise<Draft> {
  const model = createDraftModel(modelProfile);
  const { dialect } = connection;

  const messages: Array<[string, string]> = [
    [
      'system',
      buildSystemPrompt({
        connection,
        likelyDatabaseQuestion: looksLikeDatabaseQuestion(question),
        schemaText: schemaText(schema, dialect, rowCounts),
        relationshipText: relationshipText(schema, dialect),
      }),
    ],
    ...(history ?? []).flatMap((turn): Array<[string, string]> => [
      ['user', turn.question],
      ['assistant', turn.sql ? `SQL used:\n${turn.sql}` : 'No SQL was run for this question.'],
    ]),
    ['user', question],
  ];
  if (rejected) messages.push(['user', buildRepairPrompt(rejected.sql, rejected.errors)]);

  const response = await model.invoke(messages, { signal });
  return DraftSchema.parse(response);
}

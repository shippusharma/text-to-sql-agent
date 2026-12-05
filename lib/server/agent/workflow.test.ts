import { describe, expect, test } from 'bun:test';
import { validateSql } from '../../security/sql-policy';
import type { Draft } from './state';
import { createDraftGraph, MAX_REPAIR_ATTEMPTS } from './workflow';

const draft = (sql: string, isDatabaseQuestion = true): Draft => ({
  isDatabaseQuestion,
  sql,
  explanation: '',
  assumptions: [],
});

const initialState = {
  draft: draft(''),
  validation: { valid: false, sql: '', tables: [], checks: [], errors: [] },
  repairs: 0,
};

describe('LangGraph SQL drafting workflow', () => {
  test('validates and repairs a rejected draft before approval', async () => {
    const generations = [draft('DELETE FROM users'), draft('SELECT id FROM users')];
    let repairs = 0;
    const graph = createDraftGraph({
      question: 'Show user IDs',
      check: async sql => validateSql(sql, 'sqlite', ['users']),
      generate: async () => generations.shift()!,
      onRepair: () => repairs++,
    });

    const result = await graph.invoke(initialState);

    expect(result.draft.sql).toBe('SELECT id FROM users');
    expect(result.validation.valid).toBe(true);
    expect(result.repairs).toBe(1);
    expect(repairs).toBe(1);
  });

  test('sends a database rejection back to the model to correct', async () => {
    const generations = [
      draft('SELECT firstName FROM patients'),
      draft('SELECT "firstName" FROM patients'),
    ];
    const rejected: string[][] = [];
    const graph = createDraftGraph({
      question: 'Show patient names',
      check: async sql => {
        const validation = validateSql(sql, 'postgresql', ['public.patients'], false);
        return sql.includes('"firstName"')
          ? validation
          : {
              ...validation,
              valid: false,
              errors: ['The database rejected the query: column "firstname" does not exist'],
            };
      },
      generate: async problem => {
        if (problem) rejected.push(problem.errors);
        return generations.shift()!;
      },
      onRepair: () => {},
    });

    const result = await graph.invoke(initialState);

    expect(rejected).toEqual([
      ['The database rejected the query: column "firstname" does not exist'],
    ]);
    expect(result.validation.valid).toBe(true);
    expect(result.draft.sql).toBe('SELECT "firstName" FROM patients');
  });

  test('stops after the configured number of repairs', async () => {
    let generations = 0;
    const graph = createDraftGraph({
      question: 'Show user IDs',
      check: async sql => validateSql(sql, 'sqlite', ['users']),
      generate: async () => {
        generations++;
        return draft('DELETE FROM users');
      },
      onRepair: () => {},
    });

    const result = await graph.invoke(initialState);

    expect(MAX_REPAIR_ATTEMPTS).toBe(2);
    expect(generations).toBe(MAX_REPAIR_ATTEMPTS + 1);
    expect(result.repairs).toBe(MAX_REPAIR_ATTEMPTS);
    expect(result.validation.valid).toBe(false);
  });

  test('skips SQL validation for an off-topic question', async () => {
    let generations = 0;
    const graph = createDraftGraph({
      question: 'Tell me a joke',
      check: async sql => validateSql(sql, 'sqlite', ['users']),
      generate: async () => {
        generations++;
        return draft('', false);
      },
      onRepair: () => {},
    });

    const result = await graph.invoke(initialState);

    expect(generations).toBe(1);
    expect(result.validation.errors).toEqual([]);
    expect(result.repairs).toBe(0);
  });
});

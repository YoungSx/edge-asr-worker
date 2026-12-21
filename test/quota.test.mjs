import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { quotaSchema, consumeQuota } from '../src/quota.mjs';

function context(db) {
  return {
    storage: {
      sql: {
        exec(statement, ...args) {
          const s = db.prepare(statement);
          if (/^(SELECT|.*RETURNING)/i.test(statement)) return { one: () => s.get(...args) };
          s.run(...args);
          return {};
        },
      },
      transactionSync(fn) {
        db.exec('BEGIN');
        try {
          const result = fn();
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    },
  };
}
test('SQL quota persists across object recreation and resets at UTC midnight', () => {
  const db = new DatabaseSync(':memory:');
  const ctx = context(db);
  quotaSchema(ctx.storage.sql);
  const env = { DAILY_ATTEMPTS: '2', DAILY_RESERVED_SECONDS: '120' };
  const now = Date.parse('2026-12-21T23:59:59Z');
  assert.equal(consumeQuota(ctx, env, now), 1);
  assert.equal(consumeQuota(context(db), env, now), 2);
  assert.throws(() => consumeQuota(context(db), env, now), /Daily inference budget/);
  assert.equal(consumeQuota(context(db), env, now + 1000), 1);
  db.close();
});
test('duration reservations cap accepted work independently of request count', () => {
  const db = new DatabaseSync(':memory:');
  const ctx = context(db);
  quotaSchema(ctx.storage.sql);
  const env = { DAILY_ATTEMPTS: '100', DAILY_RESERVED_SECONDS: '60' };
  consumeQuota(ctx, env);
  assert.throws(() => consumeQuota(ctx, env), /Daily inference budget/);
  assert.throws(() => consumeQuota(ctx, { DAILY_ATTEMPTS: 'NaN' }), /configuration/);
  db.close();
});

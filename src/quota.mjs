import { ApiError } from './errors.mjs';
export function quotaSchema(sql) {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS quota (id INTEGER PRIMARY KEY CHECK(id=1), day TEXT NOT NULL, attempts INTEGER NOT NULL, reserved_seconds INTEGER NOT NULL)',
  );
}
export function consumeQuota(ctx, env, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  const maxAttempts = Number(env.DAILY_ATTEMPTS ?? 100),
    maxSeconds = Number(env.DAILY_RESERVED_SECONDS ?? 6000);
  if (
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > 1000 ||
    !Number.isSafeInteger(maxSeconds) ||
    maxSeconds < 60 ||
    maxSeconds > 10000
  )
    throw new ApiError(503, 'Quota configuration is invalid.', 'configuration_error');
  return ctx.storage.transactionSync(() => {
    ctx.storage.sql.exec('INSERT OR IGNORE INTO quota VALUES (1,?,0,0)', day);
    ctx.storage.sql.exec(
      'UPDATE quota SET day=?, attempts=0, reserved_seconds=0 WHERE day<>?',
      day,
      day,
    );
    const usage = ctx.storage.sql
      .exec('SELECT attempts,reserved_seconds FROM quota WHERE id=1')
      .one();
    if (usage.attempts >= maxAttempts || usage.reserved_seconds + 60 > maxSeconds)
      throw new ApiError(429, 'Daily inference budget reached.', 'rate_limit_exceeded');
    ctx.storage.sql.exec(
      'UPDATE quota SET attempts=attempts+1,reserved_seconds=reserved_seconds+60 WHERE id=1',
    );
    return usage.attempts + 1;
  });
}

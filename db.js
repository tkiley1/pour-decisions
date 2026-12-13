'use strict';

const { Pool } = require('pg');

// pg-connection-string treats an sslmode=xxx query param on the URL itself as
// authoritative and overrides any explicit `ssl` option passed to Pool below
// (it coerces require/prefer/verify-ca to verify-full, which then fails with
// SELF_SIGNED_CERT_IN_CHAIN against RDS's AWS-issued cert). Strip it so our
// explicit ssl option actually takes effect.
function stripSslModeParam(connStr) {
  if (!connStr) return connStr;
  try {
    const url = new URL(connStr);
    url.searchParams.delete('sslmode');
    return url.toString();
  } catch {
    return connStr;
  }
}

const pool = new Pool({
  connectionString: stripSslModeParam(process.env.DATABASE_URL),
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  // RDS Postgres typically enforces SSL; AWS-issued certs aren't in Node's
  // default CA bundle, so rejectUnauthorized:false is the standard pragmatic
  // approach here (still encrypted in transit, just not CA-verified).
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined,
});

pool.on('error', (err) => {
  console.error('Unexpected Postgres pool error', err);
});

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      age_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
      wager_points INTEGER NOT NULL DEFAULT 100,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS drink_logs (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      drink_type TEXT NOT NULL,
      volume_oz NUMERIC NOT NULL,
      abv_percent NUMERIC NOT NULL,
      standard_drinks NUMERIC NOT NULL,
      logged_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_drink_logs_user_time ON drink_logs(user_id, logged_at);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wagers (
      id SERIAL PRIMARY KEY,
      proposer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      stake_points INTEGER NOT NULL CHECK (stake_points > 0),
      condition_text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', -- pending | live | cancelled | resolved
      winner_id INTEGER REFERENCES users(id),
      resolved_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      resolved_at TIMESTAMPTZ
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wager_participants (
      wager_id INTEGER NOT NULL REFERENCES wagers(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      is_proposer BOOLEAN NOT NULL DEFAULT FALSE,
      accepted BOOLEAN, -- null = pending, true = accepted, false = declined
      PRIMARY KEY (wager_id, user_id)
    );
  `);

  console.log('Database migration complete');
}

// Standard drink = 0.6 fl oz of pure ethanol (US NIAAA definition).
function computeStandardDrinks(volumeOz, abvPercent) {
  const pureOz = volumeOz * (abvPercent / 100);
  return Math.round((pureOz / 0.6) * 100) / 100;
}

// Boundary = most recent 6:00 AM America/New_York instant (handles DST correctly).
function getLast6amEasternBoundary(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false,
  });
  const parts = fmt.formatToParts(now).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  let year = parseInt(parts.year, 10);
  let month = parseInt(parts.month, 10);
  let day = parseInt(parts.day, 10);
  let hour = parseInt(parts.hour, 10);
  if (hour === 24) hour = 0;

  if (hour < 6) {
    const d = new Date(Date.UTC(year, month - 1, day));
    d.setUTCDate(d.getUTCDate() - 1);
    year = d.getUTCFullYear();
    month = d.getUTCMonth() + 1;
    day = d.getUTCDate();
  }

  const guessUTC = new Date(Date.UTC(year, month - 1, day, 6, 0, 0));
  const tzFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'shortOffset' });
  const offsetPart = tzFmt.formatToParts(guessUTC).find((p) => p.type === 'timeZoneName').value;
  const offsetHours = parseInt(offsetPart.replace('GMT', ''), 10) || 0;

  return new Date(Date.UTC(year, month - 1, day, 6 - offsetHours, 0, 0));
}

module.exports = { pool, migrate, computeStandardDrinks, getLast6amEasternBoundary };

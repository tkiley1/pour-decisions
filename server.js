'use strict';

const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const path = require('path');
const { pool, migrate, computeStandardDrinks, getLast6amEasternBoundary } = require('./db');

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 8080;

app.use(express.json({ limit: '1mb' }));

// Edge/AWS proxies may normalize cache headers on API responses, which can
// strip Set-Cookie on cacheable responses. Force no-store to be safe.
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  next();
});

app.use(
  session({
    secret: process.env.SESSION_SECRET || 'dev-secret-change-me',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    },
  })
);

function requireAuth(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'Not logged in' });
  next();
}

const DRINK_PRESETS = [
  { id: 'beer', label: 'Beer (12oz, 5%)', volumeOz: 12, abvPercent: 5 },
  { id: 'craft_beer', label: 'Craft Beer / IPA (12oz, 7%)', volumeOz: 12, abvPercent: 7 },
  { id: 'wine', label: 'Wine (5oz, 12%)', volumeOz: 5, abvPercent: 12 },
  { id: 'champagne', label: 'Champagne (4oz, 12%)', volumeOz: 4, abvPercent: 12 },
  { id: 'shot', label: 'Shot / Liquor (1.5oz, 40%)', volumeOz: 1.5, abvPercent: 40 },
  { id: 'double_shot', label: 'Double Shot (3oz, 40%)', volumeOz: 3, abvPercent: 40 },
  { id: 'cocktail', label: 'Mixed Cocktail (4oz, 20%)', volumeOz: 4, abvPercent: 20 },
  { id: 'seltzer', label: 'Hard Seltzer (12oz, 5%)', volumeOz: 12, abvPercent: 5 },
  { id: 'custom', label: 'Custom (enter your own)', volumeOz: null, abvPercent: null },
];

// ---------- Auth ----------

app.post('/api/signup', async (req, res) => {
  try {
    const { username, password, ageConfirmed } = req.body || {};
    if (!username || typeof username !== 'string' || username.trim().length < 3) {
      return res.status(400).json({ error: 'Username must be at least 3 characters' });
    }
    if (!password || typeof password !== 'string' || password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    if (ageConfirmed !== true) {
      return res.status(400).json({ error: 'You must confirm you are 21+ to use this app' });
    }
    const uname = username.trim();
    const existing = await pool.query('SELECT id FROM users WHERE username = $1', [uname]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'Username already taken' });
    }
    const hash = await bcrypt.hash(password, 10);
    const result = await pool.query(
      'INSERT INTO users (username, password_hash, age_confirmed) VALUES ($1, $2, TRUE) RETURNING id, username, wager_points',
      [uname, hash]
    );
    const user = result.rows[0];
    req.session.userId = user.id;
    req.session.username = user.username;
    res.json({ ok: true, username: user.username, wagerPoints: user.wager_points });
  } catch (err) {
    console.error('signup error', err);
    res.status(500).json({ error: 'Signup failed' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password) return res.status(400).json({ error: 'Missing credentials' });
    const result = await pool.query('SELECT id, username, password_hash, wager_points FROM users WHERE username = $1', [
      username.trim(),
    ]);
    const user = result.rows[0];
    if (!user) return res.status(401).json({ error: 'Incorrect username or password' });
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(401).json({ error: 'Incorrect username or password' });
    req.session.userId = user.id;
    req.session.username = user.username;
    res.json({ ok: true, username: user.username, wagerPoints: user.wager_points });
  } catch (err) {
    console.error('login error', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', async (req, res) => {
  if (!req.session.userId) return res.json({ loggedIn: false });
  try {
    const result = await pool.query('SELECT username, wager_points FROM users WHERE id = $1', [req.session.userId]);
    const user = result.rows[0];
    if (!user) {
      req.session.destroy(() => {});
      return res.json({ loggedIn: false });
    }
    res.json({ loggedIn: true, username: user.username, wagerPoints: user.wager_points });
  } catch (err) {
    console.error('me error', err);
    res.status(500).json({ error: 'Failed to load session' });
  }
});

// ---------- Drinks ----------

app.get('/api/drink-presets', (req, res) => {
  res.json({ presets: DRINK_PRESETS });
});

app.post('/api/drinks', requireAuth, async (req, res) => {
  try {
    const { drinkType, volumeOz, abvPercent } = req.body || {};
    const vol = Number(volumeOz);
    const abv = Number(abvPercent);
    if (!drinkType || !Number.isFinite(vol) || vol <= 0 || !Number.isFinite(abv) || abv <= 0 || abv > 100) {
      return res.status(400).json({ error: 'Invalid drink details' });
    }
    const standardDrinks = computeStandardDrinks(vol, abv);
    const result = await pool.query(
      `INSERT INTO drink_logs (user_id, drink_type, volume_oz, abv_percent, standard_drinks)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, drink_type, volume_oz, abv_percent, standard_drinks, logged_at`,
      [req.session.userId, String(drinkType).slice(0, 60), vol, abv, standardDrinks]
    );
    res.json({ ok: true, entry: result.rows[0] });
  } catch (err) {
    console.error('log drink error', err);
    res.status(500).json({ error: 'Failed to log drink' });
  }
});

app.get('/api/drinks/history', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, drink_type, volume_oz, abv_percent, standard_drinks, logged_at
       FROM drink_logs WHERE user_id = $1 ORDER BY logged_at DESC LIMIT 100`,
      [req.session.userId]
    );
    res.json({ entries: result.rows });
  } catch (err) {
    console.error('history error', err);
    res.status(500).json({ error: 'Failed to load history' });
  }
});

// ---------- Leaderboard ----------

app.get('/api/leaderboard', requireAuth, async (req, res) => {
  try {
    const boundary = getLast6amEasternBoundary();
    const result = await pool.query(
      `SELECT u.username, COALESCE(SUM(d.standard_drinks), 0) AS total
       FROM users u
       LEFT JOIN drink_logs d ON d.user_id = u.id AND d.logged_at >= $1
       GROUP BY u.username
       ORDER BY total DESC, u.username ASC
       LIMIT 50`,
      [boundary]
    );
    res.json({
      resetAt: boundary.toISOString(),
      leaderboard: result.rows.map((r) => ({ username: r.username, totalStandardDrinks: Number(r.total) })),
    });
  } catch (err) {
    console.error('leaderboard error', err);
    res.status(500).json({ error: 'Failed to load leaderboard' });
  }
});

// ---------- Wagers ----------

app.get('/api/users', requireAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT username FROM users WHERE id != $1 ORDER BY username ASC', [
      req.session.userId,
    ]);
    res.json({ users: result.rows.map((r) => r.username) });
  } catch (err) {
    console.error('users list error', err);
    res.status(500).json({ error: 'Failed to load users' });
  }
});

app.post('/api/wagers', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const { stakePoints, conditionText, targetUsernames } = req.body || {};
    const stake = Number(stakePoints);
    if (!Number.isInteger(stake) || stake <= 0) {
      return res.status(400).json({ error: 'Stake must be a positive whole number of points' });
    }
    if (!conditionText || typeof conditionText !== 'string' || conditionText.trim().length < 3) {
      return res.status(400).json({ error: 'Describe the bet (at least 3 characters)' });
    }
    if (!Array.isArray(targetUsernames) || targetUsernames.length === 0) {
      return res.status(400).json({ error: 'Pick at least one person to challenge' });
    }

    const meResult = await client.query('SELECT username, wager_points FROM users WHERE id = $1', [
      req.session.userId,
    ]);
    const me = meResult.rows[0];
    if (me.wager_points < stake) {
      return res.status(400).json({ error: `You only have ${me.wager_points} points` });
    }

    const uniqueTargets = [...new Set(targetUsernames.map((t) => String(t).trim()).filter(Boolean))].filter(
      (t) => t !== me.username
    );
    if (uniqueTargets.length === 0) {
      return res.status(400).json({ error: 'Pick at least one valid person to challenge' });
    }

    const targetResult = await client.query('SELECT id, username FROM users WHERE username = ANY($1)', [
      uniqueTargets,
    ]);
    if (targetResult.rows.length !== uniqueTargets.length) {
      return res.status(400).json({ error: 'One or more selected users do not exist' });
    }

    await client.query('BEGIN');
    const wagerResult = await client.query(
      `INSERT INTO wagers (proposer_id, stake_points, condition_text, status)
       VALUES ($1, $2, $3, 'pending') RETURNING id, created_at`,
      [req.session.userId, stake, conditionText.trim().slice(0, 300)]
    );
    const wagerId = wagerResult.rows[0].id;

    await client.query(
      'INSERT INTO wager_participants (wager_id, user_id, is_proposer, accepted) VALUES ($1, $2, TRUE, TRUE)',
      [wagerId, req.session.userId]
    );
    for (const t of targetResult.rows) {
      await client.query(
        'INSERT INTO wager_participants (wager_id, user_id, is_proposer, accepted) VALUES ($1, $2, FALSE, NULL)',
        [wagerId, t.id]
      );
    }

    await client.query('COMMIT');
    res.json({ ok: true, wagerId });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('create wager error', err);
    res.status(500).json({ error: 'Failed to create wager' });
  } finally {
    client.release();
  }
});

async function loadWagerWithParticipants(client, wagerId) {
  const wagerResult = await client.query(
    `SELECT w.*, pu.username AS proposer_username, wu.username AS winner_username
     FROM wagers w
     JOIN users pu ON pu.id = w.proposer_id
     LEFT JOIN users wu ON wu.id = w.winner_id
     WHERE w.id = $1`,
    [wagerId]
  );
  const wager = wagerResult.rows[0];
  if (!wager) return null;
  const partResult = await client.query(
    `SELECT wp.user_id, u.username, wp.is_proposer, wp.accepted
     FROM wager_participants wp JOIN users u ON u.id = wp.user_id
     WHERE wp.wager_id = $1 ORDER BY wp.is_proposer DESC, u.username ASC`,
    [wagerId]
  );
  wager.participants = partResult.rows;
  return wager;
}

app.get('/api/wagers', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id FROM wagers
       WHERE status IN ('pending', 'live')
          OR id IN (SELECT wager_id FROM wager_participants WHERE user_id = $1)
       ORDER BY created_at DESC LIMIT 100`,
      [req.session.userId]
    );
    const wagers = [];
    for (const row of result.rows) {
      const w = await loadWagerWithParticipants(pool, row.id);
      if (w) wagers.push(w);
    }
    res.json({ wagers, myUserId: req.session.userId });
  } catch (err) {
    console.error('list wagers error', err);
    res.status(500).json({ error: 'Failed to load wagers' });
  }
});

app.post('/api/wagers/:id/accept', requireAuth, async (req, res) => {
  try {
    const wagerId = Number(req.params.id);
    const partCheck = await pool.query(
      'SELECT accepted FROM wager_participants WHERE wager_id = $1 AND user_id = $2',
      [wagerId, req.session.userId]
    );
    if (partCheck.rows.length === 0) return res.status(404).json({ error: 'Not part of this wager' });
    if (partCheck.rows[0].accepted !== null) return res.status(400).json({ error: 'Already responded' });

    const wagerCheck = await pool.query('SELECT stake_points, status FROM wagers WHERE id = $1', [wagerId]);
    const wager = wagerCheck.rows[0];
    if (!wager || wager.status !== 'pending') return res.status(400).json({ error: 'Wager is no longer pending' });

    const meResult = await pool.query('SELECT wager_points FROM users WHERE id = $1', [req.session.userId]);
    if (meResult.rows[0].wager_points < wager.stake_points) {
      return res.status(400).json({ error: `You need ${wager.stake_points} points to accept this` });
    }

    await pool.query('UPDATE wager_participants SET accepted = TRUE WHERE wager_id = $1 AND user_id = $2', [
      wagerId,
      req.session.userId,
    ]);

    const pending = await pool.query(
      'SELECT COUNT(*)::int AS c FROM wager_participants WHERE wager_id = $1 AND accepted IS NULL',
      [wagerId]
    );
    if (pending.rows[0].c === 0) {
      await pool.query("UPDATE wagers SET status = 'live' WHERE id = $1", [wagerId]);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('accept wager error', err);
    res.status(500).json({ error: 'Failed to accept wager' });
  }
});

app.post('/api/wagers/:id/decline', requireAuth, async (req, res) => {
  try {
    const wagerId = Number(req.params.id);
    const partCheck = await pool.query(
      'SELECT accepted FROM wager_participants WHERE wager_id = $1 AND user_id = $2',
      [wagerId, req.session.userId]
    );
    if (partCheck.rows.length === 0) return res.status(404).json({ error: 'Not part of this wager' });
    if (partCheck.rows[0].accepted !== null) return res.status(400).json({ error: 'Already responded' });

    await pool.query('UPDATE wager_participants SET accepted = FALSE WHERE wager_id = $1 AND user_id = $2', [
      wagerId,
      req.session.userId,
    ]);
    await pool.query("UPDATE wagers SET status = 'cancelled' WHERE id = $1 AND status = 'pending'", [wagerId]);
    res.json({ ok: true });
  } catch (err) {
    console.error('decline wager error', err);
    res.status(500).json({ error: 'Failed to decline wager' });
  }
});

app.post('/api/wagers/:id/resolve', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const wagerId = Number(req.params.id);
    const { winnerUsername } = req.body || {};
    if (!winnerUsername) return res.status(400).json({ error: 'Pick a winner' });

    const wager = await loadWagerWithParticipants(client, wagerId);
    if (!wager) return res.status(404).json({ error: 'Wager not found' });
    if (wager.status !== 'live') return res.status(400).json({ error: 'Wager is not live' });

    const winner = wager.participants.find((p) => p.username === winnerUsername);
    if (!winner) return res.status(400).json({ error: 'Winner must be a participant in this wager' });

    await client.query('BEGIN');
    const losers = wager.participants.filter((p) => p.user_id !== winner.user_id);
    for (const loser of losers) {
      await client.query('UPDATE users SET wager_points = wager_points - $1 WHERE id = $2', [
        wager.stake_points,
        loser.user_id,
      ]);
      await client.query('UPDATE users SET wager_points = wager_points + $1 WHERE id = $2', [
        wager.stake_points,
        winner.user_id,
      ]);
    }
    await client.query(
      "UPDATE wagers SET status = 'resolved', winner_id = $1, resolved_by = $2, resolved_at = now() WHERE id = $3",
      [winner.user_id, req.session.userId, wagerId]
    );
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('resolve wager error', err);
    res.status(500).json({ error: 'Failed to resolve wager' });
  } finally {
    client.release();
  }
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/healthz', (req, res) => res.json({ ok: true }));

async function start() {
  let retries = 0;
  while (retries < 8) {
    try {
      await migrate();
      break;
    } catch (err) {
      retries += 1;
      console.error(`Database startup retry ${retries}/8`, err.message);
      if (retries >= 8) throw err;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`pour-decisions listening on :${PORT}`);
  });
}

start().catch((err) => {
  console.error('Fatal startup error', err);
  process.exit(1);
});

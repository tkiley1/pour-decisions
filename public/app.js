'use strict';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const state = {
  loggedIn: false,
  username: null,
  wagerPoints: 0,
  presets: [],
  selectedPreset: null,
  users: [],
};

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  let data = {};
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function show(viewId) {
  $$('#view-auth, #view-main').forEach((el) => el.classList.add('hidden'));
  $(`#${viewId}`).classList.remove('hidden');
}

function switchTab(group, name) {
  $$(`.tabs .tab[data-${group}]`).forEach((b) => b.classList.toggle('active', b.dataset[group] === name));
  if (group === 'tab') {
    $$('.tabpane').forEach((p) => p.classList.toggle('hidden', p.id !== `tab-${name}`));
    if (name === 'history') loadHistory();
    if (name === 'leaderboard') loadLeaderboard();
    if (name === 'wagers') loadWagers();
  } else if (group === 'authtab') {
    $('#form-login').classList.toggle('hidden', name !== 'login');
    $('#form-signup').classList.toggle('hidden', name !== 'signup');
  }
}

$$('.tabs .tab[data-tab]').forEach((btn) => btn.addEventListener('click', () => switchTab('tab', btn.dataset.tab)));
$$('.tabs .tab[data-authtab]').forEach((btn) => btn.addEventListener('click', () => switchTab('authtab', btn.dataset.authtab)));

async function refreshMe() {
  const data = await api('/api/me');
  state.loggedIn = data.loggedIn;
  if (data.loggedIn) {
    state.username = data.username;
    state.wagerPoints = data.wagerPoints;
    $('#header-user').textContent = `👤 ${data.username}`;
    $('#header-points').textContent = `${data.wagerPoints} pts`;
    $('#header-right').classList.remove('hidden');
    show('view-main');
    await loadPresets();
    await loadUsers();
  } else {
    $('#header-right').classList.add('hidden');
    show('view-auth');
  }
}

$('#form-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#login-error').textContent = '';
  try {
    await api('/api/login', {
      method: 'POST',
      body: JSON.stringify({
        username: $('#login-username').value,
        password: $('#login-password').value,
      }),
    });
    await refreshMe();
  } catch (err) {
    $('#login-error').textContent = err.message;
  }
});

$('#form-signup').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#signup-error').textContent = '';
  try {
    await api('/api/signup', {
      method: 'POST',
      body: JSON.stringify({
        username: $('#signup-username').value,
        password: $('#signup-password').value,
        ageConfirmed: $('#signup-age').checked,
      }),
    });
    await refreshMe();
  } catch (err) {
    $('#signup-error').textContent = err.message;
  }
});

$('#btn-logout').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' });
  await refreshMe();
});

// ---------- Log a drink ----------

async function loadPresets() {
  const data = await api('/api/drink-presets');
  state.presets = data.presets;
  const grid = $('#preset-grid');
  grid.innerHTML = '';
  state.presets.forEach((p) => {
    const btn = document.createElement('button');
    btn.className = 'preset-btn';
    btn.textContent = p.label;
    btn.dataset.id = p.id;
    btn.addEventListener('click', () => selectPreset(p.id));
    grid.appendChild(btn);
  });
}

function selectPreset(id) {
  state.selectedPreset = state.presets.find((p) => p.id === id);
  $$('.preset-btn').forEach((b) => b.classList.toggle('selected', b.dataset.id === id));
  const isCustom = id === 'custom';
  $('#custom-fields').classList.toggle('hidden', !isCustom);
  if (!isCustom) updatePreview();
  else {
    $('#preview').classList.add('hidden');
    $('#btn-log-drink').disabled = true;
  }
}

function currentVolumeAbv() {
  if (!state.selectedPreset) return null;
  if (state.selectedPreset.id === 'custom') {
    const vol = Number($('#custom-volume').value);
    const abv = Number($('#custom-abv').value);
    if (!vol || !abv) return null;
    return { volumeOz: vol, abvPercent: abv };
  }
  return { volumeOz: state.selectedPreset.volumeOz, abvPercent: state.selectedPreset.abvPercent };
}

function updatePreview() {
  const va = currentVolumeAbv();
  if (!va) {
    $('#preview').classList.add('hidden');
    $('#btn-log-drink').disabled = true;
    return;
  }
  const standard = Math.round(((va.volumeOz * (va.abvPercent / 100)) / 0.6) * 100) / 100;
  $('#preview').textContent = `≈ ${standard} standard drink${standard === 1 ? '' : 's'}`;
  $('#preview').classList.remove('hidden');
  $('#btn-log-drink').disabled = false;
}

['#custom-volume', '#custom-abv'].forEach((sel) => $(sel).addEventListener('input', updatePreview));

$('#btn-log-drink').addEventListener('click', async () => {
  $('#log-error').textContent = '';
  const va = currentVolumeAbv();
  if (!va || !state.selectedPreset) return;
  try {
    await api('/api/drinks', {
      method: 'POST',
      body: JSON.stringify({ drinkType: state.selectedPreset.label, volumeOz: va.volumeOz, abvPercent: va.abvPercent }),
    });
    $('#preview').textContent = '✅ Logged!';
    setTimeout(() => {
      $$('.preset-btn').forEach((b) => b.classList.remove('selected'));
      $('#custom-fields').classList.add('hidden');
      $('#preview').classList.add('hidden');
      $('#btn-log-drink').disabled = true;
      state.selectedPreset = null;
    }, 900);
    await refreshMe();
  } catch (err) {
    $('#log-error').textContent = err.message;
  }
});

// ---------- History ----------

async function loadHistory() {
  const data = await api('/api/drinks/history');
  const list = $('#history-list');
  if (data.entries.length === 0) {
    list.innerHTML = '<p class="note">No drinks logged yet.</p>';
    return;
  }
  list.innerHTML = data.entries
    .map((e) => {
      const when = new Date(e.logged_at).toLocaleString();
      return `<div class="list-row"><span>${e.drink_type} <span class="note">(${when})</span></span><span>${e.standard_drinks} std</span></div>`;
    })
    .join('');
}

// ---------- Leaderboard ----------

async function loadLeaderboard() {
  const data = await api('/api/leaderboard');
  const resetLocal = new Date(data.resetAt).toLocaleString();
  $('#leaderboard-reset').textContent = `Since ${resetLocal} (resets daily at 6:00 AM ET)`;
  const list = $('#leaderboard-list');
  if (data.leaderboard.length === 0) {
    list.innerHTML = '<p class="note">No drinks logged today yet.</p>';
    return;
  }
  list.innerHTML = data.leaderboard
    .map(
      (row, i) =>
        `<div class="list-row"><span><span class="rank">#${i + 1}</span>${row.username}${row.username === state.username ? ' (you)' : ''}</span><span>${row.totalStandardDrinks} std</span></div>`
    )
    .join('');
}

// ---------- Wagers ----------

async function loadUsers() {
  const data = await api('/api/users');
  state.users = data.users;
  const targets = $('#wager-targets');
  targets.innerHTML = state.users
    .map((u) => `<label><input type="checkbox" value="${u}" /> ${u}</label>`)
    .join('');
}

$('#form-wager').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#wager-error').textContent = '';
  const stake = Number($('#wager-stake').value);
  const condition = $('#wager-condition').value;
  const targets = $$('#wager-targets input:checked').map((i) => i.value);
  try {
    await api('/api/wagers', {
      method: 'POST',
      body: JSON.stringify({ stakePoints: stake, conditionText: condition, targetUsernames: targets }),
    });
    $('#form-wager').reset();
    await loadWagers();
  } catch (err) {
    $('#wager-error').textContent = err.message;
  }
});

function wagerActionsHtml(w) {
  const myPart = w.participants.find((p) => p.user_id === w.myUserId);
  const parts = [];
  if (w.status === 'pending' && myPart && myPart.accepted === null) {
    parts.push(`<button class="small" data-action="accept" data-id="${w.id}">Accept</button>`);
    parts.push(`<button class="small ghost" data-action="decline" data-id="${w.id}">Decline</button>`);
  }
  if (w.status === 'live') {
    const options = w.participants.map((p) => `<option value="${p.username}">${p.username}</option>`).join('');
    parts.push(
      `<select data-winner-select="${w.id}">${options}</select><button class="small" data-action="resolve" data-id="${w.id}">Report Winner</button>`
    );
  }
  return parts.join(' ');
}

async function loadWagers() {
  const data = await api('/api/wagers');
  const myUserId = data.myUserId;
  const list = $('#wagers-list');
  if (data.wagers.length === 0) {
    list.innerHTML = '<p class="note">No wagers yet.</p>';
    return;
  }
  list.innerHTML = data.wagers
    .map((w) => {
      w.myUserId = myUserId;
      const names = w.participants.map((p) => `${p.username}${p.accepted === false ? ' (declined)' : p.accepted ? '' : ' (pending)'}`).join(', ');
      const winnerLine = w.winner_username ? `<div class="note">Winner: ${w.winner_username}</div>` : '';
      return `
      <div class="wager-card">
        <div><strong>${w.proposer_username}</strong> wagers <strong>${w.stake_points} pts</strong>: ${escapeHtml(w.condition_text)}</div>
        <div class="wager-participants">Participants: ${names}</div>
        ${winnerLine}
        <span class="wager-status status-${w.status}">${w.status}</span>
        <div class="wager-actions">${wagerActionsHtml(w)}</div>
      </div>`;
    })
    .join('');
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

$('#wagers-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const id = btn.dataset.id;
  const action = btn.dataset.action;
  try {
    if (action === 'accept') await api(`/api/wagers/${id}/accept`, { method: 'POST' });
    else if (action === 'decline') await api(`/api/wagers/${id}/decline`, { method: 'POST' });
    else if (action === 'resolve') {
      const select = document.querySelector(`[data-winner-select="${id}"]`);
      await api(`/api/wagers/${id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ winnerUsername: select.value }),
      });
    }
    await loadWagers();
    await refreshMe();
  } catch (err) {
    alert(err.message);
  }
});

refreshMe();

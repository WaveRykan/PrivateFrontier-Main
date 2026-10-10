'use strict';
// TokenBlox Bot state: /setup set (support channel, staff_role, higher_ups_role) is never undone
// by a handler saving an older copy, other fields still save, and a damaged file is kept and
// never overwritten. Runs in a temporary folder; the real data/state.json is never touched.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbx-bot-state-'));
process.env.TOKENBLOX_BOT_DATA_DIR = dir;
const { loadState, saveState, guildConfig, addWarning, STATE_FILE } = require('../src/storage');
let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const G = '600000000000000001';
try {
  ok(path.dirname(STATE_FILE) === dir, 'test folder in use');
  // The owner's setup: Staff WS and Mod WS.
  let s = loadState();
  Object.assign(guildConfig(s, G), { supportChannelId: '700000000000000001', staffRoleId: '800000000000000001', higherUpsRoleId: '800000000000000002' });
  saveState(s, { setupGuildId: G });
  // A long handler loads the state, then waits for Discord …
  const stale = loadState();
  // … meanwhile the owner runs /setup set again (new staff role).
  const fresh = loadState(); guildConfig(fresh, G).staffRoleId = '800000000000000009'; saveState(fresh, { setupGuildId: G });
  // … and the handler saves its old copy, with a warning and a reopen room it created.
  addWarning(stale, G, '900000000000000001', { id: 'w1', reason: 'test' });
  guildConfig(stale, G).reopenRequestsChannelId = '700000000000000005';
  saveState(stale);
  const after = loadState();
  ok(guildConfig(after, G).staffRoleId === '800000000000000009' && guildConfig(after, G).higherUpsRoleId === '800000000000000002' && guildConfig(after, G).supportChannelId === '700000000000000001', 'an older copy never undoes /setup set');
  ok(guildConfig(after, G).reopenRequestsChannelId === '700000000000000005', 'other fields from the handler are saved');
  ok(Object.keys(after.warnings).length === 1, 'the handler\'s warning is saved');
  // Even a handler that cleared a setup field in memory cannot wipe it.
  const wipe = loadState(); guildConfig(wipe, G).staffRoleId = null; saveState(wipe);
  ok(guildConfig(loadState(), G).staffRoleId === '800000000000000009', 'a non-setup save cannot clear the staff role');
  // A damaged file is kept and never overwritten.
  const good = fs.readFileSync(STATE_FILE, 'utf8');
  fs.writeFileSync(STATE_FILE, good.slice(0, 40));
  const broken = loadState();
  ok(broken.damaged === true && fs.readdirSync(dir).some((f) => f.includes('.damaged-')), 'a damaged file is copied aside');
  assert.throws(() => saveState(broken), /damaged|could not be read/); checks++;
  ok(fs.readFileSync(STATE_FILE, 'utf8') === good.slice(0, 40), 'and not overwritten (roles can be restored)');
  fs.writeFileSync(STATE_FILE, good);
  ok(guildConfig(loadState(), G).staffRoleId === '800000000000000009', 'restored file reads normally');
  console.log('bot storage smoke passed (' + checks + ' checks)');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

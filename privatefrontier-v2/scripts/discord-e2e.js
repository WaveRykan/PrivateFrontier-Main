'use strict';
// Runs the Discord end-to-end test that lives with the bot (privatefrontier-bot/test), when the
// bot folder is next to this one. In a container that only has the website it is skipped.
const fs = require('fs');
const path = require('path');
// Runs both bot end-to-end tests one after another (each starts its own website copy).
const dir = path.join(__dirname, '..', '..', 'privatefrontier-bot', 'test');
if (!fs.existsSync(path.join(dir, 'discord-e2e.js'))) { console.log('privatefrontier-bot not found next to the website: Discord e2e skipped'); process.exit(0); }
const { execFileSync } = require('child_process');
for (const f of ['discord-e2e.js', 'discord-tournament-e2e.js']) execFileSync(process.execPath, [path.join(dir, f)], { stdio: 'inherit' });

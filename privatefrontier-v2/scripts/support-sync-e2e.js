'use strict';
// Runs the support sync end-to-end test that lives with the bot (privatefrontier-bot/test): the
// real website and the real bot (src/index.js) against a fake Discord server, for all nine ticket
// categories in both directions. Skipped when the bot folder is not next to this one (a container
// with only the website); the bot test itself skips when the bot's discord.js is not installed.
const fs = require('fs');
const path = require('path');
const file = path.join(__dirname, '..', '..', 'privatefrontier-bot', 'test', 'support-sync-e2e.js');
if (!fs.existsSync(file)) { console.log('privatefrontier-bot not found next to the website: support sync e2e skipped'); process.exit(0); }
require('child_process').execFileSync(process.execPath, [file], { stdio: 'inherit' });

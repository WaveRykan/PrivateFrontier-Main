'use strict';
// Runs the Discord end-to-end test that lives with the bot (privatefrontier-bot/test), when the
// bot folder is next to this one. In a container that only has the website it is skipped.
const fs = require('fs');
const path = require('path');
const file = path.join(__dirname, '..', '..', 'privatefrontier-bot', 'test', 'discord-e2e.js');
if (!fs.existsSync(file)) { console.log('privatefrontier-bot not found next to the website: Discord e2e skipped'); process.exit(0); }
require(path.join(path.dirname(file), 'storage-smoke.js'));
require(file);

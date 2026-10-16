'use strict';
// Makes a new owner approval secret for the payout signer (SIGNER_OWNER_TOTP_SECRET), on the
// owner's own computer. Prints the secret and an otpauth:// link to add it to an authenticator app
// as its own entry ("TokenBlox payout signer"), separate from the website's two-step codes.
// Put the secret only in the signer service's environment (Railway variable); never in chat,
// GitHub, the website's variables or a file in the repository.
//   node scripts/new-approval-secret.js
const { newSecret } = require('../src/totp');
const s = newSecret();
console.log('SIGNER_OWNER_TOTP_SECRET=' + s);
console.log('otpauth://totp/TokenBlox%20payout%20signer?secret=' + s + '&issuer=TokenBlox%20signer&digits=6&period=30');

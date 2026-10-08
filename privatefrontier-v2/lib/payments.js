// Payment, payout and identity providers (phase F4/F5). None is connected yet: TokenBlox has
// no written approval from any provider, so every check below says "not connected" and real
// money stays off (lib/financeAdmin.js launchChecklist).
function liveProviderConfigured() { return false; }
function payoutProviderConfigured() { return false; }
function kycProviderConfigured() { return false; }
module.exports = { liveProviderConfigured, payoutProviderConfigured, kycProviderConfigured };

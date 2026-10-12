'use strict';
// Read-only dry run of the Bitcoin payout checks against real Bitcoin data (no funds move, no
// keys, no TokenBlox data). Run it with the payout wallet's real address before switching
// Bitcoin payouts on, and again after the first real payout:
//
//   node scripts/btc-dryrun.js <payout wallet address>[,<second address>] [--tx <txid> --to <player address> --sats <n>]
//
// It reads both APIs (BTC_API_URL / BTC_API_URL_2, default mempool.space and blockstream.info)
// with GET requests only and reports:
//   - whether each address is valid and both APIs agree on its coins and history;
//   - how the wallet builds transactions: does change go back to the same address (Phantom keeps a
//     Native SegWit and a Taproot address, each with its own coins), does it signal RBF;
//   - payout wallet transactions that would block a "not sent" refund as unexplained (coins sent to
//     an address that is not listed);
//   - what a "not sent" snapshot would hold right now;
//   - with --tx, what the payout check would say about that transaction as a payout of --sats to --to.
const btc = require('../lib/btc');
const btcCheck = require('../lib/btcCheck');

(async () => {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
  const from = String(args[0] || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!from.length || from.some((a) => btc.addressProblem(a))) {
    console.error('Usage: node scripts/btc-dryrun.js <payout wallet address>[,<second>] [--tx <txid> --to <address> --sats <n>]');
    for (const a of from) if (btc.addressProblem(a)) console.error('  ' + a + ': ' + btc.addressProblem(a));
    process.exit(2);
  }
  const urls = [process.env.BTC_API_URL || 'https://mempool.space/api', process.env.BTC_API_URL_2 || 'https://blockstream.info/api'];
  const apis = urls.map((u) => btcCheck.api(u.replace(/\/+$/, '')));
  const addrs = from.map(btc.normalize);
  const kind = (a) => (/^bc1q/.test(a) ? 'Native SegWit (bc1q)' : /^bc1p/.test(a) ? 'Taproot (bc1p)' : /^3/.test(a) ? 'P2SH (3…)' : 'Legacy (1…)');
  const line = (s = '') => console.log(s);

  const tips = []; for (const a of apis) tips.push(await a.tip());
  line('Bitcoin tip: ' + tips.join(' / ') + (tips[0] === tips[1] ? ' (both APIs agree)' : ' (the APIs differ; checks wait until they agree)'));
  const since = Date.now() - 30 * 86400000;
  const histories = [];
  for (const [i, a] of apis.entries()) { const list = []; for (const addr of addrs) list.push(...await a.history(addr, since, 8).catch((e) => { line('  API ' + (i + 1) + ': ' + e.message); return []; })); histories.push(list); }
  for (const addr of addrs) {
    line(); line('Address ' + addr + ' — ' + kind(addr));
    const utxo = []; for (const a of apis) utxo.push(await a.utxos(addr));
    const key = (l) => l.map((u) => u.txid + ':' + u.vout + '=' + u.value).sort().join(',');
    line('  coins: ' + utxo[0].length + ' (' + utxo[0].reduce((s, u) => s + u.value, 0) + ' sats)' + (key(utxo[0]) === key(utxo[1]) ? ', same on both APIs' : ', DIFFERENT on the two APIs'));
    const sent = histories[0].filter((t) => t.vin.some((v) => btc.normalize(v.prevout?.scriptpubkey_address || '') === addr));
    line('  transactions in the last 30 days: ' + histories[0].filter((t) => t.vin.some((v) => btc.normalize(v.prevout?.scriptpubkey_address || '') === addr) || t.vout.some((o) => btc.normalize(o.scriptpubkey_address || '') === addr)).length + ', of which spending from it: ' + sent.length);
    for (const t of sent.slice(0, 10)) {
      const back = t.vout.filter((o) => btc.normalize(o.scriptpubkey_address || '') === addr).length;
      const listed = t.vout.filter((o) => addrs.includes(btc.normalize(o.scriptpubkey_address || ''))).length;
      const rbf = t.vin.some((v) => Number(v.sequence) < 0xfffffffe);
      line('    ' + t.txid.slice(0, 16) + '…  outputs ' + t.vout.length + ', change back to this address: ' + (back ? 'yes' : 'no') + (listed > back ? ' (to another listed address)' : '') + ', RBF signalled: ' + (rbf ? 'yes' : 'no') + (t.status?.confirmed ? '' : ', unconfirmed'));
    }
  }
  const same = histories[0].length === histories[1].length;
  line(); line('History on both APIs: ' + histories[0].length + ' / ' + histories[1].length + ' transactions' + (same ? '' : ' (they differ; the payout check waits until they agree)'));
  // Payout wallet transactions that send coins to an address that is not listed: each one would
  // block a "not sent" refund (no player, no recorded payouts in a dry run).
  const odd = btcCheck.unexplained(histories, addrs, '1BitcoinEaterAddressDontSendf59kuE', [], since);
  line('Transactions sending to unlisted addresses (would block a "not sent" refund if after a request): ' + odd.length);
  for (const o of odd.slice(0, 10)) line('  ' + o.txid.slice(0, 16) + '… → ' + o.to.join(', ') + ' (' + o.sats + ' sats)');
  const snap = new Set(); for (const a of apis) for (const addr of addrs) for (const u of await a.utxos(addr)) snap.add(u.txid + ':' + u.vout);
  line('A "not sent" snapshot now would hold ' + snap.size + ' coin(s); each must be spent with ' + btcCheck.minConfirmations() + ' confirmations (send them to the wallet\'s own address after the first check).');

  const txid = opt('--tx');
  if (txid) {
    const to = opt('--to'), sats = Number(opt('--sats'));
    if (!btcCheck.TXID.test(txid) || btc.addressProblem(to) || !Number.isSafeInteger(sats)) { console.error('--tx needs a 64-character txid, --to a valid address and --sats a whole number'); process.exit(2); }
    const txs = []; for (const a of apis) txs.push(await a.tx(txid));
    const r = btcCheck.checkClaim({ txs, tips, address: to, sats, fromAddrs: addrs, notBeforeMs: 0, minConf: btcCheck.minConfirmations() });
    line(); line('Payout check for ' + txid + ': ' + r.state.toUpperCase() + ' — ' + r.reason);
    if (r.detail) line('  inputs ' + r.detail.inputs.length + ', fee ' + r.detail.fee + ' sats, to the player ' + r.detail.toPlayerSats + ' sats' + (r.detail.confirmations != null ? ', ' + r.detail.confirmations + ' confirmations' : ''));
  }
  line(); line('Nothing was sent and nothing was stored: this script only reads public Bitcoin data.');
})().catch((e) => { console.error('Dry run failed: ' + String(e.message || e).replace(/https?:\/\/\S+/g, '[api]')); process.exit(1); });

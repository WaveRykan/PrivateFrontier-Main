// Country restrictions (docs/financial/FINANCIAL_SYSTEM.md section 12, phase F7).
//
// Where a player is comes only from trusted sources:
//   - Cloudflare's CF-IPCountry header, and only when the request really came through our
//     Cloudflare (security.edgeVerified: the X-TokenBlox-Edge secret matches). Never from a
//     header or form the visitor could set themselves.
//   - The country of residence the player declared (Settings), and later their verified
//     identity country (KYC).
// Money features need a known network country AND a declared residence, and the two must
// match; Tor ("T1"), unknown ("XX") or a missing country blocks money features (fail closed)
// but keeps the website itself reachable (owner setting). A VPN check is only a signal.
// Blocking a country never takes anything away: balances stay, and withdrawals and refunds
// that the law requires stay possible (see FEATURES.withdrawal and siteAllowedPath).

const LIST = 'AD:Andorra|AE:United Arab Emirates|AF:Afghanistan|AG:Antigua and Barbuda|AI:Anguilla|AL:Albania|AM:Armenia|AO:Angola|AQ:Antarctica|AR:Argentina|AS:American Samoa|AT:Austria|AU:Australia|AW:Aruba|AX:Åland Islands|AZ:Azerbaijan|BA:Bosnia and Herzegovina|BB:Barbados|BD:Bangladesh|BE:Belgium|BF:Burkina Faso|BG:Bulgaria|BH:Bahrain|BI:Burundi|BJ:Benin|BL:Saint Barthélemy|BM:Bermuda|BN:Brunei|BO:Bolivia|BQ:Caribbean Netherlands|BR:Brazil|BS:Bahamas|BT:Bhutan|BV:Bouvet Island|BW:Botswana|BY:Belarus|BZ:Belize|CA:Canada|CC:Cocos (Keeling) Islands|CD:DR Congo|CF:Central African Republic|CG:Congo|CH:Switzerland|CI:Côte d’Ivoire|CK:Cook Islands|CL:Chile|CM:Cameroon|CN:China|CO:Colombia|CR:Costa Rica|CU:Cuba|CV:Cape Verde|CW:Curaçao|CX:Christmas Island|CY:Cyprus|CZ:Czechia|DE:Germany|DJ:Djibouti|DK:Denmark|DM:Dominica|DO:Dominican Republic|DZ:Algeria|EC:Ecuador|EE:Estonia|EG:Egypt|EH:Western Sahara|ER:Eritrea|ES:Spain|ET:Ethiopia|FI:Finland|FJ:Fiji|FK:Falkland Islands|FM:Micronesia|FO:Faroe Islands|FR:France|GA:Gabon|GB:United Kingdom|GD:Grenada|GE:Georgia|GF:French Guiana|GG:Guernsey|GH:Ghana|GI:Gibraltar|GL:Greenland|GM:Gambia|GN:Guinea|GP:Guadeloupe|GQ:Equatorial Guinea|GR:Greece|GS:South Georgia and the South Sandwich Islands|GT:Guatemala|GU:Guam|GW:Guinea-Bissau|GY:Guyana|HK:Hong Kong|HM:Heard Island and McDonald Islands|HN:Honduras|HR:Croatia|HT:Haiti|HU:Hungary|ID:Indonesia|IE:Ireland|IL:Israel|IM:Isle of Man|IN:India|IO:British Indian Ocean Territory|IQ:Iraq|IR:Iran|IS:Iceland|IT:Italy|JE:Jersey|JM:Jamaica|JO:Jordan|JP:Japan|KE:Kenya|KG:Kyrgyzstan|KH:Cambodia|KI:Kiribati|KM:Comoros|KN:Saint Kitts and Nevis|KP:North Korea|KR:South Korea|KW:Kuwait|KY:Cayman Islands|KZ:Kazakhstan|LA:Laos|LB:Lebanon|LC:Saint Lucia|LI:Liechtenstein|LK:Sri Lanka|LR:Liberia|LS:Lesotho|LT:Lithuania|LU:Luxembourg|LV:Latvia|LY:Libya|MA:Morocco|MC:Monaco|MD:Moldova|ME:Montenegro|MF:Saint Martin|MG:Madagascar|MH:Marshall Islands|MK:North Macedonia|ML:Mali|MM:Myanmar|MN:Mongolia|MO:Macao|MP:Northern Mariana Islands|MQ:Martinique|MR:Mauritania|MS:Montserrat|MT:Malta|MU:Mauritius|MV:Maldives|MW:Malawi|MX:Mexico|MY:Malaysia|MZ:Mozambique|NA:Namibia|NC:New Caledonia|NE:Niger|NF:Norfolk Island|NG:Nigeria|NI:Nicaragua|NL:Netherlands|NO:Norway|NP:Nepal|NR:Nauru|NU:Niue|NZ:New Zealand|OM:Oman|PA:Panama|PE:Peru|PF:French Polynesia|PG:Papua New Guinea|PH:Philippines|PK:Pakistan|PL:Poland|PM:Saint Pierre and Miquelon|PN:Pitcairn Islands|PR:Puerto Rico|PS:Palestine|PT:Portugal|PW:Palau|PY:Paraguay|QA:Qatar|RE:Réunion|RO:Romania|RS:Serbia|RU:Russia|RW:Rwanda|SA:Saudi Arabia|SB:Solomon Islands|SC:Seychelles|SD:Sudan|SE:Sweden|SG:Singapore|SH:Saint Helena, Ascension and Tristan da Cunha|SI:Slovenia|SJ:Svalbard and Jan Mayen|SK:Slovakia|SL:Sierra Leone|SM:San Marino|SN:Senegal|SO:Somalia|SR:Suriname|SS:South Sudan|ST:São Tomé and Príncipe|SV:El Salvador|SX:Sint Maarten|SY:Syria|SZ:Eswatini|TC:Turks and Caicos Islands|TD:Chad|TF:French Southern Territories|TG:Togo|TH:Thailand|TJ:Tajikistan|TK:Tokelau|TL:Timor-Leste|TM:Turkmenistan|TN:Tunisia|TO:Tonga|TR:Türkiye|TT:Trinidad and Tobago|TV:Tuvalu|TW:Taiwan|TZ:Tanzania|UA:Ukraine|UG:Uganda|UM:U.S. Minor Outlying Islands|US:United States|UY:Uruguay|UZ:Uzbekistan|VA:Vatican City|VC:Saint Vincent and the Grenadines|VE:Venezuela|VG:British Virgin Islands|VI:U.S. Virgin Islands|VN:Vietnam|VU:Vanuatu|WF:Wallis and Futuna|WS:Samoa|XK:Kosovo|YE:Yemen|YT:Mayotte|ZA:South Africa|ZM:Zambia|ZW:Zimbabwe';
const COUNTRIES = LIST.split('|').map((x) => { const [code, name] = x.split(':'); return { code, name }; });
const NAME = new Map(COUNTRIES.map((c) => [c.code, c.name]));

// [key, label, is a money feature (fail closed), default allowed]
const FEATURES = [
  ['site', 'Website access', false, true],
  ['registration', 'New accounts', false, true],
  ['token_purchase', 'Buying Tokens', true, false],
  ['giftcard_purchase', 'Buying gift cards', true, false],
  ['giftcard_redeem', 'Redeeming gift cards', false, true],
  ['cash_match', 'Cash-prize matches', true, false],
  ['withdrawal', 'Withdrawals', true, false],
  ['tournaments', 'Tournaments', false, true],
  ['tips', 'Tips', false, true],
  ['giveaway_cash', 'Real-Money giveaways', true, false]
];
const FEATURE_KEYS = FEATURES.map(([k]) => k);
const MONEY = new Set(FEATURES.filter(([, , money]) => money).map(([k]) => k));
const DEFAULT = Object.fromEntries(FEATURES.map(([k, , , d]) => [k, d]));

function config(db) {
  const c = db.settings?.countries || {};
  return { byCountry: c.byCountry && typeof c.byCountry === 'object' ? c.byCountry : {}, unknownSite: c.unknownSite !== false };
}
// Is `feature` allowed in `code`? Unknown codes fall back to the defaults (money: blocked).
function allowed(db, code, feature) {
  if (!FEATURE_KEYS.includes(feature)) return false;
  const own = config(db).byCountry[code];
  if (own && typeof own[feature] === 'boolean') return own[feature];
  return DEFAULT[feature];
}
function anyCashCountry(db) { return COUNTRIES.some((c) => allowed(db, c.code, 'cash_match')); }
function anyCountryFor(db, feature) { return COUNTRIES.some((c) => allowed(db, c.code, feature)); }

// The network country, only from Cloudflare through the verified edge.
function networkCountry(req) {
  if (!req) return null;
  const security = require('./security');
  if (!security.edgeVerified(req)) return null;
  const raw = String(req.headers['cf-ipcountry'] || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(raw) || raw === 'XX' || raw === 'T1') return null;
  return NAME.has(raw) ? raw : null;
}
function residence(user) { const c = String(user?.residency?.code || ''); return NAME.has(c) ? c : null; }

// '' when allowed, otherwise the message to show. Records a risk signal on a mismatch.
// opts.storedCountry: for requests that do not come from the player's browser (Discord buttons),
// the country TokenBlox verified on the player's recent visits (location.checkStored) stands in
// for the connection's country. Every other rule stays the same.
function blockMessage(db, req, user, feature, opts = {}) {
  const label = (FEATURES.find(([k]) => k === feature) || [feature, feature])[1];
  const net = opts.storedCountry !== undefined ? (NAME.has(String(opts.storedCountry || '')) ? opts.storedCountry : null) : networkCountry(req);
  if (MONEY.has(feature)) {
    if (require('./sandbox').on()) return ''; // test money in development: country rules apply only to real money
    const home = residence(user);
    if (!net) return label + ' needs us to confirm your country, and we can’t right now (unknown location, Tor or a blocked lookup).';
    if (!home) return 'Set your country of residence in Settings first.';
    if (net !== home) {
      noteMismatch(db, user, net, home);
      return label + ' is only available from your country of residence (' + NAME.get(home) + '). If you are travelling, try again at home.';
    }
    if (!allowed(db, home, feature)) return label + ' is not available in ' + NAME.get(home) + '.';
    return '';
  }
  const code = net || residence(user);
  if (!code) return feature === 'site' && !config(db).unknownSite ? 'TokenBlox can’t confirm your country.' : '';
  return allowed(db, code, feature) ? '' : label + ' is not available in ' + NAME.get(code) + '.';
}
function noteMismatch(db, user, net, home) {
  if (!user) return;
  const recent = (user.countryMismatches || []).filter((x) => Date.now() - Date.parse(x.at) < 86400000);
  user.countryMismatches = [...recent, { net, home, at: new Date().toISOString() }].slice(-20);
  if (recent.length === 2) require('./security').logEvent(db, { type: 'finance_country_mismatch', severity: 'medium', userId: user.id, detail: '@' + user.username + ' tried money features from ' + net + ' while living in ' + home + ' (VPN or travel?).' });
}

// Paths that stay open in a country where the website is blocked: signing in, the legal
// pages, support, and the wallet so players can still withdraw or get refunds they are owed.
// Only the wallet page, the withdrawal steps and balance corrections are open there (not tips,
// gift card redeem, buying or order pages): /wallet, /wallet/withdraw, /wallet/withdrawals/...,
// /wallet/payout-method and /wallet/adjustments/adj_<id> (its appeal is sent to /support).
// Provider calls (bot API, payment webhooks, Kinguin's webhook) are not visitors.
function siteAllowedPath(pathname) {
  return /^\/(login|logout|auth\/|terms|privacy|rules|how-it-works|support|healthz|api\/bot\/|api\/payments\/webhook\/|styles\.css|app\.js|fonts\/|brand\/|bg\/)/.test(pathname)
    || /^\/wallet(\/withdraw|\/withdrawals\/.+|\/payout-method|\/adjustments\/adj_[a-f0-9]{16})?$/.test(pathname) || pathname === '/api/kinguin/webhook' || pathname === '/';
}

// Owner edits (route checks owner + two-step code). Codes not in the list are ignored.
function setRules(db, owner, codes, feature, allow) {
  if (!FEATURE_KEYS.includes(feature)) return { error: 'Choose a feature.' };
  const list = [...new Set((Array.isArray(codes) ? codes : [codes]).map((c) => String(c || '').toUpperCase()).filter((c) => NAME.has(c)))];
  if (!list.length) return { error: 'Choose at least one country.' };
  const cfg = config(db);
  const byCountry = { ...cfg.byCountry };
  const before = {};
  for (const c of list) { before[c] = allowed(db, c, feature); byCountry[c] = { ...(byCountry[c] || {}), [feature]: Boolean(allow) }; }
  db.settings.countries = { ...(db.settings.countries || {}), byCountry };
  require('./store').audit(db, { actorUserId: owner.id, action: 'country_rules_changed', targetType: 'settings', targetId: 'countries', before, after: { feature, allow: Boolean(allow), countries: list } });
  return { ok: true, count: list.length };
}
function setUnknownSite(db, owner, allow) {
  db.settings.countries = { ...(db.settings.countries || {}), unknownSite: Boolean(allow) };
  require('./store').audit(db, { actorUserId: owner.id, action: 'country_unknown_site', targetType: 'settings', targetId: 'countries', after: { allow: Boolean(allow) } });
  return { ok: true };
}

// Players set their country of residence; changing it again needs 30 days (staff can reset).
// A country TokenBlox set automatically (residency.auto) can be changed once without waiting.
function setResidence(db, user, code) {
  const c = String(code || '').toUpperCase();
  if (!NAME.has(c)) return { error: 'Choose your country.' };
  if (user.residency?.code === c && !user.residency?.auto) return { ok: true };
  const last = Date.parse(user.residency?.setAt || 0);
  if (last && !user.residency?.auto && Date.now() - last < 30 * 86400000) return { error: 'You can change your country of residence once every 30 days. Ask support if it is wrong.' };
  const before = user.residency || null;
  user.residency = { code: c, setAt: new Date().toISOString() };
  require('./store').audit(db, { actorUserId: user.id, action: 'residency_set', targetType: 'user', targetId: user.id, before, after: user.residency });
  return { ok: true };
}

// Owner decision (October 2026): a player who has not chosen a country gets the one their
// connection comes from, set automatically. Only a trusted country counts (networkCountry:
// Cloudflare through our edge; unknown, Tor and "XX" give nothing), so restrictions are never
// bypassed: the country checked is still the one the player connects from. An automatic
// country follows the connection until the player picks one themselves (residency.auto is then
// cleared). Returns true when the record changed; every change goes to the audit log.
function autoResidence(user, req, db = null) {
  const net = networkCountry(req);
  if (!user || !net || !NAME.has(net)) return false;
  const cur = user.residency;
  if (cur && cur.code && !cur.auto) return false;
  if (cur && cur.code === net) return false;
  user.residency = { code: net, setAt: new Date().toISOString(), auto: true };
  if (db) require('./store').audit(db, { actorUserId: null, action: 'residency_auto_set', targetType: 'user', targetId: user.id, before: cur || null, after: user.residency, meta: { source: 'network country' } });
  return true;
}

module.exports = { COUNTRIES, NAME, FEATURES, FEATURE_KEYS, MONEY, allowed, anyCashCountry, anyCountryFor, networkCountry, residence, blockMessage, siteAllowedPath, setRules, setUnknownSite, setResidence, autoResidence, config };

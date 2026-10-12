// Terms of Service and Privacy Policy. Linked from the footer of every page (never the
// sidebar) and readable without signing in. Owner decisions: operator "TokenBlox",
// law of England and Wales, minimum age 18, contact tokenbloxcontact@gmail.com.
const base = require('./html');
const { esc } = base;

const CONTACT = 'tokenbloxcontact@gmail.com';

function legalLayout({ user, title, eyebrow, intro, sections, active }) {
  const anchor = (s, i) => s.id || 's' + (i + 1);
  const toc = sections.map((s, i) => `<a href="#${anchor(s, i)}">${i + 1}. ${esc(s.title)}</a>`).join('');
  const body = sections.map((s, i) => `<section class="legal-section" id="${anchor(s, i)}"><h2><span>${i + 1}.</span> ${esc(s.title)}</h2>${s.html}</section>`).join('');
  const tabs = [['terms', '/terms', 'Terms of Service'], ['privacy', '/privacy', 'Privacy Policy'], ['rules', '/rules', 'Rules'], ['how', '/how-it-works', 'How it works']]
    .map(([key, href, label]) => `<a class="${active === key ? 'active' : ''}" href="${href}"${active === key ? ' aria-current="page"' : ''}>${label}</a>`).join('');
  return base.layout({ title, user, body: `<main class="${user ? 'app-shell' : 'access-shell legal-guest'} legal-shell">
    <header class="legal-head"><div class="eyebrow">${esc(eyebrow)}</div><h1>${esc(title)}</h1><nav class="legal-tabs" aria-label="Legal pages">${tabs}</nav>${intro ? `<p class="legal-intro">${intro}</p>` : ''}</header>
    <div class="legal-grid"><aside class="legal-toc" aria-label="On this page"><small>ON THIS PAGE</small>${toc}</aside><article class="legal-body">${body}<p class="legal-contact">Questions? Email <a href="mailto:${CONTACT}">${CONTACT}</a>.</p></article></div>
  </main>` });
}

const ul = (items) => `<ul>${items.map((x) => `<li>${x}</li>`).join('')}</ul>`;
const p = (text) => `<p>${text}</p>`;

function termsPage(user) {
  const sections = [
    { title: 'Who we are and these Terms', html:
      p('TokenBlox ("TokenBlox", "we", "us", "our") runs the TokenBlox website, its Discord server and the TokenBlox Discord bot (together, the "Service"). You can contact us at <a href="mailto:' + CONTACT + '">' + CONTACT + '</a>.') +
      p('These Terms of Service ("Terms") are a legally binding agreement between you and TokenBlox. By signing in, creating a match, joining a tournament or otherwise using the Service, you confirm that you have read, understood and accepted these Terms, our <a href="/privacy">Privacy Policy</a> and our <a href="/rules">Rules</a>. If you do not agree, do not use the Service.') },
    { title: 'Who can use TokenBlox', html:
      p('To use the Service you must:') + ul([
        'be at least <b>18 years old</b>;',
        'have a Discord account in good standing and be a verified member of the TokenBlox Discord server;',
        'be legally allowed to use a service like this where you live, and follow all laws that apply to you;',
        'not have been banned from TokenBlox before (unless we have agreed in writing to let you back).'
      ]) + p('We do not ask for identity documents as a normal step to use TokenBlox. We may ask you to confirm your age or identity where a law, a payment provider or a specific compliance requirement makes it necessary. If you do not, or if we reasonably believe you are under 18, we may suspend or close your account and cancel any Tokens or items on it.') },
    { title: 'Your account', html: ul([
      'You sign in with Discord. Each person may have <b>one</b> TokenBlox account. Creating, using or controlling more than one account is not allowed.',
      'You must not sell, lend, share, transfer or let anyone else use your account. You are responsible for everything that happens on it, so keep your Discord account secure and tell us straight away if you think someone else has accessed it.',
      'Any game account you link (for example Roblox) must belong to you. You must not link someone else\'s account.',
      'Your Discord username updates automatically. You can change your display name once every 7 days. Your TokenBlox username can only be changed by staff; ask through Support.',
      'We may refuse, change or remove any username or display name that is offensive, misleading, impersonates someone, or breaks these Terms.'
    ]) },
    { title: 'Tokens and virtual items', html:
      ul([
        'Tokens, profile items (avatars, titles, borders), VIP membership and anything else you get on TokenBlox ("Virtual Items") are a <b>limited, personal, revocable licence</b> to use inside the Service. They are not money, e-money, a deposit, an investment or property, and you do not own them.',
        'Tokens <b>cannot be withdrawn, cashed out or exchanged for money or cryptocurrency</b>, and Virtual Items cannot be sold, traded or transferred outside the Service. You can spend Tokens inside the Service, including on third-party gift cards in the Gift card store, some of which carry cryptocurrency value: that is a purchase of a product, not a withdrawal. Any attempt to buy, sell or trade Tokens, items or accounts for money or anything else outside TokenBlox is prohibited and may lead to a permanent ban.',
        'All Token spending (match entries, shop purchases, VIP, tips) is <b>final and non-refundable</b>, except where TokenBlox refunds an entry under its match rules or where the law requires a refund.',
        'We may correct any balance, ledger entry or item that was credited by mistake, through a bug, through fraud or in breach of these Terms, even if you have already used it.',
        'Buying Tokens, cash-prize matches and withdrawals of Real Money winnings are covered by separate terms that you accept before using them: <a href="/terms/money/payments">Payments, Tokens and gift cards</a>, <a href="/terms/money/cash">Cash-prize matches</a> and <a href="/terms/money/withdrawals">Withdrawals</a>. Where they differ from these Terms on those features, they apply.',
        'If your account is closed or banned, all Virtual Items on it are cancelled with no compensation, unless the law says otherwise.'
      ]) },
    { title: 'Matches, tournaments and fees', html: ul([
      'When you create or join a match, your entry is locked until the match is settled, cancelled or refunded. The winning side receives the pool minus the platform fee shown on the match before you join (currently 10%).',
      'You must follow the <a href="/rules">Rules</a>, including the game rules shown inside each match, the host server rules and all timers. Missing a timer can mean forfeiting the match.',
      'Results are decided by the captains\' reports. If reports conflict, the evidence process in the Rules applies. <b>Staff decisions are final.</b>',
      'We may review any match or tournament at any time, before or after it ends. If we find cheating, collusion, account sharing, a bug, a wrong report or anything suspicious, we may change the result, void the match, cancel or reverse payouts and prizes, and take action against the accounts involved.',
      'Tournament formats, prizes, schedules and rules are shown on each tournament and may be changed or cancelled by staff, for example if too few players check in.',
      'We may change fees, entry limits, timers and match settings. Changes never affect a match that has already started.'
    ]) },
    { title: 'Shop, VIP and tips', html: ul([
      'Shop items are bought with Tokens and go straight into your profile. Items are cosmetic and give no advantage in matches. We may change prices, rotate featured items and retire items from sale; items you already own stay yours while your account is in good standing.',
      'VIP lasts 30 days from purchase and does not renew automatically. VIP perks are listed in the Shop and may change. Losing access to the Service for breaking these Terms also ends VIP with no refund.',
      'Tips move Tokens from one player to another. They need VIP, are limited per day, and are final once sent. Tipping to move Tokens between your own accounts, to pay for anything outside TokenBlox, or to get around a restriction is prohibited.'
    ]) },
    { title: 'Fair play and things you must not do', html: p('You must not:') + ul([
      'cheat, exploit bugs, use hacks, scripts, macros or third-party tools that give an unfair advantage;',
      'collude with opponents, fix or throw matches, or "win trade";',
      'use more than one account, share an account, or play on someone else\'s account;',
      'submit false results or fake, edited or misleading evidence;',
      'harass, threaten, bully, dox or discriminate against anyone, or post hateful, sexual or illegal content;',
      'impersonate staff, another player or any other person;',
      'buy, sell or trade Tokens, items or accounts outside the Service, or advertise doing so;',
      'scrape, overload, attack, reverse-engineer or try to get unauthorised access to the Service or other accounts;',
      'encourage or help anyone else to break these Terms or the Rules.'
    ]) },
    { title: 'What we can do if rules are broken', html:
      p('If we reasonably believe you have broken these Terms or the Rules, we may, with or without notice: warn you; restrict chat, matches, tournaments, the shop or tips; reverse results, payouts and prizes; remove Tokens or Virtual Items gained through the breach; suspend your account for a period; or permanently ban you and any linked accounts.') +
      p('If you think we got it wrong, contact Support within 14 days. A different staff member will review it where possible. Our decision after review is final.') },
    { title: 'Roblox, Discord and other services', html: ul([
      'TokenBlox is an independent community service. It is <b>not affiliated with, endorsed by or sponsored by Roblox Corporation, Discord Inc., Twitch Interactive or X Corp.</b> Roblox, Discord, Twitch and X are trademarks of their owners.',
      'Using those services is also governed by their own terms. You are responsible for following them.',
      'We are not responsible for those services, their outages, changes, bans or decisions, or anything that happens inside a game. If a game or platform outage affects a match, staff will decide the outcome under the Rules.'
    ]) },
    { title: 'The Service is provided "as is"', html:
      p('We work hard to keep TokenBlox running fairly and securely, but the Service is provided <b>"as is" and "as available"</b>. We do not promise that it will always be available, error-free, secure or that any data will be kept forever. We may change, pause or stop any part of the Service, add or remove games, or carry out maintenance at any time.') },
    { title: 'Our content and your content', html: ul([
      'The TokenBlox name, logo, design, Token coin, artwork, text and software belong to TokenBlox or its licensors. You may not copy or reuse them without our written permission.',
      'You keep ownership of what you post (for example chat messages, evidence and ticket replies), but you give TokenBlox a free, worldwide licence to store, display, use and share it to run, moderate and improve the Service and to deal with disputes.'
    ]) },
    { title: 'Limits on our liability', html:
      p('Nothing in these Terms limits or excludes our liability for death or personal injury caused by our negligence, for fraud or fraudulent misrepresentation, or for anything else that cannot be limited or excluded under the law of England and Wales. Your legal rights as a consumer are not affected.') +
      p('Subject to that:') + ul([
        'we are not liable for any loss of Tokens, Virtual Items, match results, rankings, data or opportunities, or for any loss caused by other players, third-party services, outages, bugs or events outside our reasonable control;',
        'we are not liable for any indirect or consequential loss, or for any loss of profit, revenue, business or goodwill;',
        'our total liability to you for everything arising out of or in connection with the Service is limited to the greater of <b>£50</b> or the amount you paid directly to TokenBlox in the 12 months before the claim.'
      ]) },
    { title: 'Your responsibility to us', html:
      p('To the extent the law allows, you agree to cover any losses, costs (including reasonable legal costs) and claims that TokenBlox suffers because you broke these Terms, the Rules or the law, or because of anything posted or done through your account.') },
    { title: 'Closing your account', html:
      p('You can stop using TokenBlox at any time and ask us to close your account through Support or by email. We may suspend or close your account under section 8, or if we stop running the Service. Sections 4, 8, 9, 11, 12, 13, 15 and 16 continue to apply after your account is closed.') },
    { title: 'Changes to these Terms', html:
      p('We may update these Terms from time to time, for example when we add features or when the law changes. The date at the top shows the latest version. For important changes we will tell you on the website or by notification before they take effect. If you keep using the Service after a change takes effect, you accept the updated Terms. If you do not agree, stop using the Service and ask us to close your account.') },
    { title: 'Law and disputes', html:
      p('Please contact us first; most problems can be solved quickly through Support. These Terms, and any dispute or claim arising out of or in connection with them or the Service (including non-contractual disputes), are governed by the <b>law of England and Wales</b>. The courts of England and Wales have jurisdiction, except that if you live in Scotland or Northern Ireland you may also bring proceedings in your local courts.') },
    { title: 'General', html: ul([
      'These Terms, the Privacy Policy and the Rules are the entire agreement between you and TokenBlox about the Service and replace anything said before.',
      'If any part of these Terms is found to be invalid or unenforceable, the rest stays in full effect.',
      'If we do not enforce a right straight away, we can still enforce it later.',
      'We may transfer our rights and obligations under these Terms to another organisation. You may not transfer yours.',
      'No one other than you and TokenBlox has any right to enforce these Terms under the Contracts (Rights of Third Parties) Act 1999.'
    ]) }
  ];
  return legalLayout({ user, title: 'Terms of Service', eyebrow: 'LEGAL', active: 'terms', sections,
    intro: 'Plain-English summary: you must be 18+, have one account, play fair and follow staff decisions. Tokens and items are for use on TokenBlox only: they cannot be withdrawn or cashed out, and they are non-refundable. Buying Tokens, cash-prize matches and withdrawing winnings have their own terms.' });
}

function privacyPage(user) {
  const sections = [
    { title: 'Who we are', html:
      p('This Privacy Policy explains what personal data TokenBlox ("we", "us") collects when you use the TokenBlox website, Discord server and Discord bot, why we use it, and your rights. TokenBlox is the <b>data controller</b> for this data under the UK General Data Protection Regulation ("UK GDPR") and the Data Protection Act 2018. Contact: <a href="mailto:' + CONTACT + '">' + CONTACT + '</a>.') },
    { title: 'What we collect', html:
      p('<b>From Discord when you sign in:</b> your Discord user ID, username, display name, avatar and whether you are a verified member of the TokenBlox Discord server.') +
      p('<b>From accounts you choose to link:</b> for Roblox, the Roblox account you verified with Bloxlink in our Discord server (we send Bloxlink your Discord user ID to look it up, then read the public Roblox user ID, username, display name and avatar from Roblox); for Twitch, your Twitch user ID and username; for X, your X user ID, username, display name and profile picture link. We never receive your passwords for these services.') +
      p('<b>What you give us:</b> your display name, region, platform, settings and preferences, match chat messages, evidence links, support tickets and replies, reports about other players, and anything you send us by email.') +
      p('<b>What happens on TokenBlox:</b> matches, results, ratings, achievements, tournaments, teams, Token transactions, shop purchases, VIP, tips, referrals, notifications and moderation history.') +
      p('<b>Technical data:</b> your IP address, browser and device type, sign-in sessions, the pages and actions you use, and dates and times. We use IP addresses mainly for security and to detect several accounts playing from the same connection.') +
      p('We do not collect payment card details, and we do not knowingly collect data about anyone under 18.') },
    { title: 'Why we use it and our legal basis', html: ul([
      '<b>To provide the Service</b> (contract): signing you in, running matches, tournaments, Token balances, the shop, VIP, tips, notifications and support.',
      '<b>To keep TokenBlox fair and safe</b> (legitimate interests): preventing cheating, multiple accounts, collusion, fraud and abuse; same-connection checks; rate limits; investigating disputes and reports; enforcing our Terms.',
      '<b>To improve the Service</b> (legitimate interests): fixing bugs and understanding which features are used.',
      '<b>To meet legal obligations</b> (legal obligation): for example responding to lawful requests from authorities and keeping records the law requires.',
      '<b>Discord DMs and optional messages</b> (consent or legitimate interests): you can turn Discord DMs off at any time in Settings → Notification preferences.'
    ]) },
    { title: 'Automated checks', html:
      p('Some safety checks run automatically, such as blocking a match between two accounts on the same internet connection, expiring matches nobody joins and limiting how fast requests can be sent. These checks can stop an action, but they do not make decisions with legal or similarly significant effects on you, and you can always ask staff to review your case through Support.') },
    { title: 'What other players can see', html:
      p('Your TokenBlox username, display name, avatar and profile items, rank, rating, statistics, match and tournament history, achievements, VIP badge and linked Roblox username are visible to other signed-in players. Your Discord ID can be copied from your player card. Private player markers are only visible to the person who made them. Streamer Mode lets you hide some details on your own screen.') },
    { title: 'Who we share data with', html:
      p('We <b>never sell</b> your personal data. We only share it with:') + ul([
        'service providers who host and run TokenBlox for us (for example hosting and storage providers), under contracts that protect your data;',
        'Discord, to run the Discord bot, ticket rooms and DMs;',
        'Roblox, Twitch or X, only when you choose to link an account;',
        'professional advisers such as lawyers and accountants;',
        'the police, regulators or courts when the law requires it, or to protect the rights, safety or property of TokenBlox, our players or others;',
        'a buyer or successor if TokenBlox is ever reorganised, merged or sold.'
      ]) },
    { title: 'International transfers', html:
      p('Some of our providers (including Discord) may process data outside the UK. When that happens we rely on UK adequacy regulations or appropriate safeguards such as the UK International Data Transfer Agreement or Addendum.') },
    { title: 'How long we keep data', html: ul([
      'Account and profile data: while your account is open, and deleted or anonymised within 90 days after it is closed, except as below.',
      'Token transactions, match results, tournament results and moderation and anti-fraud records: up to 6 years, so we can deal with disputes, prevent banned players from returning and meet legal obligations.',
      'Support tickets and match chat: up to 2 years.',
      'Security logs, including IP addresses: up to 12 months.'
    ]) },
    { title: 'Your rights', html:
      p('Under UK data protection law you have the right to: access a copy of your data; correct data that is wrong; ask us to delete your data; restrict or object to how we use it; receive your data in a portable format; and withdraw consent where we rely on consent. Some rights have legal exceptions, for example we may keep records needed to prevent fraud or comply with the law.') +
      p('To use your rights, email <a href="mailto:' + CONTACT + '">' + CONTACT + '</a> from, or mentioning, your Discord username. We may need to confirm it is you. We reply within one month and it is free.') +
      p('If you are unhappy with how we handle your data, please contact us first. You can also complain to the UK Information Commissioner\'s Office (ICO) at <a href="https://ico.org.uk" target="_blank" rel="noopener">ico.org.uk</a> or on 0303 123 1113.') },
    { title: 'Security', html:
      p('We protect your data with encrypted connections, limited staff access, sign-in sessions that can be revoked, security headers, rate limits and audit logs of staff actions. No online service can be completely secure, so please keep your Discord account secure and tell us immediately if you notice anything suspicious.') },
    { title: 'Cookies', html:
      p('TokenBlox only uses <b>essential cookies</b>: a session cookie that keeps you signed in, and a short-lived security cookie used while you link a Twitch or X account. We do not use advertising or tracking cookies, so no cookie choices are needed. Your browser may also store small settings, such as a remembered filter, on your own device.') },
    { title: 'Children', html:
      p('TokenBlox is only for people aged 18 and over. If we learn that we hold data about someone under 18, we will close the account and delete the data unless we must keep it for legal or safety reasons. If you think a child is using TokenBlox, please contact us.') },
    { title: 'Changes to this policy', html:
      p('We may update this Privacy Policy. The date at the top shows the latest version, and we will tell you on the website or by notification about important changes.') }
  ];
  return legalLayout({ user, title: 'Privacy Policy', eyebrow: 'LEGAL', active: 'privacy', sections,
    intro: 'Plain-English summary: we use your Discord and linked-account details to run TokenBlox and keep it fair. We never sell your data, and you can ask to see or delete it any time.' });
}

// How it works: the fourth Legal tab, opened from the Home cards (owner request, October 2026:
// reachable inside Legal only, never from the menu, sidebar or footer). A plain overview that
// only states what the Terms and Rules already say; they stay the binding documents.
function howItWorksPage(user) {
  return legalLayout({ user, title: 'How TokenBlox works', eyebrow: 'Legal', active: 'how',
    intro: 'A short overview of how TokenBlox works. The <a href="/terms">Terms of Service</a>, <a href="/privacy">Privacy Policy</a> and <a href="/rules">Rules</a> are the binding documents; where this page differs, they apply.',
    sections: [
      { id: 'verify', title: 'Getting verified', html: ul([
        'TokenBlox is for players aged 18 or older.',
        'You sign in with your Discord account and must be a member of the TokenBlox Discord server.',
        'Before you can play, you link your Roblox account through Bloxlink. Your TokenBlox username follows your Roblox username.',
        'Each person may have one TokenBlox account. Accounts may not be shared.',
        'TokenBlox does not ask for identity documents as a normal step. It may ask you to confirm your age or identity where a law, a payment provider or a specific compliance requirement makes it necessary.']) },
      { id: 'play', title: 'Matches and tournaments', html: ul([
        'You can create or join 1v1 and 2v2 matches, and register for tournaments while registration is open.',
        'Matches are played on the host\'s Roblox private server. The match room shows who the host is.',
        'Each side reports the result in the match room. Disputed results are reviewed by staff.',
        'The <a href="/rules">Rules</a> apply to every match and tournament.']) },
      { id: 'tokens', title: 'Tokens and prizes', html: ul([
        'Tokens are added to your balance after a match or tournament result is confirmed.',
        'Staff may hold, review or correct a result while a match is disputed or under review.',
        'Tokens are for use on TokenBlox and are governed by the <a href="/terms">Terms of Service</a>.',
        'Some features depend on your location and may not be available everywhere.']) },
      { id: 'fair', title: 'Fair play', html: ul([
        'Cheating, exploiting, match fixing and account sharing are not allowed. The full list is in the <a href="/rules">Rules</a>.',
        'TokenBlox reviews matches and accounts and may act under the Rules and the Terms of Service, including reversing results or restricting accounts.']) },
      { id: 'disputes', title: 'Disputes and support', html: ul([
        'If something goes wrong in a match, press Call staff in the match room.',
        'Staff review the evidence and decide the match. Keep your recording until the match is settled.',
        'For anything else, open a ticket on the Support page.']) },
      { id: 'about', title: 'About this page', html: ul([
        'This page is a general overview. The Terms of Service, Privacy Policy and Rules are the binding documents; where this page differs, they apply.',
        'TokenBlox may update this page at any time.']) }
    ] });
}

module.exports = { termsPage, privacyPage, howItWorksPage, legalLayout, CONTACT };

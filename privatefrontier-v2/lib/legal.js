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
const ol = (items) => `<ol>${items.map((x) => `<li>${x}</li>`).join('')}</ol>`;
const p = (text) => `<p>${text}</p>`;

function termsPage(user) {
  const sections = [
    { title: 'Who we are and these Terms', html:
      p('TokenBlox ("TokenBlox", "we", "us", "our") runs the TokenBlox website, its Discord server and the TokenBlox Discord bot (together, the "Service"). You can contact us at <a href="mailto:' + CONTACT + '">' + CONTACT + '</a>.') +
      p('These Terms of Service ("Terms") are a legally binding agreement between you and TokenBlox. By signing in, creating a match, joining a tournament or otherwise using the Service, you confirm that you have read, understood and accepted these Terms, our <a href="/privacy">Privacy Policy</a> and our <a href="/rules">Rules</a>. If you do not agree, do not use the Service.') },
    { title: 'Who can use TokenBlox', html:
      p('To use the Service you must:') + ul([
        'be at least <b>18 years old</b>, or the age of majority where you live if that is higher;',
        'have a Discord account in good standing and be a verified member of the TokenBlox Discord server;',
        'be legally allowed to use a service like this where you live, and follow all laws that apply to you. TokenBlox sets its country rules per country only, not per state or province, so a feature being open in your country does not mean it is allowed everywhere in it;',
        'not have been banned from TokenBlox before (unless we have agreed in writing to let you back).'
      ]) + p('We do not ask for identity documents or your date of birth as a normal step to use TokenBlox, but we cannot promise that we will never ask. We may ask you to confirm your age or identity where a law, a payment provider or a specific compliance requirement makes it necessary, for example:') + ul([
        'when we reasonably believe you may be under 18;',
        'when a payment, a withdrawal or account activity is unusual, is linked to a chargeback or suspected fraud, or reaches a level at which a law or a payment provider requires checks;',
        'when an authority or a court lawfully asks, or to settle a dispute about who owns an account or its balance.'
      ]) + p('If you do not provide what is needed, or it cannot be checked, the affected payment, withdrawal or feature is not approved and may stay on hold. If we reasonably believe you are under 18, we may suspend or close your account; balances are then handled as described in "Suspensions, bans and your balance".') },
    { title: 'Your account', html: ul([
      'You sign in with Discord. Each person may have <b>one</b> TokenBlox account. Creating, using or controlling more than one account is not allowed.',
      'You must not sell, lend, share, transfer or let anyone else use your account. You are responsible for everything that happens on it, so keep your Discord account secure and tell us straight away if you think someone else has accessed it.',
      'Any game account you link (for example Roblox) must belong to you. You must not link someone else\'s account.',
      'Your Discord username updates automatically. You can change your display name once every 7 days. Once you link Roblox, your TokenBlox username is your Roblox username and follows it; until then, only staff can change it.',
      'We may refuse, change or remove any username or display name that is offensive, misleading, impersonates someone, or breaks these Terms.'
    ]) },
    { title: 'Tokens and virtual items', html:
      ul([
        'Tokens, profile items (avatars, titles, borders), VIP membership and anything else you get on TokenBlox ("Virtual Items") are a <b>limited, personal, revocable licence</b> to use inside the Service. They are not money, e-money, a deposit, an investment or property, and you do not own them.',
        'Tokens are sold at a fixed price (1 Token = $1), but a Token\'s fixed purchase price does not make every Token balance cash-redeemable. Tokens <b>cannot be withdrawn, cashed out or exchanged for money or cryptocurrency</b>, and Virtual Items cannot be sold, traded or transferred outside the Service. You can spend Tokens inside the Service, including on third-party gift cards in the Gift card store, some of which carry cryptocurrency value: that is a purchase of a product, not a withdrawal. Any attempt to buy, sell or trade Tokens, items or accounts for money or anything else outside TokenBlox is prohibited and may lead to a permanent ban.',
        'Real Money (cash-prize winnings and Real Money awards from TokenBlox) is not a Virtual Item: it is recorded separately and can be withdrawn under the <a href="/terms/money/withdrawals">Withdrawal terms</a>.',
        'All spending of Tokens or Real Money on TokenBlox (match entries, shop purchases, VIP, tips) is <b>final</b> if you change your mind. This does not affect refunds under the match rules, the fixes described in "Refunds" below, or any right you have under the law.',
        'We may correct any Token balance, ledger entry or item that was credited by mistake, through a bug, through fraud or in breach of these Terms, even if you have already used it, always with a visible correction entry. Real Money winnings are not taken back this way: winnings under review stay on hold.',
        'Buying Tokens, cash-prize matches and withdrawals of Real Money winnings are covered by separate terms that you accept before using them: <a href="/terms/money/payments">Payments, Tokens and gift cards</a>, <a href="/terms/money/cash">Cash-prize matches</a> and <a href="/terms/money/withdrawals">Withdrawals</a>. Where they differ from these Terms on those features, they apply.',
        'If your account is suspended, banned or closed, what happens to the Tokens, items and Real Money on it is described in "Suspensions, bans and your balance" below.'
      ]) },
    { title: 'Refunds', html:
      p('Purchases of Tokens, gift cards, shop items and VIP are final if you change your mind. This does not limit any right you have under the consumer law where you live, and it does not apply to problems on our side: a payment taken twice, a payment that added no Tokens, an item or gift card that was not delivered, a gift card code that does not work, or a technical error. Those are put right as described in the <a href="/terms/money/payments">Payments terms</a>, by delivering what you paid for, returning the Tokens, or returning the payment.') +
      p('Some of this happens automatically (for example, a gift card that could not be delivered is not charged or is refunded). Everything else is handled by hand: open a Support ticket in the "Payment / Withdrawal" category with your order ID. Cash-match entries are returned in the same form when a match is cancelled or declared a no-contest, and a withdrawal that is rejected or fails returns the money to your balance. If TokenBlox closes for good, "If TokenBlox closes" below applies instead of this section.') },
    { title: 'Matches, tournaments and fees', html: ul([
      'When you create or join a match, your entry is locked (a 2v2 teammate\'s entry locks when they press Ready, unless their captain pays it) until the match is settled, cancelled or refunded. The winning side receives the pool minus the platform fee shown on the match before you join (currently 10%).',
      'You must follow the <a href="/rules">Rules</a>, including the game rules shown inside each match, the host server rules and all timers. Missing a timer can mean forfeiting the match.',
      'Results are decided by the captains\' reports. If reports conflict, the evidence process in the Rules applies; the Rules also say what happens when a player disconnects, does not join, misses the Ready check or does not answer a result. A staff decision on a regular match can be appealed once by each player, within 48 hours (see "Appeals").',
      'We may review any match or tournament at any time, before or after it ends. If we find cheating, collusion, account sharing, a bug, a wrong report or anything suspicious, we may, after a documented review, change the result, void the match, hold winnings, correct Token prizes and take action against the accounts involved.',
      'Tournament formats, prizes, schedules and rules are shown on each tournament and may be changed or cancelled by staff, for example if too few players check in.',
      'We may change fees, entry limits, timers and match settings. Changes never affect a match that has already started.'
    ]) },
    { title: 'Shop, VIP and tips', html: ul([
      'Shop items are bought with Tokens (or Real Money where offered) and go straight into your profile. Items are cosmetic and give no advantage in matches. We may change prices, rotate featured items and retire items from sale; items you already own stay yours while your account is in good standing.',
      'VIP lasts the period shown in the Shop (currently 30 days). It renews only if you switch on automatic renewal; the price is then taken from your wallet each period until you switch it off. VIP perks are listed in the Shop and may change. Losing access to the Service for breaking these Terms also ends VIP with no refund.',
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
      p('If you think we got it wrong, you can appeal (see "Appeals").') },
    { title: 'Suspensions, bans and your balance', html: ul([
      '<b>A suspension</b> blocks your account until its end date or, if none is set, until staff lift it, or until it is overturned on appeal. <b>A ban</b> blocks your account until it is overturned on appeal. While you are blocked you cannot sign in, play, register for tournaments, buy, spend, tip, enter giveaways or request withdrawals.',
      '<b>A restriction</b> is lighter: you can still sign in, but you cannot create or join matches or challenges, register for tournaments, buy shop items or VIP, send tips, use Real Money (cash-prize matches and withdrawals) or enter giveaways until it ends or is lifted.',
      'A suspension, ban or restriction does not by itself take away legitimate balances. Purchased Tokens, Real Money winnings and their history stay recorded, and nothing is erased or confiscated automatically.',
      'Tokens and items gained through fraud, cheating or another breach can be removed after a documented review, with a visible correction entry in your history. Real Money winnings under review stay on hold and cannot be withdrawn; Real Money already released is not taken back automatically. Legitimate purchased balances and winnings are reviewed separately.',
      'The owner can pay legitimately won Real Money of a banned, suspended or restricted account, or of a player whose country does not allow withdrawals, to the payout address saved on it, where paying them is legally permitted, through the normal payout steps and limits (see the <a href="/terms/money/withdrawals">Withdrawal terms</a>). Settling money never lifts a ban, suspension or restriction or restores access. A suspended or restricted player can also withdraw again once the block ends or is lifted.',
      'Balance changes and staff decisions are recorded in the audit log. Balances are never changed silently.'
    ]) },
    { title: 'Appeals', html: ul([
      '<b>Match decisions</b> (regular matches): each player in the match can appeal a staff decision once, from the match page, within <b>48 hours</b> of the time the decision was made. A staff member who did not make the decision reviews it. While the appeal is open, the Real Money winnings from that match stay on hold. If the decision is overturned, only the owner applies the change, while the winnings are still on hold; otherwise the appeal is closed with a reason. A result changed after an appeal is final. If no staff member can review a decision independently (for example when the owner plays in the match), it cannot be appealed on the site: contact Support or email us.',
      '<b>Bans and suspensions:</b> appeal on the appeal page, <b>tokenblox.site/appeal</b>: sign in with Discord there (it also works while you are banned from the TokenBlox Discord server). It covers a blocked or suspended TokenBlox account and a ban from the Discord server. You can have one open appeal of each kind; after a rejection you can appeal the same again <b>7 days</b> later. A staff member other than the one who banned or suspended you decides it and always gives a reason. If the appeal page does not work for you, email us.',
      '<b>Other decisions</b> (for example tournament results, restrictions, warnings or a withdrawal hold): contact Support within 14 days, and a different staff member reviews it where possible.',
      'Each person can appeal a match or other decision once (ban and suspension appeals follow the rule above). The evidence, reasons, times, outcome and the staff involved are recorded, and you are told the outcome and the reason. After the review, the decision stays as decided.',
      'Money corrections are separate from appeals: if a balance, payment or payout was wrong, you can ask Support to correct it even after the appeal deadline. A balance correction TokenBlox makes can be disputed within 30 days of its notice.'
    ]) },
    { title: 'Roblox, Discord and other services', html: ul([
      'TokenBlox is an independent community service. It is <b>not affiliated with, endorsed by or sponsored by Roblox Corporation, Discord Inc., Twitch Interactive or X Corp.</b> Roblox, Discord, Twitch and X are trademarks of their owners.',
      'TokenBlox uses NOWPayments as its cryptocurrency payment provider for supported cryptocurrency purchases (purchases made before October 2026 went through Plisio). Those payments are also subject to NOWPayments\' terms and to the requirements of the cryptocurrency network used. The buyer pays every cryptocurrency payment fee (NOWPayments\' service fee and the network fees), on top of the price. Gift card brands shown in the Gift card store belong to their owners.',
      'Using those services is also governed by their own terms. You are responsible for following them.',
      'We are not responsible for those services, their outages, changes, bans or decisions, or anything that happens inside a game. If a game or platform outage affects a match, staff will decide the outcome under the Rules. If TokenBlox itself is offline or restarting for more than a few seconds, the Ready, open-match, result, no-show, proof and no-result timers of matches are extended by the time it was down, and a scheduled tournament whose check-in was running starts later by the same time.'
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
    { title: 'If TokenBlox closes', html:
      p('If TokenBlox permanently shuts down, this section applies instead of the usual rule that purchases are final, and TokenBlox will:') + ol([
        'stop accepting new Token purchases and cash-match entries;',
        'stop creating new financial obligations;',
        'complete or cancel outstanding matches appropriately;',
        'resolve outstanding disputes;',
        'calculate each player\'s legitimate unused purchased balance and eligible winnings;',
        'separate legitimate funds from promotional, fraudulent, reversed or disputed balances;',
        'publish a clear refund and claim process, how to contact us, and the deadlines that apply;',
        'return or settle money legally owed through supported, lawful payment methods;',
        'keep the records needed for reconciliation, claims, tax and other legal requirements.'
      ]) + p('There is no automatic "refund everyone" step: every amount is checked against the records before anything is paid.') },
    { title: 'Closing your account', html:
      p('You can stop using TokenBlox at any time. There is no self-service account closure yet: ask us through Support or by email and we close it by hand. Withdraw any Real Money you can withdraw first, and ask Support about anything left. We may suspend or close your account under "What we can do if rules are broken", or if we stop running the Service (see "If TokenBlox closes"). Closing an account does not erase records we must keep (see the <a href="/privacy">Privacy Policy</a>). The sections on Tokens and virtual items, refunds, rule breaks, suspensions and balances, appeals, our content and yours, liability, your responsibility to us, and law and disputes continue to apply after your account is closed.') },
    { title: 'Changes to these Terms', html:
      p('We may update these Terms from time to time, for example when we add features or when the law changes. For important changes we will tell you on the website or by notification before they take effect. The money terms show a version number, and you accept a new version before your next money action. If you keep using the Service after a change takes effect, you accept the updated Terms. If you do not agree, stop using the Service and ask us to close your account.') },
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
    intro: 'Plain-English summary: you must be 18+, have one account and play fair. Tokens and items are for use on TokenBlox only and cannot be withdrawn or cashed out; purchases are final if you change your mind, without limiting your legal rights. Only Real Money (cash-prize winnings and Real Money awards) can be withdrawn. Staff decisions can be appealed. Buying Tokens, cash-prize matches and withdrawing winnings have their own terms.' });
}

function privacyPage(user) {
  const sections = [
    { title: 'Who we are', html:
      p('This Privacy Policy explains what personal data TokenBlox ("we", "us") collects when you use the TokenBlox website, Discord server and Discord bot, why we use it, who receives it, how long we keep it and your choices. TokenBlox decides how and why this data is used. Which data protection laws apply depends on where you and TokenBlox are; where a law such as the UK GDPR or the EU GDPR applies, you have the rights it gives you (see "Your rights"). Contact: <a href="mailto:' + CONTACT + '">' + CONTACT + '</a>.') },
    { title: 'What we collect', html:
      p('<b>From Discord when you sign in:</b> your Discord user ID (which also shows when your Discord account was created), username, display name, avatar, whether you are a member of the TokenBlox Discord server and the roles you have there.') +
      p('<b>From accounts you choose to link:</b> for Roblox, the Roblox account you verified with Bloxlink in our Discord server (we send Bloxlink your Discord user ID to look it up, then read the public Roblox user ID, username, display name, avatar and account creation date from Roblox); for Twitch, your Twitch user ID and username; for X, your X user ID, username, display name, profile picture link and account creation date. We never receive your passwords for these services.') +
      p('<b>What you give us:</b> your display name, region, platform, country of residence, settings and preferences, match chat messages, evidence links and files you upload, support tickets and replies (including files posted in your Discord ticket room, which are copied to the website), appeals, reports about other players, and anything you send us by email.') +
      p('<b>Payments, gift cards and withdrawals:</b> your orders (amounts, the cryptocurrency chosen and the payment provider\'s invoice, payment and transaction references), your Token and Real Money transactions, gift cards you buy (codes are stored encrypted), the cryptocurrency payout addresses you save, your withdrawals and their blockchain transaction IDs, and each time you accept the money terms (with the version and the IP address used). Cryptocurrency payments and payouts are recorded on public blockchains by design; TokenBlox cannot change or delete them there.') +
      p('<b>What happens on TokenBlox:</b> matches, results, ratings, achievements, tournaments, teams, shop purchases, VIP, tips, referrals, giveaways, notifications, moderation history and staff actions.') +
      p('<b>Location and technical data:</b> your IP address, the country your connection comes from (provided by our network provider, Cloudflare), browser and device type, sign-in sessions, the pages and actions you use, and dates and times. If you have not chosen a country of residence, it is set from your connection\'s country until you choose one. We use IP addresses and connection countries for security, to detect several accounts on the same connection, for rate limits and to apply country rules; a money action from a different country than your residence (for example through a VPN or while travelling) is logged as a risk signal.') +
      p('We do not collect payment card details or your wallet\'s private keys, we do not ask for identity documents as a normal step, and we do not knowingly collect data about anyone under 18.') },
    { title: 'Why we use it', html: ul([
      '<b>To provide the Service:</b> signing you in, running matches, tournaments, Token and Real Money balances, purchases, gift cards, withdrawals, the shop, VIP, tips, giveaways, notifications and support.',
      '<b>To keep TokenBlox fair and safe:</b> preventing cheating, multiple accounts, collusion, fraud, chargebacks, money laundering and abuse; same-connection checks; rate limits; country rules; investigating disputes, appeals and reports; enforcing our Terms.',
      '<b>To keep records:</b> financial and moderation records needed for balances, disputes, claims, tax and other legal requirements.',
      '<b>To improve the Service:</b> fixing bugs and understanding which features are used.',
      '<b>To meet legal obligations:</b> for example responding to lawful requests from authorities.',
      '<b>Discord DMs and optional messages:</b> you can turn Discord DMs off at any time in Settings → Notification preferences.'
    ]) + p('Where a law asks for a legal basis, we rely on our contract with you (to provide the Service), our legitimate interests (fairness, safety and improvement), legal obligations (records and lawful requests) and, for optional messages, your consent or our legitimate interests.') },
    { title: 'Automated checks', html:
      p('Some checks run automatically: blocking a match between accounts on the same connection, expiring matches nobody joins, rate limits, country rules that switch features off in some countries, a payment hold after a refund or chargeback, and risk holds on unusual cash-prize matches or withdrawals. When an account is banned, the internet addresses it used are blocked for players too, and new accounts are refused when the Discord account is too new or too many accounts were created from one connection in a day. These checks can stop or hold an action until staff look at it. You can always ask staff to review your case through Support, or by email if you are blocked by mistake (for example on a shared connection).') },
    { title: 'What other players can see', html:
      p('Your TokenBlox username, display name, avatar and profile items, rank, rating, statistics, match and tournament history, achievements, VIP badge and the Roblox, Twitch and X accounts you link are visible to other signed-in players, and some of it (for example the leaderboard and tournament pages) to visitors who are not signed in. Your Discord ID can be copied from your player card. Your balances, payments, payout addresses and withdrawals are never shown to other players. Private player markers are only visible to the person who made them. Streamer Mode lets you hide some details on your own screen.') },
    { title: 'Staff access', html:
      p('Staff see only what their role allows. For example, only the owner sees full payout addresses and other staff see them shortened, and gift card codes are shown only to the player who bought them and, for codes staff created, to the owner and the staff member who made them. Staff actions on accounts and money are recorded in an audit log.') },
    { title: 'Who we share data with', html:
      p('We <b>never sell</b> your personal data. We only share it with:') + ul([
        'service providers who host and run TokenBlox for us: Railway (hosting and storage) and Cloudflare (network security and delivery, which sees IP addresses and requests);',
        'Discord, to run sign-in, the Discord bot, ticket rooms and DMs;',
        'Bloxlink and Roblox when you link Roblox, and Twitch or X when you link those accounts;',
        'NOWPayments, the cryptocurrency payment provider for supported cryptocurrency purchases, which receives the order details needed to take your payment (what you give NOWPayments directly is covered by its own privacy policy); Plisio, which handled cryptocurrency purchases before October 2026, keeps the records of those payments;',
        'blockchain services (Ethereum network providers, Bitcoin block explorers and Helius for the Solana network) that we ask about public transaction IDs and addresses to check payments and payouts;',
        'gift card suppliers such as Kinguin, which receive the order details needed to supply a card you buy;',
        'professional advisers such as lawyers and accountants;',
        'the police, regulators or courts when the law requires it, or to protect the rights, safety or property of TokenBlox, our players or others;',
        'a buyer or successor if TokenBlox is ever reorganised, merged or sold.'
      ]) },
    { title: 'International transfers', html:
      p('Our providers (for example Discord, Cloudflare, Railway and NOWPayments) process data in several countries, including outside the UK and the EU. Where data protection law requires safeguards for these transfers, we rely on the transfer terms these providers offer.') },
    { title: 'How long we keep data', html: ul([
      'TokenBlox does not yet delete accounts automatically on a fixed schedule. Account, profile, match and support data are kept while your account exists and while they may be needed for a dispute, a claim or fraud prevention.',
      'Financial records (purchases, Token and Real Money transactions, gift cards, withdrawals, payouts and terms acceptances), moderation records and audit logs are kept for as long as the law requires and as long as they may be needed for reconciliation, claims or tax, including after an account is closed. We do not delete them on request where we must keep them.',
      'Some data is removed automatically: notifications 24 hours after they are sent, sign-in sessions when they expire, security events beyond the most recent 3,000, and backups (hourly backups after 3 days, daily backups after 30 days).',
      'There is no self-service deletion yet. When you ask us by email to delete your data, we handle it by hand: we close the account and remove your personal details (names, Discord name and avatar, linked account names and pictures, IP and location history and preferences). We keep your Discord ID and the IDs of linked accounts (so they cannot be used to get around a block), country of residence, payout addresses and the records we must keep (payments, balances, withdrawals, terms acceptances, match and ticket records and moderation history), and we tell you what we keep and why. Backup copies expire within 30 days.'
    ]) },
    { title: 'Your rights', html:
      p('Depending on the law that applies to you, you may have the right to: access a copy of your data; correct data that is wrong; ask us to delete your data; restrict or object to how we use it; receive your data in a portable format; and withdraw consent where we rely on consent. Some rights have legal exceptions, for example we may keep records needed to prevent fraud or comply with the law.') +
      p('To use your rights, email <a href="mailto:' + CONTACT + '">' + CONTACT + '</a> from, or mentioning, your Discord username. We may need to confirm it is you. We aim to reply within one month, free of charge.') +
      p('If you are unhappy with how we handle your data, please contact us first. You can also complain to the data protection authority where you live; in the UK that is the Information Commissioner\'s Office (ICO) at <a href="https://ico.org.uk" target="_blank" rel="noopener">ico.org.uk</a>.') },
    { title: 'Security', html:
      p('We protect your data with encrypted connections, role-based staff access, sign-in sessions that can be revoked, two-step codes for sensitive owner actions, encrypted gift card codes, security headers, rate limits and audit logs of staff actions. No online service can be completely secure, so please keep your Discord account secure and tell us immediately if you notice anything suspicious.') },
    { title: 'Cookies', html:
      p('TokenBlox only uses <b>essential cookies</b>; we do not use advertising or tracking cookies, so no cookie choices are needed:') + ul([
        '<b>pf_session</b>: keeps you signed in; it lasts up to about 400 days and is renewed while you use the site (staff sign-ins end after at most 7 days);',
        '<b>pf_oauth_state</b> and <b>pf_oauth_next</b>: used for 10 minutes while you sign in with Discord (security check and the page to return to);',
        '<b>pf_link</b>: used for 10 minutes while you link a Twitch or X account;',
        '<b>pf_referral</b>: remembers a referral link you opened, for 7 days;',
        '<b>pf_appeal</b>: your Discord name and ID, signed, for one hour, only on the appeal page (tokenblox.site/appeal).'
      ]) + p('Your browser may also store small settings, such as a remembered filter, on your own device.') },
    { title: 'Children', html:
      p('TokenBlox is only for people aged 18 and over. If we learn that we hold data about someone under 18, we will block the account and delete or anonymise its data by hand, unless we must keep it for legal or safety reasons. If you think a child is using TokenBlox, please contact us.') },
    { title: 'Changes to this policy', html:
      p('We may update this Privacy Policy, and we will tell you on the website or by notification about important changes.') }
  ];
  return legalLayout({ user, title: 'Privacy Policy', eyebrow: 'LEGAL', active: 'privacy', sections,
    intro: 'Plain-English summary: we use your Discord and linked-account details, and your payment and payout records, to run TokenBlox and keep it fair. We never sell your data. You can ask to see your data or ask us to delete it, but we must keep some records (for example financial records) where the law requires.' });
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
        'Prizes are added after a match or tournament result is confirmed: Tokens for Token matches and tournaments, Real Money for cash-prize matches (held for at least 3 days first).',
        'Staff may hold, review or correct a result while a match is disputed or under review.',
        'Tokens are for use on TokenBlox and cannot be withdrawn. Real Money (cash-prize winnings and Real Money awards) can be withdrawn under the <a href="/terms/money/withdrawals">Withdrawal terms</a>. The <a href="/terms">Terms of Service</a> cover both.',
        'Some features depend on your location and may not be available everywhere.']) },
      { id: 'fair', title: 'Fair play', html: ul([
        'Cheating, exploiting, match fixing and account sharing are not allowed. The full list is in the <a href="/rules">Rules</a>.',
        'TokenBlox reviews matches and accounts and may act under the Rules and the Terms of Service, including reversing results or restricting accounts.']) },
      { id: 'disputes', title: 'Disputes and support', html: ul([
        'If something goes wrong in a match, press Call staff in the match room.',
        'Staff review the evidence and decide the match. Keep your recording until the match is settled.',
        'If you disagree with a staff decision, you can appeal once from the match page within 48 hours (tournament matches: through Support).',
        'For anything else, open a ticket on the Support page.']) },
      { id: 'about', title: 'About this page', html: ul([
        'This page is a general overview. The Terms of Service, Privacy Policy and Rules are the binding documents; where this page differs, they apply.',
        'TokenBlox may update this page at any time.']) }
    ] });
}

module.exports = { termsPage, privacyPage, howItWorksPage, legalLayout, CONTACT };

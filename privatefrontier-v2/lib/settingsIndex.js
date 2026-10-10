// Everything a player (or staff member) can set or change, for the settings search in the
// footer. Each entry is [label, where it lives, link, extra words people might type].
// Staff entries only appear for staff whose role allows that area.
const roles = require('./roles');

const PLAYER = [
  ['Display name', 'Settings → Identity', '/settings#identity', 'name nickname change rename'],
  ['VIP name style', 'Settings → Identity (VIP)', '/settings#identity', 'gold shine ice flame aurora colour color username vip'],
  ['TokenBlox username', 'Settings → Identity', '/settings#identity', 'user name change ask staff'],
  ['Platform (PC / Mobile)', 'Settings → Match preferences', '/settings#preferences', 'pc mobile device console'],
  ['Main region', 'Settings → Match preferences', '/settings#preferences', 'eu na me europe america middle east server'],
  ['Other regions you accept', 'Settings → Match preferences', '/settings#preferences', 'acceptable region'],
  ['Maximum entry per match', 'Settings → Match preferences', '/settings#preferences', 'limit tokens budget max entry'],
  ['Roblox account', 'Settings → Connections', '/settings#connections', 'link unlink game account roblox bloxlink verify'],
  ['Twitch account', 'Settings → Connections', '/settings#connections', 'link stream twitch'],
  ['X (Twitter) account', 'Settings → Connections', '/settings#connections', 'link x twitter social'],
  ['Discord account', 'Settings → Connections', '/settings#connections', 'discord sign in login'],
  ['Sign out other devices', 'Settings → Sessions', '/settings#sessions', 'logout session devices security'],
  ['Notification settings', 'Settings → Notifications', '/settings#notifications', 'alerts inbox notifications'],
  ['Match notifications', 'Settings → Notifications', '/settings#notifications', 'alerts matches'],
  ['Support notifications', 'Settings → Notifications', '/settings#notifications', 'tickets alerts'],
  ['Team notifications', 'Settings → Notifications', '/settings#notifications', 'teams alerts'],
  ['Tournament notifications', 'Settings → Notifications', '/settings#notifications', 'tournaments alerts'],
  ['Announcements', 'Settings → Notifications', '/settings#notifications', 'news alerts'],
  ['Discord DMs', 'Settings → Notifications', '/settings#notifications', 'direct messages discord bot'],
  ['Streamer mode', 'Settings → Streamer mode', '/settings/streamer', 'stream obs hide privacy'],
  ['Hide balance (streamer)', 'Settings → Streamer mode', '/settings/streamer', 'tokens privacy'],
  ['Hide username (streamer)', 'Settings → Streamer mode', '/settings/streamer', 'privacy name'],
  ['Hide match details (streamer)', 'Settings → Streamer mode', '/settings/streamer', 'privacy code'],
  ['Avatar', 'Profile → Customize', '/profile?customize=1', 'picture icon look'],
  ['Title', 'Profile → Customize', '/profile?customize=1', 'newbie badge'],
  ['Border', 'Profile → Customize', '/profile?customize=1', 'frame'],
  ['Randomize look', 'Profile → Customize', '/profile?customize=1', 'random'],
  ['Create match', 'Matches → Create match', '/matches/create', 'new match entry first to region platform private public spectators'],
  ['First to (3+2 = win by 2)', 'Matches → Create match', '/matches/create', 'rounds score win by'],
  ['Private match / who can join', 'Matches → Create match', '/matches/create', 'private public code friends'],
  ['Join by code', 'Matches → Join by code', '/matches/code', 'private code friend invite'],
  ['Match presets', 'Matches → Create match', '/matches/create', 'saved favourite favorite quick match'],
  ['Stickers', 'Shop → Stickers', '/shop?tab=stickers', 'chat meme emoji'],
  ['Reset Stats', 'Shop → Profile tools', '/shop?tab=tools', 'wins losses fresh start'],
  ['Reset Earnings', 'Shop → Profile tools', '/shop?tab=tools', 'profit money'],
  ['Reset All', 'Shop → Profile tools', '/shop?tab=tools', 'fresh start'],
  ['Unlink Game Account', 'Shop → Profile tools', '/shop?tab=tools', 'roblox change account'],
  ['Streak Shield', 'Shop → Profile tools', '/shop?tab=tools', 'win streak protect'],
  ['VIP perks', 'VIP', '/vip', 'membership gold priority tips gifts giveaways'],
  ['Send a tip', 'Wallet pop-up → Tip (VIP)', '/wallet#tokens-tip', 'tokens gift money'],
  ['Buy Tokens', 'Wallet pop-up → Buy', '/wallet#tokens-buy', 'buy coins balance request'],
  ['Redeem a gift card', 'Wallet pop-up → Redeem', '/wallet#tokens-redeem', 'code voucher'],
  ['Gift card store', 'Gift cards', '/gift-cards', 'steam xbox playstation amazon netflix discord nitro bitcoin crypto buy'],
  ['My gift cards', 'Gift cards → My gift cards', '/gift-cards/mine', 'codes bought'],
  ['Transactions', 'Wallet → Transactions', '/transactions', 'history ledger money'],
  ['Giveaways', 'Giveaways', '/giveaways', 'free tokens win'],
  ['Teams (2v2)', 'Teams', '/teams', 'teammate squad'],
  ['Referrals', 'Referrals', '/referrals', 'invite friends link'],
  ['Support ticket', 'Support', '/support', 'help problem report'],
  ['Rules', 'Rules', '/rules', 'game general'],
  ['Terms of Service', 'Terms', '/terms', 'legal'],
  ['Privacy Policy', 'Privacy', '/privacy', 'data legal']
];

const STAFF = [
  ['Maintenance switches', 'Admin → Platform', '/admin/platform', 'pause maintenance', 'platform'],
  ['Shop & VIP prices', 'Admin → Platform → Shop & VIP', '/admin/platform#shop-settings', 'price vip reset unlink sticker streak shield matches at once', 'platform'],
  ['Discord verified role at sign-in', 'Admin → Platform → Sign-in & matches', '/admin/platform#play-settings', 'login verified role', 'platform'],
  ['Hide opponents until ready', 'Admin → Platform → Sign-in & matches', '/admin/platform#play-settings', 'hidden names', 'platform'],
  ['First to choices', 'Admin → Platform → Sign-in & matches', '/admin/platform#play-settings', 'win by 3+2', 'platform'],
  ['Match timers', 'Admin → Platform', '/admin/platform', 'timeout ready result expire', 'platform'],
  ['Games and game rules', 'Admin → Platform → Games', '/admin/platform#games', 'rules game', 'platform'],
  ['Announcements', 'Admin → Platform', '/admin/platform', 'news publish', 'announcements'],
  ['Roles and permissions', 'Admin → Roles', '/admin/roles', 'admin mod owner staff money', 'roles'],
  ['Owner window', 'Admin → Owner window', '/admin/activity', 'activity reverse undo decisions', 'owner_activity'],
  ['Gift cards', 'Admin → Gift cards', '/admin/gift-cards', 'codes', 'gift_cards'],
  ['Gift card store', 'Admin → Gift card store', '/admin/gift-store', 'stock codes pictures', 'gift_store'],
  ['Giveaways (staff)', 'Giveaways', '/giveaways', 'create draw', 'giveaways'],
  ['Tournaments (staff)', 'Admin → Tournaments', '/admin/tournaments', 'create templates', 'tournaments'],
  ['Players', 'Admin → Players', '/admin/players', 'ban suspend tokens vip notes', 'admin_panel'],
  ['Linked accounts (staff)', 'Admin → Players → open a player → Linked accounts', '/admin/players', 'disconnect block timeout roblox twitch x connect unlink', 'connections'],
  ['Support queue', 'Admin → Support', '/admin/support', 'tickets', 'support'],
  ['Audit log', 'Admin → Audit log', '/admin/audit', 'history', 'audit'],
  ['Security', 'Admin → Security', '/admin/security', 'hack attack protection firewall waf ddos rate limit block ip backup restore integrity ledger dupe duplicate alerts monitoring', 'security'],
  ['Backups', 'Admin → Security → Backups', '/admin/security#backups', 'backup restore download data loss', 'security'],
  ['Blocked addresses', 'Admin → Security', '/admin/security#blocked', 'ip block unblock firewall', 'security'],
  ['Sign-in protection', 'Admin → Security → Settings', '/admin/security#security-settings', 'discord account age new accounts bots spam staff idle timeout', 'security']
];

function indexFor(db, user) {
  const out = PLAYER.map(([label, where, href, words]) => ({ label, where, href, words }));
  if (user?.isAdmin) for (const [label, where, href, words, perm] of STAFF) if (roles.can(db, user, perm)) out.push({ label, where, href, words, staff: true });
  return out;
}

module.exports = { indexFor };

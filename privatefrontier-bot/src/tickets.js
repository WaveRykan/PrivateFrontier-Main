'use strict';
// Ticket helpers for TokenBlox Bot (owner decisions, October 2026), kept apart from index.js so
// they can be tested without a Discord connection.
const fs = require('fs');
const path = require('path');

// A TokenBlox match link: this site's own address and /matches/mat_…, nothing else.
function siteHosts(websiteUrl) {
  const hosts = new Set(['tokenblox.site', 'www.tokenblox.site']);
  try {
    const h = new URL(String(websiteUrl || '')).hostname.toLowerCase();
    if (h) { const bare = h.replace(/^www\./, ''); hosts.add(h); hosts.add(bare); hosts.add('www.' + bare); }
  } catch {}
  return hosts;
}
function validMatchLink(value, websiteUrl) {
  try {
    const url = new URL(String(value || '').trim());
    return ['http:', 'https:'].includes(url.protocol) && siteHosts(websiteUrl).has(url.hostname.toLowerCase()) && /^\/matches\/mat_[a-f0-9]{6,40}\/?$/.test(url.pathname);
  } catch {
    return false;
  }
}

// Which Discord messages belong to a ticket conversation: only messages in a ticket room
// (ticket-, resolved- or emergency- text rooms) or an old ticket thread; the website then checks
// that the room is linked to a ticket. Messages anywhere else (#general and every other channel)
// are never sent to the website.
function isTicketConversation({ isText = false, isThread = false, name = '' } = {}) {
  return Boolean(isThread) || (Boolean(isText) && /^(ticket|resolved|emergency)-/.test(String(name || '')));
}

// The three ticket queue rooms are for staff only: @everyone cannot see them; the staff role,
// the higher-ups role and the bot can. Only these entries are changed; every other permission
// on the room stays as the server set it. Each entry is [id, permissions, 'role' | 'member'], in
// the order to apply them: the bot first and @everyone last, so the bot never locks itself out.
function queueRoomOverwrites({ everyoneId, staffRoleId, higherUpsRoleId, botId }) {
  const staff = { ViewChannel: true, ReadMessageHistory: true };
  const list = [];
  if (botId) list.push([botId, { ViewChannel: true, SendMessages: true, EmbedLinks: true, ReadMessageHistory: true }, 'member']);
  if (staffRoleId) list.push([staffRoleId, staff, 'role']);
  if (higherUpsRoleId && higherUpsRoleId !== staffRoleId) list.push([higherUpsRoleId, staff, 'role']);
  list.push([everyoneId, { ViewChannel: false }, 'role']);
  return list.filter(([id]) => /^\d{10,30}$/.test(String(id || '')));
}

// What the bot already posted for the website, kept across restarts (data/sent.json), so a
// restart between posting and the website's acknowledgement never posts the same thing twice:
// `messages` are website replies posted into a ticket room, `cards` are queue cards, `appeals`
// are ban appeal review cards.
function sentLog(dataDir, { limit = 2000, maxAgeMs = 7 * 86400000 } = {}) {
  const file = path.join(dataDir, 'sent.json');
  const read = () => {
    try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return { messages: v.messages || {}, cards: v.cards || {}, appeals: v.appeals || {}, dms: v.dms || {} }; }
    catch { return { messages: {}, cards: {}, appeals: {}, dms: {} }; }
  };
  const write = (v) => {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(v));
    fs.renameSync(tmp, file);
  };
  const prune = (box) => {
    const now = Date.now();
    const keys = Object.keys(box).filter((k) => now - Number(box[k]?.at || 0) <= maxAgeMs);
    return Object.fromEntries(keys.slice(-limit).map((k) => [k, box[k]]));
  };
  return {
    get(kind, key) { return read()[kind]?.[key] || null; },
    remember(kind, key, info = {}) { const v = read(); v[kind] = prune({ ...v[kind], [key]: { ...info, at: Date.now() } }); write(v); },
    forget(kind, key) { const v = read(); if (v[kind] && v[kind][key]) { delete v[kind][key]; write(v); } }
  };
}

module.exports = { siteHosts, validMatchLink, isTicketConversation, queueRoomOverwrites, sentLog };

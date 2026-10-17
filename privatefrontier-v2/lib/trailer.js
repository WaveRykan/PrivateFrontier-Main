// Trailer Mode (owner request, October 2026). One owner-only switch, shown in Admin → Platform
// and in the Owner window, both saving db.settings.trailerMode. While it is on, every visitor
// except the owner gets one full-screen page: "Coming soon...." with the trailer playing on a
// loop. The owner keeps the normal website and can preview the trailer page. Off: nothing changes.
// ON by default: the live database, which has never had the setting, gets it ON when it loads
// (lib/store.js normalizeDb); the owner's own choice is saved and always wins after that.
//
// The video is the owner's own file, served from disk (never uploaded through the site):
// media/TokenBlox_Trailer_v11_4K.mp4 next to server.js (TokenBlox_Trailer_v11_4K, the same 4K
// 60 fps cut at about 13 Mbit/s so it fits in git and streams on phones), or TRAILER_VIDEO_FILE.
const fs = require('fs');
const path = require('path');
const { CSP_MARK } = require('./csp');

const VIDEO_URL = '/trailer/TokenBlox_Trailer_v11_4K.mp4';
const DEFAULT_FILE = path.join(__dirname, '..', 'media', 'TokenBlox_Trailer_v11_4K.mp4');
const videoFile = () => process.env.TRAILER_VIDEO_FILE || DEFAULT_FILE;
const videoReady = () => { try { return fs.statSync(videoFile()).isFile(); } catch { return false; } };

const isOn = (db) => db?.settings?.trailerMode?.enabled === true;

// While it is on, these still work for everyone: signing in (so the owner can reach the site),
// signing out, and the machine-to-machine endpoints that are not pages (TokenBlox Bot and the
// payment provider callbacks), so nothing in flight is lost. Everything else shows the trailer.
const OPEN_PATHS = new Set(['/login', '/auth/discord', '/auth/discord/callback', '/logout', '/api/kinguin/webhook']);
function openWhileOn(pathname) {
  return OPEN_PATHS.has(pathname) || pathname.startsWith('/api/bot/') || pathname.startsWith('/api/payments/webhook/');
}

function setMode(db, user, on) {
  const before = { enabled: isOn(db) };
  db.settings.trailerMode = { enabled: Boolean(on), updatedAt: new Date().toISOString(), updatedBy: user.id };
  return before;
}

// The video, with byte ranges: Safari and every phone ask for the file in pieces and will not
// play a video served without them. Streamed from disk, never read into memory (it is large).
function serveVideo(req, res) {
  const file = videoFile();
  let stat;
  try { stat = fs.statSync(file); } catch { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end('Not found'); }
  const etag = '"' + stat.size.toString(36) + '-' + Math.floor(stat.mtimeMs).toString(36) + '"';
  const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'public,max-age=86400', ETag: etag };
  if (String(req.headers['if-none-match'] || '') === etag) { res.writeHead(304, headers); return res.end(); }
  const size = stat.size;
  let start = 0, end = size - 1, status = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
  if (range && (range[1] || range[2])) {
    if (range[1]) { start = Number(range[1]); end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1; }
    else { start = Math.max(0, size - Number(range[2])); }
    if (start > end || start >= size) { res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + size }); return res.end(); }
    status = 206; headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

// The page itself: fills the screen exactly (no scrolling). The TokenBlox logo top left,
// "Coming soon...." on top, the video below it as large as fits, inside a spinning cyan-to-violet
// light ring, over slowly drifting light. It loops, has no controls, and the script starts it
// again whenever the browser pauses it.
// Sound is on, at 40% volume (the trailer is mixed loud), and there is no way to turn it off.
// Browsers only let a page start sound by itself for some visitors; for the rest the video starts
// muted with a "Tap for sound" hint, and the first tap, click or key anywhere turns the sound on.
// iPhones ignore the page's volume and use the phone's own volume.
// The ring and the light only move with transforms, so phones animate them without repainting.
const VOLUME = 0.4;
function page() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex"><meta name="theme-color" content="#04070f">
<title>TokenBlox — Coming soon</title><link rel="icon" href="/favicon.ico">
<style>
@font-face{font-family:Rubik;font-weight:300 900;font-display:swap;src:url(/fonts/rubik-latin.woff2) format('woff2')}
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#04070f;overscroll-behavior:none}
body{position:fixed;inset:0;display:flex;flex-direction:column;touch-action:none;-webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent;font-family:Rubik,system-ui,sans-serif;color:#fff}
.light{position:absolute;inset:-25%;z-index:0;pointer-events:none;background:radial-gradient(38% 32% at 28% 34%,rgba(34,211,238,.20),transparent 70%),radial-gradient(34% 40% at 76% 66%,rgba(139,92,246,.20),transparent 70%),radial-gradient(50% 40% at 50% 96%,rgba(59,130,246,.24),transparent 70%);animation:drift 14s ease-in-out infinite alternate;will-change:transform}
@keyframes drift{from{transform:translate3d(-6%,-4%,0)}to{transform:translate3d(6%,4%,0)}}
header{position:relative;z-index:2;flex:none;display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:12px;padding:max(14px,env(safe-area-inset-top)) max(18px,env(safe-area-inset-right)) 10px max(18px,env(safe-area-inset-left))}
.brand{display:flex;align-items:center;gap:10px;min-width:0}
.brand .tile{flex:none;width:40px;height:40px;border-radius:9px;background:#05070d;border:1px solid rgba(34,211,238,.35);display:grid;place-items:center;box-shadow:0 0 14px rgba(34,211,238,.25)}
.brand .tile img{width:84%;height:84%;object-fit:contain;display:block}
.brand .word{font-weight:900;font-size:17px;letter-spacing:.06em;white-space:nowrap}
.brand .word b{color:#22d3ee;font-weight:900}
h1{margin:0;font:900 clamp(26px,4.4vw,58px)/1.1 Rubik,system-ui,sans-serif;letter-spacing:.04em;text-align:center;white-space:nowrap;text-shadow:0 0 26px rgba(34,211,238,.5)}
h1 i{font-style:normal;display:inline-block;animation:dot 1.6s infinite}
h1 i:nth-child(2){animation-delay:.2s}h1 i:nth-child(3){animation-delay:.4s}h1 i:nth-child(4){animation-delay:.6s}
@keyframes dot{0%,60%,100%{opacity:1;transform:none}30%{opacity:.25;transform:translateY(-12%)}}
.stage{position:relative;z-index:1;flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:14px max(22px,env(safe-area-inset-right)) max(22px,env(safe-area-inset-bottom)) max(22px,env(safe-area-inset-left));container-type:size}
.frame{position:relative;aspect-ratio:16/9;width:min(100%,(100dvh - 140px) * 16 / 9);width:min(100cqw,100cqh * 16 / 9);border-radius:14px;isolation:isolate}
.ring,.glow{position:absolute;border-radius:14px;overflow:hidden;pointer-events:none}
.ring{inset:0;z-index:0}
.glow{inset:-9px;border-radius:20px;z-index:-1;filter:blur(14px);opacity:.75}
.ring::before,.glow::before{content:"";position:absolute;left:50%;top:50%;width:130%;aspect-ratio:1;background:conic-gradient(#22d3ee,#3b82f6,#8b5cf6,transparent 55%,#22d3ee);transform:translate(-50%,-50%) rotate(0);animation:spin 3s linear infinite;will-change:transform}
@keyframes spin{to{transform:translate(-50%,-50%) rotate(360deg)}}
video{position:absolute;inset:3px;z-index:1;width:calc(100% - 6px);height:calc(100% - 6px);object-fit:cover;border-radius:11px;background:#000;display:block;pointer-events:none}
video::-webkit-media-controls,video::-webkit-media-controls-enclosure,video::-webkit-media-controls-start-playback-button{display:none!important;-webkit-appearance:none}
.hint{position:absolute;z-index:3;right:max(18px,env(safe-area-inset-right));bottom:max(18px,env(safe-area-inset-bottom));display:flex;align-items:center;gap:8px;font:700 14px/1 Rubik,system-ui,sans-serif;color:#fff;background:rgba(7,11,20,.78);border:1px solid rgba(255,255,255,.2);padding:11px 15px;border-radius:999px;pointer-events:none}
.hint svg{width:18px;height:18px}
.hint[hidden]{display:none}
@media (max-width:640px){header{grid-template-columns:1fr;justify-items:center;gap:10px}.brand{justify-self:start}.brand .tile{width:34px;height:34px}.brand .word{font-size:15px}.stage{padding-left:max(14px,env(safe-area-inset-left));padding-right:max(14px,env(safe-area-inset-right))}}
@media (prefers-reduced-motion:reduce){.light,.ring::before,.glow::before,h1 i{animation:none}}
</style></head>
<body><div class="light" aria-hidden="true"></div>
<header><div class="brand"><span class="tile"><img src="/brand/logo-144.webp" alt="" width="144" height="144"></span><span class="word">TOKEN<b>BLOX</b></span></div>
<h1 aria-label="Coming soon....">Coming soon<span aria-hidden="true"><i>.</i><i>.</i><i>.</i><i>.</i></span></h1><div></div></header>
<div class="stage"><div class="frame"><div class="glow" aria-hidden="true"></div><div class="ring" aria-hidden="true"></div><video id="trailer" src="${VIDEO_URL}" autoplay loop playsinline webkit-playsinline preload="auto" disablepictureinpicture disableremoteplayback controlslist="nodownload nofullscreen noremoteplayback noplaybackrate" aria-label="TokenBlox trailer"></video></div></div>
<div class="hint" id="soundHint" hidden><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="m22 9-6 6m0-6 6 6"/></svg>Tap for sound</div>
<script nonce="${CSP_MARK}" data-page>(function(){
var v=document.getElementById('trailer'),hint=document.getElementById('soundHint');
v.controls=false;v.volume=${VOLUME};
function start(p){if(p&&p.catch)p.catch(function(){if(!v.muted){v.muted=true;hint.hidden=false;start(v.play());}});}
function play(){if(v.paused||v.ended)start(v.play());}
function sound(){if(!v.muted)return;v.muted=false;v.volume=${VOLUME};hint.hidden=true;var p=v.play();if(p&&p.catch)p.catch(function(){v.muted=true;hint.hidden=false;start(v.play());});}
v.addEventListener('volumechange',function(){if(!hint.hidden)return;if(v.muted||v.volume!==${VOLUME}){v.muted=false;v.volume=${VOLUME};}});
v.addEventListener('pause',function(){setTimeout(play,250);});
v.addEventListener('ended',function(){v.currentTime=0;play();});
v.addEventListener('canplay',play);
document.addEventListener('visibilitychange',function(){if(!document.hidden)play();});
window.addEventListener('pageshow',play);window.addEventListener('focus',play);
['pointerup','touchend','click','keydown'].forEach(function(e){window.addEventListener(e,function(){sound();play();},{passive:true});});
document.addEventListener('touchmove',function(e){e.preventDefault();},{passive:false});
document.addEventListener('contextmenu',function(e){e.preventDefault();});
setInterval(play,1500);play();
})();</script>
</body></html>`;
}

// The switch, the same panel in Admin → Platform and the Owner window (owner only).
function panel(db, esc, back) {
  const on = isOn(db), s = db.settings.trailerMode || {};
  return `<section class="panel" id="trailer-mode">
    <div class="panel-head"><h3>Trailer Mode</h3><span>${on ? '<b>ON</b> · visitors see only the trailer' : 'OFF · the website works normally'}</span></div>
    <div class="panel-body stack"><p class="muted">When on, every visitor sees a full-screen "Coming soon...." page with your trailer instead of the website. You keep the normal website. This switch is the same one in Admin → Platform and the Owner window.</p>
    ${videoReady() ? '' : '<p class="muted"><b>The trailer video file is not on this server yet</b>, so the page would show without the video.</p>'}
    ${s.updatedAt ? `<small class="muted">Last changed ${esc(new Date(s.updatedAt).toUTCString())}</small>` : ''}
    <form method="post" action="/admin/trailer-mode" class="fin-inline" data-confirm="${on ? 'Turn Trailer Mode off? Everyone gets the normal website back.' : 'Turn Trailer Mode on? Every visitor except you will see only the trailer.'}"${on ? '' : ' data-confirm-tone="danger"'}>
      <input type="hidden" name="enabled" value="${on ? '0' : '1'}"><input type="hidden" name="back" value="${esc(back)}">
      <button class="${on ? 'primary' : 'danger'}" type="submit">${on ? 'Turn Trailer Mode OFF' : 'Turn Trailer Mode ON'}</button>
      <a class="button secondary" href="/admin/trailer-mode/preview" target="_blank" rel="noopener">Preview trailer screen</a>
    </form></div>
  </section>`;
}

module.exports = { VIDEO_URL, isOn, openWhileOn, setMode, serveVideo, page, panel, videoReady, videoFile };

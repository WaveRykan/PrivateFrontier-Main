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

// The page itself: fills the screen exactly (no scrolling), title on top, the video below it as
// large as fits. Muted, because browsers only start a video by themselves when it is muted; it
// loops, has no controls, and the script starts it again whenever the browser pauses it.
function page() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex"><meta name="theme-color" content="#000000">
<title>TokenBlox — Coming soon</title><link rel="icon" href="/favicon.ico">
<style>
@font-face{font-family:Rubik;font-weight:300 900;font-display:swap;src:url(/fonts/rubik-latin.woff2) format('woff2')}
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#000;overscroll-behavior:none}
body{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;touch-action:none;-webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent}
h1{flex:none;margin:0;padding:max(16px,env(safe-area-inset-top)) 16px 12px;font:900 clamp(28px,5.2vw,64px)/1.1 Rubik,system-ui,sans-serif;letter-spacing:.04em;color:#fff;text-align:center;text-shadow:0 0 28px rgba(0,229,255,.45)}
.stage{flex:1;min-height:0;width:100%;display:flex;align-items:center;justify-content:center;padding:0 max(0px,env(safe-area-inset-right)) max(12px,env(safe-area-inset-bottom)) max(0px,env(safe-area-inset-left));box-sizing:border-box}
video{display:block;width:100%;height:100%;object-fit:contain;background:#000;pointer-events:none}
video::-webkit-media-controls,video::-webkit-media-controls-enclosure,video::-webkit-media-controls-start-playback-button{display:none!important;-webkit-appearance:none}
</style></head>
<body><h1>Coming soon....</h1>
<div class="stage"><video id="trailer" src="${VIDEO_URL}" autoplay muted loop playsinline webkit-playsinline preload="auto" disablepictureinpicture disableremoteplayback controlslist="nodownload nofullscreen noremoteplayback noplaybackrate" aria-label="TokenBlox trailer"></video></div>
<script nonce="${CSP_MARK}" data-page>(function(){
var v=document.getElementById('trailer');v.muted=true;v.defaultMuted=true;v.controls=false;
function play(){if(v.paused||v.ended){var p=v.play();if(p&&p.catch)p.catch(function(){});}}
v.addEventListener('pause',function(){setTimeout(play,250);});
v.addEventListener('ended',function(){v.currentTime=0;play();});
v.addEventListener('canplay',play);
document.addEventListener('visibilitychange',function(){if(!document.hidden)play();});
window.addEventListener('pageshow',play);window.addEventListener('focus',play);
['pointerdown','touchstart','keydown'].forEach(function(e){window.addEventListener(e,play,{passive:true});});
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

// Analíticas fail-open y panel /stats para apt.inled.es (Cloudflare Pages + D1 Free Tier).
// Garantía: el repositorio SIEMPRE sirve los archivos aunque falle la analítica o D1.

const COOKIE_NAME = 'auth_session';
const MAX_AGE = 60 * 60 * 24 * 7; // 7 días

const BOT_REGEX =
	/googlebot|adsbot|mediapartners|bingbot|yandex|baiduspider|duckduckbot|slurp|applebot|facebookexternalhit|whatsapp|telegrambot|twitterbot|discordbot|slackbot|linkedinbot|pinterest|redditbot|ahrefsbot|semrushbot|petalbot|bytespider|gptbot|chatgpt-user|claudebot|perplexitybot|anthropic-ai|ccbot|ia_archiver|uptimerobot|pingdom|python-requests|python-urllib|go-http-client|node-fetch|axios\/|undici|okhttp|scrapy|playwright|puppeteer|selenium|cypress|webdriver|headlesschrome|phantomjs|postmanruntime|lighthouse|\bbot\b|\bcrawler\b|\bspider\b/i;

const PKG_MGR_REGEX = /Debian APT-HTTP|libdnf|dnf\/|yum\/|pacman\/|PackageKit|apt-cacher/i;

function isPkgManagerUA(ua) {
	return PKG_MGR_REGEX.test(ua || '');
}

function detectManager(ua, pathname) {
	if (/Debian APT-HTTP|PackageKit|apt-cacher/i.test(ua)) return 'APT';
	if (/libdnf|dnf\/|yum\//i.test(ua)) return 'DNF';
	if (/pacman\//i.test(ua)) return 'Pacman';
	if (pathname.startsWith('/rpm/')) return 'DNF';
	if (pathname.startsWith('/arch/')) return 'Pacman';
	return 'APT';
}

function detectBranch(pathname) {
	if (pathname.includes('/unstable/')) return 'unstable';
	if (pathname.includes('/stable/')) return 'stable';
	return 'stable';
}

function isBotUA(ua, request) {
	if (!ua || !ua.trim()) return true;
	if (isPkgManagerUA(ua)) return false;
	if (BOT_REGEX.test(ua)) return true;
	const cf = request.cf;
	if (cf?.verifiedBotCategory || cf?.botManagement?.verifiedBot) return true;
	return false;
}

function parsePackageFilename(filename) {
	// .deb: name_version_arch.deb
	let m = filename.match(/^(.+?)_([^_]+)_([^_]+)\.deb$/i);
	if (m) return { name: m[1], version: m[2], arch: m[3], ext: 'deb' };
	// .rpm: name-version-release.arch.rpm
	m = filename.match(/^(.+?)-([^-]+-[^-]+)\.([^.]+)\.rpm$/i);
	if (m) return { name: m[1], version: m[2], arch: m[3], ext: 'rpm' };
	// .pkg.tar.zst: name-version-rel-arch.pkg.tar.zst
	m = filename.match(/^(.+?)-([^-]+-[^-]+)-([^.-]+)\.pkg\.tar\.zst$/i);
	if (m) return { name: m[1], version: m[2], arch: m[3], ext: 'pkg.tar.zst' };
	const ext = filename.endsWith('.pkg.tar.zst')
		? 'pkg.tar.zst'
		: filename.split('.').pop()?.toLowerCase() || 'pkg';
	return { name: filename, version: '', arch: '', ext };
}

async function anonHash(secret, value) {
	const data = new TextEncoder().encode(secret + '|' + value);
	const digest = await crypto.subtle.digest('SHA-256', data);
	const bytes = new Uint8Array(digest).subarray(0, 12);
	let out = '';
	for (const b of bytes) out += b.toString(16).padStart(2, '0');
	return out;
}

function parseRefererHost(request) {
	const raw = request.headers.get('Referer') || '';
	if (!raw) return 'direct';
	try {
		return new URL(raw).hostname.toLowerCase().replace(/^www\./, '') || 'direct';
	} catch {
		return 'direct';
	}
}

// D1 gratuito: 100k filas escritas/día por cuenta. Las descargas de paquetes y altas
// de repo se acumulan en el isolate y se vuelcan como mucho cada 2 min.
const FLUSH_INTERVAL_MS = 120000;
const FLUSH_MAX_KEYS = 100;
const pendingSetup = new Map();
const pendingPkgs = new Map();
let lastFlush = 0;

async function flushApt(db) {
	const setup = [...pendingSetup.values()];
	const pkgs = [...pendingPkgs.values()];
	pendingSetup.clear();
	pendingPkgs.clear();
	lastFlush = Date.now();
	const stmts = [];
	for (const r of setup) {
		stmts.push(
			db
				.prepare(
					`INSERT INTO apt_setup_daily (day, file_name, client_type, referer_host, country, count)
					 VALUES (?, ?, ?, ?, ?, ?)
					 ON CONFLICT(day, file_name, client_type, referer_host, country) DO UPDATE SET count = count + excluded.count`
				)
				.bind(r.day, r.fileName, r.clientType, r.refHost, r.country, r.n)
		);
	}
	for (const r of pkgs) {
		stmts.push(
			db
				.prepare(
					`INSERT INTO apt_package_daily (day, package_name, version, arch, ext, source_type, branch, country, downloads)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(day, package_name, version, arch, source_type, branch, country) DO UPDATE SET
					   downloads = downloads + excluded.downloads`
				)
				.bind(r.day, r.name, r.version, r.arch, r.ext, r.sourceType, r.branch, r.country, r.n)
		);
	}
	for (let i = 0; i < stmts.length; i += 90) await db.batch(stmts.slice(i, i + 90));
}

async function maybeFlushApt(db) {
	if (Date.now() - lastFlush >= FLUSH_INTERVAL_MS || pendingSetup.size + pendingPkgs.size >= FLUSH_MAX_KEYS) {
		await flushApt(db);
	}
}

async function recordAptRequest(db, env, request, pathname) {
	if (!db) return;

	const ua = request.headers.get('User-Agent') || '';
	const ip = request.headers.get('CF-Connecting-IP') || '0.0.0.0';
	const country = (request.cf?.country || '').toUpperCase().slice(0, 8);
	const now = Math.floor(Date.now() / 1000);
	const day = new Date(now * 1000).toISOString().slice(0, 10);
	const secret = env.SESSION_SECRET || env.ADMIN_PASSWORD || 'apt-inled';

	// 1. Alta / configuración de repo (/archive.key, *.gpg, *.asc)
	if (pathname === '/archive.key' || /\.(gpg|asc)$/i.test(pathname)) {
		if (isBotUA(ua, request)) return;
		const clientType = isPkgManagerUA(ua)
			? detectManager(ua, pathname)
			: /curl\//i.test(ua)
				? 'curl'
				: /wget\//i.test(ua)
					? 'wget'
					: 'browser';
		const refHost = parseRefererHost(request);
		const fileName = pathname.split('/').pop() || 'archive.key';
		const sKey = `${day}|${fileName}|${clientType}|${refHost}|${country}`;
		const sRow = pendingSetup.get(sKey) || { day, fileName, clientType, refHost, country, n: 0 };
		sRow.n++;
		pendingSetup.set(sKey, sRow);
		await maybeFlushApt(db);
		return;
	}

	// 2. Actualización de índices del repositorio (aislada por máquina y ventana de 10 min)
	const isAptIndex = /^\/dists\/(stable|unstable)\/(main\/)?(InRelease|Release)$/.test(pathname);
	const isRpmIndex = pathname === '/rpm/repodata/repomd.xml';
	const isPacIndex = /^\/arch\/(stable|unstable)\/[^/]+\/[^/]+\.db$/.test(pathname);

	if (isAptIndex || isRpmIndex || isPacIndex) {
		if (isBotUA(ua, request)) return;
		const manager = detectManager(ua, pathname);
		const branch = detectBranch(pathname);
		const machineHash = await anonHash(secret, `${ip}|${ua}|${day}`);
		const seenMap = globalThis.__aptSeenMachines || (globalThis.__aptSeenMachines = new Map());
		const seenKey = `${day}:${machineHash}:${manager}`;
		const lastMem = seenMap.get(seenKey);
		if (lastMem && now - lastMem < 600) return;
		if (seenMap.size > 5000) seenMap.clear();
		seenMap.set(seenKey, now);
		await db
			.prepare(
				`INSERT INTO apt_machines_daily (day, machine_hash, manager, branch, country, updates_count, pkg_downloads, last_seen)
				 VALUES (?, ?, ?, ?, ?, 1, 0, ?)
				 ON CONFLICT(day, machine_hash, manager) DO UPDATE SET
				   updates_count = updates_count + CASE WHEN (excluded.last_seen - apt_machines_daily.last_seen) >= 600 THEN 1 ELSE 0 END,
				   last_seen = excluded.last_seen`
			)
			.bind(day, machineHash, manager, branch, country, now)
			.run();
		return;
	}

	// 3. Descarga de paquetes (.deb, .rpm, .pkg.tar.zst)
	if (/\.(deb|rpm|pkg\.tar\.zst)$/i.test(pathname)) {
		const filename = pathname.split('/').pop() || '';
		if (!filename) return;
		const isMgr = isPkgManagerUA(ua);
		if (!isMgr && isBotUA(ua, request)) return;
		const parsed = parsePackageFilename(filename);
		const branch = detectBranch(pathname);
		const sourceType = isMgr ? 'pkg_manager' : 'web_download';

		const pKey = `${day}|${parsed.name}|${parsed.version}|${parsed.arch}|${sourceType}|${branch}|${country}`;
		const pRow =
			pendingPkgs.get(pKey) ||
			{ day, name: parsed.name, version: parsed.version, arch: parsed.arch, ext: parsed.ext, sourceType, branch, country, n: 0 };
		pRow.n++;
		pendingPkgs.set(pKey, pRow);
		await maybeFlushApt(db);

		const stmts = [];
		if (isMgr) {
			const manager = detectManager(ua, pathname);
			const machineHash = await anonHash(secret, `${ip}|${ua}|${day}`);
			stmts.push(
				db
					.prepare(
						`INSERT INTO apt_machines_daily (day, machine_hash, manager, branch, country, updates_count, pkg_downloads, last_seen)
						 VALUES (?, ?, ?, ?, ?, 0, 1, ?)
						 ON CONFLICT(day, machine_hash, manager) DO UPDATE SET
						   pkg_downloads = pkg_downloads + 1,
						   last_seen = excluded.last_seen`
					)
					.bind(day, machineHash, manager, branch, country, now)
			);
		}

		if (stmts.length) await db.batch(stmts);
	}
}

// --- Auth HMAC-SHA256 (sin dependencias externas) ---
function base64url(buffer) {
	const bytes = new Uint8Array(buffer);
	let binary = '';
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64urlDecode(str) {
	let b64 = str.replace(/-/g, '+').replace(/_/g, '/');
	while (b64.length % 4) b64 += '=';
	const binary = atob(b64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

async function getHmacKey(secret) {
	return crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign', 'verify']
	);
}

async function createSessionToken(secret) {
	const ts = Math.floor(Date.now() / 1000).toString();
	const key = await getHmacKey(secret);
	const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ts));
	return `${ts}.${base64url(sig)}`;
}

async function verifySessionToken(secret, token) {
	if (!secret || !token) return false;
	const dot = token.indexOf('.');
	if (dot === -1) return false;
	const tsStr = token.slice(0, dot);
	const sigB64 = token.slice(dot + 1);
	const ts = parseInt(tsStr, 10);
	if (isNaN(ts)) return false;
	const now = Math.floor(Date.now() / 1000);
	if (now - ts > MAX_AGE || ts - now > 300) return false;
	const key = await getHmacKey(secret);
	const sigBytes = base64urlDecode(sigB64);
	return crypto.subtle.verify('HMAC', key, sigBytes.buffer, new TextEncoder().encode(tsStr));
}

function getTokenFromCookie(cookieHeader) {
	const m = (cookieHeader || '').match(new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([^;]*)`));
	return m ? decodeURIComponent(m[1]) : null;
}

async function isAuthed(request, env) {
	const secret = env.SESSION_SECRET || env.ADMIN_PASSWORD || '';
	const token = getTokenFromCookie(request.headers.get('Cookie') || '');
	return verifySessionToken(secret, token);
}

function jsonRes(data, status = 200, extraHeaders = {}) {
	return new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extraHeaders },
	});
}

async function sha256Hex(text) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
}

async function hmacHex(secret, text) {
	const key = await getHmacKey(secret);
	const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
	return Array.from(new Uint8Array(sig))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
}

async function createAltchaChallenge(secret) {
	const bytes = new Uint8Array(12);
	crypto.getRandomValues(bytes);
	const randSalt = Array.from(bytes)
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
	const expires = Math.floor(Date.now() / 1000) + 300;
	const salt = `${randSalt}?expires=${expires}`;
	const numArr = new Uint32Array(1);
	crypto.getRandomValues(numArr);
	const number = 1000 + (numArr[0] % 35000);
	const challenge = await sha256Hex(`${salt}${number}`);
	const signature = await hmacHex(secret, challenge);
	return { algorithm: 'SHA-256', challenge, maxnumber: 50000, salt, signature };
}

async function verifyAltchaPayload(secret, payload) {
	try {
		let raw = payload;
		try {
			raw = atob(payload);
		} catch {
			// texto plano
		}
		const data = JSON.parse(raw);
		if (!data || data.algorithm !== 'SHA-256' || typeof data.number !== 'number') return false;
		const expMatch = String(data.salt || '').match(/expires=(\d+)/);
		if (expMatch && Number(expMatch[1]) < Math.floor(Date.now() / 1000)) return false;
		const expectedSig = await hmacHex(secret, data.challenge);
		if (expectedSig !== data.signature) return false;
		const expectedChallenge = await sha256Hex(`${data.salt}${data.number}`);
		return expectedChallenge === data.challenge;
	} catch {
		return false;
	}
}

function renderLoginHtml() {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Access · apt.inled.es</title>
<style>
:root{--bg:#f8fafc;--card:#fff;--border:#e2e8f0;--fg:#0f172a;--muted:#64748b;--primary:#0f172a;}
*{box-sizing:border-box;margin:0;padding:0;}
body{font-family:Inter,system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg);min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1.5rem;}
.card{width:100%;max-width:390px;background:var(--card);border:1px solid var(--border);border-radius:1rem;padding:2rem;box-shadow:0 4px 18px rgba(15,23,42,.05);}
h1{font-size:1.15rem;text-align:center;margin-bottom:.35rem;}
p{font-size:.85rem;color:var(--muted);text-align:center;margin-bottom:1.4rem;}
label{display:block;font-size:.82rem;font-weight:600;margin-bottom:.35rem;}
input[type="password"]{width:100%;padding:.65rem .8rem;border:1px solid var(--border);border-radius:.5rem;font-size:.95rem;margin-bottom:1rem;}
.altcha-wrap{display:flex;justify-content:center;margin-bottom:1rem;}
button{width:100%;padding:.7rem;border:none;border-radius:.5rem;background:var(--primary);color:#fff;font-weight:600;cursor:pointer;}
button:disabled{opacity:.6;cursor:not-allowed;}
.err{margin-top:.9rem;padding:.65rem;background:#fef2f2;border:1px solid #fecaca;color:#991b1b;border-radius:.5rem;font-size:.82rem;text-align:center;display:none;}
.err.show{display:block;}
.back{display:block;text-align:center;margin-top:1.1rem;font-size:.82rem;color:var(--muted);text-decoration:none;}
</style>
</head>
<body>
<div class="card">
  <h1>apt.inled.es · Access</h1>
  <p>Enter your administrator password to continue.</p>
  <form id="f">
    <label for="pw">Password</label>
    <input type="password" id="pw" required autofocus placeholder="••••••••" />
    <div class="altcha-wrap">
      <altcha-widget challenge="/api/altcha" auto="off" type="checkbox" name="altcha"></altcha-widget>
    </div>
    <button type="submit" id="btn">Sign in</button>
  </form>
  <div id="err" class="err"></div>
  <a href="/" class="back">← Back to repository</a>
</div>
<script>
document.getElementById('f').addEventListener('submit', async function(e){
  e.preventDefault();
  var err = document.getElementById('err');
  err.classList.remove('show');
  var altchaInput = document.querySelector('input[name="altcha"]');
  if (!altchaInput || !altchaInput.value) {
    err.textContent = 'Please complete the verification.';
    err.classList.add('show');
    return;
  }
  var btn = document.getElementById('btn');
  btn.disabled = true;
  try {
    var r = await fetch('/api/login', {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ password: document.getElementById('pw').value, altchaToken: altchaInput.value })
    });
    if (r.ok) { location.href = '/stats'; return; }
    var d = await r.json();
    err.textContent = d.error || 'Invalid credentials';
    err.classList.add('show');
  } catch {
    err.textContent = 'Connection error';
    err.classList.add('show');
  } finally {
    btn.disabled = false;
  }
});
</script>
<script src="https://stats.inled.es/altcha.min.js"></script>
</body>
</html>`;
}

function renderStatsHtml() {
	return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Estadísticas · apt.inled.es</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>
:root{--bg:#f8fafc;--card:#fff;--border:#e2e8f0;--fg:#0f172a;--muted:#64748b;--accent:#f1f5f9;--bar:#eef2ff;--primary:#0f172a;}
*{box-sizing:border-box;margin:0;padding:0;}
body{font-family:'Inter',system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg);min-height:100vh;line-height:1.5;}
a{text-decoration:none;color:inherit;}
.header{background:#fff;border-bottom:1px solid var(--border);padding:.9rem 1.75rem;display:flex;align-items:center;justify-content:space-between;position:sticky;top:0;z-index:20;}
.brand{font-weight:800;font-size:1.05rem;}
.btn{display:inline-flex;align-items:center;gap:.4rem;padding:.48rem .85rem;border-radius:.5rem;border:1px solid var(--border);background:#fff;font-size:.82rem;font-weight:600;cursor:pointer;color:var(--fg);}
.btn:hover{background:var(--accent);}
.container{max-width:1220px;margin:0 auto;padding:1.5rem 1.5rem 3rem;}
.controls{background:var(--card);border:1px solid var(--border);border-radius:.85rem;padding:.8rem 1.1rem;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:.75rem;margin-bottom:1.25rem;}
select{padding:.45rem .75rem;border-radius:.5rem;border:1px solid var(--border);background:#fff;font-size:.84rem;font-weight:600;}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:.9rem;margin-bottom:1.25rem;}
.kpi{background:var(--card);border:1px solid var(--border);border-radius:.85rem;padding:1.1rem 1.25rem;}
.kpi-label{font-size:.75rem;color:var(--muted);font-weight:600;text-transform:uppercase;letter-spacing:.04em;}
.kpi-value{font-size:1.65rem;font-weight:800;margin-top:.2rem;font-variant-numeric:tabular-nums;}
.kpi-sub{font-size:.75rem;color:var(--muted);margin-top:.15rem;}
.card{background:var(--card);border:1px solid var(--border);border-radius:.85rem;padding:1.25rem 1.35rem;margin-bottom:1.25rem;}
.card-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:1rem;padding-bottom:.6rem;border-bottom:1px solid var(--accent);}
.card-head h2{font-size:.98rem;font-weight:700;}
.grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(380px,1fr));gap:1.25rem;}
.list{display:flex;flex-direction:column;gap:.45rem;}
.stat-row{position:relative;display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:.55rem .75rem;border-radius:.55rem;font-size:.84rem;overflow:hidden;}
.stat-bar{position:absolute;left:0;top:0;bottom:0;background:var(--bar);z-index:0;border-radius:.5rem;}
.stat-left{position:relative;z-index:1;min-width:0;flex:1;}
.stat-title{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.stat-sub{font-size:.74rem;color:var(--muted);}
.stat-count{position:relative;z-index:1;font-weight:700;background:#fff;padding:.15rem .55rem;border-radius:999px;border:1px solid var(--border);font-size:.8rem;font-variant-numeric:tabular-nums;flex-shrink:0;}
.muted{color:var(--muted);font-size:.8rem;}
@media(max-width:640px){.grid-2{grid-template-columns:1fr;}}
</style>
</head>
<body>
<header class="header">
  <a href="/" class="brand">apt.inled.es · Stats</a>
  <div style="display:flex;gap:.5rem;">
    <a href="/" class="btn">Repositorio</a>
    <button id="logout-btn" class="btn">Salir</button>
  </div>
</header>
<main class="container">
  <div class="controls">
    <div style="display:flex;gap:.5rem;align-items:center;">
      <select id="days">
        <option value="7">Últimos 7 días</option>
        <option value="14">Últimos 14 días</option>
        <option value="30" selected>Últimos 30 días</option>
        <option value="90">Últimos 90 días</option>
      </select>
      <button id="refresh" class="btn">Actualizar</button>
    </div>
    <span id="range" class="muted">Cargando...</span>
  </div>
  <div id="kpis" class="kpis"></div>
  <div class="card">
    <div class="card-head"><h2>Máquinas únicas activas por día</h2></div>
    <div id="chart"></div>
  </div>
  <div class="grid-2">
    <div class="card">
      <div class="card-head"><h2>Paquetes más descargados</h2><span class="muted">APT/DNF/Pacman vs Web vs Bots</span></div>
      <div id="pkgs" class="list"></div>
    </div>
    <div class="card">
      <div class="card-head"><h2>Configuración del repo (/archive.key)</h2></div>
      <div id="setups" class="list"></div>
    </div>
    <div class="card">
      <div class="card-head"><h2>Gestores y ramas</h2></div>
      <div id="managers" class="list"></div>
    </div>
    <div class="card">
      <div class="card-head"><h2>Países (máquinas activas)</h2></div>
      <div id="countries" class="list"></div>
    </div>
  </div>
</main>
<script>
(function(){
  var $ = function(id){ return document.getElementById(id); };
  function esc(v){ return String(v==null?'':v).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];}); }
  function fmt(n){ return Number(n||0).toLocaleString('es-ES'); }
  function kpi(l,v,s){ return '<div class="kpi"><div class="kpi-label">'+esc(l)+'</div><div class="kpi-value">'+esc(v)+'</div>'+(s?'<div class="kpi-sub">'+esc(s)+'</div>':'')+'</div>'; }
  function rows(items, getTitle, getSub, getCount){
    if (!items || !items.length) return '<p class="muted">Sin datos todavía.</p>';
    var max = Math.max.apply(null, items.map(getCount).concat([1]));
    return items.map(function(it){
      var c = getCount(it);
      var pct = Math.max(3, Math.round((c/max)*100));
      var sub = getSub ? getSub(it) : '';
      return '<div class="stat-row"><div class="stat-bar" style="width:'+pct+'%;"></div><div class="stat-left"><div class="stat-title">'+esc(getTitle(it))+'</div>'+(sub?'<div class="stat-sub">'+esc(sub)+'</div>':'')+'</div><span class="stat-count">'+fmt(c)+'</span></div>';
    }).join('');
  }
  function renderChart(daily){
    if (!daily || !daily.length) { $('chart').innerHTML = '<p class="muted">Sin actividad registrada aún.</p>'; return; }
    var max = Math.max.apply(null, daily.map(function(d){return d.machines||0;}).concat([1]));
    var w=780, h=170, pad=24, slot=(w-pad*2)/daily.length, bw=Math.max(6, Math.min(34, slot-5));
    var bars = daily.map(function(d,i){
      var bh = ((d.machines||0)/max)*(h-46);
      var x = pad + i*slot + (slot-bw)/2, y = h-24-bh;
      return '<rect x="'+x.toFixed(1)+'" y="'+y.toFixed(1)+'" width="'+bw.toFixed(1)+'" height="'+Math.max(3,bh).toFixed(1)+'" rx="3" fill="#0f172a"><title>'+esc(d.day+': '+fmt(d.machines)+' máquinas · '+fmt(d.updates)+' updates')+'</title></rect>';
    }).join('');
    $('chart').innerHTML = '<svg viewBox="0 0 '+w+' '+h+'" style="width:100%;height:auto;display:block;"><line x1="'+pad+'" y1="'+(h-24)+'" x2="'+(w-pad)+'" y2="'+(h-24)+'" stroke="#e2e8f0"/>'+bars+'<text x="'+pad+'" y="'+(h-6)+'" font-size="11" fill="#64748b">'+esc(daily[0].day)+'</text><text x="'+(w-pad)+'" y="'+(h-6)+'" font-size="11" fill="#64748b" text-anchor="end">'+esc(daily[daily.length-1].day)+'</text></svg>';
  }
  async function load(){
    var res = await fetch('/api/stats?days='+$('days').value);
    if (res.status===401) { location.href='/login'; return; }
    var d = await res.json();
    if (!d.success) return;
    $('range').textContent = 'Desde '+d.fromDay+' ('+d.days+' días)';
    $('kpis').innerHTML = [
      kpi('Máquinas únicas', fmt(d.totals.uniqueMachines), fmt(d.totals.updateSessions)+' sesiones de update'),
      kpi('Paquetes (Gestor)', fmt(d.totals.pkgManagerDownloads), 'apt / dnf / pacman'),
      kpi('Descargas Web', fmt(d.totals.webDownloads), 'Navegador directo'),
      kpi('Altas repo', fmt(d.totals.repoSetups), 'Descargas de archive.key'),
      kpi('Bots filtrados', fmt(d.totals.botDownloads))
    ].join('');
    renderChart(d.daily);
    $('pkgs').innerHTML = rows(d.topPackages,
      function(p){ return p.package_name + (p.version?' ('+p.version+' · '+p.arch+')':''); },
      function(p){ return 'Gestor: '+fmt(p.mgr_dl)+' · Web: '+fmt(p.web_dl)+' · Bots: '+fmt(p.bot_dl); },
      function(p){ return p.mgr_dl + p.web_dl; }
    );
    $('setups').innerHTML = rows(d.setups,
      function(s){ return s.file_name + ' ('+s.client_type+')'; },
      function(s){ return 'Origen: '+s.referer_host; },
      function(s){ return s.total; }
    );
    $('managers').innerHTML = rows(d.managers,
      function(m){ return m.manager + ' · ' + m.branch; },
      function(m){ return fmt(m.updates)+' updates · '+fmt(m.debs)+' paquetes'; },
      function(m){ return m.machines; }
    );
    $('countries').innerHTML = rows(d.countries,
      function(c){ return c.country || 'Desconocido'; },
      null,
      function(c){ return c.machines; }
    );
  }
  $('days').addEventListener('change', load);
  $('refresh').addEventListener('click', load);
  $('logout-btn').addEventListener('click', async function(){
    await fetch('/api/logout', {method:'POST'});
    location.href='/';
  });
  load();
})();
</script>
</body>
</html>`;
}

async function queryStats(db, days) {
	const fromDay = new Date(Date.now() - Math.max(0, days - 1) * 86400 * 1000).toISOString().slice(0, 10);

	const [mTotals, pTotals, sTotals, daily, topPackages, setups, managers, countries] = await Promise.all([
		db
			.prepare(
				`SELECT COUNT(DISTINCT machine_hash) AS unique_machines,
				        COALESCE(SUM(updates_count), 0) AS update_sessions
				 FROM apt_machines_daily WHERE day >= ?`
			)
			.bind(fromDay)
			.first(),
		db
			.prepare(
				`SELECT
				   COALESCE(SUM(CASE WHEN source_type = 'pkg_manager' THEN downloads ELSE 0 END), 0) AS mgr_dl,
				   COALESCE(SUM(CASE WHEN source_type = 'web_download' THEN downloads ELSE 0 END), 0) AS web_dl,
				   COALESCE(SUM(CASE WHEN source_type = 'bot' THEN downloads ELSE 0 END), 0) AS bot_dl
				 FROM apt_package_daily WHERE day >= ?`
			)
			.bind(fromDay)
			.first(),
		db
			.prepare(`SELECT COALESCE(SUM(count), 0) AS setups FROM apt_setup_daily WHERE day >= ? AND client_type <> 'bot'`)
			.bind(fromDay)
			.first(),
		db
			.prepare(
				`SELECT day, COUNT(DISTINCT machine_hash) AS machines, COALESCE(SUM(updates_count), 0) AS updates
				 FROM apt_machines_daily WHERE day >= ? GROUP BY day ORDER BY day ASC`
			)
			.bind(fromDay)
			.all(),
		db
			.prepare(
				`SELECT package_name, version, arch,
				        COALESCE(SUM(CASE WHEN source_type = 'pkg_manager' THEN downloads ELSE 0 END), 0) AS mgr_dl,
				        COALESCE(SUM(CASE WHEN source_type = 'web_download' THEN downloads ELSE 0 END), 0) AS web_dl,
				        COALESCE(SUM(CASE WHEN source_type = 'bot' THEN downloads ELSE 0 END), 0) AS bot_dl
				 FROM apt_package_daily WHERE day >= ?
				 GROUP BY package_name, version, arch
				 ORDER BY (mgr_dl + web_dl) DESC LIMIT 40`
			)
			.bind(fromDay)
			.all(),
		db
			.prepare(
				`SELECT file_name, client_type, referer_host, COALESCE(SUM(count), 0) AS total
				 FROM apt_setup_daily WHERE day >= ?
				 GROUP BY file_name, client_type, referer_host
				 ORDER BY total DESC LIMIT 20`
			)
			.bind(fromDay)
			.all(),
		db
			.prepare(
				`SELECT manager, branch, COUNT(DISTINCT machine_hash) AS machines,
				        COALESCE(SUM(updates_count), 0) AS updates,
				        COALESCE(SUM(pkg_downloads), 0) AS debs
				 FROM apt_machines_daily WHERE day >= ?
				 GROUP BY manager, branch ORDER BY machines DESC`
			)
			.bind(fromDay)
			.all(),
		db
			.prepare(
				`SELECT COALESCE(NULLIF(country, ''), 'Desconocido') AS country,
				        COUNT(DISTINCT machine_hash) AS machines
				 FROM apt_machines_daily WHERE day >= ?
				 GROUP BY country ORDER BY machines DESC LIMIT 20`
			)
			.bind(fromDay)
			.all(),
	]);

	return {
		success: true,
		days,
		fromDay,
		totals: {
			uniqueMachines: Number(mTotals?.unique_machines || 0),
			updateSessions: Number(mTotals?.update_sessions || 0),
			pkgManagerDownloads: Number(pTotals?.mgr_dl || 0),
			webDownloads: Number(pTotals?.web_dl || 0),
			botDownloads: Number(pTotals?.bot_dl || 0),
			repoSetups: Number(sTotals?.setups || 0),
		},
		daily: daily.results || [],
		topPackages: topPackages.results || [],
		setups: setups.results || [],
		managers: managers.results || [],
		countries: countries.results || [],
	};
}

export async function onRequest(context) {
	const { request, env, next } = context;
	const url = new URL(request.url);
	const pathname = url.pathname;

	// Rutas de administración / panel de stats
	if (pathname === '/login') {
		if (await isAuthed(request, env)) return new Response(null, { status: 302, headers: { Location: '/stats' } });
		return new Response(renderLoginHtml(), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
	}

	if (pathname === '/api/altcha' && request.method === 'GET') {
		const secret = env.SESSION_SECRET || env.ADMIN_PASSWORD || '';
		if (!secret) return jsonRes({ error: 'Not configured' }, 500);
		return jsonRes(await createAltchaChallenge(secret));
	}

	if (pathname === '/api/login' && request.method === 'POST') {
		try {
			const { password, altchaToken } = await request.json();
			const secret = env.SESSION_SECRET || env.ADMIN_PASSWORD || '';
			if (!altchaToken || !(await verifyAltchaPayload(secret, altchaToken))) {
				return jsonRes({ error: 'Verification failed' }, 403);
			}
			if (!env.ADMIN_PASSWORD || password !== env.ADMIN_PASSWORD) {
				return jsonRes({ error: 'Invalid credentials' }, 401);
			}
			const token = await createSessionToken(secret);
			return jsonRes(
				{ success: true },
				200,
				{ 'Set-Cookie': `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${MAX_AGE}` }
			);
		} catch {
			return jsonRes({ error: 'Invalid request' }, 400);
		}
	}

	if (pathname === '/api/logout' && request.method === 'POST') {
		return jsonRes(
			{ success: true },
			200,
			{ 'Set-Cookie': `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` }
		);
	}

	if (pathname === '/stats') {
		if (!(await isAuthed(request, env))) {
			return new Response(null, { status: 302, headers: { Location: '/login' } });
		}
		return new Response(renderStatsHtml(), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
	}

	if (pathname === '/api/stats') {
		if (!(await isAuthed(request, env))) return jsonRes({ error: 'No autorizado' }, 401);
		if (!env.DB) return jsonRes({ error: 'Base de datos apt-db no vinculada' }, 500);
		const cache = typeof caches !== 'undefined' ? caches.default : null;
		const cacheReq = new Request(url.toString(), { method: 'GET' });
		if (url.searchParams.get('fresh') !== '1' && cache) {
			const hit = await cache.match(cacheReq);
			if (hit) return hit;
		}
		const rawDays = Number(url.searchParams.get('days') || 30);
		const days = Number.isFinite(rawDays) ? Math.max(1, Math.min(365, Math.floor(rawDays))) : 30;
		const res = jsonRes(await queryStats(env.DB, days), 200, { 'Cache-Control': 'public, max-age=60' });
		if (cache) cache.put(cacheReq, res.clone()).catch(() => {});
		return res;
	}

	// --- REPOSITORIO: FAIL-OPEN 100% ---
	// Siempre servimos primero el recurso estático desde Cloudflare Pages.
	const response = await next();

	try {
		if (request.method === 'GET' && response.status < 400 && env.DB) {
			context.waitUntil(recordAptRequest(env.DB, env, request, pathname).catch(() => {}));
		}
	} catch {
		// Nunca interrumpir la descarga del repositorio
	}

	return response;
}

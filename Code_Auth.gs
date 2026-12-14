/**
 * ============================================================================
 *  Code_Auth.gs — AUTENTIKASI, SESI, SSO (Google), PEMETAAN AKUN
 *  Aplikasi: EA Telaah & Roadmap Pengembangan SI
 * ============================================================================
 *  RINGKASAN
 *  - Login password diverifikasi DI SERVER. Password disimpan sebagai hash
 *    (HMAC-SHA256 berulang + salt) di sheet "UserAuth". Password tidak pernah
 *    dikirim ke browser lagi.
 *  - Setelah login (password / Google), server membuat token sesi
 *    acak. Browser mengirim token itu pada setiap panggilan google.script.run,
 *    dan server memeriksa identitas + hak akses (authGate_) sebelum memproses.
 *  - SSO memakai OpenID Connect "authorization code" + PKCE. Kode ditukar
 *    langsung oleh server ke endpoint token penyedia (TLS + client secret),
 *    sehingga id_token boleh diterima tanpa verifikasi tanda tangan
 *    (OpenID Connect Core 1.0 §3.1.3.7 butir 6). Klaim iss/aud/exp/nonce/email_verified
 *    tetap diperiksa.
 *  - Pemetaan identitas SSO → username aplikasi ada di sheet "IdentitasAkun".
 *    Orang yang login SSO tetapi belum dipetakan masuk ke "PermintaanAkses".
 *
 *  SCRIPT PROPERTIES (Project Settings › Script properties)
 *    AUTH_GOOGLE_CLIENT_ID    OAuth client ID (Google Cloud, tipe Web application)
 *    AUTH_GOOGLE_CLIENT_SECRET
 *    AUTH_GOOGLE_DOMAINS      opsional: batasi domain Google, mis. "gmail.com,kemenkeu.go.id"
 *    AUTH_PASSWORD_LOGIN      "ya" (default) | "admin" (hanya Admin) | "tidak"
 *    AUTH_SESSION_HOURS       lama sesi, 1–6 jam (default 6; batas CacheService)
 *    AUTH_REDIRECT_URI        opsional; default URL /exec web app ini
 *
 *  FUNGSI MANUAL (jalankan dari editor)
 *    authSetup()                    buat sheet, migrasi password lama → hash, tampilkan redirect URI
 *    authInfo()                     tampilkan konfigurasi & redirect URI yang harus didaftarkan
 *    authResetPassword('user','pw') reset darurat password satu akun
 * ============================================================================
 */

var AUTH_SHEETS = { CRED: 'UserAuth', ID: 'IdentitasAkun', REQ: 'PermintaanAkses' };
var AUTH_HEAD = {
  UserAuth: ['username', 'algo', 'iter', 'salt', 'hash', 'updatedAt', 'updatedBy', 'mustChange'],
  IdentitasAkun: ['id', 'username', 'provider', 'subject', 'email', 'namaIdp', 'status', 'linkedAt', 'linkedBy', 'lastLoginAt', 'catatan'],
  PermintaanAkses: ['id', 'provider', 'subject', 'email', 'namaIdp', 'requestedAt', 'status', 'handledBy', 'handledAt', 'username', 'catatan']
};
var AUTH_ITER = 1500;
var AUTH_DEFAULT_PW = 'pusakti';
var AUTH_PROVIDERS = {
  google: { label: 'Akun Google' }
};
// Default matriks hak akses (sama dengan RBAC_GROUPS di Index.html): [Admin, Penelaah, Viewer]
var AUTH_APP_DEF = {
  'usulan.buat': [2, 2, 0], 'usulan.ubah': [2, 2, 0], 'usulan.hapus': [2, 2, 0], 'usulan.arsip': [2, 2, 0],
  'usulan.periode': [2, 0, 0], 'usulan.impor': [2, 2, 0], 'usulan.loloskan': [2, 0, 0], 'agregasi.kelola': [2, 2, 0], 'telaah.isi': [2, 2, 0], 'portofolio.ubah': [2, 2, 0],
  'asisten.pakai': [2, 2, 2], 'admin.user': [2, 0, 0], 'admin.matriks': [2, 0, 0], 'admin.config': [2, 0, 0], 'admin.keaktifan': [2, 0, 0]
};
// [PMO, Project Manager, Anggota Tim, Pengamat]
var AUTH_PRJ_DEF = { 'proyek.buat': [2, 2, 0, 0], 'proyek.kelola': [2, 1, 0, 0], 'proyek.kontribusi': [2, 1, 1, 0] };
var AUTH_PRJ_ROLES = ['PMO', 'Project Manager', 'Anggota Tim', 'Pengamat'];

/* ───────────────────────────── Util ───────────────────────────── */

function authProps_() { return PropertiesService.getScriptProperties().getProperties(); }
function authNow_() { return Utilities.formatDate(new Date(), 'Asia/Jakarta', 'yyyy-MM-dd HH:mm:ss'); }
function authRand_(n) {
  var s = '';
  while (s.length < (n || 43)) s += Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, Utilities.getUuid() + Utilities.getUuid() + Date.now())).replace(/=+$/, '');
  return s.substring(0, n || 43);
}
function authBytes_(s) { return Utilities.newBlob(String(s)).getBytes(); }
function authB64u_(bytes) { return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, ''); }
function authHash_(pw, salt, iter) {
  var key = authBytes_(salt + '|' + pw), h = Utilities.computeHmacSha256Signature(authBytes_(pw), key);
  for (var i = 0; i < (iter || AUTH_ITER); i++) h = Utilities.computeHmacSha256Signature(h, key);
  return Utilities.base64Encode(h);
}
function authEq_(a, b) { a = String(a); b = String(b); if (a.length !== b.length) return false; var r = 0; for (var i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }
function authStr_(v, max) { v = (v === null || v === undefined) ? '' : String(v); return max && v.length > max ? v.substring(0, max) : v; }
function authCell_(v) { if (v === null || v === undefined) return ''; if (typeof v === 'number' || typeof v === 'boolean') return v; v = String(v); return /^[=+\-@]/.test(v) ? "'" + v : v; }
/** Kebalikan authCell_: buang apostrof pelindung formula agar nilai (mis. salt/hash yang diawali + atau -) terbaca utuh. */
function authUncell_(v) { if (v === null || v === undefined) return ''; v = String(v); return /^'[=+\-@]/.test(v) ? v.substring(1) : v; }
function authErr_(msg, code) { var e = new Error(msg); e.authCode = code || 'denied'; return e; }

/* ───────────────────────────── Sheet sederhana (header-mapped) ───────────────────────────── */

function authSheet_(name) {
  var ss = db_(), sh = ss.getSheetByName(name), head = AUTH_HEAD[name];
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold').setBackground('#005FAC').setFontColor('#FFFFFF');
    sh.setFrozenRows(1);
    sh.getRange(1, 1, sh.getMaxRows(), head.length).setNumberFormat('@');
    if (name === AUTH_SHEETS.CRED) { try { sh.protect().setDescription('Kredensial aplikasi — jangan disunting manual').setWarningOnly(true); } catch (e) {} }
  } else {
    var cur = sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0].map(String);
    var miss = head.filter(function (h) { return cur.indexOf(h) < 0; });
    if (miss.length) sh.getRange(1, cur.filter(String).length + 1, 1, miss.length).setValues([miss]).setFontWeight('bold');
  }
  return sh;
}
function authRows_(name) {
  var sh = authSheet_(name), last = sh.getLastRow(), lc = sh.getLastColumn();
  if (last < 2) return [];
  var head = sh.getRange(1, 1, 1, lc).getValues()[0].map(String), vals = sh.getRange(2, 1, last - 1, lc).getValues();
  return vals.map(function (r, i) { var o = { _row: i + 2 }; head.forEach(function (h, j) { if (h) o[h] = authUncell_(r[j]); }); return o; })
    .filter(function (o) { return o[AUTH_HEAD[name][0]]; });
}
function authWriteRow_(name, obj) {
  var sh = authSheet_(name), lc = sh.getLastColumn(), head = sh.getRange(1, 1, 1, lc).getValues()[0].map(String);
  var row = head.map(function (h) { return obj[h] === undefined ? '' : authCell_(obj[h]); });
  if (obj._row) sh.getRange(obj._row, 1, 1, lc).setValues([row]);
  else { var r = sh.getLastRow() + 1; sh.getRange(r, 1, 1, lc).setNumberFormat('@'); sh.getRange(r, 1, 1, lc).setValues([row]); obj._row = r; }
  return obj;
}
function authDeleteRow_(name, rowNum) { authSheet_(name).deleteRow(rowNum); }

/* ───────────────────────────── Pengguna, role, matriks (dengan cache) ───────────────────────────── */

function authUsers_() {
  var c = CacheService.getScriptCache(), hit = c.get('auth_users_v1');
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  var map = {}, ext = {};
  try { if (typeof pmxRead_ === 'function') pmxRead_('userExt').forEach(function (r) { ext[r.key] = r.obj || {}; }); } catch (e) {}
  readRecords_('Users').forEach(function (u) {
    var k = String(u.username || '').trim().toLowerCase(); if (!k) return;
    map[k] = { username: k, nama: String(u.nama || k), role: String(u.role || 'Viewer'), status: String(u.status || 'Aktif'),
      ue1: Array.isArray(u.ue1) ? u.ue1 : String(u.ue1 || '').split(',').map(function (s) { return s.trim(); }).filter(String),
      pmRole: (ext[k] && ext[k].pmRole) || u.pmRole || '' };
  });
  try { c.put('auth_users_v1', JSON.stringify(map), 300); } catch (e) {}
  return map;
}
function authMatrix_() {
  var c = CacheService.getScriptCache(), hit = c.get('auth_matrix_v1');
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  var m = null;
  try { if (typeof pmxRead_ === 'function') { var r = pmxRead_('matrix')[0]; m = r ? r.obj : null; } } catch (e) { m = null; }
  m = m || { app: {}, prj: {} };
  try { c.put('auth_matrix_v1', JSON.stringify(m), 300); } catch (e) {}
  return m;
}
function authInvalidate_() { try { CacheService.getScriptCache().removeAll(['auth_users_v1', 'auth_matrix_v1']); } catch (e) {} }

function authAppVal_(perm, role) {
  if (role === 'Admin' && (perm === 'admin.user' || perm === 'admin.matriks')) return 2;
  var m = authMatrix_(), t = m.app && m.app[perm], v = t ? t[role] : undefined;
  if (v === 0 || v === 1 || v === 2) return v;
  var d = AUTH_APP_DEF[perm]; if (!d) return 0;
  var i = ['Admin', 'Penelaah', 'Viewer'].indexOf(role);
  return i >= 0 ? d[i] : 0;
}
function authPmRole_(u) {
  if (u.pmRole && AUTH_PRJ_ROLES.indexOf(u.pmRole) >= 0) return u.pmRole;
  if (u.role === 'Admin') return 'PMO';
  if (u.role === 'Viewer') return 'Pengamat';
  return authAppVal_('usulan.ubah', u.role) > 0 ? 'Project Manager' : 'Pengamat';
}
function authPrjVal_(perm, u) {
  var r = authPmRole_(u), m = authMatrix_(), t = m.prj && m.prj[perm], v = t ? t[r] : undefined;
  if (v === 0 || v === 1 || v === 2) return v;
  var d = AUTH_PRJ_DEF[perm]; return d ? d[AUTH_PRJ_ROLES.indexOf(r)] : 0;
}
/** perms: ['usulan.ubah', 'prj:proyek.kontribusi', ...]; cukup salah satu. Kosong = cukup login. */
function authHas_(u, perms) {
  if (!perms || !perms.length) return true;
  return perms.some(function (p) { return p.indexOf('prj:') === 0 ? authPrjVal_(p.substring(4), u) > 0 : authAppVal_(p, u.role) > 0; });
}

/* ───────────────────────────── Sesi ───────────────────────────── */

function authSessionHours_() { var h = Number(authProps_().AUTH_SESSION_HOURS) || 6; return Math.max(1, Math.min(6, h)); }
function authCreateSession_(username, via) {
  var tok = authRand_(48), s = { u: username, via: via, at: Date.now() };
  CacheService.getScriptCache().put('auth_s_' + tok, JSON.stringify(s), authSessionHours_() * 3600);
  return tok;
}
function authSession_(tok) {
  tok = String(tok || ''); if (!/^[A-Za-z0-9_\-]{40,80}$/.test(tok)) return null;
  var c = CacheService.getScriptCache(), raw = c.get('auth_s_' + tok); if (!raw) return null;
  var s; try { s = JSON.parse(raw); } catch (e) { return null; }
  // perpanjang (sliding) bila sudah lewat 30 menit sejak diperpanjang
  if (Date.now() - (s.touch || s.at) > 30 * 60000) { s.touch = Date.now(); try { c.put('auth_s_' + tok, JSON.stringify(s), authSessionHours_() * 3600); } catch (e) {} }
  return s;
}
function authPublicUser_(u, via) {
  return { username: u.username, nama: u.nama, role: u.role, ue1: u.ue1, status: u.status, pmRole: u.pmRole || undefined, via: via || '' };
}

/**
 * Dipanggil di awal setiap fungsi server yang diakses klien.
 * - Memastikan token sesi valid & pengguna aktif.
 * - Memeriksa izin (salah satu dari perms).
 * - Mengganti payload.actor dan auditLog.user/role dengan identitas sesi (tidak bisa dipalsukan klien).
 * Melempar Error dengan authCode 'expired' / 'denied'.
 */
function authGate_(payload, perms) {
  payload = payload || {};
  var s = authSession_(payload._sess);
  if (!s) throw authErr_('Sesi berakhir atau tidak valid. Silakan login ulang.', 'expired');
  var u = authUsers_()[s.u];
  if (!u || u.status === 'Nonaktif') throw authErr_('Akun tidak aktif.', 'expired');
  if (!authHas_(u, perms)) throw authErr_('Anda tidak memiliki hak akses untuk tindakan ini.', 'denied');
  payload.actor = u.nama;
  if (payload.auditLog && typeof payload.auditLog === 'object') { payload.auditLog.user = u.nama; payload.auditLog.role = u.role; }
  delete payload._sess;
  return u;
}
/** Bungkus respons gagal autentikasi agar klien bisa bereaksi (logout otomatis bila expired). */
function authFail_(e) {
  return { success: false, auth: e && e.authCode ? e.authCode : undefined, message: String(e && e.message ? e.message : e) };
}

/* ───────────────────────────── Password ───────────────────────────── */

function authCred_(username) { return authRows_(AUTH_SHEETS.CRED).filter(function (r) { return r.username === username; })[0] || null; }
function authSetPassword_(username, pw, by, mustChange, skipPolicy) {
  pw = String(pw || '');
  if (!pw) throw new Error('Password kosong.');
  if (!skipPolicy && pw.length < 8) throw new Error('Password minimal 8 karakter.');
  var cur = authCred_(username) || { username: username }, salt = authRand_(24);
  cur.algo = 'hmac-sha256'; cur.iter = AUTH_ITER; cur.salt = salt; cur.hash = authHash_(pw, salt, AUTH_ITER);
  cur.updatedAt = authNow_(); cur.updatedBy = by || username; cur.mustChange = mustChange ? 'ya' : '';
  authWriteRow_(AUTH_SHEETS.CRED, cur);
}
/** Pindahkan password teks polos lama (di JSON sheet Users) ke UserAuth, lalu hapus dari Users. */
function authMigratePasswords_() {
  var list = readRecords_('Users'), changed = false, have = {}, created = 0;
  authRows_(AUTH_SHEETS.CRED).forEach(function (r) { have[r.username] = true; });
  list.forEach(function (u) {
    var k = String(u.username || '').trim().toLowerCase();
    if (u.password !== undefined) {
      if (k && !have[k] && String(u.password)) { authSetPassword_(k, String(u.password), 'migrasi', String(u.password) === AUTH_DEFAULT_PW || String(u.password).length < 8, true); have[k] = true; }
      delete u.password; changed = true;
    }
    // Akun lama tanpa password tersimpan: versi lama memakai default 'pusakti' → buatkan kredensial wajib-ganti
    if (k && !have[k]) { authSetPassword_(k, AUTH_DEFAULT_PW, 'migrasi-default', true, true); have[k] = true; created++; }
  });
  if (changed) writeRecords_('Users', list);
  return { moved: changed, created: created };
}
function authPasswordMode_() { var v = String(authProps_().AUTH_PASSWORD_LOGIN || 'ya').toLowerCase(); return v === 'tidak' ? 'off' : (v === 'admin' ? 'admin' : 'on'); }

function authLogin(payload) {
  try {
    payload = payload || {};
    var uname = authStr_(payload.username, 80).trim().toLowerCase(), pw = String(payload.password || '');
    if (!uname || !pw) throw new Error('Isi username dan password.');
    var c = CacheService.getScriptCache(), fk = 'auth_fail_' + Utilities.base64EncodeWebSafe(uname).substring(0, 60), fails = Number(c.get(fk) || 0);
    if (fails >= 5) throw new Error('Terlalu banyak percobaan gagal. Coba lagi dalam 10 menit.');
    var lock = LockService.getScriptLock(); lock.waitLock(20000);
    try { authMigratePasswords_(); } finally { lock.releaseLock(); }
    authInvalidate_();
    var u = authUsers_()[uname], cred = authCred_(uname), mode = authPasswordMode_();
    var ok = !!(u && cred && cred.hash && authEq_(authHash_(pw, cred.salt, Number(cred.iter) || AUTH_ITER), cred.hash));
    if (!ok || u.status === 'Nonaktif') { c.put(fk, String(fails + 1), 600); authActLog_(uname, u ? u.role : '', 'gagal'); throw new Error('Username atau password tidak sesuai / akun nonaktif.'); }
    if (mode === 'off' || (mode === 'admin' && u.role !== 'Admin')) throw new Error('Login dengan password dinonaktifkan. Gunakan tombol login akun Google.');
    c.remove(fk);
    var tok = authCreateSession_(uname, 'password');
    return { success: true, token: tok, user: authPublicUser_(u, 'password'), mustChange: cred.mustChange === 'ya' || pw === AUTH_DEFAULT_PW };
  } catch (e) { return authFail_(e); }
}

function authChangePassword(payload) {
  try {
    var u = authGate_(payload, []);
    var cred = authCred_(u.username), oldPw = String(payload.oldPassword || ''), newPw = String(payload.newPassword || '');
    if (cred && cred.hash && !authEq_(authHash_(oldPw, cred.salt, Number(cred.iter) || AUTH_ITER), cred.hash)) throw new Error('Password lama tidak sesuai.');
    if (newPw.length < 8) throw new Error('Password baru minimal 8 karakter.');
    if (newPw === oldPw) throw new Error('Password baru harus berbeda dari password lama.');
    if (newPw.toLowerCase() === AUTH_DEFAULT_PW) throw new Error('Password ini terlalu umum.');
    authSetPassword_(u.username, newPw, u.username, false);
    appendAudit_({ timestamp: authNow_(), user: u.nama, role: u.role, modul: 'Administrasi', recordId: u.username, aksi: 'Ganti Password Mandiri', perubahan: 'Berhasil', keterangan: '' });
    return { success: true };
  } catch (e) { return authFail_(e); }
}

function authMe(payload) {
  try {
    var u = authGate_(payload, []);
    var ids = authRows_(AUTH_SHEETS.ID).filter(function (r) { return r.username === u.username; }).map(function (r) { return { provider: r.provider, email: r.email, status: r.status, lastLoginAt: r.lastLoginAt, bound: !!r.subject }; });
    var cred = authCred_(u.username);
    return { success: true, user: authPublicUser_(u), identities: ids, hasPassword: !!(cred && cred.hash), mustChange: !!(cred && cred.mustChange === 'ya'), providers: authProviderList_() };
  } catch (e) { return authFail_(e); }
}

function authLogout(payload) {
  try { var t = String((payload && payload._sess) || ''); if (t) CacheService.getScriptCache().remove('auth_s_' + t); } catch (e) {}
  return { success: true };
}

/* ───────────────────────────── SSO (OpenID Connect) ───────────────────────────── */

function authRedirectUri_() { return authProps_().AUTH_REDIRECT_URI || ScriptApp.getService().getUrl(); }
function authProviderCfg_(id) {
  var p = authProps_();
  if (id === 'google') {
    if (!p.AUTH_GOOGLE_CLIENT_ID || !p.AUTH_GOOGLE_CLIENT_SECRET) return null;
    return { id: id, clientId: p.AUTH_GOOGLE_CLIENT_ID.trim(), secret: p.AUTH_GOOGLE_CLIENT_SECRET.trim(),
      auth: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token',
      scope: 'openid email profile', extra: { prompt: 'select_account' },
      domains: String(p.AUTH_GOOGLE_DOMAINS || '').split(',').map(function (d) { return d.trim().toLowerCase(); }).filter(String) };
  }
  return null;
}
function authProviderList_() {
  return Object.keys(AUTH_PROVIDERS).filter(function (k) { return !!authProviderCfg_(k); }).map(function (k) { return { id: k, label: AUTH_PROVIDERS[k].label }; });
}
function authQuery_(o) { return Object.keys(o).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(o[k]); }).join('&'); }
function authStartUrl_(provider, linkUser) {
  var cfg = authProviderCfg_(provider); if (!cfg) throw new Error('Login ' + provider + ' belum dikonfigurasi.');
  var state = authRand_(40), nonce = authRand_(32), verifier = authRand_(64);
  var challenge = authB64u_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, verifier, Utilities.Charset.US_ASCII));
  CacheService.getScriptCache().put('auth_st_' + state, JSON.stringify({ p: provider, n: nonce, v: verifier, link: linkUser || '' }), 900);
  var q = { client_id: cfg.clientId, response_type: 'code', redirect_uri: authRedirectUri_(), scope: cfg.scope, state: state, nonce: nonce, code_challenge: challenge, code_challenge_method: 'S256' };
  Object.keys(cfg.extra || {}).forEach(function (k) { q[k] = cfg.extra[k]; });
  return cfg.auth + '?' + authQuery_(q);
}

/** Untuk halaman login: daftar penyedia aktif + URL login (state baru, berlaku 15 menit). */
function authPublicConfig() {
  try {
    var mode = authPasswordMode_();
    return { success: true, password: mode, providers: authProviderList_().map(function (p) { return { id: p.id, label: p.label, url: authStartUrl_(p.id, '') }; }) };
  } catch (e) { return authFail_(e); }
}
/** Untuk menautkan akun SSO ke akun yang sedang login. */
function authLinkStart(payload) {
  try { var u = authGate_(payload, []); return { success: true, url: authStartUrl_(String(payload.provider || ''), u.username) }; }
  catch (e) { return authFail_(e); }
}

function authJwtPayload_(jwt) {
  var parts = String(jwt || '').split('.'); if (parts.length < 2) throw new Error('id_token tidak valid.');
  var s = parts[1].replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
  return JSON.parse(Utilities.newBlob(Utilities.base64Decode(s)).getDataAsString('UTF-8'));
}
function authExchange_(cfg, code, st) {
  var res = UrlFetchApp.fetch(cfg.token, { method: 'post', muteHttpExceptions: true, payload: {
    client_id: cfg.clientId, client_secret: cfg.secret, grant_type: 'authorization_code', code: code, redirect_uri: authRedirectUri_(), code_verifier: st.v } });
  var txt = res.getContentText(), j = {}; try { j = JSON.parse(txt); } catch (e) {}
  if (res.getResponseCode() !== 200 || !j.id_token) throw new Error('Penukaran kode gagal (' + res.getResponseCode() + '): ' + (j.error_description || j.error || 'tanpa keterangan'));
  var c = authJwtPayload_(j.id_token), now = Math.floor(Date.now() / 1000);
  if (String(c.aud) !== cfg.clientId && !(Array.isArray(c.aud) && c.aud.indexOf(cfg.clientId) >= 0)) throw new Error('id_token bukan untuk aplikasi ini.');
  if (!c.exp || c.exp < now - 60) throw new Error('id_token kedaluwarsa.');
  if (c.nonce !== st.n) throw new Error('Nonce tidak cocok.');
  if (['https://accounts.google.com', 'accounts.google.com'].indexOf(c.iss) < 0) throw new Error('Penerbit token tidak dikenal.');
  if (c.email_verified !== true && c.email_verified !== 'true') throw new Error('Email Google belum terverifikasi.');
  var em = String(c.email || '').toLowerCase(), dom = em.split('@')[1] || '';
  if (cfg.domains.length && cfg.domains.indexOf(dom) < 0) throw new Error('Domain ' + dom + ' tidak diizinkan.');
  return { provider: 'google', subject: String(c.sub), email: em, nama: String(c.name || '') };
}

/** Dipanggil dari doGet saat penyedia mengembalikan ?code=&state= (atau ?error=). */
function authCallback_(e) {
  var p = (e && e.parameter) || {}, out = {};
  try {
    var c = CacheService.getScriptCache(), raw = c.get('auth_st_' + String(p.state || ''));
    if (!raw) throw new Error('Sesi login kedaluwarsa atau sudah dipakai. Silakan ulangi.');
    c.remove('auth_st_' + p.state);
    var st = JSON.parse(raw);
    if (p.error) throw new Error('Login dibatalkan / ditolak penyedia: ' + authStr_(p.error_description || p.error, 200));
    var cfg = authProviderCfg_(st.p); if (!cfg) throw new Error('Penyedia login belum dikonfigurasi.');
    var idt = authExchange_(cfg, String(p.code || ''), st);
    out = authBindOrLogin_(idt, st.link);
    out.provider = st.p;
  } catch (err) {
    out = { ok: false, error: String(err && err.message ? err.message : err) };
  }
  return HtmlService.createHtmlOutputFromFile(HTML_FILE)
    .setTitle(APP_TITLE)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .append('<script>window.__SSO_RESULT=' + JSON.stringify(out).replace(/</g, '\\u003c') + ';try{if(window.ssoHandleResult)ssoHandleResult(window.__SSO_RESULT);}catch(x){}</script>');
}

function authBindOrLogin_(idt, linkUser) {
  var lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    var rows = authRows_(AUTH_SHEETS.ID), users = authUsers_(), now = authNow_();
    var bySub = rows.filter(function (r) { return r.provider === idt.provider && r.subject === idt.subject; })[0];
    if (linkUser) {   // menautkan akun SSO ke akun yang sedang login
      if (bySub && bySub.username !== linkUser) throw new Error('Akun ' + idt.email + ' sudah terhubung ke pengguna lain.');
      var rec = bySub || rows.filter(function (r) { return r.provider === idt.provider && !r.subject && r.email === idt.email && r.username === linkUser; })[0] || { id: 'ID-' + authRand_(10), username: linkUser, provider: idt.provider, linkedAt: now, linkedBy: linkUser + ' (mandiri)', status: 'Aktif' };
      rec.subject = idt.subject; rec.email = idt.email; rec.namaIdp = idt.nama;
      authWriteRow_(AUTH_SHEETS.ID, rec);
      return { ok: true, linked: true, email: idt.email };
    }
    var rec2 = bySub;
    if (!rec2) {   // pemetaan awal oleh Admin berdasarkan email (subject belum terisi)
      rec2 = rows.filter(function (r) { return r.provider === idt.provider && !r.subject && r.email && r.email.toLowerCase() === idt.email; })[0];
      if (rec2) { rec2.subject = idt.subject; rec2.namaIdp = idt.nama; }
    }
    if (!rec2 || rec2.status === 'Diblokir' || !users[rec2.username] || users[rec2.username].status === 'Nonaktif') {
      if (rec2 && rec2.status === 'Diblokir') return { ok: false, error: 'Akun ' + idt.email + ' diblokir oleh Admin.' };
      var reqs = authRows_(AUTH_SHEETS.REQ), ex = reqs.filter(function (r) { return r.provider === idt.provider && r.subject === idt.subject && r.status === 'Menunggu'; })[0];
      if (!ex) authWriteRow_(AUTH_SHEETS.REQ, { id: 'REQ-' + authRand_(8), provider: idt.provider, subject: idt.subject, email: idt.email, namaIdp: idt.nama, requestedAt: now, status: 'Menunggu' });
      return { ok: false, pending: true, email: idt.email, nama: idt.nama };
    }
    rec2.lastLoginAt = now; rec2.email = idt.email || rec2.email;
    authWriteRow_(AUTH_SHEETS.ID, rec2);
    var u = users[rec2.username], tok = authCreateSession_(u.username, idt.provider);
    return { ok: true, token: tok, user: authPublicUser_(u, idt.provider), email: idt.email };
  } finally { lock.releaseLock(); }
}

/* ───────────────────────────── Admin: pemetaan & permintaan ───────────────────────────── */

function authAdminList(payload) {
  try {
    authGate_(payload, ['admin.user']);
    var strip = function (r) { var o = {}; Object.keys(r).forEach(function (k) { if (k !== '_row') o[k] = r[k]; }); o.bound = !!r.subject; delete o.subject; return o; };
    return { success: true, identities: authRows_(AUTH_SHEETS.ID).map(strip), requests: authRows_(AUTH_SHEETS.REQ).map(strip), providers: authProviderList_(), redirectUri: authRedirectUri_(), passwordMode: authPasswordMode_() };
  } catch (e) { return authFail_(e); }
}
function authNormIdentity_(o, users) {
  var username = authStr_(o.username, 80).trim().toLowerCase(), provider = String(o.provider || '');
  if (!users[username]) throw new Error('Username tidak ditemukan: ' + username);
  if (!AUTH_PROVIDERS[provider]) throw new Error('Penyedia tidak dikenal: ' + provider);
  var email = authStr_(o.email, 200).trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Email/UPN tidak valid: ' + (o.email || '(kosong)'));
  return { username: username, provider: provider, email: email, status: o.status === 'Diblokir' ? 'Diblokir' : 'Aktif', catatan: authStr_(o.catatan, 300) };
}
function authAdminSave(payload) {
  try {
    var me = authGate_(payload, ['admin.user']);
    var lock = LockService.getScriptLock(); lock.waitLock(20000);
    try {
      var users = authUsers_(), rows = authRows_(AUTH_SHEETS.ID), n = authNormIdentity_(payload.identity || {}, users);
      var rec = payload.identity.id ? rows.filter(function (r) { return r.id === payload.identity.id; })[0] : null;
      var dup = rows.filter(function (r) { return r.provider === n.provider && r.email === n.email && (!rec || r.id !== rec.id); })[0];
      if (dup) throw new Error(n.email + ' (' + n.provider + ') sudah dipetakan ke ' + dup.username + '.');
      if (!rec) rec = { id: 'ID-' + authRand_(10), linkedAt: authNow_(), linkedBy: me.nama };
      else if (rec.email !== n.email || rec.provider !== n.provider) rec.subject = '';   // email/penyedia berubah: ikatan lama dilepas
      Object.keys(n).forEach(function (k) { rec[k] = n[k]; });
      authWriteRow_(AUTH_SHEETS.ID, rec);
      appendAudit_({ timestamp: authNow_(), user: me.nama, role: me.role, modul: 'Administrasi', recordId: n.username, aksi: 'Pemetaan Akun SSO', perubahan: n.provider + ': ' + n.email + ' (' + n.status + ')', keterangan: '' });
      return { success: true, id: rec.id };
    } finally { lock.releaseLock(); }
  } catch (e) { return authFail_(e); }
}
function authAdminDelete(payload) {
  try {
    var me = authGate_(payload, ['admin.user']);
    var rec = authRows_(AUTH_SHEETS.ID).filter(function (r) { return r.id === payload.id; })[0];
    if (!rec) return { success: true, skipped: true };
    authDeleteRow_(AUTH_SHEETS.ID, rec._row);
    appendAudit_({ timestamp: authNow_(), user: me.nama, role: me.role, modul: 'Administrasi', recordId: rec.username, aksi: 'Hapus Pemetaan SSO', perubahan: rec.provider + ': ' + rec.email, keterangan: '' });
    return { success: true };
  } catch (e) { return authFail_(e); }
}
function authAdminImport(payload) {
  try {
    var me = authGate_(payload, ['admin.user']), list = Array.isArray(payload.rows) ? payload.rows.slice(0, 1000) : [];
    var lock = LockService.getScriptLock(); lock.waitLock(30000);
    try {
      var users = authUsers_(), rows = authRows_(AUTH_SHEETS.ID), ok = 0, errors = [];
      list.forEach(function (o, i) {
        try {
          var n = authNormIdentity_(o, users), ex = rows.filter(function (r) { return r.provider === n.provider && r.email === n.email; })[0];
          if (ex && ex.username !== n.username) throw new Error(n.email + ' sudah dipetakan ke ' + ex.username);
          if (ex) return;
          var rec = { id: 'ID-' + authRand_(10), linkedAt: authNow_(), linkedBy: me.nama + ' (impor)' };
          Object.keys(n).forEach(function (k) { rec[k] = n[k]; });
          authWriteRow_(AUTH_SHEETS.ID, rec); rows.push(rec); ok++;
        } catch (err) { errors.push('Baris ' + (i + 1) + ': ' + err.message); }
      });
      appendAudit_({ timestamp: authNow_(), user: me.nama, role: me.role, modul: 'Administrasi', recordId: 'BATCH', aksi: 'Impor Pemetaan SSO', perubahan: ok + ' baris', keterangan: errors.length + ' gagal' });
      return { success: true, imported: ok, errors: errors.slice(0, 50) };
    } finally { lock.releaseLock(); }
  } catch (e) { return authFail_(e); }
}
/** action: 'approve' (petakan ke username yang ada) | 'create' (buat user baru) | 'reject' */
function authAdminResolve(payload) {
  try {
    var me = authGate_(payload, ['admin.user']);
    var lock = LockService.getScriptLock(); lock.waitLock(30000);
    try {
      var req = authRows_(AUTH_SHEETS.REQ).filter(function (r) { return r.id === payload.id; })[0];
      if (!req) throw new Error('Permintaan tidak ditemukan.');
      if (req.status !== 'Menunggu') throw new Error('Permintaan sudah diproses.');
      var action = String(payload.action || ''), uname = authStr_(payload.username, 80).trim().toLowerCase();
      if (action === 'create') {
        if (!/^[a-z0-9._\-]{3,40}$/.test(uname)) throw new Error('Username baru tidak valid (3–40 huruf kecil/angka/titik).');
        var list = readRecords_('Users');
        if (list.some(function (u) { return String(u.username).toLowerCase() === uname; })) throw new Error('Username sudah dipakai.');
        var role = authStr_(payload.role, 40) || 'Viewer';
        list.push({ username: uname, nama: authStr_(payload.nama || req.namaIdp || uname, 120), role: role, status: 'Aktif', ue1: Array.isArray(payload.ue1) ? payload.ue1 : [] });
        writeRecords_('Users', list); authInvalidate_();
        action = 'approve';
      }
      if (action === 'approve') {
        if (!authUsers_()[uname]) throw new Error('Username tidak ditemukan: ' + uname);
        var rows = authRows_(AUTH_SHEETS.ID), taken = rows.filter(function (r) { return r.provider === req.provider && r.subject === req.subject; })[0];
        if (taken && taken.username !== uname) throw new Error('Akun ini sudah terhubung ke ' + taken.username + '.');
        if (!taken) authWriteRow_(AUTH_SHEETS.ID, { id: 'ID-' + authRand_(10), username: uname, provider: req.provider, subject: req.subject, email: req.email, namaIdp: req.namaIdp, status: 'Aktif', linkedAt: authNow_(), linkedBy: me.nama + ' (permintaan)' });
        req.status = 'Disetujui'; req.username = uname;
      } else if (action === 'reject') { req.status = 'Ditolak'; req.catatan = authStr_(payload.catatan, 300); }
      else throw new Error('Aksi tidak dikenal.');
      req.handledBy = me.nama; req.handledAt = authNow_();
      authWriteRow_(AUTH_SHEETS.REQ, req);
      appendAudit_({ timestamp: authNow_(), user: me.nama, role: me.role, modul: 'Administrasi', recordId: req.email, aksi: 'Permintaan Akses SSO', perubahan: req.status + (req.username ? ' → ' + req.username : ''), keterangan: req.provider });
      return { success: true };
    } finally { lock.releaseLock(); }
  } catch (e) { return authFail_(e); }
}

/** Dipanggil saveUsersAdmin: buang password dari record, simpan password baru (bila ada) sebagai hash. */
function authProcessUsersSave_(users, me) {
  users.forEach(function (u) {
    var k = String(u.username || '').trim().toLowerCase();
    var np = u.newPassword; delete u.newPassword; delete u.password;
    if (k && np) authSetPassword_(k, String(np), me ? me.username : 'admin', true);
  });
  authInvalidate_();
  return users;
}

/** Catat login gagal langsung dari server ke AktivitasLog (klien tidak punya sesi saat gagal). */
function authActLog_(u, r, ty) {
  try {
    if (typeof pmxEnsure_ !== 'function') return;
    var sh = pmxEnsure_('AktivitasLog', ['id', 't', 'u', 'r', 'ty', 'v', 'diterima', 'oleh']);
    sh.getRange(sh.getLastRow() + 1, 1, 1, 8).setValues([['srv-' + authRand_(12), new Date().toISOString(), authCell_(u), authCell_(r), ty, '', authNow_(), 'server']]);
  } catch (e) {}
}

/* ───────────────────────────── Fungsi manual ───────────────────────────── */

function authSetup() {
  [AUTH_SHEETS.CRED, AUTH_SHEETS.ID, AUTH_SHEETS.REQ].forEach(authSheet_);
  var lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    var m = authMigratePasswords_();
    Logger.log(m.moved ? 'Password lama dipindahkan ke sheet UserAuth (ter-hash) dan dihapus dari sheet Users.' : 'Tidak ada password teks polos yang perlu dimigrasi.');
    if (m.created) Logger.log(m.created + ' akun belum punya password → diberi password awal "' + AUTH_DEFAULT_PW + '" dan WAJIB diganti saat login pertama.');
  }
  finally { lock.releaseLock(); }
  authInvalidate_();
  authInfo();
}
function authInfo() {
  var p = authProps_();
  Logger.log('Redirect URI yang harus didaftarkan di Google Cloud (Authorized redirect URIs):\n  ' + authRedirectUri_());
  Logger.log('Google    : ' + (authProviderCfg_('google') ? 'aktif' + (p.AUTH_GOOGLE_DOMAINS ? ' (domain: ' + p.AUTH_GOOGLE_DOMAINS + ')' : '') : 'belum dikonfigurasi'));
  Logger.log('Login password: ' + authPasswordMode_() + ' · Lama sesi: ' + authSessionHours_() + ' jam');
}
/** Jalankan dari editor bila login bermasalah; salin isi Execution log. Tidak menampilkan nilai rahasia. */
function authDiagnose() {
  var p = authProps_(), L = function (t) { Logger.log(t); };
  L('== Script Properties (hanya nama & status) ==');
  ['AUTH_GOOGLE_CLIENT_ID', 'AUTH_GOOGLE_CLIENT_SECRET', 'AUTH_GOOGLE_DOMAINS', 'AUTH_PASSWORD_LOGIN', 'AUTH_SESSION_HOURS', 'AUTH_REDIRECT_URI']
    .forEach(function (k) { L('  ' + k + ' : ' + (p[k] ? 'terisi (' + String(p[k]).trim().length + ' karakter)' : 'KOSONG')); });
  var mirip = Object.keys(p).filter(function (k) { return /AUTH|TENANT|CLIENT|SECRET/i.test(k) && !/^AUTH_(GOOGLE_CLIENT_ID|GOOGLE_CLIENT_SECRET|GOOGLE_DOMAINS|PASSWORD_LOGIN|SESSION_HOURS|REDIRECT_URI)$/.test(k); });
  var lama = mirip.filter(function (k) { return /^AUTH_MS_/.test(k); }); mirip = mirip.filter(function (k) { return lama.indexOf(k) < 0; });
  if (lama.length) L('  ℹ Properti Microsoft tidak dipakai lagi (boleh dihapus): ' + lama.join(', '));
  if (mirip.length) L('  ⚠ Nama properti tidak dikenali (cek ejaan/spasi): ' + mirip.map(function (k) { return '"' + k + '"'; }).join(', '));
  L('== Redirect URI ==\n  ' + authRedirectUri_());
  if (!/\/exec$/.test(authRedirectUri_())) L('  ⚠ Redirect URI tidak berakhiran /exec. Isi AUTH_REDIRECT_URI dengan URL /exec deployment.');
  var cfg = authPublicConfig();
  L('== authPublicConfig ==\n  ' + (cfg.success ? 'mode password: ' + cfg.password + ' · tombol SSO: ' + (cfg.providers.map(function (x) { return x.id; }).join(', ') || 'TIDAK ADA (karena properti di atas belum lengkap)') : 'ERROR: ' + cfg.message));
  var users = authUsers_(), creds = {}, ids = authRows_(AUTH_SHEETS.ID);
  authRows_(AUTH_SHEETS.CRED).forEach(function (r) { creds[r.username] = r; });
  var names = Object.keys(users), noCred = names.filter(function (k) { return !creds[k] || !creds[k].hash; }), nonaktif = names.filter(function (k) { return users[k].status === 'Nonaktif'; });
  L('== Akun ==\n  Users: ' + names.length + ' · punya password (UserAuth): ' + (names.length - noCred.length) + ' · nonaktif: ' + nonaktif.length);
  if (noCred.length) L('  ⚠ Belum punya password: ' + noCred.slice(0, 30).join(', ') + (noCred.length > 30 ? ' …' : '') + '\n    → jalankan authSetup() (diberi password awal "' + AUTH_DEFAULT_PW + '", wajib ganti).');
  var orphan = Object.keys(creds).filter(function (k) { return !users[k]; });
  if (orphan.length) L('  ⚠ Ada di UserAuth tapi tidak ada di Users: ' + orphan.join(', '));
  var byProv = {}; ids.forEach(function (r) { var k = r.provider + ' / ' + (r.subject ? 'sudah login' : 'menunggu login pertama') + (r.status && r.status !== 'Aktif' ? ' / ' + r.status : ''); byProv[k] = (byProv[k] || 0) + 1; });
  L('== Pemetaan SSO ==\n  ' + (ids.length ? Object.keys(byProv).map(function (k) { return k + ': ' + byProv[k]; }).join('\n  ') : 'belum ada'));
  var unk = ids.filter(function (r) { return !users[r.username]; }).map(function (r) { return r.email + '→' + r.username; });
  if (unk.length) L('  ⚠ Pemetaan ke username yang tidak ada: ' + unk.join(', '));
}
function authResetPassword(username, pw) {
  authSetPassword_(String(username).trim().toLowerCase(), String(pw), 'reset-editor', true);
  Logger.log('Password ' + username + ' direset. Pengguna akan diminta menggantinya saat login.');
}

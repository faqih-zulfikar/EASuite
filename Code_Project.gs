/**
 * ============================================================================
 *  Code_Project.gs  —  MODUL BACKEND PROJECT MANAGEMENT (ADITIF / AMAN)
 *  Aplikasi: EA Telaah & Roadmap Pengembangan SI
 * ============================================================================
 *  PRINSIP KEAMANAN DATA
 *  1. File ini DITAMBAHKAN sebagai file baru di proyek Apps Script yang sama.
 *     Jangan mengganti / menghapus Code.gs lama Anda.
 *  2. Modul ini TIDAK PERNAH menulis, mengubah, mengurutkan, atau menghapus
 *     sheet lama (Usulan, Aplikasi, Probis, Users, Config, Audit, dst.).
 *     Seluruh data baru disimpan di sheet BARU:
 *        PeriodeUsulan | Proyek | ProyekRiwayat | ReferensiPihak | UsulanExt | UserExt | RoleMatrix | RoleMatrixRiwayat | AktivitasLog | OrgProbis | ProbisMapping
 *  3. Bila sheet bernama sama sudah ada, hanya KOLOM YANG KURANG yang
 *     ditambahkan di sisi kanan. Baris & kolom lain tidak disentuh.
 *  4. Tidak ada penghapusan permanen: "hapus" = menandai deleted=TRUE
 *     (data tetap ada di sheet dan dapat dipulihkan dengan pmxRestore).
 *  5. Sebelum perubahan, versi lama proyek disalin ke sheet ProyekRiwayat
 *     (append-only). File Drive yang dihapus dari aplikasi hanya dipindah
 *     ke Trash (dapat dipulihkan).
 *  6. Semua penulisan memakai LockService agar tidak saling menimpa.
 *  7. pmxInit() membuat cadangan (salinan Spreadsheet) sebelum membuat sheet baru.
 *
 *  FUNGSI YANG DIPANGGIL APLIKASI (google.script.run)
 *    getProjectData, savePeriodeUsulan, saveRefParties, saveProyek,
 *    deleteProyek, saveUsulanExt, saveUserExt, saveRoleMatrix, logActivityEvents, getActivityLog, saveOrgData, fetchOrgantaCsv, uploadProyekDoc, deleteProyekDoc, pmxPing
 *
 *  FUNGSI UNTUK ANDA JALANKAN MANUAL DI EDITOR (pilih fungsi lalu Run)
 *    pmxDiagnose()          -> hanya MEMBACA, melaporkan apa yang akan dibuat
 *    pmxInit()              -> cadangan + membuat sheet baru (aman, bisa diulang)
 *    pmxBackup()            -> salin Spreadsheet ke folder Drive "Backup"
 *    pmxInstallDailyBackup()/pmxRemoveDailyBackup() -> cadangan harian otomatis
 *    pmxSetSpreadsheet(idAtauUrl) -> bila Spreadsheet tidak otomatis terdeteksi
 *    pmxRestore('PRJ-2026-001') -> memulihkan proyek yang terhapus
 *
 *  Nama fungsi/variabel di file ini berawalan "pmx"/"PMX_" agar tidak bentrok
 *  dengan Code.gs lama. Modul ini TIDAK mendefinisikan doGet / onOpen.
 * ============================================================================
 */

var PMX_VERSION = '1.0.0';
var PMX_CFG = {
  SHEETS: { PERIODE: 'PeriodeUsulan', PROYEK: 'Proyek', RIWAYAT: 'ProyekRiwayat', REFERENSI: 'ReferensiPihak', USULAN_EXT: 'UsulanExt', USER_EXT: 'UserExt', MATRIX: 'RoleMatrix', MATRIX_RIWAYAT: 'RoleMatrixRiwayat', AKTIVITAS: 'AktivitasLog', ORG: 'OrgProbis', ORG_MAP: 'ProbisMapping' },
  CHUNK: 45000,                 // batas sel Google Sheets = 50.000 karakter; JSON dipecah ke beberapa kolom data1..dataN
  MAX_CHUNKS: 60,               // proyek > 2,7 juta karakter ditolak (bukan dipotong)
  HISTORY_MIN_GAP_MS: 30 * 60 * 1000,   // snapshot riwayat paling sering tiap 30 menit per proyek (atau saat konflik/hapus)
  MAX_UPLOAD_BYTES: 12 * 1024 * 1024,   // batas unggah dokumen proyek
  ROOT_FOLDER_NAME: 'EA Telaah - Dokumen Proyek',
  DOC_SHARING: 'PRIVATE',       // 'PRIVATE' | 'DOMAIN' (siapa pun di domain dengan tautan) | 'ANYONE_LINK'
  BACKUP_KEEP: 14,              // jumlah cadangan harian yang disimpan
  PM_ROLES: ['PMO', 'Project Manager', 'Anggota Tim', 'Pengamat']
};
var PMX_MEM_ = {};

/* ───────────────────────────── Spreadsheet & helper dasar ───────────────────────────── */

function pmxSS_() {
  if (PMX_MEM_.ss) return PMX_MEM_.ss;
  var props = PropertiesService.getScriptProperties(), ss = null, id;
  id = props.getProperty('PMX_SPREADSHEET_ID');
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; } }
  if (!ss) { try { ss = SpreadsheetApp.getActiveSpreadsheet(); } catch (e) { ss = null; } }
  if (!ss) {   // coba kunci umum yang mungkin dipakai Code.gs lama
    ['SPREADSHEET_ID', 'SS_ID', 'DB_ID', 'SHEET_ID', 'DATABASE_ID', 'SPREADSHEET_URL', 'DB_URL'].forEach(function (k) {
      if (ss) return; var v = props.getProperty(k); if (!v) return;
      try { ss = /^https?:/i.test(v) ? SpreadsheetApp.openByUrl(v) : SpreadsheetApp.openById(v); } catch (e) { ss = null; }
    });
  }
  if (!ss) {   // coba fungsi bantu yang mungkin ada di Code.gs lama
    try { if (typeof getSpreadsheet === 'function') ss = getSpreadsheet(); } catch (e) { ss = null; }
    try { if (!ss && typeof getDb === 'function') ss = getDb(); } catch (e) { ss = null; }
    try { if (!ss && typeof getDatabase === 'function') ss = getDatabase(); } catch (e) { ss = null; }
    try { if (!ss && typeof getSS === 'function') ss = getSS(); } catch (e) { ss = null; }
    if (ss && typeof ss.getSheetByName !== 'function') ss = null;
  }
  if (!ss) throw new Error('Spreadsheet database tidak terdeteksi. Jalankan pmxSetSpreadsheet("URL atau ID spreadsheet") satu kali di editor.');
  PMX_MEM_.ss = ss; return ss;
}

function pmxSetSpreadsheet(idOrUrl) {
  var v = String(idOrUrl || '').trim(); if (!v) throw new Error('Isi URL atau ID spreadsheet.');
  var ss = /^https?:/i.test(v) ? SpreadsheetApp.openByUrl(v) : SpreadsheetApp.openById(v);
  PropertiesService.getScriptProperties().setProperty('PMX_SPREADSHEET_ID', ss.getId());
  PMX_MEM_.ss = ss; Logger.log('Spreadsheet modul Project: ' + ss.getName() + ' (' + ss.getUrl() + ')'); return ss.getUrl();
}

function pmxNow_() { return Utilities.formatDate(new Date(), Session.getScriptTimeZone() || 'Asia/Jakarta', 'yyyy-MM-dd HH:mm'); }
function pmxStr_(v, max) { v = (v === null || v === undefined) ? '' : String(v); return max && v.length > max ? v.substring(0, max) : v; }
function pmxCell_(v) {               // cegah sel dibaca sebagai rumus
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  v = String(v); return /^[=+\-@]/.test(v) ? "'" + v : v;
}
function pmxWithLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) throw new Error('Server sedang sibuk menyimpan data lain. Coba lagi beberapa detik lagi.');
  try { return fn(); } finally { try { lock.releaseLock(); } catch (e) {} }
}
function pmxOk_(extra) { var o = { success: true }; for (var k in (extra || {})) o[k] = extra[k]; return o; }
function pmxFail_(e) { return { success: false, auth: e && e.authCode ? e.authCode : undefined, message: String(e && e.message ? e.message : e) }; }
function pmxId_(v) { v = pmxStr_(v, 120).trim(); if (!v) throw new Error('ID kosong.'); return v; }

/* ───────────────────────────── Penyimpanan dokumen (JSON per baris) ───────────────────────────── */

/** def: {name, key, flat:[kolom ringkas yang terbaca manusia], flatFn:function(obj)->{kolom:nilai}} */
var PMX_DEFS_ = {
  periode:   { name: 'PeriodeUsulan',  key: 'id',       flat: ['nama', 'jenis', 'tahun', 'status'],              flatFn: function (o) { return { nama: o.nama || o.label || '', jenis: o.jenis || '', tahun: o.tahun || '', status: o.status || '' }; } },
  proyek:    { name: 'Proyek',         key: 'id',       flat: ['nama', 'status', 'ue1', 'pm', 'sponsor', 'mulai', 'selesai', 'anggaran', 'usulanId', 'periodeUsulanId', 'charterVersi'],
               flatFn: function (o) { return { nama: o.nama || '', status: o.status || '', ue1: o.ue1 || '', pm: o.pm || '', sponsor: o.sponsor || '', mulai: o.mulai || '', selesai: o.selesai || '', anggaran: Number(o.anggaran) || 0, usulanId: o.usulanId || '', periodeUsulanId: o.periodeUsulanId || '', charterVersi: (o.charterVersi || []).length }; } },
  referensi: { name: 'ReferensiPihak', key: 'key',      flat: ['nama', 'jenis', 'info'],                          flatFn: function (o) { return { nama: o.nama || '', jenis: o.jenis || '', info: o.info || '' }; } },
  usulanExt: { name: 'UsulanExt',      key: 'id',       flat: ['periodeUsulanId', 'arsipKategori', 'arsipAt'],    flatFn: function (o) { return { periodeUsulanId: o.periodeUsulanId || '', arsipKategori: (o.arsip && o.arsip.kategori) || '', arsipAt: (o.arsip && o.arsip.at) || '' }; } },
  orgProbis: { name: 'OrgProbis',      key: 'kode',     flat: ['nama', 'level', 'parentKode', 'units'],           flatFn: function (o) { return { nama: o.nama || '', level: o.level === undefined ? '' : o.level, parentKode: o.parentKode || '', units: (o.units || []).join(', ') }; } },
  probisMap: { name: 'ProbisMapping',  key: 'id',       flat: ['probisKode', 'orgKode', 'tipe', 'skor', 'metode', 'status'], flatFn: function (o) { return { probisKode: o.probisKode || '', orgKode: o.orgKode || '', tipe: o.tipe || '', skor: Number(o.skor) || 0, metode: o.metode || '', status: o.status || '' }; } },
  matrix:    { name: 'RoleMatrix',     key: 'id',       flat: ['versi', 'jumlahRole'],                             flatFn: function (o) { return { versi: o.rev || 0, jumlahRole: (o.roles || []).length }; } },
  userExt:   { name: 'UserExt',        key: 'username', flat: ['pmRole', 'startPage'],                            flatFn: function (o) { return { pmRole: o.pmRole || '', startPage: o.startPage || '' }; } }
};
var PMX_META_ = ['rev', 'updatedAt', 'updatedBy', 'deleted'];

function pmxHeaders_(def) { return [def.key].concat(def.flat, PMX_META_, ['data1']); }

/** Pastikan sheet ada; hanya MENAMBAH kolom yang belum ada di sisi kanan. */
function pmxEnsure_(sheetName, headers) {
  var ss = pmxSS_(), sh = ss.getSheetByName(sheetName);
  if (!sh) sh = ss.insertSheet(sheetName);
  var lastCol = sh.getLastColumn();
  var existing = lastCol > 0 ? sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (x) { return String(x).trim(); }) : [];
  var missing = headers.filter(function (h) { return existing.indexOf(h) < 0; });
  if (missing.length) {
    sh.getRange(1, existing.length + 1, 1, missing.length).setValues([missing]);
    sh.getRange(1, 1, 1, existing.length + missing.length).setFontWeight('bold');
  }
  if (sh.getFrozenRows() < 1) sh.setFrozenRows(1);
  return sh;
}
function pmxHeaderMap_(sh) {
  var lastCol = sh.getLastColumn(), map = {}, h = lastCol ? sh.getRange(1, 1, 1, lastCol).getValues()[0] : [];
  h.forEach(function (x, i) { x = String(x).trim(); if (x && map[x] === undefined) map[x] = i + 1; });
  return map;
}
function pmxEnsureDataCols_(sh, n) {
  var map = pmxHeaderMap_(sh), add = [];
  for (var i = 1; i <= n; i++) if (!map['data' + i]) add.push('data' + i);
  if (add.length) { sh.getRange(1, sh.getLastColumn() + 1, 1, add.length).setValues([add]); sh.getRange(1, 1, 1, sh.getLastColumn()).setFontWeight('bold'); }
}
function pmxChunks_(obj) {
  var json = JSON.stringify(obj), out = [];
  for (var i = 0; i < json.length; i += PMX_CFG.CHUNK) out.push(json.substring(i, i + PMX_CFG.CHUNK));
  if (!out.length) out.push('{}');
  if (out.length > PMX_CFG.MAX_CHUNKS) throw new Error('Data terlalu besar untuk disimpan (' + json.length + ' karakter).');
  return out;
}
function pmxParseRow_(def, map, row) {
  var json = '';
  for (var i = 1; map['data' + i]; i++) json += pmxStr_(row[map['data' + i] - 1]);
  var obj = null;
  if (json) { try { obj = JSON.parse(json); } catch (e) { obj = null; } }
  if (!obj) {   // baris diisi manual tanpa JSON: bentuk objek dari kolom ringkas
    obj = {}; obj[def.key] = row[map[def.key] - 1];
    def.flat.forEach(function (f) { if (map[f]) obj[f] = row[map[f] - 1]; });
  }
  return obj;
}

/** Baca semua baris aktif (deleted != TRUE). Mengembalikan [{obj, rev, updatedAt, updatedBy, rowNum, key}] */
function pmxRead_(defName, includeDeleted) {
  var def = PMX_DEFS_[defName], sh = pmxEnsure_(def.name, pmxHeaders_(def)), map = pmxHeaderMap_(sh), out = [];
  var lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
  if (lastRow < 2) return out;
  var vals = sh.getRange(2, 1, lastRow - 1, lastCol).getValues();
  vals.forEach(function (row, i) {
    var key = pmxStr_(row[map[def.key] - 1]).trim(); if (!key) return;
    var del = String(row[map.deleted - 1]).toUpperCase() === 'TRUE';
    if (del && !includeDeleted) return;
    out.push({ key: key, obj: pmxParseRow_(def, map, row), rev: Number(row[map.rev - 1]) || 0, updatedAt: pmxStr_(row[map.updatedAt - 1]), updatedBy: pmxStr_(row[map.updatedBy - 1]), deleted: del, rowNum: i + 2 });
  });
  return out;
}

/** Paksa kolom kunci & kolom berakhiran "Kode" berformat teks, agar kode seperti 3.10 tidak berubah jadi angka 3.1 oleh Google Sheets. */
function pmxTextCols_(sh, map, def) {
  var cols = [def.key].concat((def.flat || []).filter(function (f) { return /kode$/i.test(f); }));
  cols.forEach(function (c) { if (map[c]) sh.getRange(1, map[c], sh.getMaxRows(), 1).setNumberFormat('@'); });
}

/** Upsert banyak objek sekaligus. Hanya kolom milik modul yang ditulis; kolom lain pada baris dipertahankan. */
function pmxUpsertMany_(defName, objs, actor, opts) {
  opts = opts || {};
  var def = PMX_DEFS_[defName], sh = pmxEnsure_(def.name, pmxHeaders_(def));
  var prepared = objs.map(function (o) { return { obj: o, chunks: pmxChunks_(o) }; });
  var maxChunks = prepared.reduce(function (m, p) { return Math.max(m, p.chunks.length); }, 1);
  pmxEnsureDataCols_(sh, maxChunks);
  var map = pmxHeaderMap_(sh), lastCol = sh.getLastColumn(), lastRow = sh.getLastRow();
  pmxTextCols_(sh, map, def);
  var vals = lastRow >= 2 ? sh.getRange(2, 1, lastRow - 1, lastCol).getValues() : [];
  var rowOf = {}; vals.forEach(function (r, i) { var k = pmxStr_(r[map[def.key] - 1]).trim(); if (k && rowOf[k] === undefined) rowOf[k] = i; });
  var dataCols = []; for (var d = 1; map['data' + d]; d++) dataCols.push(map['data' + d]);
  var results = [], appendRows = [], when = pmxNow_();
  prepared.forEach(function (p) {
    var key = pmxStr_(p.obj[def.key]).trim(); if (!key) return;
    var idx = rowOf[key], row, prevRev = 0, existed = idx !== undefined;
    if (existed) { row = vals[idx].slice(); prevRev = Number(row[map.rev - 1]) || 0; }
    else { row = []; for (var c = 0; c < lastCol; c++) row.push(''); }
    var newRev = prevRev + 1;
    p.obj.rev = newRev; p.obj.updatedAt = when; p.obj.updatedBy = actor || '';
    p.chunks = pmxChunks_(p.obj);
    var flat = def.flatFn(p.obj);
    row[map[def.key] - 1] = pmxCell_(key);
    def.flat.forEach(function (f) { if (map[f]) row[map[f] - 1] = pmxCell_(flat[f]); });
    row[map.rev - 1] = newRev; row[map.updatedAt - 1] = when; row[map.updatedBy - 1] = pmxCell_(actor || ''); row[map.deleted - 1] = '';
    dataCols.forEach(function (col, i) { row[col - 1] = i < p.chunks.length ? p.chunks[i] : ''; });
    if (existed) { vals[idx] = row; sh.getRange(idx + 2, 1, 1, lastCol).setValues([row]); }
    else { appendRows.push(row); }
    results.push({ key: key, rev: newRev, updatedAt: when, previousRev: prevRev, existed: existed });
  });
  if (appendRows.length) sh.getRange(sh.getLastRow() + 1, 1, appendRows.length, lastCol).setValues(appendRows);
  return results;
}

/** Tandai deleted TRUE/'' pada baris dengan key tertentu (tidak menghapus baris). */
function pmxMark_(defName, keys, deleted, actor) {
  var def = PMX_DEFS_[defName], sh = pmxEnsure_(def.name, pmxHeaders_(def)), map = pmxHeaderMap_(sh), n = 0;
  var lastRow = sh.getLastRow(); if (lastRow < 2) return 0;
  var ks = sh.getRange(2, map[def.key], lastRow - 1, 1).getValues(), set = {}; keys.forEach(function (k) { set[String(k).trim()] = true; });
  ks.forEach(function (r, i) {
    if (!set[String(r[0]).trim()]) return;
    var rn = i + 2;
    sh.getRange(rn, map.deleted).setValue(deleted ? 'TRUE' : '');
    sh.getRange(rn, map.updatedAt).setValue(pmxNow_()); sh.getRange(rn, map.updatedBy).setValue(pmxCell_(actor || ''));
    n++;
  });
  return n;
}

/* ───────────────────────────── Riwayat proyek (append-only) ───────────────────────────── */

function pmxHistory_(projectObj, rev, actor, action, note, sheetName) {
  var headers = ['id', 'rev', 'at', 'by', 'action', 'note', 'data1'];
  var sh = pmxEnsure_(sheetName || PMX_CFG.SHEETS.RIWAYAT, headers), chunks = pmxChunks_(projectObj);
  pmxEnsureDataCols_(sh, chunks.length);
  var map = pmxHeaderMap_(sh), lastCol = sh.getLastColumn(), row = [];
  for (var c = 0; c < lastCol; c++) row.push('');
  row[map.id - 1] = pmxCell_(projectObj.id); row[map.rev - 1] = rev; row[map.at - 1] = pmxNow_(); row[map.by - 1] = pmxCell_(actor || ''); row[map.action - 1] = pmxCell_(action); row[map.note - 1] = pmxCell_(note || '');
  chunks.forEach(function (ch, i) { row[map['data' + (i + 1)] - 1] = ch; });
  sh.getRange(sh.getLastRow() + 1, 1, 1, lastCol).setValues([row]);
}

/* ───────────────────────────── Fungsi yang dipanggil aplikasi ───────────────────────────── */

function pmxPing() { return pmxOk_({ module: 'Code_Project', version: PMX_VERSION, at: pmxNow_() }); }

/** Dipanggil sekali saat login: mengembalikan seluruh data modul Project. Hanya MEMBACA. */
function getProjectData(payload) {
  try {
    authGate_(payload, []);
    var usulanExt = {}, userExt = {};
    pmxRead_('usulanExt').forEach(function (r) { usulanExt[r.key] = r.obj; });
    pmxRead_('userExt').forEach(function (r) { userExt[r.key] = r.obj; });
    var projects = pmxRead_('proyek').map(function (r) { r.obj.rev = r.rev; return r.obj; });
    projects.sort(function (a, b) { return String(a.id).localeCompare(String(b.id)); });
    return pmxOk_({
      version: PMX_VERSION, serverTime: pmxNow_(),
      periodeUsulan: pmxRead_('periode').map(function (r) { return r.obj; }),
      refParties: pmxRead_('referensi').map(function (r) { return r.obj; }),
      projects: projects, usulanExt: usulanExt, userExt: userExt,
      roleMatrix: (pmxRead_('matrix')[0] || {}).obj || null,
      orgProbis: pmxRead_('orgProbis').map(function (r) { return r.obj; }),
      probisMap: pmxRead_('probisMap').map(function (r) { return r.obj; })
    });
  } catch (e) { return pmxFail_(e); }
}

function savePeriodeUsulan(payload) {
  try {
    authGate_(payload, ['usulan.periode', 'admin.config']);
    var list = (payload && payload.list) || [];
    if (!Array.isArray(list) || !list.length) return pmxOk_({ skipped: true });   // jangan pernah mengosongkan karena payload kosong
    list.forEach(function (p) { p.id = pmxId_(p.id); });
    return pmxWithLock_(function () {
      pmxUpsertMany_('periode', list, payload.actor);
      var keep = {}; list.forEach(function (p) { keep[p.id] = true; });
      var gone = pmxRead_('periode').filter(function (r) { return !keep[r.key]; }).map(function (r) { return r.key; });
      if (gone.length) pmxMark_('periode', gone, true, payload.actor);
      return pmxOk_({ count: list.length });
    });
  } catch (e) { return pmxFail_(e); }
}

function saveRefParties(payload) {
  try {
    authGate_(payload, []);
    var list = (payload && payload.list) || [];
    if (!Array.isArray(list)) throw new Error('Format list tidak valid.');
    var objs = list.filter(function (x) { return x && String(x.nama || '').trim(); }).map(function (x) {
      return { key: String(x.nama).trim().toLowerCase().substring(0, 120), nama: String(x.nama).trim(), jenis: x.jenis || 'Orang', info: x.info || '' };
    });
    return pmxWithLock_(function () {
      if (objs.length) pmxUpsertMany_('referensi', objs, payload.actor);
      var keep = {}; objs.forEach(function (o) { keep[o.key] = true; });
      var gone = pmxRead_('referensi').filter(function (r) { return !keep[r.key]; }).map(function (r) { return r.key; });
      if (gone.length) pmxMark_('referensi', gone, true, payload.actor);
      return pmxOk_({ count: objs.length });
    });
  } catch (e) { return pmxFail_(e); }
}

/** Simpan satu proyek (upsert). Versi sebelumnya disalin ke ProyekRiwayat bila perlu. */
function saveProyek(payload) {
  try {
    authGate_(payload, ['prj:proyek.buat', 'prj:proyek.kelola', 'prj:proyek.kontribusi']);
    var p = payload && payload.project; if (!p || typeof p !== 'object') throw new Error('Data proyek kosong.');
    p.id = pmxId_(p.id); var actor = pmxStr_(payload.actor, 120), baseRev = Number(payload.baseRev) || 0;
    return pmxWithLock_(function () {
      var existing = pmxRead_('proyek', true).filter(function (r) { return r.key === p.id; })[0], conflict = null, cache = CacheService.getScriptCache();
      if (existing) {
        var isConflict = existing.rev > baseRev && existing.updatedBy && existing.updatedBy !== actor;
        if (isConflict) conflict = { by: existing.updatedBy, at: existing.updatedAt, rev: existing.rev };
        var lastSnap = Number(cache.get('pmxh_' + p.id) || 0), due = (Date.now() - lastSnap) > PMX_CFG.HISTORY_MIN_GAP_MS;
        if (isConflict || due) { pmxHistory_(existing.obj, existing.rev, existing.updatedBy, isConflict ? 'Sebelum ditimpa (konflik)' : 'Snapshot berkala', ''); cache.put('pmxh_' + p.id, String(Date.now()), 21600); }
      }
      var res = pmxUpsertMany_('proyek', [p], actor)[0];
      return pmxOk_({ rev: res.rev, updatedAt: res.updatedAt, conflict: conflict });
    });
  } catch (e) { return pmxFail_(e); }
}

function deleteProyek(payload) {
  try {
    authGate_(payload, ['prj:proyek.kelola']);
    var id = pmxId_(payload && payload.id), actor = pmxStr_(payload.actor, 120);
    return pmxWithLock_(function () {
      var ex = pmxRead_('proyek', true).filter(function (r) { return r.key === id; })[0];
      if (!ex) return pmxOk_({ skipped: true });
      pmxHistory_(ex.obj, ex.rev, actor, 'Dihapus dari aplikasi', 'Soft-delete; pulihkan dengan pmxRestore("' + id + '")');
      pmxMark_('proyek', [id], true, actor);
      return pmxOk_({});
    });
  } catch (e) { return pmxFail_(e); }
}

/** Jalankan manual di editor: pmxRestore('PRJ-2026-001') */
function pmxRestore(id) {
  return pmxWithLock_(function () { var n = pmxMark_('proyek', [pmxId_(id)], false, 'pmxRestore'); Logger.log(n ? 'Proyek dipulihkan: ' + id : 'ID tidak ditemukan: ' + id); return n; });
}

/** Ekstensi data usulan (periode, arsip, UE I pendukung, risiko teridentifikasi) — sheet terpisah, sheet Usulan lama tidak disentuh. */
function saveUsulanExt(payload) {
  try {
    authGate_(payload, ['usulan.buat', 'usulan.ubah', 'usulan.arsip', 'telaah.isi']);
    var items = (payload && payload.items) || [];
    if (!Array.isArray(items) || !items.length) return pmxOk_({ skipped: true });
    if (items.length > 300) throw new Error('Maksimal 300 item per panggilan.');
    var objs = items.map(function (x) {
      var id = pmxId_(x.id);
      return { id: id, periodeUsulanId: pmxStr_(x.periodeUsulanId, 80), arsip: x.arsip && typeof x.arsip === 'object' ? x.arsip : null, ue1Pendukung: Array.isArray(x.ue1Pendukung) ? x.ue1Pendukung : [], risikoIdentifikasi: Array.isArray(x.risikoIdentifikasi) ? x.risikoIdentifikasi : [] };
    });
    return pmxWithLock_(function () { pmxUpsertMany_('usulanExt', objs, payload.actor); return pmxOk_({ count: objs.length }); });
  } catch (e) { return pmxFail_(e); }
}

/** Ekstensi user (role project, halaman awal). Hanya kunci yang dikirim yang diubah. */
function saveUserExt(payload) {
  try {
    var me = authGate_(payload, []);
    if (((payload && payload.items) || []).some(function (x) { return String(x && x.username || '').trim().toLowerCase() !== me.username; }) && !authHas_(me, ['admin.user'])) throw new Error('Hanya Admin yang dapat mengubah pengaturan pengguna lain.');
    var items = (payload && payload.items) || [];
    if (!Array.isArray(items) || !items.length) return pmxOk_({ skipped: true });
    return pmxWithLock_(function () {
      var cur = {}; pmxRead_('userExt', true).forEach(function (r) { cur[r.key] = r.obj; });
      var objs = items.map(function (x) {
        var u = pmxStr_(x.username, 80).trim().toLowerCase(); if (!u) throw new Error('username kosong.');
        var o = cur[u] || { username: u }; o.username = u;
        if (x.pmRole !== undefined) { if (x.pmRole !== '' && PMX_CFG.PM_ROLES.indexOf(x.pmRole) < 0) throw new Error('Role project tidak valid: ' + x.pmRole); o.pmRole = x.pmRole; }
        if (x.startPage !== undefined) { if (x.startPage !== '' && !/^[a-z0-9\-]{1,40}$/i.test(x.startPage)) throw new Error('Halaman awal tidak valid.'); o.startPage = x.startPage; }
        return o;
      });
      pmxUpsertMany_('userExt', objs, payload.actor);
      if (typeof authInvalidate_ === 'function') authInvalidate_();
      return pmxOk_({ count: objs.length });
    });
  } catch (e) { return pmxFail_(e); }
}

/**
 * Matriks hak akses (sheet baru RoleMatrix + riwayat RoleMatrixRiwayat). Sheet Users lama tidak disentuh.
 * Opsional: batasi siapa yang boleh menyimpan matriks dengan Script Property PMX_MATRIX_ADMINS
 * (daftar username dipisah koma, mis. "faqih,dewi"). Kosong = tidak dibatasi di server.
 * Sejak Code_Auth.gs: identitas & izin diperiksa dari token sesi (authGate_); "actor" diisi server.
 */
function saveRoleMatrix(payload) {
  try {
    authGate_(payload, ['admin.matriks']);
    var m = payload && payload.matrix, actor = pmxStr_(payload && payload.actor, 120);
    if (!m || typeof m !== 'object' || !m.app || !m.prj || !Array.isArray(m.roles)) throw new Error('Format matriks tidak valid.');
    var allow = PropertiesService.getScriptProperties().getProperty('PMX_MATRIX_ADMINS');
    if (allow) {
      var ok = allow.split(',').map(function (x) { return x.trim().toLowerCase(); }).indexOf(actor.toLowerCase()) >= 0;
      if (!ok) throw new Error('Pengguna "' + actor + '" tidak diizinkan menyimpan matriks hak akses.');
    }
    var names = {}; m.roles.forEach(function (r) { var n = pmxStr_(r && r.name, 40).trim(); if (!n || !/^[A-Za-z0-9 .\-_\/&()]{2,40}$/.test(n)) throw new Error('Nama role tidak valid.'); names[n] = true; });
    ['Admin', 'Penelaah', 'Viewer'].forEach(function (n) { if (!names[n]) throw new Error('Role bawaan wajib ada: ' + n); });
    ['app', 'prj'].forEach(function (t) { Object.keys(m[t]).forEach(function (k) { if (!/^[a-z]+\.[a-z]+$/.test(k)) throw new Error('Permission tidak valid: ' + k); Object.keys(m[t][k]).forEach(function (n) { var v = m[t][k][n]; if (v !== 0 && v !== 1 && v !== 2) throw new Error('Nilai tidak valid pada ' + k + '/' + n); }); }); });
    // pengaman: Admin tidak boleh kehilangan kelola user & matriks
    ['admin.user', 'admin.matriks'].forEach(function (k) { if (!m.app[k]) m.app[k] = {}; m.app[k].Admin = 2; });
    m.id = 'matrix';
    return pmxWithLock_(function () {
      var ex = pmxRead_('matrix', true)[0];
      if (ex) pmxHistory_(ex.obj, ex.rev, ex.updatedBy, 'Sebelum diubah oleh ' + actor, '', PMX_CFG.SHEETS.MATRIX_RIWAYAT);
      var res = pmxUpsertMany_('matrix', [m], actor)[0];
      if (typeof authInvalidate_ === 'function') authInvalidate_();
      return pmxOk_({ rev: res.rev, updatedAt: res.updatedAt });
    });
  } catch (e) { return pmxFail_(e); }
}

/**
 * Proses bisnis Organta + mapping relevansi (sheet baru OrgProbis dan ProbisMapping). Hapus = soft-delete.
 * payload: {orgs:[], maps:[], delOrgs:[kode], delMaps:[id], actor}
 */
function saveOrgData(payload) {
  try {
    authGate_(payload, ['portofolio.ubah']);
    var orgs = (payload && payload.orgs) || [], maps = (payload && payload.maps) || [], dO = (payload && payload.delOrgs) || [], dM = (payload && payload.delMaps) || [], actor = pmxStr_(payload && payload.actor, 120);
    if (orgs.length > 300 || maps.length > 300 || dO.length > 300 || dM.length > 300) throw new Error('Maksimal 300 item per panggilan.');
    orgs.forEach(function (o) { o.kode = pmxId_(o.kode); o.nama = pmxStr_(o.nama, 400); if (!Array.isArray(o.units)) o.units = []; });
    maps.forEach(function (m) { m.id = pmxId_(m.id); m.probisKode = pmxId_(m.probisKode); m.orgKode = pmxId_(m.orgKode); if (['Sama', 'Sebagian', 'Terkait'].indexOf(m.tipe) < 0) m.tipe = 'Terkait'; if (['Disetujui', 'Usulan'].indexOf(m.status) < 0) m.status = 'Usulan'; m.catatan = pmxStr_(m.catatan, 500); });
    return pmxWithLock_(function () {
      if (orgs.length) pmxUpsertMany_('orgProbis', orgs, actor);
      if (maps.length) pmxUpsertMany_('probisMap', maps, actor);
      if (dO.length) pmxMark_('orgProbis', dO, true, actor);
      if (dM.length) pmxMark_('probisMap', dM, true, actor);
      return pmxOk_({ orgs: orgs.length, maps: maps.length, deleted: dO.length + dM.length });
    });
  } catch (e) { return pmxFail_(e); }
}

/** Mengambil CSV "Publish to web" Google Sheet dari sisi server (tanpa batas CORS browser). Hanya docs.google.com/spreadsheets. */
function fetchOrgantaCsv(payload) {
  try {
    authGate_(payload, []);
    var url = pmxStr_(payload && payload.url, 600).trim();
    if (!/^https:\/\/docs\.google\.com\/spreadsheets\//.test(url)) throw new Error('URL harus berasal dari docs.google.com/spreadsheets.');
    var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    if (res.getResponseCode() !== 200) throw new Error('HTTP ' + res.getResponseCode());
    var txt = res.getContentText('UTF-8'); if (txt.length > 5 * 1024 * 1024) throw new Error('Data terlalu besar.');
    return pmxOk_({ csv: txt });
  } catch (e) { return pmxFail_(e); }
}

/**
 * Log keaktifan user (login, login gagal, buka halaman, keluar). Sheet baru AktivitasLog, append-only.
 * Kolom: id | t (ISO) | u | r | ty | v | diterima | oleh. Tidak ada kata sandi yang dicatat.
 */
var PMX_ACT_HEAD_ = ['id', 't', 'u', 'r', 'ty', 'v', 'diterima', 'oleh'];
function logActivityEvents(payload) {
  try {
    authGate_(payload, []);
    var evs = (payload && payload.events) || [];
    if (!Array.isArray(evs) || !evs.length) return pmxOk_({ count: 0 });
    if (evs.length > 200) evs = evs.slice(0, 200);
    var okTy = { login: 1, gagal: 1, resume: 1, view: 1, logout: 1 };
    return pmxWithLock_(function () {
      var sh = pmxEnsure_(PMX_CFG.SHEETS.AKTIVITAS, PMX_ACT_HEAD_), last = sh.getLastRow(), seen = {};
      if (last > 1) { var from = Math.max(2, last - 3000); sh.getRange(from, 1, last - from + 1, 1).getValues().forEach(function (r) { seen[String(r[0])] = 1; }); }
      var when = pmxNow_(), actor = pmxStr_(payload.actor, 120), rows = [];
      evs.forEach(function (e) {
        var id = pmxStr_(e && e.id, 40); if (!id || seen[id] || !okTy[e.ty]) return;
        var t = new Date(e.t); if (isNaN(t.getTime())) return; seen[id] = 1;
        rows.push([pmxCell_(id), t.toISOString(), pmxCell_(pmxStr_(e.u, 80)), pmxCell_(pmxStr_(e.r, 40)), e.ty, pmxCell_(pmxStr_(e.v, 40)), when, pmxCell_(actor)]);
      });
      if (rows.length) { var map = pmxHeaderMap_(sh); if (map.id === 1 && map.t === 2 && map.oleh === 8) sh.getRange(sh.getLastRow() + 1, 1, rows.length, 8).setValues(rows); else throw new Error('Susunan kolom AktivitasLog berubah.'); }
      return pmxOk_({ count: rows.length });
    });
  } catch (e) { return pmxFail_(e); }
}
/** Mengembalikan kejadian N hari terakhir (maks 20.000 baris terbaru). Opsional dibatasi PMX_MATRIX_ADMINS. */
function getActivityLog(payload) {
  try {
    authGate_(payload, ['admin.keaktifan']);
    var allow = PropertiesService.getScriptProperties().getProperty('PMX_MATRIX_ADMINS'), actor = pmxStr_(payload && payload.actor, 120);
    if (allow && allow.split(',').map(function (x) { return x.trim().toLowerCase(); }).indexOf(actor.toLowerCase()) < 0) throw new Error('Tidak diizinkan melihat log keaktifan.');
    var days = Math.min(365, Math.max(1, Number(payload && payload.days) || 90)), cut = Date.now() - days * 86400000;
    var sh = pmxEnsure_(PMX_CFG.SHEETS.AKTIVITAS, PMX_ACT_HEAD_), last = sh.getLastRow(), out = [];
    if (last > 1) {
      var from = Math.max(2, last - 20000 + 1), vals = sh.getRange(from, 1, last - from + 1, 6).getValues();
      vals.forEach(function (r) { var t = new Date(r[1]).getTime(); if (!isNaN(t) && t >= cut) out.push({ id: String(r[0]), t: new Date(t).toISOString(), u: String(r[2]), r: String(r[3]), ty: String(r[4]), v: String(r[5]), s: 1 }); });
    }
    return pmxOk_({ events: out, days: days });
  } catch (e) { return pmxFail_(e); }
}

/* ───────────────────────────── Dokumen proyek di Google Drive ───────────────────────────── */

function pmxFolder_(parent, name) {
  var it = parent.getFoldersByName(name); return it.hasNext() ? it.next() : parent.createFolder(name);
}
function pmxRoot_() {
  var props = PropertiesService.getScriptProperties(), id = props.getProperty('PMX_ROOT_FOLDER_ID'), f = null;
  if (id) { try { f = DriveApp.getFolderById(id); if (f.isTrashed()) f = null; } catch (e) { f = null; } }
  if (!f) { f = DriveApp.createFolder(PMX_CFG.ROOT_FOLDER_NAME); props.setProperty('PMX_ROOT_FOLDER_ID', f.getId()); }
  return f;
}
function pmxSafeName_(n) { n = String(n || 'dokumen').replace(/[\\\/:*?"<>|\u0000-\u001f]/g, '_').trim(); return (n || 'dokumen').substring(0, 150); }

function uploadProyekDoc(payload) {
  try {
    authGate_(payload, ['prj:proyek.kelola', 'prj:proyek.kontribusi']);
    var pid = pmxId_(payload && payload.projectId).replace(/[^A-Za-z0-9_\-]/g, '_');
    var b64 = String(payload.base64 || ''); if (!b64) throw new Error('File kosong.');
    if (b64.length * 0.75 > PMX_CFG.MAX_UPLOAD_BYTES) throw new Error('Ukuran file melebihi ' + Math.round(PMX_CFG.MAX_UPLOAD_BYTES / 1048576) + ' MB.');
    var name = pmxSafeName_(payload.fileName), blob = Utilities.newBlob(Utilities.base64Decode(b64), payload.mime || 'application/octet-stream', name);
    var folder = pmxFolder_(pmxFolder_(pmxRoot_(), 'Proyek'), pid), file = folder.createFile(blob);
    try {
      if (PMX_CFG.DOC_SHARING === 'DOMAIN') file.setSharing(DriveApp.Access.DOMAIN_WITH_LINK, DriveApp.Permission.VIEW);
      else if (PMX_CFG.DOC_SHARING === 'ANYONE_LINK') file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    } catch (e) { /* kebijakan domain dapat melarang berbagi; file tetap tersimpan */ }
    return pmxOk_({ fileId: file.getId(), url: file.getUrl(), name: name, size: file.getSize() });
  } catch (e) { return pmxFail_(e); }
}

/** "Hapus" = pindahkan ke Trash Drive (dapat dipulihkan 30 hari). Hanya file di folder modul ini yang boleh. */
function deleteProyekDoc(payload) {
  try {
    authGate_(payload, ['prj:proyek.kelola', 'prj:proyek.kontribusi']);
    var id = pmxId_(payload && payload.fileId), file = DriveApp.getFileById(id), ok = false, root = pmxRoot_().getId();
    var it = file.getParents();
    while (it.hasNext() && !ok) { var p = it.next(); var gp = p.getParents(); while (gp.hasNext()) { var g = gp.next(); var gg = g.getParents(); if (g.getId() === root) ok = true; while (gg.hasNext()) { if (gg.next().getId() === root) ok = true; } } }
    if (!ok) throw new Error('File bukan bagian dari folder dokumen proyek.');
    file.setTrashed(true); return pmxOk_({});
  } catch (e) { return pmxFail_(e); }
}

/* ───────────────────────────── Cadangan, inisialisasi, diagnosa ───────────────────────────── */

/** Salin seluruh Spreadsheet ke folder Drive "Backup". Cadangan lama (di atas BACKUP_KEEP) dipindah ke Trash. */
function pmxBackup() {
  var ss = pmxSS_(), folder = pmxFolder_(pmxRoot_(), 'Backup');
  var name = ss.getName() + ' — cadangan ' + Utilities.formatDate(new Date(), Session.getScriptTimeZone() || 'Asia/Jakarta', 'yyyy-MM-dd HHmm');
  var copy = DriveApp.getFileById(ss.getId()).makeCopy(name, folder);
  var files = [], it = folder.getFiles(); while (it.hasNext()) { var f = it.next(); files.push({ f: f, t: f.getDateCreated().getTime() }); }
  files.sort(function (a, b) { return b.t - a.t; });
  files.slice(PMX_CFG.BACKUP_KEEP).forEach(function (x) { x.f.setTrashed(true); });
  Logger.log('Cadangan dibuat: ' + copy.getUrl()); return copy.getUrl();
}
function pmxInstallDailyBackup() {
  pmxRemoveDailyBackup();
  ScriptApp.newTrigger('pmxBackup').timeBased().everyDays(1).atHour(2).create();
  Logger.log('Cadangan harian terpasang (sekitar pukul 02.00).');
}
function pmxRemoveDailyBackup() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'pmxBackup') ScriptApp.deleteTrigger(t); });
}

/** HANYA MEMBACA: laporan apa yang akan dibuat. Jalankan ini lebih dulu. */
function pmxDiagnose() {
  var ss = pmxSS_(), lines = ['Spreadsheet: ' + ss.getName() + ' — ' + ss.getUrl(), 'Sheet yang sudah ada:'];
  ss.getSheets().forEach(function (s) { lines.push('  • ' + s.getName() + ' (' + Math.max(0, s.getLastRow() - 1) + ' baris data, ' + s.getLastColumn() + ' kolom)'); });
  var names = Object.keys(PMX_CFG.SHEETS).map(function (k) { return PMX_CFG.SHEETS[k]; });
  lines.push('Sheet milik modul Project:');
  names.forEach(function (n) { lines.push('  • ' + n + ': ' + (ss.getSheetByName(n) ? 'sudah ada (hanya kolom yang kurang akan ditambahkan)' : 'akan DIBUAT baru')); });
  lines.push('Tidak ada sheet lama yang akan diubah.'); Logger.log(lines.join('\n')); return lines.join('\n');
}

/** Cadangan + membuat semua sheet modul. Aman diulang. */
function pmxInit() {
  var url = pmxBackup();
  pmxWithLock_(function () { Object.keys(PMX_DEFS_).forEach(function (k) { var d = PMX_DEFS_[k]; pmxEnsure_(d.name, pmxHeaders_(d)); }); pmxEnsure_(PMX_CFG.SHEETS.RIWAYAT, ['id', 'rev', 'at', 'by', 'action', 'note', 'data1']); pmxEnsure_(PMX_CFG.SHEETS.MATRIX_RIWAYAT, ['id', 'rev', 'at', 'by', 'action', 'note', 'data1']); pmxEnsure_(PMX_CFG.SHEETS.AKTIVITAS, PMX_ACT_HEAD_); });
  pmxRoot_();
  Logger.log('Inisialisasi selesai. Cadangan: ' + url); return 'OK';
}

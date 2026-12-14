/**
 * =====================================================================
 *  Code.gs  -  Backend Google Apps Script
 *  EA Telaah & Roadmap Pengembangan SI
 * =====================================================================
 *
 *  CARA PASANG
 *  1. Buka Google Spreadsheet kosong (ini akan jadi database)
 *     > Extensions > Apps Script. (Boleh juga script standalone: spreadsheet
 *     database akan dibuat otomatis saat pertama kali dijalankan.)
 *  2. Tempel file ini sebagai  Code.gs
 *  3. Tambah file HTML bernama  Index  (File > New > HTML) lalu isi dengan
 *     seluruh isi "EA_Telaah___Roadmap_Pengembangan_SI.html".
 *     PENTING: di dalam Index.html ubah  const IS_PREVIEW = true;
 *                                     menjadi  const IS_PREVIEW = false;
 *  4. (Opsional) Project Settings > centang "Show appsscript.json", lalu
 *     pastikan berisi:
 *       {
 *         "timeZone": "Asia/Jakarta",
 *         "runtimeVersion": "V8",
 *         "exceptionLogging": "STACKDRIVER",
 *         "oauthScopes": [
 *           "https://www.googleapis.com/auth/spreadsheets",
 *           "https://www.googleapis.com/auth/drive"
 *         ],
 *         "webapp": { "executeAs": "USER_DEPLOYING", "access": "DOMAIN" }
 *       }
 *  5. Jalankan fungsi  setup()  sekali dari editor (untuk otorisasi dan
 *     membuat semua sheet).
 *  5b. Tambahkan juga Code_Auth.gs lalu jalankan authSetup() sekali
 *      (memindahkan password lama ke bentuk hash, membuat sheet UserAuth,
 *      IdentitasAkun, PermintaanAkses). Lihat petunjuk SSO di Code_Auth.gs.
 *  6. Deploy > New deployment > Web app
 *       Execute as : Me (pemilik script)
 *       Who has access : sesuai kebutuhan (mis. anyone within domain)
 *
 *  SKEMA DATABASE (otomatis dibuat)
 *   Users, WallOfFame, Periodes, Apps, Usulan, Probis : satu baris per
 *     record. Kolom awal berisi ringkasan agar mudah dibaca/di-filter,
 *     kolom "json" dan seterusnya berisi record lengkap (sumber data).
 *     Jangan ubah kolom json secara manual kecuali paham strukturnya.
 *   Config : pasangan key/json (bobot prioritas, threshold, dll).
 *   Audit  : jejak perubahan (kronologis, terbaru di bawah).
 *   Music  : daftar lagu; file audio disimpan di Google Drive.
 * =====================================================================
 */

// ---------------------------------------------------------------------
// KONFIGURASI
// ---------------------------------------------------------------------
var APP_TITLE = 'EA Telaah & Roadmap Pengembangan SI';
var HTML_FILE = 'Index';
var DB_NAME = 'EA Telaah & Roadmap SI - Database';
var KAJIAN_FOLDER_NAME = 'EA Telaah - Dokumen Kajian';
var MUSIC_FOLDER_NAME = 'EA Telaah - Musik';

var MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB (sama dengan sisi klien)
var CELL_CHUNK = 45000;                // batas sel Sheets 50.000 karakter
var MAX_CHUNKS = 40;                   // maks. 1,8 juta karakter per record
var AUDIT_RETURN = 300;                // jumlah audit yang dikirim ke klien
var AUDIT_KEEP = 5000;                 // jumlah audit yang disimpan di sheet

var USULAN_COLS = [
  'id', 'periodeId', 'kodeAplikasi', 'kodeModul', 'namaInisiatif', 'ue1',
  'jenisInisiatif', 'tahunDisepakati', 'g1', 'g2', 'g3', 'g4',
  'k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'penelaah', 'updatedAt'
];

var SCHEMA = {
  Users:      { key: 'username', cols: ['username', 'nama', 'role', 'ue1', 'status'] },
  WallOfFame: { key: 'id',       cols: ['id', 'title', 'subtitle', 'badge'] },
  Periodes:   { key: 'id',       cols: ['id', 'nama', 'start', 'end', 'aktif'] },
  Apps:       { key: 'kode',     cols: ['kode', 'nama', 'ue1', 'lifecycle', 'pengelola'] },
  Usulan:     { key: 'id',       cols: USULAN_COLS },
  Probis:     { key: 'kode',     cols: ['kode', 'parentKode', 'level', 'nama', 'ue1', 'potensiTransformasi'] },
  CalonProyek: { key: 'id',      cols: ['id', 'nama', 'ue1', 'status', 'anggota', 'proyekId', 'updatedAt'] },
  Config:     { key: 'key',      cols: ['key'] },
  Audit: {
    plain: true,
    cols: ['timestamp', 'user', 'role', 'modul', 'recordId', 'aksi', 'perubahan', 'keterangan']
  },
  Music: {
    plain: true,
    cols: ['id', 'title', 'artist', 'file', 'mime', 'driveFileId', 'createdAt']
  }
};

var CONFIG_KEYS = ['activeBobotProfil', 'customWeights', 'priorityThresholds', 'probisMaxLevel'];

// ---------------------------------------------------------------------
// WEB APP ENTRY POINT
// ---------------------------------------------------------------------
function doGet(e) {
  // Kembalian login SSO (Microsoft / Google): ?code=...&state=...  atau ?error=...&state=...
  if (e && e.parameter && e.parameter.state && (e.parameter.code || e.parameter.error) && typeof authCallback_ === 'function') {
    return authCallback_(e);
  }
  return HtmlService.createHtmlOutputFromFile(HTML_FILE)
    .setTitle(APP_TITLE)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// ---------------------------------------------------------------------
// FUNGSI MANUAL (jalankan dari editor Apps Script)
// ---------------------------------------------------------------------

/** Jalankan sekali: otorisasi + membuat semua sheet dan folder Drive. */
function setup() {
  Object.keys(SCHEMA).forEach(function (name) { sheet_(name); });
  folder_('KAJIAN_FOLDER_ID', KAJIAN_FOLDER_NAME);
  folder_('MUSIC_FOLDER_ID', MUSIC_FOLDER_NAME);
  var url = db_().getUrl();
  Logger.log('Database siap: ' + url);
  return url;
}

/**
 * Pindahkan database ke spreadsheet lain (data TIDAK dipindahkan otomatis).
 * Contoh: setDatabaseSpreadsheet('https://docs.google.com/spreadsheets/d/XXXX/edit')
 */
function setDatabaseSpreadsheet(urlOrId) {
  var m = String(urlOrId || '').match(/\/d\/([a-zA-Z0-9_-]+)/);
  var id = m ? m[1] : String(urlOrId || '').trim();
  if (!id) throw new Error('URL atau ID spreadsheet kosong.');
  var ss = SpreadsheetApp.openById(id); // melempar error jika tidak bisa diakses
  PropertiesService.getScriptProperties().setProperty('DB_SPREADSHEET_ID', ss.getId());
  _ss = null;
  setup();
  return ss.getUrl();
}

// ---------------------------------------------------------------------
// API UNTUK KLIEN (dipanggil lewat google.script.run)
// ---------------------------------------------------------------------

/** Memuat seluruh data. Hanya untuk pengguna yang sudah login (token sesi). */
function getInitialData(payload) {
  try { authGate_(payload, []); } catch (e) { return authFail_(e); }
  Object.keys(SCHEMA).forEach(function (name) { sheet_(name); });
  return {
    success: true,
    users: readRecords_('Users').map(function (u) { delete u.password; delete u.newPassword; return u; }),
    wallOfFame: readRecords_('WallOfFame'),
    periodes: readRecords_('Periodes'),
    apps: readRecords_('Apps'),
    usulan: readRecords_('Usulan'),
    probis: readRecords_('Probis'),
    calonProyek: readRecords_('CalonProyek'),
    audit: readAudit_(AUDIT_RETURN),
    music: readMusic_().map(function (m) {
      return { id: m.id, title: m.title, artist: m.artist, file: m.file, mime: m.mime };
    }),
    spreadsheetUrl: db_().getUrl(),
    config: readConfig_()
  };
}

function saveUsulan(payload) {
  return run_(function () {
    var me = authGate_(payload, ['usulan.buat', 'usulan.ubah', 'telaah.isi', 'usulan.arsip']);
    if (!payload || !payload.usulan || !payload.usulan.id) throw new Error('Data usulan tidak valid.');
    guardGateOverride_(me, [payload.usulan]);
    upsert_('Usulan', [payload.usulan], true);
    appendAudit_(payload.auditLog);
    return { success: true };
  });
}

function deleteUsulan(payload) {
  return run_(function () {
    authGate_(payload, ['usulan.hapus']);
    if (!payload || !payload.id) throw new Error('ID usulan tidak valid.');
    removeByKeys_('Usulan', [payload.id]);
    appendAudit_(payload.auditLog);
    return { success: true };
  });
}

function deleteUsulanBulk(payload) {
  return run_(function () {
    authGate_(payload, ['usulan.hapus']);
    if (!payload || !Array.isArray(payload.ids)) throw new Error('Daftar ID usulan tidak valid.');
    removeByKeys_('Usulan', payload.ids);
    appendAudit_(payload.auditLog);
    return { success: true };
  });
}

/**
 * Agregasi usulan → calon proyek. Aturan: nama & alasan (min. 15 karakter) wajib, minimal 2 anggota,
 * satu usulan hanya boleh berada di satu calon proyek.
 */
function saveCalonProyek(payload) {
  return run_(function () {
    var me = authGate_(payload, ['agregasi.kelola']);
    var cp = payload && payload.cp;
    if (!cp || !cp.id || !String(cp.nama || '').trim()) throw new Error('Data calon proyek tidak valid.');
    if (!Array.isArray(cp.anggota) || cp.anggota.length < 2) throw new Error('Calon proyek minimal berisi 2 usulan.');
    if (String(cp.alasan || '').trim().length < 15) throw new Error('Alasan penggabungan minimal 15 karakter.');
    var lain = {};
    readRecords_('CalonProyek').forEach(function (c) { if (String(c.id) !== String(cp.id)) (c.anggota || []).forEach(function (u) { lain[String(u)] = c.id; }); });
    var bentrok = cp.anggota.filter(function (u) { return lain[String(u)]; }).map(function (u) { return u + ' (' + lain[String(u)] + ')'; });
    if (bentrok.length) throw new Error('Usulan sudah berada di calon proyek lain: ' + bentrok.join(', '));
    cp.diubahOleh = me.nama;
    upsert_('CalonProyek', [cp], true);
    appendAudit_(payload.auditLog);
    return { success: true };
  });
}
function deleteCalonProyek(payload) {
  return run_(function () {
    authGate_(payload, ['agregasi.kelola']);
    if (!payload || !payload.id) throw new Error('ID calon proyek kosong.');
    removeByKeys_('CalonProyek', [payload.id]);
    appendAudit_(payload.auditLog);
    return { success: true };
  });
}

/**
 * "Loloskan meskipun tidak lolos gate": hanya pemegang hak 'usulan.loloskan' yang boleh
 * mengubah field override, dan setiap override wajib punya dasar + alasan (min. 15 karakter).
 */
var GATE_OVR_FIELDS = ['gateOverride', 'gateOverrideDasar', 'gateOverrideAlasan', 'gateOverrideOleh', 'gateOverrideAt'];
function guardGateOverride_(me, items) {
  var prevById = {};
  readRecords_('Usulan').forEach(function (r) { prevById[String(r.id)] = r; });
  var boleh = authHas_(me, ['usulan.loloskan']);
  items.forEach(function (it) {
    if (!it) return;
    var prev = prevById[String(it.id)] || {};
    var berubah = GATE_OVR_FIELDS.some(function (k) { return String(it[k] || '') !== String(prev[k] || ''); });
    if (berubah && !boleh) throw authErr_('Anda tidak memiliki hak untuk meloloskan usulan yang tidak lolos gate (' + it.id + ').', 'denied');
    if (it.gateOverride === 'Ya' && (!String(it.gateOverrideDasar || '').trim() || String(it.gateOverrideAlasan || '').trim().length < 15)) {
      throw new Error('Usulan ' + it.id + ' diloloskan tanpa dasar/alasan yang memadai (alasan minimal 15 karakter).');
    }
    if (berubah && it.gateOverride === 'Ya') { it.gateOverrideOleh = me.nama; }   // nama pemberi override diambil dari sesi, bukan dari browser
  });
}

/** Impor massal: usulanList dan/atau appList (upsert berdasarkan id / kode). */
function importBulkData(payload) {
  return run_(function () {
    var me = authGate_(payload, ['usulan.impor', 'portofolio.ubah']);
    payload = payload || {};
    if (Array.isArray(payload.usulanList) && payload.usulanList.length) {
      guardGateOverride_(me, payload.usulanList);
      upsert_('Usulan', payload.usulanList, true);
    }
    if (Array.isArray(payload.appList) && payload.appList.length) {
      upsert_('Apps', payload.appList, false);
    }
    appendAudit_(payload.auditLog);
    return { success: true };
  });
}

/** Portofolio aplikasi: klien mengirim daftar lengkap (replace). probis opsional. */
function savePortfolio(payload) {
  return run_(function () {
    authGate_(payload, ['portofolio.ubah']);
    payload = payload || {};
    if (!Array.isArray(payload.apps)) throw new Error('Data aplikasi tidak valid.');
    writeRecords_('Apps', payload.apps);
    if (Array.isArray(payload.probis)) writeRecords_('Probis', payload.probis);
    appendAudit_(payload.auditLog);
    return { success: true };
  });
}

/** Proses bisnis: klien mengirim daftar lengkap (replace). apps opsional. */
function saveProbis(payload) {
  return run_(function () {
    authGate_(payload, ['portofolio.ubah']);
    payload = payload || {};
    if (!Array.isArray(payload.probis)) throw new Error('Data proses bisnis tidak valid.');
    writeRecords_('Probis', payload.probis);
    if (Array.isArray(payload.apps)) writeRecords_('Apps', payload.apps);
    appendAudit_(payload.auditLog);
    return { success: true };
  });
}

function saveUsersAdmin(payload) {
  return run_(function () {
    payload = payload || {};
    var me = authGate_(payload, ['admin.user']);
    var users = payload.users;
    if (!Array.isArray(users) || !users.length) throw new Error('Daftar pengguna kosong; perubahan ditolak.');
    var hasAdmin = users.some(function (u) { return u && u.role === 'Admin' && u.status !== 'Nonaktif'; });
    if (!hasAdmin) throw new Error('Minimal harus ada satu pengguna Admin yang aktif.');
    authProcessUsersSave_(users, me);   // buang password teks polos; password baru disimpan sebagai hash
    writeRecords_('Users', users);
    authInvalidate_();
    appendAudit_(payload.auditLog);
    return { success: true };
  });
}

function savePeriodes(payload) {
  return run_(function () {
    authGate_(payload, ['usulan.periode', 'admin.config']);
    payload = payload || {};
    if (!Array.isArray(payload.periodes) || !payload.periodes.length) throw new Error('Daftar periode tidak valid.');
    writeRecords_('Periodes', payload.periodes);
    appendAudit_(payload.auditLog);
    return { success: true };
  });
}

/**
 * Konfigurasi prioritas + Wall of Fame.
 * Catatan: config.spreadsheetUrl sengaja TIDAK disimpan; lokasi database
 * ditentukan oleh script (lihat setDatabaseSpreadsheet).
 */
function savePriorityConfig(payload) {
  return run_(function () {
    authGate_(payload, ['admin.config']);
    payload = payload || {};
    var cfg = payload.config || {};
    CONFIG_KEYS.forEach(function (k) {
      if (cfg[k] !== undefined && cfg[k] !== null) writeConfigValue_(k, cfg[k]);
    });
    if (Array.isArray(cfg.wallOfFame)) writeRecords_('WallOfFame', cfg.wallOfFame);
    appendAudit_(payload.auditLog);
    return { success: true };
  });
}

// ---------------------------------------------------------------------
// DOKUMEN KAJIAN (Google Drive)
// ---------------------------------------------------------------------
function uploadKajianFile(payload) {
  return run_(function () {
    authGate_(payload, ['usulan.buat', 'usulan.ubah', 'telaah.isi']);
    payload = payload || {};
    if (!payload.base64) throw new Error('Isi file kosong.');
    if (!/\.(pdf|docx?)$/i.test(String(payload.fileName || ''))) {
      throw new Error('Format file harus PDF, DOC, atau DOCX.');
    }
    var bytes = Utilities.base64Decode(payload.base64);
    if (bytes.length > MAX_FILE_BYTES) throw new Error('Ukuran file melebihi 10 MB.');
    var stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss');
    var name = stamp + '_' + safeName_(payload.fileName || 'kajian');
    var blob = Utilities.newBlob(bytes, payload.mime || 'application/octet-stream', name);
    var file = folder_('KAJIAN_FOLDER_ID', KAJIAN_FOLDER_NAME).createFile(blob);

    // Gagal berbagi akses tidak boleh membatalkan upload yang sudah berhasil
    var shared = true, shareMsg = '';
    try { shareWithDomain_(file); }
    catch (e) { shared = false; shareMsg = String(e && e.message ? e.message : e); }

    return { success: true, url: file.getUrl(), id: file.getId(), name: name,
             size: bytes.length, shared: shared, message: shareMsg };
  }, true);
}

// ---------------------------------------------------------------------
// PEMUTAR MUSIK (metadata di sheet "Music", file audio di Drive)
// ---------------------------------------------------------------------
function saveMusicTrack(payload) {
  return run_(function () {
    authGate_(payload, []);
    payload = payload || {};
    if (!payload.id || !payload.base64) throw new Error('Data lagu tidak lengkap.');
    var bytes = Utilities.base64Decode(payload.base64);
    if (bytes.length > MAX_FILE_BYTES) throw new Error('Ukuran lagu melebihi 10 MB.');
    var mime = payload.mime || 'audio/mpeg';
    var fileName = safeName_(payload.file || (payload.title || 'lagu') + '.mp3');

    var list = readMusic_();
    var idx = indexByKey_(list, 'id', payload.id);
    if (idx >= 0 && list[idx].driveFileId) trashFile_(list[idx].driveFileId);

    var blob = Utilities.newBlob(bytes, mime, payload.id + '_' + fileName);
    var file = folder_('MUSIC_FOLDER_ID', MUSIC_FOLDER_NAME).createFile(blob);
    shareWithDomain_(file);

    var rec = {
      id: String(payload.id),
      title: String(payload.title || ''),
      artist: String(payload.artist || ''),
      file: fileName,
      mime: mime,
      driveFileId: file.getId(),
      createdAt: nowText_()
    };
    if (idx >= 0) list[idx] = rec; else list.push(rec);
    writePlain_('Music', list);
    return { success: true };
  }, true);
}

function getMusicTrack(payload) {
  return run_(function () {
    authGate_(payload, []);
    payload = payload || {};
    var list = readMusic_();
    var idx = indexByKey_(list, 'id', payload.id);
    if (idx < 0 || !list[idx].driveFileId) throw new Error('Lagu tidak ditemukan di server.');
    var blob = DriveApp.getFileById(list[idx].driveFileId).getBlob();
    return {
      success: true,
      base64: Utilities.base64Encode(blob.getBytes()),
      mime: list[idx].mime || blob.getContentType()
    };
  }, false);
}

function deleteMusicTrack(payload) {
  return run_(function () {
    authGate_(payload, []);
    payload = payload || {};
    var list = readMusic_();
    var idx = indexByKey_(list, 'id', payload.id);
    if (idx >= 0) {
      if (list[idx].driveFileId) trashFile_(list[idx].driveFileId);
      list.splice(idx, 1);
      writePlain_('Music', list);
    }
    return { success: true };
  }, true);
}

// =====================================================================
// HELPER INTERNAL (akhiran "_" = tidak bisa dipanggil dari klien)
// =====================================================================

/** Membungkus operasi tulis: kunci script + tangkap error -> {success:false}. */
function run_(fn, useLock) {
  var lock = null;
  try {
    if (useLock !== false) {
      lock = LockService.getScriptLock();
      lock.waitLock(30000);
    }
    return fn();
  } catch (err) {
    if (!(err && err.authCode)) console.error(err && err.stack ? err.stack : err);
    return { success: false, auth: err && err.authCode ? err.authCode : undefined, message: String(err && err.message ? err.message : err) };
  } finally {
    if (lock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// ---- Spreadsheet & sheet ---------------------------------------------
var _ss = null;

function db_() {
  if (_ss) return _ss;
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('DB_SPREADSHEET_ID');
  var ss = null;
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; } }
  if (!ss) { try { ss = SpreadsheetApp.getActiveSpreadsheet(); } catch (e) { ss = null; } }
  if (!ss) ss = SpreadsheetApp.create(DB_NAME);
  props.setProperty('DB_SPREADSHEET_ID', ss.getId());
  _ss = ss;
  return ss;
}

function headersFor_(name) {
  var s = SCHEMA[name];
  return s.plain ? s.cols.slice() : s.cols.concat(['json']);
}

function sheet_(name) {
  var ss = db_();
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    var headers = headersFor_(name);
    ensureColumns_(sh, headers.length);
    sh.getRange(1, 1, 1, headers.length).setValues([headers])
      .setFontWeight('bold').setBackground('#005FAC').setFontColor('#FFFFFF');
    sh.setFrozenRows(1);
    // Hilangkan sheet bawaan kosong ("Sheet1") bila ada
    var def = ss.getSheetByName('Sheet1');
    if (def && def.getLastRow() === 0 && ss.getSheets().length > 1) {
      try { ss.deleteSheet(def); } catch (e) {}
    }
  }
  return sh;
}

function ensureColumns_(sh, n) {
  var need = n - sh.getMaxColumns();
  if (need > 0) sh.insertColumnsAfter(sh.getMaxColumns(), need);
}

function ensureRows_(sh, n) {
  var need = n - sh.getMaxRows();
  if (need > 0) sh.insertRowsAfter(sh.getMaxRows(), need);
}

// ---- Tabel record (ringkasan + JSON ter-chunk) -----------------------
function flatVal_(v, limit) {
  if (v === null || v === undefined) return '';
  var s;
  if (Array.isArray(v)) {
    s = v.map(function (x) { return (x !== null && typeof x === 'object') ? '' : String(x); })
         .filter(Boolean).join(', ');
  } else if (typeof v === 'object') {
    s = '';
  } else {
    s = String(v);
  }
  var max = limit || 2000;
  return s.length > max ? s.substring(0, max) : s;
}

function chunk_(text) {
  var out = [];
  for (var i = 0; i < text.length; i += CELL_CHUNK) out.push(text.substring(i, i + CELL_CHUNK));
  return out.length ? out : [''];
}

function readRecords_(name) {
  var sh = sheet_(name);
  var nFlat = SCHEMA[name].cols.length;
  var last = sh.getLastRow();
  if (last < 2) return [];
  var width = Math.max(sh.getLastColumn(), nFlat + 1);
  var vals = sh.getRange(2, 1, last - 1, width).getValues();
  var out = [];
  vals.forEach(function (row) {
    var json = '';
    for (var c = nFlat; c < row.length; c++) {
      if (row[c] === '' || row[c] === null) break;
      json += String(row[c]);
    }
    if (!json) return;
    try { out.push(JSON.parse(json)); } catch (e) { console.warn('Baris rusak di ' + name + ': ' + e); }
  });
  return out;
}

function writeRecords_(name, list) {
  var sh = sheet_(name);
  var s = SCHEMA[name];
  var nFlat = s.cols.length;
  var rows = [];
  var maxW = nFlat + 1;

  list.forEach(function (o) {
    if (!o || typeof o !== 'object') return;
    var flat = s.cols.map(function (c) { return flatVal_(o[c]); });
    var chunks = chunk_(JSON.stringify(o));
    if (chunks.length > MAX_CHUNKS) {
      throw new Error('Record "' + (o[s.key] || '?') + '" di ' + name + ' terlalu besar untuk disimpan (maks. ' +
        Math.round(MAX_CHUNKS * CELL_CHUNK / 1000) + ' rb karakter). Perkecil ukuran gambar/teks.');
    }
    rows.push(flat.concat(chunks));
    maxW = Math.max(maxW, nFlat + chunks.length);
  });

  rows = rows.map(function (r) {
    while (r.length < maxW) r.push('');
    return r;
  });

  var lastRow = sh.getLastRow();
  var lastCol = Math.max(sh.getLastColumn(), 1);
  if (lastRow > 1) sh.getRange(2, 1, lastRow - 1, lastCol).clearContent();
  if (!rows.length) return;

  ensureColumns_(sh, maxW);
  ensureRows_(sh, rows.length + 1);
  var rng = sh.getRange(2, 1, rows.length, maxW);
  rng.setNumberFormat('@'); // paksa teks agar "=..." / "+..." tidak dianggap rumus
  rng.setValues(rows);
}

function upsert_(name, items, prepend) {
  var key = SCHEMA[name].key;
  var list = readRecords_(name);
  var fresh = [];
  items.forEach(function (it) {
    if (!it || it[key] === undefined || it[key] === null || it[key] === '') return;
    var idx = indexByKey_(list, key, it[key]);
    if (idx >= 0) list[idx] = it; else fresh.push(it);
  });
  // Rekaman baru ditaruh di depan (sesuai perilaku klien: unshift)
  list = prepend ? fresh.reverse().concat(list) : list.concat(fresh);
  writeRecords_(name, list);
}

function removeByKeys_(name, keys) {
  var key = SCHEMA[name].key;
  var set = {};
  keys.forEach(function (k) { set[String(k)] = true; });
  var list = readRecords_(name).filter(function (r) { return !set[String(r[key])]; });
  writeRecords_(name, list);
}

function indexByKey_(list, key, value) {
  for (var i = 0; i < list.length; i++) {
    if (String(list[i][key]) === String(value)) return i;
  }
  return -1;
}

// ---- Config ----------------------------------------------------------
function readConfig_() {
  var cfg = {};
  readRecords_('Config').forEach(function (r) {
    if (r && r.key && CONFIG_KEYS.indexOf(r.key) >= 0) cfg[r.key] = r.value;
  });
  return cfg; // sengaja tanpa spreadsheetUrl & wallOfFame (dikirim terpisah)
}

function writeConfigValue_(key, value) {
  upsert_('Config', [{ key: key, value: value }], false);
}

// ---- Tabel polos (Audit, Music) --------------------------------------
function writePlain_(name, list) {
  var sh = sheet_(name);
  var cols = SCHEMA[name].cols;
  var lastRow = sh.getLastRow();
  if (lastRow > 1) sh.getRange(2, 1, lastRow - 1, cols.length).clearContent();
  if (!list.length) return;
  var rows = list.map(function (o) {
    return cols.map(function (c) { return flatVal_(o[c], 5000); });
  });
  ensureRows_(sh, rows.length + 1);
  var rng = sh.getRange(2, 1, rows.length, cols.length);
  rng.setNumberFormat('@');
  rng.setValues(rows);
}

function readPlain_(name) {
  var sh = sheet_(name);
  var cols = SCHEMA[name].cols;
  var last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, cols.length).getValues().map(function (row) {
    var o = {};
    cols.forEach(function (c, i) { o[c] = String(row[i] === null ? '' : row[i]); });
    return o;
  });
}

function readMusic_() {
  return readPlain_('Music');
}

// ---- Audit trail -----------------------------------------------------
function appendAudit_(entry) {
  if (!entry || typeof entry !== 'object') return;
  var sh = sheet_('Audit');
  var cols = SCHEMA.Audit.cols;
  var row = cols.map(function (c) { return flatVal_(entry[c], 5000); });
  var r = sh.getLastRow() + 1;
  ensureRows_(sh, r);
  var rng = sh.getRange(r, 1, 1, cols.length);
  rng.setNumberFormat('@');
  rng.setValues([row]);
  var total = r - 1;
  if (total > AUDIT_KEEP + 500) sh.deleteRows(2, total - AUDIT_KEEP); // buang yang terlama
}

/** Mengembalikan audit terbaru lebih dulu (sesuai appState.audit di klien). */
function readAudit_(limit) {
  var sh = sheet_('Audit');
  var cols = SCHEMA.Audit.cols;
  var last = sh.getLastRow();
  if (last < 2) return [];
  var start = Math.max(2, last - limit + 1);
  var vals = sh.getRange(start, 1, last - start + 1, cols.length).getValues();
  return vals.reverse().map(function (row) {
    var o = {};
    cols.forEach(function (c, i) { o[c] = String(row[i] === null ? '' : row[i]); });
    return o;
  });
}

// ---- Drive -----------------------------------------------------------
function folder_(propKey, name) {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty(propKey);
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) {} }
  var f = DriveApp.createFolder(name);
  props.setProperty(propKey, f.getId());
  return f;
}

function shareWithDomain_(file) {
  // Berhasil di akun Google Workspace; di akun Gmail biasa dilewati (file tetap privat).
  try { file.setSharing(DriveApp.Access.DOMAIN_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) {}
}

function trashFile_(id) {
  try { DriveApp.getFileById(id).setTrashed(true); } catch (e) {}
}

function safeName_(n) {
  return String(n || 'file').replace(/[\\\/:*?"<>|]+/g, '_').substring(0, 150);
}

function nowText_() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');
}

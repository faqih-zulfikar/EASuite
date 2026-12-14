/**
 * =============================================================================
 * Code_Asisten.gs — Asisten Data (chatbot) dengan Google Gemini
 * EA Telaah & Roadmap Pengembangan SI
 * =============================================================================
 * Pola "AI sebagai penerjemah":
 *   - Browser mengirim HANYA teks pertanyaan + katalog kolom/nilai yang sah
 *     (bukan isi data usulan, aplikasi, proyek).
 *   - Gemini mengubah pertanyaan menjadi rencana kueri berbentuk JSON.
 *   - Browser memvalidasi rencana itu, menerapkan RBAC, lalu MENGHITUNG SENDIRI.
 *     Angka tidak pernah dibuat oleh AI.
 *
 * KONFIGURASI (Project Settings › Script properties), JANGAN tulis key di kode:
 *   GEMINI_API_KEY            API key dari Google AI Studio (aistudio.google.com › Get API key)
 *   GEMINI_MODEL              opsional, default gemini-3.5-flash-lite
 *   ASISTEN_AKTIF             opsional, "ya" (default) atau "tidak"
 *   ASISTEN_LOG               opsional, "ya" untuk mencatat pertanyaan ke sheet AsistenLog
 *   ASISTEN_BATAS_PER_MENIT   opsional, default 20 permintaan per pengguna per menit
 *
 * PRIVASI: pakai API key dari project Google Cloud yang SUDAH mengaktifkan billing
 * (Paid tier). Pada tier gratis, Google dapat memakai isi prompt untuk
 * mengembangkan produknya.
 *
 * Fungsi yang dipanggil dari browser lewat google.script.run:
 *   asistenStatus(payload)   -> { success, aktif, penyedia, model }
 *   asistenTafsir(payload)   -> { success, plan, ms } atau { success:false, message }
 *   (keduanya wajib sesi login; asistenTafsir butuh hak 'asisten.pakai')
 * Fungsi untuk admin (jalankan dari editor Apps Script):
 *   asistenTesKoneksi()      -> cek konfigurasi dan memanggil model sekali
 * =============================================================================
 */

var ASISTEN_DEFAULT_MODEL = 'gemini-3.5-flash-lite';
var ASISTEN_GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models/';
var ASISTEN_MAX_Q = 600;          // panjang maksimal pertanyaan (karakter)
var ASISTEN_MAX_SCHEMA = 24000;   // ukuran maksimal katalog skema (karakter)

function asistenCfg_() {
  var p = PropertiesService.getScriptProperties().getProperties();
  return {
    key: String(p.GEMINI_API_KEY || '').trim(),
    model: (function () { var m = asistenNormModel_(p.GEMINI_MODEL) || ASISTEN_DEFAULT_MODEL; return CacheService.getScriptCache().get('asisten_fix_' + m) || m; })(),
    modelSet: !!asistenNormModel_(p.GEMINI_MODEL),
    aktif: String(p.ASISTEN_AKTIF || 'ya').toLowerCase() !== 'tidak',
    log: String(p.ASISTEN_LOG || '').toLowerCase() === 'ya',
    batas: Math.max(1, Number(p.ASISTEN_BATAS_PER_MENIT) || 20)
  };
}

/** "Gemini 3.5 Flash-Lite", "models/gemini-x", " gemini-x " → "gemini-3.5-flash-lite" / "gemini-x" */
function asistenNormModel_(v) {
  return String(v || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().toLowerCase()
    .replace(/^https?:\/\/[^]*?\/models\//, '').replace(/^models\//, '').replace(/:.*$/, '').replace(/\s+/g, '-');
}

/** Daftar model yang bisa dipakai API key ini (untuk generateContent). */
function asistenDaftarModel_(c) {
  var r = UrlFetchApp.fetch(ASISTEN_GEMINI_URL.replace(/\/$/, '') + '?pageSize=200', { headers: { 'x-goog-api-key': c.key }, muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) return [];
  var j = JSON.parse(r.getContentText());
  return (j.models || []).filter(function (m) { return (m.supportedGenerationMethods || []).indexOf('generateContent') >= 0; })
    .map(function (m) { return String(m.name || '').replace(/^models\//, ''); });
}

/** Pilih model teks yang ringan: flash-lite stabil → flash stabil → flash apa pun. */
function asistenPilihModel_(list) {
  var teks = list.filter(function (n) { return /^gemini-/.test(n) && !/(tts|image|live|audio|embed|vision|transcribe|translate|omni|robotics|computer)/.test(n); });
  var urut = function (a, b) { return b.localeCompare(a, undefined, { numeric: true }); };
  var stabil = function (n) { return !/(preview|exp|latest)/.test(n); };
  var pilih = teks.filter(function (n) { return /flash-lite/.test(n) && stabil(n); }).sort(urut)[0] ||
    teks.filter(function (n) { return /flash/.test(n) && stabil(n); }).sort(urut)[0] ||
    teks.filter(function (n) { return /flash/.test(n); }).sort(urut)[0] || teks[0];
  return pilih || '';
}

function asistenSiap_(c) {
  return c.aktif && c.key.length > 20 && /^[a-z0-9.\-]+$/i.test(c.model);
}

/** Status untuk browser. Tidak pernah mengirim API key. */
function asistenStatus(payload) {
  try {
    authGate_(payload, []);
    var c = asistenCfg_();
    return { success: true, aktif: !!asistenSiap_(c), penyedia: 'Gemini', model: c.model || '' };
  } catch (e) {
    return { success: false, aktif: false, auth: e && e.authCode ? e.authCode : undefined, message: String(e && e.message || e) };
  }
}

/**
 * payload = {
 *   q: 'pertanyaan pengguna',
 *   schema: { domains: {...} },     // katalog kolom & nilai sah dari browser
 *   prev: { q: '...', plan: {...} } // opsional, untuk pertanyaan lanjutan
 *   _sess: token sesi login (actor diambil dari sesi, bukan dari browser)
 * }
 */
function asistenTafsir(payload) {
  var t0 = Date.now();
  try {
    var u = authGate_(payload, ['asisten.pakai']);
    var c = asistenCfg_();
    if (!asistenSiap_(c)) return { success: false, offline: true, message: 'Asisten AI belum dikonfigurasi.' };
    payload = payload || {};
    var q = String(payload.q || '').trim();
    if (!q) return { success: false, message: 'Pertanyaan kosong.' };
    if (q.length > ASISTEN_MAX_Q) return { success: false, message: 'Pertanyaan terlalu panjang (maks ' + ASISTEN_MAX_Q + ' karakter).' };
    var schemaTxt = JSON.stringify(payload.schema || {});
    if (schemaTxt.length > ASISTEN_MAX_SCHEMA) schemaTxt = schemaTxt.substring(0, ASISTEN_MAX_SCHEMA);
    var actor = String(u.username || u.nama || 'anonim').substring(0, 80);

    // Batas pemakaian per pengguna per menit
    var cache = CacheService.getScriptCache();
    var ck = 'asisten_rl_' + Utilities.base64EncodeWebSafe(actor).substring(0, 60) + '_' + Math.floor(Date.now() / 60000);
    var n = Number(cache.get(ck) || 0);
    if (n >= c.batas) return { success: false, message: 'Terlalu banyak pertanyaan dalam satu menit. Coba lagi sebentar.' };
    cache.put(ck, String(n + 1), 120);

    var prev = payload.prev && payload.prev.q ? { q: String(payload.prev.q).substring(0, ASISTEN_MAX_Q), plan: payload.prev.plan || null } : null;
    var system = asistenSystemPrompt_() +
      '\n\nKATALOG DATA (kolom dan nilai yang sah):\n' + schemaTxt +
      '\n\nTanggal hari ini: ' + Utilities.formatDate(new Date(), 'Asia/Jakarta', 'yyyy-MM-dd');
    var contents = [];
    if (prev) {
      contents.push({ role: 'user', parts: [{ text: prev.q }] });
      contents.push({ role: 'model', parts: [{ text: JSON.stringify(prev.plan || {}) }] });
    }
    contents.push({ role: 'user', parts: [{ text: q }] });

    var res = asistenPanggilGemini_(c, system, contents);
    if (!res.ok) return { success: false, message: res.message };
    var plan = asistenParsePlan_(res.text);
    if (!plan) return { success: false, message: 'Jawaban AI tidak dapat dibaca.' };
    var ms = Date.now() - t0;
    if (c.log) asistenLog_(actor, q, plan, ms, res.usage);
    return { success: true, plan: plan, ms: ms, model: c.model };
  } catch (e) {
    if (e && e.authCode) return { success: false, auth: e.authCode, message: String(e.message) };
    return { success: false, message: 'Asisten: ' + String(e && e.message || e) };
  }
}

function asistenSystemPrompt_() {
  return [
    'Anda adalah penerjemah pertanyaan untuk aplikasi "EA Telaah & Roadmap Pengembangan SI" Kementerian Keuangan.',
    'Tugas Anda HANYA mengubah pertanyaan pengguna (Bahasa Indonesia) menjadi rencana kueri JSON. Jangan menjawab pertanyaannya, jangan mengarang angka, jangan menambahkan teks di luar JSON.',
    '',
    'Format JSON (semua kunci wajib ada):',
    '{',
    '  "domain": salah satu nama domain di katalog, atau "ringkasan" (gambaran umum semua data), "bantuan" (cara memakai), "obrolan" (sapaan/terima kasih), "tidak_jelas",',
    '  "intent": "list" | "count" | "sum" | "avg" | "top" | "group" | "detail",',
    '  "filters": [ { "field": kunci kolom di domain itu, "values": [nilai PERSIS seperti di katalog] } ],',
    '  "entities": [ { "type": "aplikasi" | "modul" | "probis" | "proyek" | "usulan" | "orang", "text": potongan teks dari pertanyaan yang menyebut entitas itu } ],',
    '  "group_by": kunci kelompok di domain itu atau null,',
    '  "metric": kunci metrik di domain itu atau null,',
    '  "order": "desc" | "asc",',
    '  "limit": bilangan bulat 1-50 atau null,',
    '  "clarify": null, atau satu pertanyaan klarifikasi singkat dalam Bahasa Indonesia bila pertanyaan benar-benar ambigu,',
    '  "keywords": [kata kunci penting yang tidak bisa dipetakan ke filter/entitas]',
    '}',
    '',
    'Aturan:',
    '1. Pakai HANYA domain, field, nilai, group_by, dan metric yang ada di katalog. Bila nilai yang dimaksud tidak ada di katalog, jangan dibuat-buat; masukkan ke "keywords".',
    '2. Katalog TIDAK memuat nama aplikasi, modul, proses bisnis, proyek, usulan, maupun orang, tetapi data itu ADA di aplikasi. Setiap nama atau ID (mis. Coretax, SAKTI, "Administrasi Perpajakan", SI-2027-001, PRJ-2026-001, APP-DJP-01) WAJIB ditulis di "entities" apa adanya dari pertanyaan, dengan type yang sesuai. Jangan menaruh nama di "keywords" atau "filters", dan jangan meminta klarifikasi hanya karena nama itu tidak ada di katalog.',
    '   Contoh: "profile aplikasi Coretax" -> {"domain":"aplikasi","intent":"detail","entities":[{"type":"aplikasi","text":"Coretax"}],...};',
    '   "proses bisnis administrasi perpajakan" -> {"domain":"probis","intent":"detail","entities":[{"type":"probis","text":"administrasi perpajakan"}],...};',
    '   "aplikasi apa saja yang mendukung proses bisnis pengelolaan penerimaan negara" -> {"domain":"aplikasi","intent":"list","entities":[{"type":"probis","text":"pengelolaan penerimaan negara"}],...}.',
    '3. "berapa/jumlah" -> count; "total/jumlah anggaran|TCO|biaya" -> sum; "rata-rata" -> avg; "tertinggi/terbanyak/terbesar/top N" -> top (order desc), "terendah/terkecil" -> top (order asc);',
    '   "per/berdasarkan/sebaran/distribusi X" -> group dengan group_by X; "UE I mana yang usulannya paling banyak" -> group, group_by ue1, order desc;',
    '   menyebut satu entitas tertentu tanpa minta daftar ("Coretax", "profil/profile/info/tentang X", "proses bisnis X", "detail SI-2027-001", "siapa PM PRJ-...") -> detail.',
    '4. "saya/aku/milik saya" berarti pengguna yang sedang login: tulis entitas {"type":"orang","text":"@saya"}.',
    '5. Untuk pertanyaan lanjutan ("kalau DJBC?", "yang lolos saja"), gabungkan dengan rencana sebelumnya: pertahankan domain/intent/filter lama, ganti atau tambah sesuai pertanyaan baru.',
    '6. "roadmap" memakai domain roadmap. Tahun pada usulan berarti tahun disepakati kecuali pengguna menyebut "rekomendasi".',
    '7. Bila pertanyaan di luar data aplikasi ini (cuaca, berita, opini), pakai domain "tidak_jelas" dengan clarify yang menjelaskan cakupan asisten.'
  ].join('\n');
}

/** Matikan/minimalkan "thinking": tugas ini hanya menerjemahkan pertanyaan → JSON, jadi tidak perlu berpikir panjang. */
function asistenThinking_(model) {
  if (/^gemini-2\.5-flash/.test(model)) return { thinkingBudget: 0 };
  if (/^gemini-2\.5-pro/.test(model)) return { thinkingBudget: 128 };
  if (/^gemini-[3-9]/.test(model)) return { thinkingLevel: /flash/.test(model) ? 'minimal' : 'low' };
  return null;
}

function asistenPanggilGemini_(c, system, contents) {
  var cache = CacheService.getScriptCache();
  var noThink = cache.get('asisten_nothink_' + c.model) === '1', retried429 = false, lastErr = '';
  for (var i = 0; i < 4; i++) {
    var gen = { temperature: 0, maxOutputTokens: 2048, responseMimeType: 'application/json' };
    var th = noThink ? null : asistenThinking_(c.model);
    if (th) gen.thinkingConfig = th;
    var t0 = Date.now();
    var r = UrlFetchApp.fetch(ASISTEN_GEMINI_URL + encodeURIComponent(c.model) + ':generateContent', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': c.key },   // key di header, bukan di URL
      payload: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: contents, generationConfig: gen }),
      muteHttpExceptions: true
    });
    var code = r.getResponseCode(), txt = r.getContentText();
    c._lastMs = Date.now() - t0;
    if (code === 200) {
      var j = JSON.parse(txt);
      if (j.promptFeedback && j.promptFeedback.blockReason) return { ok: false, message: 'Pertanyaan ditolak oleh filter keamanan Gemini.' };
      var cand = j.candidates && j.candidates[0];
      if (!cand) return { ok: false, message: 'Gemini tidak mengembalikan jawaban.' };
      if (cand.finishReason === 'SAFETY') return { ok: false, message: 'Pertanyaan ditolak oleh filter keamanan Gemini.' };
      var parts = (cand.content && cand.content.parts) || [];
      var text = parts.filter(function (p) { return p && p.text && !p.thought; }).map(function (p) { return p.text; }).join('');
      if (!text && cand.finishReason === 'MAX_TOKENS') return { ok: false, message: 'Jawaban Gemini terpotong (batas token).' };
      var um = j.usageMetadata || {};
      return { ok: true, text: text, usage: { total_tokens: um.totalTokenCount || '' } };
    }
    lastErr = asistenErrMsg_(code, txt, c.model);
    // Model tidak mendukung pengaturan thinking → ulangi tanpa itu, dan ingat
    if (code === 400 && th && /thinking/i.test(txt)) { noThink = true; cache.put('asisten_nothink_' + c.model, '1', 21600); continue; }
    // Nama model ditolak → pilih model lain yang tersedia
    if ((code === 404 || (code === 400 && /model/i.test(txt) && !/API key/i.test(txt))) && !c._auto) {
      var alt = asistenPilihModel_(asistenDaftarModel_(c));
      if (alt && alt !== c.model) { cache.put('asisten_fix_' + c.model, alt, 21600); c._auto = true; c.model = alt; noThink = cache.get('asisten_nothink_' + alt) === '1'; continue; }
      break;
    }
    if ((code === 429 || code >= 500) && !retried429) { retried429 = true; Utilities.sleep(1500); continue; }
    break;
  }
  return { ok: false, message: lastErr };
}

function asistenErrMsg_(code, txt, model) {
  var detail = '';
  try { var j = JSON.parse(txt); detail = (j.error && (j.error.message || j.error.status)) || ''; } catch (e) {}
  detail = String(detail).substring(0, 200);
  if (code === 400 && /API key not valid|API_KEY_INVALID/i.test(txt)) return 'GEMINI_API_KEY tidak valid.';
  if (code === 400 && /location is not supported|FAILED_PRECONDITION/i.test(txt)) return 'Gemini API tidak tersedia untuk lokasi/akun ini. ' + detail;
  if (code === 401 || code === 403) return 'Akses ke Gemini API ditolak (periksa API key dan API yang diaktifkan di project). ' + detail;
  if (code === 404 || (code === 400 && /model name/i.test(txt))) return 'Model "' + model + '" tidak dikenali Gemini. Kosongkan GEMINI_MODEL agar dipilih otomatis, atau jalankan asistenTesKoneksi() untuk melihat daftar model. ' + detail;
  if (code === 429) return 'Kuota Gemini sedang penuh. Coba beberapa saat lagi.';
  return 'Gemini mengembalikan kode ' + code + '. ' + detail;
}

function asistenParsePlan_(text) {
  if (!text) return null;
  var s = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '');
  var a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  var o;
  try { o = JSON.parse(s.substring(a, b + 1)); } catch (e) { return null; }
  // Normalisasi ringan; validasi penuh dilakukan di browser terhadap katalog.
  var arr = function (x) { return Array.isArray(x) ? x : []; };
  return {
    domain: String(o.domain || 'tidak_jelas').substring(0, 30),
    intent: String(o.intent || 'list').substring(0, 10),
    filters: arr(o.filters).slice(0, 12).map(function (f) { return { field: String(f && f.field || '').substring(0, 30), values: arr(f && f.values).slice(0, 20).map(function (v) { return typeof v === 'number' ? v : String(v).substring(0, 80); }) }; }),
    entities: arr(o.entities).slice(0, 8).map(function (e) { return { type: String(e && e.type || '').substring(0, 20), text: String(e && e.text || '').substring(0, 120) }; }),
    group_by: o.group_by ? String(o.group_by).substring(0, 30) : null,
    metric: o.metric ? String(o.metric).substring(0, 30) : null,
    order: o.order === 'asc' ? 'asc' : 'desc',
    limit: o.limit ? Math.max(1, Math.min(50, Number(o.limit) || 5)) : null,
    clarify: o.clarify ? String(o.clarify).substring(0, 300) : null,
    keywords: arr(o.keywords).slice(0, 8).map(function (k) { return String(k).substring(0, 40); })
  };
}

function asistenLog_(actor, q, plan, ms, usage) {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet() || (typeof SPREADSHEET_ID !== 'undefined' ? SpreadsheetApp.openById(SPREADSHEET_ID) : null);
    if (!ss) return;
    var sh = ss.getSheetByName('AsistenLog');
    if (!sh) { sh = ss.insertSheet('AsistenLog'); sh.appendRow(['Waktu', 'Pengguna', 'Pertanyaan', 'Domain', 'Intent', 'Rencana (JSON)', 'Durasi (ms)', 'Token']); sh.setFrozenRows(1); }
    sh.appendRow([new Date(), actor, q, plan.domain, plan.intent, JSON.stringify(plan), ms, usage ? usage.total_tokens : '']);
  } catch (e) { /* log tidak boleh menggagalkan jawaban */ }
}

/** Jalankan dari editor Apps Script untuk mengecek konfigurasi. Lihat hasil di Execution log. */
function asistenTesKoneksi() {
  var c = asistenCfg_();
  Logger.log('Model   : ' + c.model + (c.modelSet ? ' (dari GEMINI_MODEL)' : ' (otomatis/default)'));
  var raw = PropertiesService.getScriptProperties().getProperty('GEMINI_MODEL');
  if (raw && raw !== c.model) Logger.log('          nilai GEMINI_MODEL tertulis "' + raw + '" → dinormalkan menjadi "' + c.model + '"');
  Logger.log('API key : ' + (c.key ? 'terisi (' + c.key.length + ' karakter)' : '(kosong)'));
  Logger.log('Aktif   : ' + c.aktif);
  if (!asistenSiap_(c)) { Logger.log('Konfigurasi belum lengkap. Isi GEMINI_API_KEY di Script Properties.'); return; }
  var daftar = asistenDaftarModel_(c);
  Logger.log('Model yang tersedia untuk API key ini (' + daftar.length + '):\n  ' + (daftar.join('\n  ') || '(gagal mengambil daftar — periksa API key)'));
  if (daftar.length && daftar.indexOf(c.model) < 0) Logger.log('⚠ Model "' + c.model + '" tidak ada di daftar. Saran: ' + asistenPilihModel_(daftar) + ' (atau kosongkan GEMINI_MODEL).');
  var t0 = Date.now();
  var res = asistenPanggilGemini_(c, asistenSystemPrompt_() + '\n\nKATALOG DATA:\n' + JSON.stringify({ domains: { usulan: { label: 'usulan', fields: { ue1: { values: ['DJP', 'DJBC'] }, gate: { values: ['Lolos', 'Lengkapi'] }, tahun: { values: [2027, 2028] } }, group_by: { ue1: 'UE I' }, metric: { tco: 'TCO' } } } }),
    [{ role: 'user', parts: [{ text: 'berapa usulan DJP yang lolos tahun 2028?' }] }]);
  Logger.log('Durasi  : ' + (Date.now() - t0) + ' ms total, panggilan terakhir ke Gemini ' + (c._lastMs || '?') + ' ms');
  Logger.log(res.ok ? 'Berhasil dengan model ' + c.model + '. Rencana kueri:\n' + JSON.stringify(asistenParsePlan_(res.text), null, 2) : 'GAGAL: ' + res.message);
}

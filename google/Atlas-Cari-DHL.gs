/**
 * Atlas Cari – DHL eCommerce kargo köprüsü
 * Bu dosya senin Google hesabında çalışır. DHL anahtarların burada, Komut dosyası özelliklerinde saklanır;
 * cari programa (ve GitHub'a) hiçbir şifre gitmez.
 *
 * Komut dosyası özellikleri (Proje Ayarları > Komut dosyası özellikleri):
 *   DHL_CLIENT_ID      Apizone'daki Atlas Cari uygulamasının Client ID'si
 *   DHL_CLIENT_SECRET  Apizone'daki Atlas Cari uygulamasının Client Secret'ı
 *   DHL_MUSTERI_NO     DHL müşteri numaran (3531264016)
 *   DHL_SIFRE          DHL Online Şube şifren
 *   CARI_ANAHTAR       anahtarOlustur() çalıştırınca kendiliğinden eklenir
 *   KARGO_EPOSTA       Firebase'deki kargo görevi hesabının e-postası (dhl.kargo@atlasalbum.com.tr)
 *   KARGO_SIFRE        o hesabın şifresi
 */

const DHL_BASE = 'https://api.mngkargo.com.tr/mngapi/api';
const PR = PropertiesService.getScriptProperties();

/* ---------- DHL bağlantısı ---------- */
function dhlHeaders_(tok) {
  const h = {
    'X-IBM-Client-Id': PR.getProperty('DHL_CLIENT_ID') || '',
    'X-IBM-Client-Secret': PR.getProperty('DHL_CLIENT_SECRET') || '',
    'Accept': 'application/json'
  };
  if (tok) h['Authorization'] = 'Bearer ' + tok;
  return h;
}

function dhlToken_(force) {
  const cache = CacheService.getScriptCache();
  if (!force) { const t = cache.get('dhl_jwt'); if (t) return t; }
  const r = UrlFetchApp.fetch(DHL_BASE + '/token', {
    method: 'post', contentType: 'application/json', headers: dhlHeaders_(),
    payload: JSON.stringify({
      customerNumber: String(PR.getProperty('DHL_MUSTERI_NO') || '').trim(),
      password: String(PR.getProperty('DHL_SIFRE') || ''),
      identityType: 1
    }),
    muteHttpExceptions: true
  });
  if (r.getResponseCode() !== 200) throw new Error('DHL giriş (token) başarısız: HTTP ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 300));
  const j = JSON.parse(r.getContentText());
  const t = j.jwt || j.token || j.accessToken;
  if (!t) throw new Error('DHL token cevabında jwt yok: ' + Object.keys(j).join(','));
  cache.put('dhl_jwt', t, 50 * 60);
  return t;
}

function dhlCall_(method, path, body) {
  const go = tok => UrlFetchApp.fetch(DHL_BASE + path, {
    method: method, contentType: 'application/json', headers: dhlHeaders_(tok),
    payload: body ? JSON.stringify(body) : undefined, muteHttpExceptions: true
  });
  let r = go(dhlToken_());
  if (r.getResponseCode() === 401) r = go(dhlToken_(true));
  return { code: r.getResponseCode(), text: r.getContentText() };
}

/* ---------- Tarih biçimi ---------- */
function ymd_(d) { return Utilities.formatDate(d, 'Europe/Istanbul', 'yyyy-MM-dd'); }
function dmy_(d) { return Utilities.formatDate(d, 'Europe/Istanbul', 'dd.MM.yyyy'); }

/* Bir güne ait gönderiler (çalışan biçim test ile belirlenir ve hatırlanır) */
function dhlDay_(d) {
  const mode = PR.getProperty('DHL_MODE') || 'get_dmy';
  const [kind, fmt, rt] = mode.split('_');
  const ds = fmt === 'dmy' ? dmy_(d) : ymd_(d);
  const res = kind === 'get'
    ? dhlCall_('get', '/bulkqueryapi/getShipmentByDate/' + encodeURIComponent(ds))
    : dhlCall_('post', '/bulkqueryapi/GetShipmentByDateDetail', { date: ds, reportType: +rt || 1, subCompany: false });
  if (res.code === 204 || res.code === 404) return [];
  if (res.code !== 200) throw new Error('DHL gönderi listesi HTTP ' + res.code + ' ' + res.text.slice(0, 300));
  const j = JSON.parse(res.text || '[]');
  return Array.isArray(j) ? j : (j.result || j.data || []);
}

/* DHL kaydını cari programın anlayacağı sade biçime çevir.
   shipmentId = müşterinin DHL'de sorguladığı gönderi (takip) numarası; shipmentNumber = TD seri no */
function iso_(t) { const m = String(t || '').match(/^(\d{2})-(\d{2})-(\d{4})(?:\s+(\d{2}:\d{2}))?/); return m ? m[3] + '-' + m[2] + '-' + m[1] + (m[4] ? ' ' + m[4] : '') : String(t || ''); }
function norm_(x) {
  const s = x.shipment || x, rc = x.recipient || {};
  return {
    no: String(s.shipmentId || ''),
    td: s.shipmentNumber ? String(s.shipmentSerialNumber || 'TD') + ' ' + s.shipmentNumber : '',
    alici: String(rc.fullName || ''),
    il: String(rc.cityName || rc.city || ''),
    ilce: String(rc.districtName || rc.district || ''),
    tarih: iso_(s.shipmentDateTime),
    kod: Number(s.shipmentStatusCode) || 0,
    teslim: String(s.isDelivered) === '1',
    teslimTarih: iso_(s.deliveryDate),
    teslimAlan: String(s.deliveryTo || '')
  };
}

function dhlList_(days) {
  const list = [], seen = {};
  for (let i = 0; i < days; i++) {
    const d = new Date(Date.now() - i * 864e5);
    dhlDay_(d).map(norm_).forEach(x => { const k = x.no; if (k && !seen[k]) { seen[k] = 1; list.push(x); } });
  }
  return list;
}

/* ---------- Cari programın çağırdığı adres ---------- */
function doGet(e) {
  const out = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  try {
    const key = PR.getProperty('CARI_ANAHTAR');
    if (!key || !e || !e.parameter || e.parameter.k !== key) return out({ ok: false, err: 'yetki' });
    const days = Math.min(14, Math.max(1, +e.parameter.d || 7));
    const cache = CacheService.getScriptCache(), ck = 'dhl_list_' + days;
    const hit = cache.get(ck);
    if (hit && !e.parameter.taze) return out(JSON.parse(hit));
    const list = dhlList_(days);
    const res = { ok: true, at: new Date().toISOString(), days: days, list: list };
    try { cache.put(ck, JSON.stringify(res), 10 * 60); } catch (er) {}
    return out(res);
  } catch (er) {
    return out({ ok: false, err: String(er && er.message || er).slice(0, 300) });
  }
}

/* ---------- Kurulum yardımcıları (Çalıştır menüsünden) ---------- */

/** 1) Cari programın bu köprüye bağlanacağı gizli anahtarı üretir. */
function anahtarOlustur() {
  let k = PR.getProperty('CARI_ANAHTAR');
  if (!k) { k = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, ''); PR.setProperty('CARI_ANAHTAR', k); }
  Logger.log('CARI_ANAHTAR hazır (Komut dosyası özelliklerinde görebilirsiniz).');
}

/** 2) DHL bağlantı testi: giriş + son 7 günün gönderileri. Kişisel bilgiler maskeli yazdırılır. */
function dhlTest() {
  ['DHL_CLIENT_ID', 'DHL_CLIENT_SECRET', 'DHL_MUSTERI_NO', 'DHL_SIFRE'].forEach(k => {
    Logger.log(k + ': ' + (PR.getProperty(k) ? 'var ✓' : 'EKSİK ✗'));
  });
  try { dhlToken_(true); Logger.log('DHL giriş (token): BAŞARILI ✓'); }
  catch (er) { Logger.log('DHL giriş (token): HATA ✗ → ' + er.message); return; }

  const mask = s => String(s || '').split(' ').map(w => w ? w[0] + '***' : '').join(' ');
  const modes = ['post_ymd_1', 'post_ymd_0', 'post_ymd_2', 'get_ymd', 'post_dmy_1', 'get_dmy'];
  let found = null;
  for (const m of modes) {
    PR.setProperty('DHL_MODE', m);
    let n = 0, err = '', sample = null;
    try {
      for (let i = 0; i < 7; i++) { const a = dhlDay_(new Date(Date.now() - i * 864e5)); n += a.length; if (!sample && a.length) sample = a[0]; }
    } catch (er) { err = er.message; }
    Logger.log('Deneme ' + m + ': ' + (err ? 'HATA → ' + err : n + ' gönderi'));
    if (!err && n > 0) {
      const x = norm_(sample);
      Logger.log('Örnek: takip no=' + x.no + ' · ' + x.td + ' · alıcı=' + mask(x.alici) + ' · ' + x.il + ' · durum kodu=' + x.kod + ' · teslim=' + x.teslim + ' · tarih=' + x.tarih);
      Logger.log('DHL alanları: ' + Object.keys(sample.shipment || sample).join(', '));
      found = m; break;
    }
  }
  if (found) { PR.setProperty('DHL_MODE', found); Logger.log('SONUÇ: Bağlantı çalışıyor ✓ (yöntem: ' + found + ')'); }
  else { PR.deleteProperty('DHL_MODE'); Logger.log('SONUÇ: Giriş çalışıyor ama gönderi listesi alınamadı. Bulk Query aboneliği onaylanmamış olabilir.'); }
}


/** 3) Kimlik alanlarını ve durum kodlarını incele (kişisel bilgi yazmaz) */
function dhlAlanlar() {
  const all = [];
  for (let i = 0; i < 7; i++) all.push.apply(all, dhlDay_(new Date(Date.now() - i * 864e5)));
  const kod = {};
  all.forEach(x => { const s = x.shipment || x; const k = s.shipmentStatusCode + '/' + s.isDelivered; kod[k] = (kod[k] || 0) + 1; });
  Logger.log('Toplam: ' + all.length + ' · durumKodu/teslim dağılımı: ' + JSON.stringify(kod));
}


/* =====================================================================
   TAM OTOMATİK KARGO GÖREVİ
   Her 30 dakikada bir (bilgisayar kapalıyken de) DHL'e bakar, gönderileri
   albüm gönderilirken yazılan kargo alıcısına göre siparişlerle eşleştirir
   ve sonucu bulutta "kargo" bölümüne yazar. Fotoğrafçı anında görür,
   cari program açılınca siparişlere işler.
   Kargo hesabı müşteri/fiyat/ödeme kayıtlarını yalnızca OKUYABİLİR,
   sadece "kargo" bölümüne YAZABİLİR.
   ===================================================================== */

const FB_KEY = 'AIzaSyD3x9JFib-ml_BL4Dd_ni5wESro5id7BMs';
const FS = 'https://firestore.googleapis.com/v1/projects/atlas-cari-43e86/databases/(default)/documents';

function fbToken_(force) {
  const cache = CacheService.getScriptCache();
  if (!force) { const t = cache.get('fb_tok'); if (t) return t; }
  const r = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + FB_KEY, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Referer: 'https://atlasalbum.github.io/' },
    payload: JSON.stringify({ email: String(PR.getProperty('KARGO_EPOSTA') || '').trim(), password: String(PR.getProperty('KARGO_SIFRE') || ''), returnSecureToken: true })
  });
  if (r.getResponseCode() !== 200) throw new Error('Kargo hesabı girişi başarısız: ' + r.getContentText().slice(0, 200));
  const t = JSON.parse(r.getContentText()).idToken;
  cache.put('fb_tok', t, 50 * 60);
  return t;
}
function fs_(method, path, body) {
  const go = tok => UrlFetchApp.fetch(FS + path, {
    method: method, contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + tok }, payload: body ? JSON.stringify(body) : undefined
  });
  let r = go(fbToken_());
  if (r.getResponseCode() === 401) r = go(fbToken_(true));
  if (r.getResponseCode() !== 200) throw new Error('Bulut ' + method + ' ' + path.split('?')[0] + ' HTTP ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 200));
  return JSON.parse(r.getContentText() || '{}');
}
function fsList_(col) {
  const out = []; let tok = '';
  do {
    const j = fs_('get', '/' + col + '?pageSize=300' + (tok ? '&pageToken=' + encodeURIComponent(tok) : ''));
    (j.documents || []).forEach(d => {
      const f = d.fields || {};
      out.push({ id: d.name.split('/').pop(), j: f.j && f.j.stringValue, cid: f.cid && f.cid.stringValue });
    });
    tok = j.nextPageToken || '';
  } while (tok);
  return out;
}
function kargoYaz_(id, cid, obj) {
  fs_('patch', '/kargo/' + encodeURIComponent(id), {
    fields: { j: { stringValue: JSON.stringify(obj) }, cid: { stringValue: cid }, u: { integerValue: String(Date.now()) } }
  });
}

/* --- eşleştirme (cari programdaki kuralların aynısı) --- */
const TRL = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u' };
const TRU = { Ç: 'C', Ğ: 'G', İ: 'I', I: 'I', Ö: 'O', Ş: 'S', Ü: 'U', Â: 'A', Î: 'I', Û: 'U' };
function trN_(s) { return String(s || '').toLocaleLowerCase('tr').replace(/[çğıöşüâîû]/g, c => TRL[c]).replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim(); }
function trU_(s) { return String(s || '').toLocaleUpperCase('tr').replace(/[ÇĞİIÖŞÜÂÎÛ]/g, c => TRU[c]); }
function maskHit_(name, masked) {
  const M = String(masked).trim().split(/\s+/).filter(Boolean);
  const W = String(name).trim().split(/\s+/).filter(Boolean).map(w => Array.from(w.replace(/[^\p{L}\p{N}]/gu, ''))).filter(w => w.length);
  if (M.length < 2 || W.length < M.length) return false;
  let j = 0;
  for (const m of M) {
    const c = Array.from(m), f = trU_(c[0]); let ok = false;
    while (j < W.length) { const w = W[j++]; if (w.length === c.length && trU_(w[0]) === f) { ok = true; break; } }
    if (!ok) return false;
  }
  return true;
}
function nameHit_(a, b) {
  if (/\*/.test(b)) return maskHit_(a, b);
  if (/\*/.test(a)) return maskHit_(b, a);
  a = trN_(a); b = trN_(b); if (!a || !b) return false; if (a === b) return true;
  const A = a.split(' '), B = b.split(' '); const s = A.length <= B.length ? A : B, l = A.length <= B.length ? B : A;
  return s.length >= 2 && s.every(w => l.indexOf(w) >= 0);
}
function ilHit_(o, x) { const il = trN_(x.il); return !!il && trN_((o.ship && o.ship.a) || o.addr || '').indexOf(il) >= 0; }
function gun_(s) { const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 864e5 : null; }

function kargoEslestir_(L, custs, K) {
  const byCargo = {}, taken = {}, yaz = [], un = [];
  custs.forEach(c => (c.orders || []).forEach(o => { if (o.cargo) (byCargo[String(o.cargo)] = byCargo[String(o.cargo)] || []).push([c, o]); }));
  Object.keys(K).forEach(no => (K[no].oids || []).forEach(id => taken[id] = no));
  const fresh = [];
  L.forEach(x => {
    const st = x.teslim ? 't' : 'k', k = K[x.no];
    if (k) {
      if (k.st !== st || (x.teslim && x.teslimTarih && k.dhlT !== x.teslimTarih)) yaz.push([x.no, k.cid, Object.assign({}, k, { st: st, dhlT: x.teslimTarih || k.dhlT || '', at: new Date().toISOString() })]);
      return;
    }
    const hits = byCargo[x.no];
    if (hits) {
      /* cari programda bağlanmış: sadece durum değiştiyse bildir */
      const need = hits.filter(([c, o]) => x.teslim ? o.st !== 't' : (!o.st || o.st === 'h' || o.st === 'r'));
      if (need.length) yaz.push([x.no, need[0][0].id, { no: x.no, cid: need[0][0].id, oids: need.map(h => h[1].id), st: st, td: x.td, dhlT: x.teslimTarih || '', at: new Date().toISOString(), by: 'görev' }]);
      return;
    }
    fresh.push(x);
  });
  const cand = x => {
    const out = [], xd = gun_(x.tarih);
    custs.forEach(c => (c.orders || []).forEach(o => {
      if (o.cargo || taken[o.id] || !(o.st === 'r' || o.st === 'k')) return;
      const od = gun_(o.date);
      if (xd != null && od != null && (od > xd || xd - od > 45)) return;
      if (o.ship && o.ship.n && nameHit_(o.ship.n, x.alici)) out.push([c, o]);
    }));
    return out;
  };
  const map = fresh.map(x => ({ x: x, cs: cand(x) }));
  map.forEach(m => {
    let cs = m.cs, x = m.x;
    if (!cs.length) { if (!x.teslim) un.push({ no: x.no, alici: x.alici, il: x.il, tarih: x.tarih }); return; }
    if (cs.length > 1) { const ci = cs.filter(p => ilHit_(p[1], x)); if (ci.length) cs = ci; }
    /* aynı müşteriden birden çok sipariş kalırsa veya başka gönderi de aynı siparişe uyuyorsa karar verme */
    const cids = {}; cs.forEach(p => cids[p[0].id] = 1);
    const rival = map.some(o => o !== m && o.cs.some(p => cs.some(q => q[1] === p[1])));
    if (rival || Object.keys(cids).length > 1) { un.push({ no: x.no, alici: x.alici, il: x.il, tarih: x.tarih, cok: 1 }); return; }
    const c = cs[0][0];
    yaz.push([x.no, c.id, { no: x.no, cid: c.id, oids: cs.map(p => p[1].id), st: x.teslim ? 't' : 'k', td: x.td, dhlT: x.teslimTarih || '', at: new Date().toISOString(), by: 'görev' }]);
    cs.forEach(p => taken[p[1].id] = x.no);
  });
  return { yaz: yaz, un: un };
}

/** Zamanlanmış görev: her 30 dakikada bir çalışır */
function kargoGorevi() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    const L = dhlList_(10);
    const custs = fsList_('customers').map(d => { try { return JSON.parse(d.j); } catch (e) { return null; } }).filter(Boolean);
    const K = {};
    fsList_('kargo').forEach(d => { if (d.id.charAt(0) !== '_') { try { K[d.id] = JSON.parse(d.j); } catch (e) {} } });
    const r = kargoEslestir_(L, custs, K);
    r.yaz.forEach(w => kargoYaz_(w[0], w[1], w[2]));
    kargoYaz_('_durum', '_', { at: new Date().toISOString(), n: L.length, up: r.yaz.length, un: r.un.slice(0, 30) });
    PR.deleteProperty('KARGO_HATA_N');
    Logger.log('Tamam: ' + L.length + ' gönderi, ' + r.yaz.length + ' güncelleme, ' + r.un.length + ' eşleşmeyen');
  } catch (er) {
    const n = (+PR.getProperty('KARGO_HATA_N') || 0) + 1;
    PR.setProperty('KARGO_HATA_N', String(n));
    Logger.log('HATA: ' + er.message);
    /* 3 kez üst üste (yaklaşık 1,5 saat) hata olursa bir kez e-posta gönder */
    if (n === 3) {
      try { MailApp.sendEmail(Session.getEffectiveUser().getEmail(), 'Atlas Cari: DHL kargo görevi çalışmıyor', 'Otomatik kargo takibi son 1,5 saattir hata veriyor.\n\nHata: ' + er.message + '\n\nDHL şifresi değiştiyse Apps Script > Proje Ayarları > Komut dosyası özellikleri içindeki DHL_SIFRE değerini güncelle.'); } catch (e2) {}
    }
  } finally { lock.releaseLock(); }
}

/** Kurulum: zamanlanmış görevi açar (bir kez çalıştır). */
function kargoGoreviniKur() {
  ScriptApp.getProjectTriggers().forEach(t => { if (t.getHandlerFunction() === 'kargoGorevi') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('kargoGorevi').timeBased().everyMinutes(30).create();
  kargoGorevi();
  Logger.log('Kargo görevi kuruldu: her 30 dakikada bir çalışacak.');
}

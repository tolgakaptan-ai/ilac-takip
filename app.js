'use strict';
/* İlaç Takip — tek dosyalık uygulama mantığı.
   Veriler yalnızca cihazda (localStorage) tutulur. Android'de (Capacitor) yerel bildirimler kurulur;
   tarayıcıda / iPhone'da hatırlatmalar .ics takvim dosyasıyla telefonun Takvim uygulamasına aktarılır. */

const STORE_KEY = 'ilacTakip.v1';
const COLORS = ['#2563eb', '#db2777', '#059669', '#d97706', '#7c3aed', '#0891b2', '#dc2626'];
const WD = ['Paz', 'Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt'];
const WD_LONG = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];
const MONTHS = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
const CHANNEL_ID = 'ilac-alarm';
const SNOOZE_MIN = 10;
const MAX_ALARMS = 400; // Android uygulama başına ~500 alarm sınırının altında kal

const NATIVE = !!(window.Capacitor && Capacitor.isNativePlatform && Capacitor.isNativePlatform());
const LN = NATIVE ? (Capacitor.Plugins.LocalNotifications || Capacitor.registerPlugin('LocalNotifications')) : null;

/* ---------- Durum ---------- */
let S = load();
const ui = { view: 'today', day: today(), filter: 'all', histProfile: 'all' };

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (s && Array.isArray(s.profiles)) return Object.assign({ meds: [], logs: {}, snoozes: {}, share: null, follows: [] }, s);
  } catch (e) { /* bozuk veri: sıfırdan başla */ }
  return { profiles: [], meds: [], logs: {}, snoozes: {}, share: null, follows: [] };
}
function persist() { localStorage.setItem(STORE_KEY, JSON.stringify(S)); }
function save() {
  persist();
  scheduleSoon();
  shareSoon();
}
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

/* ---------- Tarih yardımcıları (hep yerel saat) ---------- */
function today() { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
function ymd(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function parseYmd(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
function atTime(d, hhmm) { const [h, m] = hhmm.split(':').map(Number); const x = new Date(d); x.setHours(h, m, 0, 0); return x; }
function sameDay(a, b) { return ymd(a) === ymd(b); }
function dayLabel(d) {
  const t = today();
  if (sameDay(d, t)) return 'Bugün';
  if (sameDay(d, addDays(t, -1))) return 'Dün';
  if (sameDay(d, addDays(t, 1))) return 'Yarın';
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${WD_LONG[d.getDay()]}`;
}

/* ---------- Model ---------- */
function profile(id) { return S.profiles.find(p => p.id === id); }
function med(id) { return S.meds.find(m => m.id === id); }
function doseKey(medId, d, time) { return `${medId}|${ymd(d)}|${time}`; }
function parseKey(k) { const [medId, date, time] = k.split('|'); return { medId, date, time }; }

function scheduledOn(m, d) {
  if (!m.active) return false;
  const s = ymd(d);
  if (m.startDate && s < m.startDate) return false;
  if (m.endDate && s > m.endDate) return false;
  return !m.days || m.days.length === 0 || m.days.includes(d.getDay());
}

function dosesFor(d, filter) { return dosesFrom(S.meds, S.logs, d, filter); }

/* meds/logs hem kendi verimiz hem de aileden gelen anlık görüntü olabilir.
   logs değeri {status} nesnesi ya da kısaltılmış 't' / 's' olabilir. */
function dosesFrom(meds, logs, d, filter) {
  const out = [];
  for (const m of meds) {
    if (filter !== 'all' && m.profileId !== filter) continue;
    if (!scheduledOn(m, d)) continue;
    for (const t of m.times) {
      const key = doseKey(m.id, d, t);
      const log = logs[key];
      const status = !log ? null : typeof log === 'string' ? (log === 't' ? 'taken' : 'skipped') : log.status;
      out.push({ key, med: m, time: t, at: atTime(d, t), status });
    }
  }
  return out.sort((a, b) => a.time.localeCompare(b.time) || a.med.name.localeCompare(b.med.name, 'tr'));
}

function dailyUse(m) {
  const daysPerWeek = (!m.days || m.days.length === 0) ? 7 : m.days.length;
  return (m.perDose || 1) * m.times.length * daysPerWeek / 7;
}
function stockInfo(m) {
  if (m.stock == null) return null;
  const use = dailyUse(m);
  const daysLeft = use > 0 ? Math.floor(m.stock / use) : Infinity;
  const level = m.stock <= 0 ? 'out' : (m.stock <= (m.lowAt ?? 5) ? 'low' : 'ok');
  return { daysLeft, level };
}

function setStatus(key, status) {
  const { medId } = parseKey(key);
  const m = med(medId);
  const prev = S.logs[key] ? S.logs[key].status : null;
  if (prev === status) return;
  if (m && m.stock != null) {
    const n = m.perDose || 1;
    if (prev === 'taken') m.stock += n;
    if (status === 'taken') m.stock = Math.max(0, m.stock - n);
  }
  if (status) S.logs[key] = { status, at: new Date().toISOString() };
  else delete S.logs[key];
  delete S.snoozes[key];
  save();
  if (m && status === 'taken') {
    const si = stockInfo(m);
    if (si && si.level !== 'ok') {
      const msg = si.level === 'out' ? `${m.name} bitti! Yenisini almayı unutmayın.` : `${m.name} azaldı: ${fmtNum(m.stock)} kaldı.`;
      toast('⚠️ ' + msg);
      notifyNow('Stok uyarısı', msg);
    }
  }
}

function fmtNum(n) { return Number.isInteger(n) ? String(n) : n.toFixed(1).replace('.', ','); }
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

/* ---------- Görünüm ---------- */
const $ = sel => document.querySelector(sel);
const view = $('#view');

function render() {
  document.querySelectorAll('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.view === ui.view));
  $('#topActions').innerHTML = '';
  if (S.profiles.length === 0 && ui.view !== 'family') return renderWelcome();
  ({ today: renderToday, meds: renderMeds, history: renderHistory, family: renderFamily, settings: renderSettings })[ui.view]();
}

function profileChips(current, attr) {
  if (S.profiles.length < 2) return '';
  return `<div class="chips">
    <button class="chip ${current === 'all' ? 'on' : ''}" data-${attr}="all">Herkes</button>
    ${S.profiles.map(p => `<button class="chip ${current === p.id ? 'on' : ''}" data-${attr}="${p.id}"><span class="dot" style="background:${p.color}"></span>${esc(p.name)}</button>`).join('')}
  </div>`;
}

function renderWelcome() {
  $('#title').textContent = 'İlaç Takip';
  view.innerHTML = `
    <div class="empty"><div class="big">💊</div>
      <h2>Hoş geldiniz</h2>
      <p>İlaçlarını takip edeceğiniz ilk kişinin adını yazın. Sonra başka aile üyeleri de ekleyebilirsiniz.</p>
    </div>
    <div class="card">
      <label class="f" for="firstName">Ad</label>
      <input id="firstName" class="inp" placeholder="Örn. Annem, Ben, Ahmet" autocomplete="off">
      <div class="spacer"></div>
      <button class="btn block" id="startBtn">Başla</button>
    </div>`;
  $('#startBtn').onclick = () => {
    const name = $('#firstName').value.trim();
    if (!name) return $('#firstName').focus();
    S.profiles.push({ id: uid(), name, color: COLORS[0] });
    save(); render();
  };
}

function renderToday() {
  $('#title').textContent = 'İlaç Takip';
  const d = ui.day;
  const doses = dosesFor(d, ui.filter);
  const now = new Date();
  const isToday = sameDay(d, today());
  const done = doses.filter(x => x.status === 'taken').length;

  const lowMeds = S.meds.filter(m => m.active && (ui.filter === 'all' || m.profileId === ui.filter))
    .filter(m => { const si = stockInfo(m); return si && si.level !== 'ok'; });

  let html = `
    <div class="daynav">
      <button class="icon-btn" data-day="-1" aria-label="Önceki gün">‹</button>
      <div class="label">${dayLabel(d)}${isToday ? '' : `<div class="small muted">${d.getDate()} ${MONTHS[d.getMonth()]}</div>`}</div>
      <button class="icon-btn" data-day="1" aria-label="Sonraki gün">›</button>
    </div>
    ${profileChips(ui.filter, 'filter')}`;

  for (const m of lowMeds) {
    const si = stockInfo(m); const p = profile(m.profileId);
    html += `<div class="banner ${si.level === 'out' ? 'bad' : 'warn'}">⚠️ <b>${esc(m.name)}</b>${S.profiles.length > 1 ? ` (${esc(p?.name)})` : ''}: ${si.level === 'out' ? 'stok bitti' : `${fmtNum(m.stock)} kaldı, yaklaşık ${si.daysLeft} gün yeter`}</div>`;
  }

  if (S.meds.length === 0) {
    html += `<div class="empty"><div class="big">📝</div><p>Henüz ilaç eklenmedi.</p>
      <button class="btn" data-action="addMed">+ İlaç ekle</button></div>`;
    view.innerHTML = html; return;
  }
  if (doses.length === 0) {
    html += `<div class="empty"><div class="big">🌿</div><p>Bu gün için planlanmış ilaç yok.</p></div>`;
    view.innerHTML = html; return;
  }

  html += `<div class="card"><div class="row"><div class="grow"><b>${done} / ${doses.length}</b> doz alındı</div>
    <div class="small muted">%${Math.round(done * 100 / doses.length)}</div></div>
    <div class="spacer" style="height:8px"></div><div class="progress"><div style="width:${done * 100 / doses.length}%"></div></div></div>`;

  let lastTime = null;
  for (const x of doses) {
    if (x.time !== lastTime) { html += `<div class="time-head">${x.time}</div>`; lastTime = x.time; }
    const p = profile(x.med.profileId);
    let cls = x.status || '';
    if (!x.status && x.at <= now) cls = (now - x.at > 2 * 3600e3) ? 'missed' : 'due';
    const snooze = S.snoozes[x.key];
    const note = !x.status && cls === 'missed' ? '<span style="color:var(--bad)">· gecikti</span>'
      : (!x.status && cls === 'due' ? '<span style="color:var(--warn)">· zamanı geldi</span>' : '');
    html += `<div class="card dose ${cls}">
      <div class="grow">
        <div class="name">${esc(x.med.name)}</div>
        <div class="who">${esc(x.med.dose || '')}${S.profiles.length > 1 ? ` · <span class="dot" style="background:${p?.color}"></span>${esc(p?.name)}` : ''} ${note}
          ${snooze && !x.status ? `· ⏰ ${new Date(snooze).toTimeString().slice(0, 5)}'e ertelendi` : ''}</div>
        ${x.med.note ? `<div class="small muted">${esc(x.med.note)}</div>` : ''}
      </div>
      <div class="dose-actions">
        ${x.status === 'taken' ? `<button class="status-pill taken" data-undo="${x.key}">✓ Alındı</button>`
        : x.status === 'skipped' ? `<button class="status-pill skipped" data-undo="${x.key}">Atlandı ↺</button>`
        : `<button class="skip" data-skip="${x.key}" aria-label="Atla">✕</button><button class="take" data-take="${x.key}">İçtim</button>`}
      </div></div>`;
  }
  view.innerHTML = html;
}

function renderMeds() {
  $('#title').textContent = 'İlaçlar';
  $('#topActions').innerHTML = `<button class="btn sm" data-action="addMed">+ Ekle</button>`;
  if (S.meds.length === 0) {
    view.innerHTML = `<div class="empty"><div class="big">💊</div><p>Henüz ilaç yok. Sağ üstten ekleyin.</p></div>`;
    return;
  }
  let html = '';
  for (const p of S.profiles) {
    const meds = S.meds.filter(m => m.profileId === p.id).sort((a, b) => a.name.localeCompare(b.name, 'tr'));
    if (meds.length === 0) continue;
    html += `<div class="section-title"><span class="dot" style="background:${p.color}"></span>${esc(p.name)}</div>`;
    for (const m of meds) {
      const si = stockInfo(m);
      const days = (!m.days || m.days.length === 0) ? 'Her gün' : m.days.slice().sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map(i => WD[i]).join(', ');
      let stock = '';
      if (si) {
        const c = si.level === 'out' ? 'stock-out' : si.level === 'low' ? 'stock-low' : 'muted';
        stock = `<div class="small ${c}">Stok: ${fmtNum(m.stock)}${si.daysLeft !== Infinity ? ` · ~${si.daysLeft} gün` : ''}</div>`;
      }
      const ended = m.endDate && m.endDate < ymd(today());
      html += `<div class="card list-item" data-edit="${m.id}" style="${!m.active || ended ? 'opacity:.55' : ''}">
        <div class="grow">
          <div class="t">${esc(m.name)} ${!m.active ? '<span class="small muted">(durduruldu)</span>' : ended ? '<span class="small muted">(bitti)</span>' : ''}</div>
          <div class="small muted">${esc(m.dose || '')}${m.dose ? ' · ' : ''}${m.times.join(', ')} · ${days}</div>
          ${stock}
        </div>
        ${si ? `<button class="btn secondary sm" data-restock="${m.id}">+ Stok</button>` : ''}
        <span class="muted">›</span>
      </div>`;
    }
  }
  view.innerHTML = html;
}

function renderHistory() {
  $('#title').textContent = 'Geçmiş';
  const f = ui.histProfile;
  const now = new Date();
  const days = [];
  let tot = 0, taken = 0;
  for (let i = 0; i < 30; i++) {
    const d = addDays(today(), -i);
    const doses = dosesFor(d, f).filter(x => x.at <= now || x.status);
    if (doses.length === 0) continue;
    const t = doses.filter(x => x.status === 'taken').length;
    if (i < 7) { tot += doses.length; taken += t; }
    days.push({ d, doses, t });
  }
  let html = profileChips(f, 'hist');
  html += `<div class="card"><div class="muted small">Son 7 günde ilaç uyumu</div>
    <div class="stat-big">${tot ? '%' + Math.round(taken * 100 / tot) : '—'}</div>
    <div class="small muted">${taken} / ${tot} doz içildi</div></div>
    <div class="legend"><span><i class="hd taken"></i>İçildi</span><span><i class="hd skipped"></i>Atlandı</span><span><i class="hd missed"></i>İşaretlenmedi</span></div>`;
  if (days.length === 0) {
    html += `<div class="empty"><p>Henüz kayıt yok.</p></div>`;
  } else {
    html += `<div class="card">` + days.map(({ d, doses, t }) => `
      <div class="hist-day" data-goto="${ymd(d)}">
        <div class="d">${sameDay(d, today()) ? 'Bugün' : sameDay(d, addDays(today(), -1)) ? 'Dün' : `${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)} ${WD[d.getDay()]}`}</div>
        <div class="hist-dots">${doses.map(x => `<i class="hd ${x.status || (x.at <= now ? 'missed' : 'pending')}" title="${esc(x.med.name)} ${x.time}"></i>`).join('')}</div>
        <div class="small muted">${t}/${doses.length}</div>
      </div>`).join('') + `</div>`;
  }
  view.innerHTML = html;
}

async function renderSettings() {
  $('#title').textContent = 'Ayarlar';
  let notif = '';
  if (NATIVE) {
    notif = `<div class="section-title">Bildirimler</div>
      <div class="card"><div id="notifStatus" class="small muted">Kontrol ediliyor…</div>
      <div class="spacer"></div>
      <div class="row"><button class="btn secondary sm" data-action="perm">İzin ver</button>
      <button class="btn secondary sm" data-action="testNotif">Deneme bildirimi</button></div>
      <p class="small muted">Alarmın sessiz moddayken de duyulması için telefonun Ayarlar › Bildirimler › İlaç Takip bölümünden “İlaç hatırlatmaları” kanalının sesini açık tutun. Pil tasarrufu bu uygulama için kapalı olmalı.</p></div>`;
  } else {
    notif = `<div class="section-title">Hatırlatmalar (iPhone / tarayıcı)</div>
      <div class="card">
        <p class="small" style="margin-top:0">Tarayıcı uygulamaları kapalıyken alarm çalamaz. Bunun yerine ilaç saatlerini telefonun <b>Takvim</b> uygulamasına alarmlı etkinlik olarak aktarın:</p>
        <ol class="steps small">
          <li>Aşağıdan kişiyi seçip <b>Takvime aktar</b>'a basın.</li>
          <li>Açılan dosyada <b>Tümünü Ekle</b>'ye basın.</li>
          <li>İlaç saatlerini değiştirirseniz Takvim'deki eski etkinlikleri silip yeniden aktarın.</li>
        </ol>
        ${S.profiles.map(p => `<button class="btn secondary sm" style="margin:4px 4px 0 0" data-ics="${p.id}">📆 ${esc(p.name)} → Takvime aktar</button>`).join('')}
      </div>`;
  }
  view.innerHTML = `
    <div class="section-title">Kişiler</div>
    <div class="card">
      ${S.profiles.map(p => `<div class="list-item hist-day" data-profile="${p.id}"><span class="dot" style="background:${p.color};width:14px;height:14px"></span>
        <div class="grow">${esc(p.name)}</div><span class="small muted">${S.meds.filter(m => m.profileId === p.id).length} ilaç ›</span></div>`).join('')}
      <div class="spacer"></div>
      <button class="btn secondary sm" data-action="addProfile">+ Kişi ekle</button>
    </div>
    ${shareSection()}
    ${notif}
    <div class="section-title">Hakkında</div>
    <div class="card small muted">Tüm bilgiler yalnızca bu telefonda saklanır, internete gönderilmez. Uygulamayı silerseniz kayıtlar da silinir.
      <br><br>Bu uygulama doktor tavsiyesinin yerini tutmaz; dozlar için doktorunuza veya eczacınıza danışın.</div>`;
  if (NATIVE) updateNotifStatus();
}

/* ---------- Formlar ---------- */
function openModal(html) { $('#sheet').innerHTML = html; $('#modal').classList.remove('hidden'); $('#sheet').scrollTop = 0; }
function closeModal() { $('#modal').classList.add('hidden'); $('#sheet').innerHTML = ''; }

function medForm(m) {
  const isNew = !m;
  m = m || {
    id: null, profileId: ui.filter !== 'all' ? ui.filter : S.profiles[0].id, name: '', dose: '', times: ['09:00'], days: [],
    startDate: ymd(today()), endDate: '', stock: null, perDose: 1, lowAt: 5, note: '', active: true
  };
  const f = JSON.parse(JSON.stringify(m)); // düzenleme kopyası
  const draw = () => {
    openModal(`
      <h2>${isNew ? 'Yeni ilaç' : 'İlacı düzenle'}</h2>
      ${S.profiles.length > 1 ? `<label class="f">Kimin ilacı?</label>
        <div class="chips">${S.profiles.map(p => `<button type="button" class="chip ${f.profileId === p.id ? 'on' : ''}" data-fp="${p.id}"><span class="dot" style="background:${p.color}"></span>${esc(p.name)}</button>`).join('')}</div>` : ''}
      <label class="f" for="fName">İlaç adı</label>
      <input id="fName" class="inp" value="${esc(f.name)}" placeholder="Örn. Coraspin 100 mg" autocomplete="off">
      <label class="f" for="fDose">Doz</label>
      <input id="fDose" class="inp" value="${esc(f.dose)}" placeholder="Örn. 1 tablet, tok karnına">
      <label class="f">Saatler</label>
      <div class="times">${f.times.map((t, i) => `<div class="time-item"><input type="time" value="${t}" data-ti="${i}">${f.times.length > 1 ? `<button type="button" data-trm="${i}" aria-label="Saati sil">✕</button>` : ''}</div>`).join('')}
        <button type="button" class="btn secondary sm" data-tadd>+ Saat</button></div>
      <label class="f">Günler</label>
      <div class="wd">
        <button type="button" class="${f.days.length === 0 ? 'on' : ''}" data-alldays style="width:auto;padding:8px 12px">Her gün</button>
        ${[1, 2, 3, 4, 5, 6, 0].map(i => `<button type="button" class="${f.days.includes(i) ? 'on' : ''}" data-wd="${i}">${WD[i]}</button>`).join('')}
      </div>
      <div class="two">
        <div><label class="f" for="fStart">Başlangıç</label><input id="fStart" type="date" class="inp" value="${f.startDate || ''}"></div>
        <div><label class="f" for="fEnd">Bitiş (isteğe bağlı)</label><input id="fEnd" type="date" class="inp" value="${f.endDate || ''}"></div>
      </div>
      <label class="switch"><span>Stok takibi</span><input type="checkbox" id="fStockOn" ${f.stock != null ? 'checked' : ''}></label>
      <div id="stockBox" style="${f.stock != null ? '' : 'display:none'}">
        <div class="two">
          <div><label class="f" for="fStock">Elimdeki adet</label><input id="fStock" type="number" inputmode="decimal" min="0" step="0.5" class="inp" value="${f.stock ?? 30}"></div>
          <div><label class="f" for="fPer">Her dozda</label><input id="fPer" type="number" inputmode="decimal" min="0.25" step="0.25" class="inp" value="${f.perDose ?? 1}"></div>
        </div>
        <label class="f" for="fLow">Kaç adet kalınca uyarsın?</label>
        <input id="fLow" type="number" inputmode="numeric" min="0" class="inp" value="${f.lowAt ?? 5}">
      </div>
      <label class="f" for="fNote">Not</label>
      <input id="fNote" class="inp" value="${esc(f.note)}" placeholder="Örn. yemekten sonra">
      ${isNew ? '' : `<label class="switch"><span>Kullanımda</span><input type="checkbox" id="fActive" ${f.active ? 'checked' : ''}></label>`}
      <div class="form-actions">
        <button class="btn secondary" data-action="close">Vazgeç</button>
        <button class="btn" id="fSave">Kaydet</button>
      </div>
      ${isNew ? '' : `<div class="spacer"></div><button class="btn danger block" id="fDel">İlacı sil</button>`}
    `);
  };
  const read = () => {
    f.name = $('#fName').value.trim();
    f.dose = $('#fDose').value.trim();
    f.note = $('#fNote').value.trim();
    f.startDate = $('#fStart').value || ymd(today());
    f.endDate = $('#fEnd').value || '';
    document.querySelectorAll('[data-ti]').forEach(inp => { f.times[+inp.dataset.ti] = inp.value || f.times[+inp.dataset.ti]; });
    if ($('#fStockOn').checked) {
      f.stock = Math.max(0, parseFloat($('#fStock').value) || 0);
      f.perDose = Math.max(0.25, parseFloat($('#fPer').value) || 1);
      f.lowAt = Math.max(0, parseFloat($('#fLow').value) || 0);
    } else f.stock = null;
    if ($('#fActive')) f.active = $('#fActive').checked;
  };
  draw();
  $('#sheet').onclick = e => {
    const t = e.target.closest('button, input[type=checkbox]');
    if (!t) return;
    if (t.id === 'fStockOn') { $('#stockBox').style.display = t.checked ? '' : 'none'; return; }
    if (t.dataset.fp) { read(); f.profileId = t.dataset.fp; draw(); }
    else if (t.hasAttribute('data-tadd')) { read(); const last = f.times[f.times.length - 1] || '08:00'; const h = (parseInt(last) + 4) % 24; f.times.push(`${String(h).padStart(2, '0')}:${last.slice(3)}`); draw(); }
    else if (t.dataset.trm) { read(); f.times.splice(+t.dataset.trm, 1); draw(); }
    else if (t.hasAttribute('data-alldays')) { read(); f.days = []; draw(); }
    else if (t.dataset.wd) { read(); const i = +t.dataset.wd; f.days = f.days.includes(i) ? f.days.filter(x => x !== i) : [...f.days, i]; if (f.days.length === 7) f.days = []; draw(); }
    else if (t.id === 'fSave') {
      read();
      if (!f.name) { toast('İlaç adını yazın'); $('#fName').focus(); return; }
      if (f.endDate && f.endDate < f.startDate) { toast('Bitiş tarihi başlangıçtan önce olamaz'); return; }
      f.times = [...new Set(f.times.filter(Boolean))].sort();
      if (isNew) { f.id = uid(); S.meds.push(f); }
      else { const i = S.meds.findIndex(x => x.id === f.id); S.meds[i] = f; }
      save(); closeModal(); render(); toast('Kaydedildi');
    }
    else if (t.id === 'fDel') {
      if (!confirm(`“${f.name}” ve tüm kayıtları silinsin mi?`)) return;
      S.meds = S.meds.filter(x => x.id !== f.id);
      for (const k of Object.keys(S.logs)) if (k.startsWith(f.id + '|')) delete S.logs[k];
      for (const k of Object.keys(S.snoozes)) if (k.startsWith(f.id + '|')) delete S.snoozes[k];
      save(); closeModal(); render();
    }
  };
}

function profileForm(p) {
  const isNew = !p;
  const f = p ? { ...p } : { id: null, name: '', color: COLORS[S.profiles.length % COLORS.length] };
  const draw = () => openModal(`
    <h2>${isNew ? 'Yeni kişi' : 'Kişiyi düzenle'}</h2>
    <label class="f" for="pName">Ad</label>
    <input id="pName" class="inp" value="${esc(f.name)}" autocomplete="off">
    <label class="f">Renk</label>
    <div class="colors">${COLORS.map(c => `<button type="button" class="${f.color === c ? 'on' : ''}" style="background:${c}" data-color="${c}" aria-label="Renk"></button>`).join('')}</div>
    <div class="form-actions"><button class="btn secondary" data-action="close">Vazgeç</button><button class="btn" id="pSave">Kaydet</button></div>
    ${!isNew && S.profiles.length > 1 ? `<div class="spacer"></div><button class="btn danger block" id="pDel">Kişiyi sil</button>` : ''}`);
  draw();
  $('#sheet').onclick = e => {
    const t = e.target.closest('button'); if (!t) return;
    if (t.dataset.color) { f.name = $('#pName').value; f.color = t.dataset.color; draw(); }
    else if (t.id === 'pSave') {
      f.name = $('#pName').value.trim();
      if (!f.name) return $('#pName').focus();
      if (isNew) { f.id = uid(); S.profiles.push(f); } else Object.assign(profile(f.id), f);
      save(); closeModal(); render();
    } else if (t.id === 'pDel') {
      const meds = S.meds.filter(m => m.profileId === f.id);
      if (!confirm(meds.length ? `${f.name} ve ${meds.length} ilacı, tüm kayıtlarıyla silinsin mi?` : `${f.name} silinsin mi?`)) return;
      const ids = new Set(meds.map(m => m.id));
      S.meds = S.meds.filter(m => !ids.has(m.id));
      for (const k of Object.keys(S.logs)) if (ids.has(parseKey(k).medId)) delete S.logs[k];
      for (const k of Object.keys(S.snoozes)) if (ids.has(parseKey(k).medId)) delete S.snoozes[k];
      S.profiles = S.profiles.filter(x => x.id !== f.id);
      if (ui.filter === f.id) ui.filter = 'all';
      if (ui.histProfile === f.id) ui.histProfile = 'all';
      save(); closeModal(); render();
    }
  };
}

function restockForm(m) {
  openModal(`<h2>${esc(m.name)} — stok ekle</h2>
    <p class="muted">Şu an: ${fmtNum(m.stock)} adet</p>
    <label class="f" for="rAdd">Eklenecek adet</label>
    <input id="rAdd" type="number" inputmode="decimal" min="0" step="0.5" class="inp" value="30">
    <div class="form-actions"><button class="btn secondary" data-action="close">Vazgeç</button><button class="btn" id="rSave">Ekle</button></div>`);
  $('#sheet').onclick = e => {
    const t = e.target.closest('button'); if (!t || t.id !== 'rSave') return;
    const n = parseFloat($('#rAdd').value) || 0;
    m.stock = Math.max(0, m.stock + n);
    save(); closeModal(); render(); toast(`Stok: ${fmtNum(m.stock)}`);
  };
}

/* ---------- Olaylar ---------- */
document.querySelector('.tabbar').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  ui.view = b.dataset.view;
  if (ui.view === 'today') ui.day = today();
  render(); window.scrollTo(0, 0);
  if (ui.view === 'family') refreshFollows();
};

document.addEventListener('click', e => {
  const t = e.target.closest('[data-take],[data-skip],[data-undo],[data-day],[data-filter],[data-hist],[data-goto],[data-edit],[data-restock],[data-profile],[data-ics],[data-action],[data-unfollow],[data-shareprof]');
  if (!t) return;
  const ds = t.dataset;
  if (ds.shareprof) {
    if (S.share) {
      const ids = new Set(S.share.profileIds);
      t.checked ? ids.add(ds.shareprof) : ids.delete(ds.shareprof);
      S.share.profileIds = [...ids]; persist(); shareSoon();
    }
    return;
  }
  if (ds.unfollow) {
    const f = S.follows.find(x => x.id === ds.unfollow);
    if (f && confirm(`“${f.label}” takipten çıkarılsın mı?`)) { S.follows = S.follows.filter(x => x !== f); persist(); render(); }
    return;
  }
  if (ds.action === 'refreshFam') { toast('Yenileniyor…'); refreshFollows(); return; }
  if (ds.action === 'addFollow') return followForm();
  if (ds.action === 'createShare') {
    const ids = [...document.querySelectorAll('[data-shareprof]')].filter(c => c.checked).map(c => c.dataset.shareprof);
    if (!ids.length) return toast('Önce paylaşılacak kişiyi seçin');
    S.share = { key: newShareKey(), profileIds: ids, lastPub: 0 };
    persist(); render();
    publishShare().then(ok => { if (ui.view === 'settings') render(); toast(ok ? 'Aile kodu hazır, gönderebilirsiniz' : 'Kod hazır; internet gelince bilgiler gönderilecek'); });
    return;
  }
  if (ds.action === 'copyCode') {
    const ta = $('#shareCode'); ta.select();
    (navigator.clipboard ? navigator.clipboard.writeText(ta.value) : Promise.reject()).then(() => toast('Kopyalandı'), () => { document.execCommand('copy'); toast('Kopyalandı'); });
    return;
  }
  if (ds.action === 'pubNow') { toast('Gönderiliyor…'); publishShare().then(ok => { toast(ok ? 'Gönderildi' : 'Gönderilemedi, internet bağlantısını kontrol edin'); render(); }); return; }
  if (ds.action === 'stopShare') {
    if (!confirm('Paylaşım durdurulsun mu? Aile üyeleri artık yeni bilgi göremez; tekrar paylaşmak için yeni kod gerekir.')) return;
    stopShare().then(render); return;
  }
  if (ds.restock) { e.stopPropagation(); return restockForm(med(ds.restock)); }
  if (ds.take) { setStatus(ds.take, 'taken'); render(); }
  else if (ds.skip) { setStatus(ds.skip, 'skipped'); render(); }
  else if (ds.undo) { setStatus(ds.undo, null); render(); }
  else if (ds.day) { ui.day = addDays(ui.day, +ds.day); render(); }
  else if (ds.filter) { ui.filter = ds.filter; render(); }
  else if (ds.hist) { ui.histProfile = ds.hist; render(); }
  else if (ds.goto) { ui.day = parseYmd(ds.goto); ui.filter = ui.histProfile; ui.view = 'today'; render(); window.scrollTo(0, 0); }
  else if (ds.edit) medForm(med(ds.edit));
  else if (ds.profile) profileForm(profile(ds.profile));
  else if (ds.ics) downloadIcs(ds.ics);
  else if (ds.action === 'addMed') medForm(null);
  else if (ds.action === 'addProfile') profileForm(null);
  else if (ds.action === 'close') closeModal();
  else if (ds.action === 'perm') requestPerms(true);
  else if (ds.action === 'testNotif') testNotif();
});
$('#modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });

function toast(msg) {
  const el = $('#toast'); el.textContent = msg; el.classList.remove('hidden');
  clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.add('hidden'), 2600);
}

/* Uygulama açıkken: dakikada bir ekranı tazele (gecikme / zamanı geldi durumları için) */
setInterval(() => { if (ui.view === 'today' && $('#modal').classList.contains('hidden')) render(); }, 60e3);
setInterval(() => { if (ui.view === 'family' && document.visibilityState === 'visible') refreshFollows(); }, 120e3);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  S = load(); // bildirim eylemi arka planda değiştirmiş olabilir
  if (ui.view === 'today' && $('#modal').classList.contains('hidden')) render();
  if (ui.view === 'family') refreshFollows();
  scheduleSoon();
  shareMaybe();
});
window.addEventListener('online', shareMaybe);

/* ---------- Android yerel bildirimleri ---------- */
function hashId(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return (Math.abs(h) % 2000000000) + 1000; }
const RENEW_ID = 7;
const STOCK_ID_BASE = 100;

async function initNative() {
  if (!NATIVE) return;
  try {
    await LN.createChannel({ id: CHANNEL_ID, name: 'İlaç hatırlatmaları', description: 'İlaç saati geldiğinde çalar', importance: 5, visibility: 1, vibration: true, lights: true });
    await LN.registerActionTypes({ types: [{ id: 'DOSE', actions: [{ id: 'taken', title: '✅ İçtim' }, { id: 'snooze', title: `⏰ ${SNOOZE_MIN} dk ertele` }] }] });
    LN.addListener('localNotificationActionPerformed', a => {
      const key = a.notification && a.notification.extra && a.notification.extra.key;
      S = load();
      if (!key) return;
      if (a.actionId === 'taken') { setStatus(key, 'taken'); toast('İşaretlendi: içildi'); }
      else if (a.actionId === 'snooze') { S.snoozes[key] = new Date(Date.now() + SNOOZE_MIN * 60e3).toISOString(); save(); toast(`${SNOOZE_MIN} dakika sonra tekrar hatırlatılacak`); }
      else { ui.view = 'today'; ui.day = parseYmd(parseKey(key).date); }
      render();
    });
    await requestPerms(false);
  } catch (e) { console.error('Bildirim kurulumu', e); }
  scheduleSoon();
}

async function requestPerms(userAsked) {
  if (!NATIVE) return;
  try {
    let p = await LN.checkPermissions();
    if (p.display !== 'granted') p = await LN.requestPermissions();
    if (userAsked && p.display !== 'granted') toast('Bildirim izni telefon ayarlarından verilmeli');
    if (LN.checkExactNotificationSetting) {
      const ex = await LN.checkExactNotificationSetting();
      if (ex.exact_alarm !== 'granted' && userAsked) await LN.changeExactNotificationSetting();
    }
  } catch (e) { console.error(e); }
  if (ui.view === 'settings') updateNotifStatus();
  scheduleSoon();
}

async function updateNotifStatus() {
  const el = $('#notifStatus'); if (!el) return;
  try {
    const p = await LN.checkPermissions();
    const ex = LN.checkExactNotificationSetting ? await LN.checkExactNotificationSetting() : { exact_alarm: 'granted' };
    const pend = await LN.getPending();
    el.innerHTML = `Bildirim izni: <b>${p.display === 'granted' ? '✅ açık' : '❌ kapalı'}</b><br>
      Tam zamanında alarm: <b>${ex.exact_alarm === 'granted' ? '✅ açık' : '⚠️ kapalı (birkaç dk gecikebilir)'}</b><br>
      Kurulu hatırlatma: <b>${pend.notifications.length}</b>`;
  } catch (e) { el.textContent = 'Durum okunamadı'; }
}

async function testNotif() {
  await LN.schedule({ notifications: [{ id: 3, title: '💊 Deneme', body: 'Bildirimler çalışıyor. 5 saniye sonra geldi.', channelId: CHANNEL_ID, schedule: { at: new Date(Date.now() + 5000), allowWhileIdle: true } }] });
  toast('5 saniye içinde bildirim gelecek');
}

function notifyNow(title, body) {
  if (!NATIVE) return;
  LN.schedule({ notifications: [{ id: STOCK_ID_BASE + Math.floor(Math.random() * 800), title, body, channelId: CHANNEL_ID, schedule: { at: new Date(Date.now() + 1000) } }] }).catch(console.error);
}

let schedTimer = null;
function scheduleSoon() { if (!NATIVE) return; clearTimeout(schedTimer); schedTimer = setTimeout(rescheduleAll, 500); }

/* Önümüzdeki günlerin dozlarını tek tek tarihli alarm olarak kurar. Böylece başlangıç/bitiş tarihleri,
   önceden "içtim" denen dozlar ve ertelemeler doğru işlenir. Uygulama her açıldığında yenilenir. */
async function rescheduleAll() {
  try {
    const pending = await LN.getPending();
    const keep = new Set([3]);
    const cancel = pending.notifications.filter(n => !keep.has(n.id) && !(n.id >= STOCK_ID_BASE && n.id < STOCK_ID_BASE + 1000));
    if (cancel.length) await LN.cancel({ notifications: cancel.map(n => ({ id: n.id })) });

    const now = new Date();
    const perDay = S.meds.filter(m => m.active).reduce((a, m) => a + m.times.length, 0);
    if (perDay === 0) return;
    const horizon = Math.max(2, Math.min(14, Math.floor(MAX_ALARMS / perDay)));
    const list = [];
    for (let i = 0; i < horizon; i++) {
      const d = addDays(today(), i);
      for (const x of dosesFor(d, 'all')) {
        if (x.status || x.at <= now) continue;
        list.push(doseNotif(x, x.at, hashId(x.key)));
      }
    }
    for (const [key, iso] of Object.entries(S.snoozes)) {
      const at = new Date(iso);
      const { medId, date, time } = parseKey(key);
      const m = med(medId);
      if (!m || S.logs[key] || at <= now) { delete S.snoozes[key]; continue; }
      list.push(doseNotif({ key, med: m, time, at: atTime(parseYmd(date), time) }, at, hashId(key + '|snooze')));
    }
    list.push({
      id: RENEW_ID, title: 'İlaç Takip', body: 'Hatırlatmaların devam etmesi için uygulamayı bir kez açın.',
      channelId: CHANNEL_ID, schedule: { at: atTime(addDays(today(), horizon - 1), '20:00'), allowWhileIdle: true }
    });
    await LN.schedule({ notifications: list });
    if (ui.view === 'settings') updateNotifStatus();
  } catch (e) { console.error('Planlama hatası', e); }
}

function doseNotif(x, at, id) {
  const p = profile(x.med.profileId);
  const who = S.profiles.length > 1 && p ? `${p.name} · ` : '';
  return {
    id, channelId: CHANNEL_ID, actionTypeId: 'DOSE', extra: { key: x.key },
    title: `💊 ${who}${x.med.name}`,
    body: `${x.time} — ${x.med.dose || 'İlaç zamanı'}${x.med.note ? ' · ' + x.med.note : ''}`,
    schedule: { at, allowWhileIdle: true }, autoCancel: true
  };
}

/* ---------- iPhone / tarayıcı: .ics takvim dışa aktarımı ---------- */
const ICS_DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
function icsEsc(s) { return String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n'); }
function buildIcs(profileId) {
  const p = profile(profileId);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//IlacTakip//TR', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', `X-WR-CALNAME:İlaçlar - ${icsEsc(p.name)}`];
  for (const m of S.meds.filter(x => x.profileId === profileId && x.active)) {
    if (m.endDate && m.endDate < ymd(today())) continue;
    const start = m.startDate && m.startDate > ymd(today()) ? m.startDate : ymd(today());
    for (const t of m.times) {
      const dt = start.replace(/-/g, '') + 'T' + t.replace(':', '') + '00';
      let rule = (!m.days || m.days.length === 0) ? 'FREQ=DAILY' : `FREQ=WEEKLY;BYDAY=${m.days.map(i => ICS_DAYS[i]).join(',')}`;
      if (m.endDate) rule += `;UNTIL=${m.endDate.replace(/-/g, '')}T235959`;
      lines.push('BEGIN:VEVENT', `UID:${m.id}-${t.replace(':', '')}@ilactakip`, `DTSTAMP:${stamp}`, `DTSTART:${dt}`, 'DURATION:PT10M',
        `RRULE:${rule}`, `SUMMARY:💊 ${icsEsc(m.name)}${m.dose ? ' — ' + icsEsc(m.dose) : ''}`,
        `DESCRIPTION:${icsEsc((m.note || '') + (m.note ? '\n' : '') + 'İlaç Takip uygulamasında “İçtim” olarak işaretleyin.')}`,
        'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsEsc(m.name)} zamanı`, 'TRIGGER:PT0M', 'END:VALARM', 'END:VEVENT');
    }
  }
  lines.push('END:VCALENDAR');
  // RFC 5545: satırları CRLF ile ayır, 75 oktetten uzun satırları katla
  return lines.map(foldLine).join('\r\n') + '\r\n';
}
function foldLine(line) {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const out = []; let cur = '', len = 0;
  for (const ch of line) {
    const n = enc.encode(ch).length;
    if (len + n > (out.length ? 74 : 75)) { out.push(cur); cur = ''; len = 0; }
    cur += ch; len += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}
function downloadIcs(profileId) {
  const p = profile(profileId);
  if (!S.meds.some(m => m.profileId === profileId && m.active)) return toast(`${p.name} için ilaç yok`);
  const blob = new Blob([buildIcs(profileId)], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = `ilaclar-${p.name.replace(/[^\p{L}\p{N}]+/gu, '-')}.ics`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/* ---------- Aile paylaşımı (ntfy.sh üzerinden, uçtan uca şifreli) ----------
   Paylaşan telefon, seçtiği kişilerin ilaç planını + son 7 günlük kayıtlarını + stoklarını
   AES-GCM ile şifreleyip ntfy.sh'deki gizli bir kanala yazar. Kanal adı ve anahtar "aile kodu"ndan türetilir;
   sunucu yalnızca okunamaz metin görür. ntfy mesajları 12 saat sakladığı için aynı görüntünün kopyaları
   10'ar saat arayla ileri tarihli de gönderilir; böylece telefon 3 gün çevrimdışı kalsa da son durum okunabilir. */
const NTFY = 'https://ntfy.sh';
const CODE_PREFIX = 'ILAC-';
const SNAP_DELAYS_H = [0, 10, 20, 30, 40, 50, 60, 70];   // ntfy en fazla 3 gün ileri tarih kabul eder
const REPUBLISH_MS = 8 * 3600e3;                         // değişiklik olmasa da 8 saatte bir tazele

const b64u = {
  enc: buf => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); },
  dec: str => { const s = str.replace(/-/g, '+').replace(/_/g, '/'); return Uint8Array.from(atob(s + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0)); }
};
function newShareKey() { return b64u.enc(crypto.getRandomValues(new Uint8Array(32))); }
function codeFromKey(key) { return CODE_PREFIX + key; }
function keyFromCode(code) {
  const k = String(code || '').trim().replace(/\s+/g, '').replace(new RegExp('^' + CODE_PREFIX, 'i'), '');
  try { return /^[A-Za-z0-9_-]{43}$/.test(k) && b64u.dec(k).length === 32 ? k : null; } catch (e) { return null; }
}
async function topicFor(key) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('ilac-takip-kanal:' + key)));
  return 'it_' + [...h.slice(0, 12)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function aesKey(key) { return crypto.subtle.importKey('raw', b64u.dec(key), 'AES-GCM', false, ['encrypt', 'decrypt']); }
async function pipeBytes(bytes, stream) { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer()); }
async function seal(key, obj) {
  let data = new TextEncoder().encode(JSON.stringify(obj)), z = 0;
  if (window.CompressionStream) { data = await pipeBytes(data, new CompressionStream('deflate-raw')); z = 1; }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(key), data);
  return `v1.${z}.${b64u.enc(iv)}.${b64u.enc(ct)}`;
}
async function unseal(key, text) {
  const [v, z, iv, ct] = text.split('.');
  if (v !== 'v1') throw new Error('Bilinmeyen biçim');
  let data = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64u.dec(iv) }, await aesKey(key), b64u.dec(ct)));
  if (z === '1') data = await pipeBytes(data, new DecompressionStream('deflate-raw'));
  return JSON.parse(new TextDecoder().decode(data));
}

function buildSnapshot(days) {
  const pids = S.share.profileIds;
  const meds = S.meds.filter(m => pids.includes(m.profileId));
  const ids = new Set(meds.map(m => m.id));
  const from = ymd(addDays(today(), -(days - 1)));
  const logs = {};
  for (const [k, v] of Object.entries(S.logs)) {
    const { medId, date } = parseKey(k);
    if (ids.has(medId) && date >= from) logs[k] = v.status === 'taken' ? 't' : 's';
  }
  return {
    ts: Date.now(),
    profiles: S.profiles.filter(p => pids.includes(p.id)).map(({ id, name, color }) => ({ id, name, color })),
    meds: meds.map(({ id, profileId, name, dose, times, days, startDate, endDate, stock, perDose, lowAt, active }) =>
      ({ id, profileId, name, dose, times, days, startDate, endDate, stock, perDose, lowAt, active })),
    logs
  };
}

let shareTimer = null;
function shareSoon() {
  if (!S.share || !S.share.profileIds.length) return;
  S.share.dirty = true; persist();
  clearTimeout(shareTimer); shareTimer = setTimeout(publishShare, 2500);
}
async function publishShare() {
  const sh = S.share;
  if (!sh || !sh.profileIds.length || !navigator.onLine) return false;
  try {
    const topic = await topicFor(sh.key);
    let body = await seal(sh.key, buildSnapshot(7));
    if (body.length > 3900) body = await seal(sh.key, buildSnapshot(2)); // ntfy mesaj sınırı 4096 bayt
    for (let i = 0; i < SNAP_DELAYS_H.length; i++) {
      const headers = { 'X-Sequence-ID': 's' + i };
      if (SNAP_DELAYS_H[i]) headers['X-Delay'] = SNAP_DELAYS_H[i] + 'h';
      const r = await fetch(`${NTFY}/${topic}`, { method: 'POST', body, headers });
      if (!r.ok) throw new Error('ntfy ' + r.status);
    }
    S.share.lastPub = Date.now(); S.share.dirty = false; S.share.error = null; persist();
    return true;
  } catch (e) {
    console.error('Paylaşım gönderilemedi', e);
    if (S.share) { S.share.error = String(e.message || e); persist(); }
    return false;
  }
}
function shareMaybe() {
  if (S.share && S.share.profileIds.length && (S.share.dirty || Date.now() - (S.share.lastPub || 0) > REPUBLISH_MS)) publishShare();
}
async function stopShare() {
  const key = S.share && S.share.key;
  S.share = null; persist();
  if (!key) return;
  try { // sunucudaki kopyaları da sil
    const topic = await topicFor(key);
    await Promise.all(SNAP_DELAYS_H.map((_, i) => fetch(`${NTFY}/${topic}/s${i}`, { method: 'DELETE' })));
  } catch (e) { console.error(e); }
}

async function fetchFollow(f) {
  const topic = await topicFor(f.key);
  const r = await fetch(`${NTFY}/${topic}/json?poll=1&since=all`, { cache: 'no-store' });
  if (!r.ok) throw new Error('ntfy ' + r.status);
  const lines = (await r.text()).split('\n').filter(Boolean);
  let best = f.data || null;
  for (const line of lines) {
    let m; try { m = JSON.parse(line); } catch (e) { continue; }
    if (m.event !== 'message' || !m.message || !m.message.startsWith('v1.')) continue;
    try { const d = await unseal(f.key, m.message); if (!best || d.ts > best.ts) best = d; } catch (e) { /* başka anahtar / bozuk */ }
  }
  f.data = best; f.fetchedAt = Date.now(); f.error = null;
}
let followBusy = false;
async function refreshFollows() {
  if (followBusy || !S.follows.length) return;
  followBusy = true;
  await Promise.all(S.follows.map(f => fetchFollow(f).catch(e => { f.error = 'Bağlanılamadı'; console.error(e); })));
  followBusy = false;
  persist();
  if (ui.view === 'family' && $('#modal').classList.contains('hidden')) render();
}

function ago(ts) {
  const m = Math.round((Date.now() - ts) / 60e3);
  if (m < 1) return 'az önce';
  if (m < 60) return `${m} dk önce`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} saat önce`;
  return `${Math.round(h / 24)} gün önce`;
}

function renderFamily() {
  $('#title').textContent = 'Aile';
  $('#topActions').innerHTML = S.follows.length ? `<button class="icon-btn" data-action="refreshFam" aria-label="Yenile">↻</button>` : '';
  if (!S.follows.length) {
    view.innerHTML = `<div class="empty"><div class="big">👪</div>
      <p>Güvendiğiniz aile üyelerinin ilaçlarını buradan takip edebilirsiniz.</p></div>
      <div class="card small">
        <ol class="steps">
          <li>Aile üyesinin telefonunda İlaç Takip'i açın: <b>Ayarlar › Aile ile paylaş</b>.</li>
          <li>Paylaşılacak kişiyi seçip <b>Aile kodu oluştur</b>'a basın ve kodu size göndersin.</li>
          <li>Kodu aşağıdan ekleyin.</li>
        </ol>
        <button class="btn block" data-action="addFollow">+ Aile kodu ekle</button>
      </div>`;
    return;
  }
  const now = new Date(), t0 = today();
  let html = '';
  for (const f of S.follows) {
    const d = f.data;
    html += `<div class="section-title row"><span class="grow">${esc(f.label || 'Aile')}</span>
      <button class="btn ghost sm" data-unfollow="${f.id}">Kaldır</button></div>`;
    if (!d) {
      html += `<div class="card small muted">${f.error ? '⚠️ ' + f.error + '. İnternet bağlantısını kontrol edin.' : 'Henüz bilgi gelmedi. Aile üyesinin telefonunda uygulama bir kez açılmalı ve internete bağlı olmalı.'}</div>`;
      continue;
    }
    const stale = Date.now() - d.ts > 26 * 3600e3;
    html += `<div class="banner ${stale ? 'warn' : 'info'} small">Son bilgi: ${ago(d.ts)}${stale ? ' — telefon uzun süredir bilgi göndermedi' : ''}${f.error ? ' · yenilenemedi' : ''}</div>`;
    for (const p of d.profiles) {
      const meds = d.meds.filter(m => m.profileId === p.id);
      const doses = dosesFrom(meds, d.logs, t0, 'all');
      const taken = doses.filter(x => x.status === 'taken').length;
      let tot7 = 0, ok7 = 0;
      for (let i = 0; i < 7; i++) {
        for (const x of dosesFrom(meds, d.logs, addDays(t0, -i), 'all')) {
          if (x.at > now) continue;
          tot7++; if (x.status === 'taken') ok7++;
        }
      }
      html += `<div class="card">
        <div class="row"><span class="dot" style="background:${p.color};width:14px;height:14px"></span>
          <div class="grow"><b>${esc(p.name)}</b></div>
          <div class="small muted">Bugün ${taken}/${doses.length}${tot7 ? ` · 7 gün %${Math.round(ok7 * 100 / tot7)}` : ''}</div></div>`;
      for (const m of meds.filter(m => m.active)) {
        const si = stockInfo(m);
        if (si && si.level !== 'ok') html += `<div class="banner ${si.level === 'out' ? 'bad' : 'warn'} small">⚠️ ${esc(m.name)}: ${si.level === 'out' ? 'stok bitti' : `${fmtNum(m.stock)} kaldı (~${si.daysLeft} gün)`}</div>`;
      }
      if (!doses.length) html += `<div class="small muted" style="margin-top:8px">Bugün planlanmış ilaç yok.</div>`;
      for (const x of doses) {
        let st, cls;
        if (x.status === 'taken') { st = '✓ İçti'; cls = 'stock-ok'; }
        else if (x.status === 'skipped') { st = 'Atladı'; cls = 'muted'; }
        else if (x.at > now) { st = 'Bekleniyor'; cls = 'muted'; }
        else if (now - x.at > 30 * 60e3) { st = '✕ İşaretlenmedi'; cls = 'stock-out'; }
        else { st = 'Zamanı geldi'; cls = 'stock-low'; }
        html += `<div class="hist-day"><div class="d"><b>${x.time}</b></div>
          <div class="grow">${esc(x.med.name)}<div class="small muted">${esc(x.med.dose || '')}</div></div>
          <div class="small ${cls}" style="text-align:right">${st}</div></div>`;
      }
      html += `</div>`;
    }
  }
  html += `<div class="spacer"></div><button class="btn secondary block" data-action="addFollow">+ Başka aile kodu ekle</button>
    <p class="small muted">Durumlar, aile üyesinin telefonunun gönderdiği son bilgiye göredir. Telefonu kapalı ya da internetsiz ise sonradan içilen dozlar burada geç görünür.</p>`;
  view.innerHTML = html;
}

function followForm() {
  openModal(`<h2>Aile kodu ekle</h2>
    <p class="small muted">Aile üyenizin gönderdiği <b>ILAC-</b> ile başlayan kodu yapıştırın.</p>
    <label class="f" for="fwCode">Aile kodu</label>
    <textarea id="fwCode" class="inp" rows="3" placeholder="ILAC-..." autocomplete="off" autocapitalize="off" spellcheck="false"></textarea>
    <label class="f" for="fwLabel">Bu kodun adı (isteğe bağlı)</label>
    <input id="fwLabel" class="inp" placeholder="Örn. Annemin telefonu">
    <div class="form-actions"><button class="btn secondary" data-action="close">Vazgeç</button><button class="btn" id="fwSave">Ekle</button></div>`);
  $('#sheet').onclick = async e => {
    const t = e.target.closest('button'); if (!t || t.id !== 'fwSave') return;
    const key = keyFromCode($('#fwCode').value);
    if (!key) return toast('Kod geçersiz. Tamamını kopyaladığınızdan emin olun.');
    if (S.follows.some(f => f.key === key)) return toast('Bu kod zaten ekli');
    const f = { id: uid(), key, label: $('#fwLabel').value.trim(), data: null };
    t.disabled = true; t.textContent = 'Kontrol ediliyor…';
    try { await fetchFollow(f); } catch (err) { f.error = 'Bağlanılamadı'; }
    if (!f.label) f.label = f.data ? f.data.profiles.map(p => p.name).join(', ') : 'Aile';
    S.follows.push(f); persist(); closeModal(); render();
    toast(f.data ? `${f.label} eklendi` : 'Eklendi — bilgi gelince burada görünecek');
  };
}

function shareSection() {
  const sh = S.share;
  const boxes = S.profiles.map(p => `<label class="switch" style="font-weight:500;margin:8px 0"><span><span class="dot" style="background:${p.color}"></span>${esc(p.name)}</span>
    <input type="checkbox" data-shareprof="${p.id}" ${sh && sh.profileIds.includes(p.id) ? 'checked' : ''}></label>`).join('');
  if (!sh) {
    return `<div class="section-title">Aile ile paylaş</div>
      <div class="card small">
        <p style="margin-top:0">Güvendiğiniz bir aile üyesi, seçtiğiniz kişilerin ilaç saatlerini, içilen/atlanan dozları ve stok durumunu kendi telefonundaki İlaç Takip'te görebilir. Bilgiler şifreli gönderilir.</p>
        ${boxes}
        <button class="btn block" data-action="createShare">Aile kodu oluştur</button>
      </div>`;
  }
  const code = codeFromKey(sh.key);
  const msg = `İlaç Takip aile kodu:\n${code}\n\nUygulamada Aile sekmesi › Aile kodu ekle bölümüne yapıştırın.`;
  return `<div class="section-title">Aile ile paylaş</div>
    <div class="card small">
      <div class="muted">Paylaşılan kişiler:</div>${boxes}
      <label class="f">Aile kodu</label>
      <textarea class="inp" rows="3" readonly id="shareCode" style="font-family:monospace;font-size:.82rem">${code}</textarea>
      <div class="row" style="margin-top:8px;flex-wrap:wrap">
        <button class="btn secondary sm" data-action="copyCode">Kopyala</button>
        <a class="btn secondary sm" style="text-decoration:none" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(msg)}">WhatsApp ile gönder</a>
        <button class="btn secondary sm" data-action="pubNow">Şimdi gönder</button>
      </div>
      <p class="muted">Son gönderim: ${sh.lastPub ? ago(sh.lastPub) : 'henüz yok'}${sh.error ? ` · ⚠️ gönderilemedi (${esc(sh.error)})` : ''}${sh.dirty && !sh.error ? ' · bekleyen değişiklik var' : ''}</p>
      <p class="muted">Kodu yalnızca güvendiğiniz kişilere verin: kodu bilen herkes bu bilgileri görebilir.</p>
      <button class="btn danger block sm" data-action="stopShare">Paylaşımı durdur</button>
    </div>`;
}

/* ---------- Başlat ---------- */
if (!NATIVE && 'serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => { });
}
render();
initNative();
shareMaybe();

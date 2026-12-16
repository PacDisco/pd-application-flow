// referral-page.js — the two referral-link pages.
//   /referrals    (data-page="referrals")  a student signs in by email and gets their link
//   /r/<code>     (data-page="invite")     the friend's invite; stores the code in the pd_ref cookie
// API: netlify/functions/referral-links.mjs

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const view = () => $('#view');
const SESSION_KEY = 'pd-referral-session';
const REF_COOKIE = 'pd_ref';
const REF_DAYS = 90;

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};

async function api(path, { method = 'GET', body, session } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (session) headers.Authorization = `Bearer ${session}`;
  const res = await fetch(`/api/referral-link/${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) { const e = new Error(data.error || 'Something went wrong. Please try again.'); e.status = res.status; throw e; }
  return data;
}

function toast(text) {
  const el = document.createElement('div'); el.className = 'toast'; el.setAttribute('role', 'status'); el.textContent = text;
  document.body.appendChild(el); setTimeout(() => el.remove(), 2600);
}
async function copy(text, done = 'Copied') {
  try { await navigator.clipboard.writeText(text); toast(done); }
  catch {
    const t = document.createElement('textarea'); t.value = text; document.body.appendChild(t); t.select();
    try { document.execCommand('copy'); toast(done); } catch { toast('Press and hold to copy'); } t.remove();
  }
}

// ── /referrals ───────────────────────────────────────────────────────────────

async function referrals() {
  const url = new URL(location.href);
  const login = url.searchParams.get('login');
  if (login) {
    history.replaceState(null, '', url.pathname);
    try {
      const out = await api('login', { method: 'POST', body: { token: login } });
      store.set(SESSION_KEY, out.session);
      return showProfile(out.profile);
    } catch (err) { return askEmail(err.message); }
  }
  const session = store.get(SESSION_KEY);
  if (session) {
    try { const out = await api('me', { session }); return showProfile(out.profile); }
    catch (err) { store.del(SESSION_KEY); return askEmail(err.status === 401 ? '' : err.message); }
  }
  askEmail();
}

function askEmail(error = '') {
  view().innerHTML = `
    <h1 class="serif">Get your referral link</h1>
    <p class="lede">Traveled with Pacific Discovery, or about to? Enter the email you used for your program and we'll send you a link to your personal referral page.</p>
    ${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
    <form id="f" novalidate>
      <div class="field"><label for="email">Your email</label><input class="inp" id="email" name="email" type="email" autocomplete="email" required placeholder="you@example.com"></div>
      <div class="hp" aria-hidden="true"><label>Website <input name="website" tabindex="-1" autocomplete="off"></label></div>
      <p class="err hidden" id="ferr" role="alert"></p>
      <button class="btn btn--primary" type="submit" id="go">Email me my link</button>
    </form>
    <p class="small" style="margin-top:18px">Parents, agents, advisors and instructors: use the email address Pacific Discovery has on file for you. Not set up yet? Email <a href="mailto:admissions@pacificdiscovery.org">admissions@pacificdiscovery.org</a> and we'll take it from there.</p>`;
  const f = $('#f');
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('#email').value.trim();
    const ferr = $('#ferr');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { ferr.textContent = 'Please enter a valid email address.'; ferr.classList.remove('hidden'); $('#email').focus(); return; }
    $('#go').disabled = true; $('#go').textContent = 'Sending…'; ferr.classList.add('hidden');
    try {
      await api('request', { method: 'POST', body: { email, hp: f.website.value } });
      view().innerHTML = `
        <h1 class="serif">Check your email</h1>
        <p class="lede">If <strong>${esc(email)}</strong> is on a Pacific Discovery program, a link to your referral page is on its way. It works for 30 minutes.</p>
        <p class="muted">Nothing after a few minutes? Check your spam folder, or try the other email you might have used. You can also email <a href="mailto:admissions@pacificdiscovery.org">admissions@pacificdiscovery.org</a>.</p>
        <p><button class="btn btn--link" type="button" id="again">Use a different email</button></p>`;
      $('#again').onclick = () => askEmail();
    } catch (err) {
      ferr.textContent = err.message; ferr.classList.remove('hidden');
      $('#go').disabled = false; $('#go').textContent = 'Email me my link';
    }
  });
  $('#email').focus();
}

const sizeText = (n) => (!n ? '' : n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const fileKind = (m) => {
  if (m.mode === 'link') return 'Link';
  const ext = (m.fileName.split('.').pop() || '').toUpperCase();
  return ext && ext.length <= 4 ? ext : 'File';
};

/** "Your invite page": headline, text, logo/photo and contact details, saved live or for approval. */
function pageEditorHtml(p) {
  const pg = p.page;
  if (!pg || !pg.allowed) return '';
  const cur = pg.pending || pg.live || {};
  const img = pg.pending ? pg.images.pending : pg.images.live;
  const status = pg.status === 'pending'
    ? `<p class="okbox">Your changes are waiting for approval. Your page stays as it is until then. <button class="btn btn--link" type="button" id="pg-withdraw">Withdraw changes</button></p>`
    : pg.status === 'rejected' ? `<p class="err">Your changes weren't published yet: ${esc(pg.reviewNote)} Edit them below and send them again.</p>` : '';
  return `
    <h2 class="serif">Your invite page</h2>
    <p class="muted" style="margin:0 0 12px">Make the page people see when they open your link your own: your words (in any language), your logo or photo, and how to reach you. <a href="${esc(p.link)}?preview=1" target="_blank" rel="noopener">See your page</a>${pg.approval ? '. Changes go live once our team has checked them.' : '.'}</p>
    ${status}
    <form id="pg" novalidate>
      <div class="field"><label for="pg-headline">Headline</label><input class="inp" id="pg-headline" maxlength="120" value="${esc(cur.headline || '')}" placeholder="${esc(pg.standard.headline)}"></div>
      <div class="field"><label for="pg-text">Text <span class="small">(leave empty to use ours, shown in grey)</span></label><textarea class="inp" id="pg-text" maxlength="900" rows="5" placeholder="${esc(pg.standard.text)}">${esc(cur.text || '')}</textarea>
        <span class="small"><button class="btn btn--link" type="button" id="pg-start">Start from our text</button> · No links here; use the website box.</span></div>
      <div class="field"><label>Logo or photo <span class="small">(PNG, JPEG or WebP, under 800 KB)</span></label>
        <div class="pg-img"><img id="pg-img" src="${esc(img || '')}" alt="" ${img ? '' : 'hidden'}><input type="file" id="pg-file" accept="image/png,image/jpeg,image/webp"><button class="btn btn--link" type="button" id="pg-noimg" ${img ? '' : 'hidden'}>Remove</button></div></div>
      <div class="pg-grid">
        <div class="field"><label for="pg-email">Email</label><input class="inp" id="pg-email" type="email" value="${esc(cur.email || '')}" placeholder="you@agency.com"></div>
        <div class="field"><label for="pg-whatsapp">WhatsApp</label><input class="inp" id="pg-whatsapp" value="${esc(cur.whatsapp || '')}" placeholder="+31 6 1234 5678"></div>
        <div class="field"><label for="pg-phone">Phone</label><input class="inp" id="pg-phone" value="${esc(cur.phone || '')}" placeholder="+31 20 123 4567"></div>
        <div class="field"><label for="pg-website">Website</label><input class="inp" id="pg-website" value="${esc(cur.website || '')}" placeholder="www.youragency.com"></div>
      </div>
      <p class="err hidden" id="pg-err" role="alert"></p>
      <button class="btn btn--primary" type="submit" id="pg-save">${pg.approval ? 'Send for approval' : 'Save'}</button>
    </form>`;
}

function wirePageEditor(p) {
  const f = $('#pg');
  if (!f) return;
  let imageId = (p.page.pending || p.page.live || {}).imageId || '';
  const err = (m) => { const e = $('#pg-err'); e.textContent = m || ''; e.classList.toggle('hidden', !m); };
  $('#pg-start').onclick = () => { if (!$('#pg-text').value.trim()) $('#pg-text').value = p.page.standard.text; if (!$('#pg-headline').value.trim()) $('#pg-headline').value = p.page.standard.headline; $('#pg-text').focus(); };
  $('#pg-noimg').onclick = () => { imageId = ''; $('#pg-img').hidden = true; $('#pg-noimg').hidden = true; $('#pg-file').value = ''; };
  $('#pg-file').onchange = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    err();
    if (file.size > 800 * 1024) { err('That image is too big. Use one under 800 KB.'); e.target.value = ''; return; }
    try {
      const data = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = rej; r.readAsDataURL(file); });
      const out = await api('page-image', { method: 'POST', body: { mime: file.type, data }, session: store.get(SESSION_KEY) });
      imageId = out.id; $('#pg-img').src = out.url; $('#pg-img').hidden = false; $('#pg-noimg').hidden = false;
    } catch (x) { err(x.message); e.target.value = ''; }
  };
  $('#pg-withdraw')?.addEventListener('click', async () => {
    try { const out = await api('page-withdraw', { method: 'POST', body: {}, session: store.get(SESSION_KEY) }); p.page = out.state; showProfile(p); toast('Changes withdrawn'); }
    catch (x) { err(x.message); }
  });
  f.addEventListener('submit', async (e) => {
    e.preventDefault(); err();
    const body = { headline: $('#pg-headline').value, text: $('#pg-text').value, email: $('#pg-email').value, whatsapp: $('#pg-whatsapp').value,
      phone: $('#pg-phone').value, website: $('#pg-website').value, imageId };
    $('#pg-save').disabled = true;
    try {
      const out = await api('page-save', { method: 'POST', body, session: store.get(SESSION_KEY) });
      p.page = out.state; showProfile(p);
      toast(out.unchanged ? 'No changes to save' : out.waiting ? 'Sent for approval' : 'Your page is updated');
      document.querySelector('#pg')?.scrollIntoView({ block: 'center' });
    } catch (x) { err(x.message); $('#pg-save').disabled = false; }
  });
}

/** Materials for this referrer's type, plus their QR code. */
function materialsHtml(p) {
  const files = (p.materials || []).filter((m) => m.mode !== 'text');
  const texts = (p.materials || []).filter((m) => m.mode === 'text');
  return `
    <h2 class="serif">Materials</h2>
    <p class="muted" style="margin:0 0 12px">Brochures, graphics and ready-to-send messages. Anything with a link already has yours in it.</p>
    <div class="mat-list">
      <div class="mat mat--qr">
        <img src="${esc(p.qr.png)}" alt="QR code for your referral link" width="96" height="96" loading="lazy">
        <div class="mat-body"><b>Your QR code</b><span class="small">Scans straight to your link. Use it on flyers, slides and booth signs.</span></div>
        <div class="mat-acts"><a class="btn btn--sm" href="${esc(p.qr.png)}&download=1">PNG</a><a class="btn btn--sm" href="${esc(p.qr.svg)}&download=1">SVG</a></div>
      </div>
      ${files.map((m) => `<div class="mat">
        <span class="mat-type">${esc(fileKind(m))}</span>
        <div class="mat-body"><b>${esc(m.title)}</b>${m.description ? `<span class="small">${esc(m.description)}</span>` : ''}${m.size ? `<span class="small">${esc(sizeText(m.size))}</span>` : ''}</div>
        <div class="mat-acts"><a class="btn btn--sm btn--primary" href="${esc(m.href)}" target="_blank" rel="noopener">${m.mode === 'link' ? 'Open' : 'Download'}</a></div>
      </div>`).join('')}
    </div>
    ${texts.map((m) => `<div class="field" style="margin-top:14px"><label for="mt-${esc(m.id)}">${esc(m.title)}${m.description ? ` <span class="small">${esc(m.description)}</span>` : ''}</label>
      <textarea class="inp" id="mt-${esc(m.id)}" readonly>${esc(m.text)}</textarea>
      <div><button class="btn btn--sm" type="button" data-copy-text="${esc(m.id)}">Copy</button></div></div>`).join('')}`;
}

/** Tell Activity about a share. Fire and forget. */
function track(channel, extra = {}) {
  const session = store.get(SESSION_KEY);
  if (!session) return;
  try {
    fetch('/api/referral-link/track', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session}` },
      body: JSON.stringify({ type: 'share', channel, ...extra }) }).catch(() => {});
  } catch { /* ignore */ }
}

function showProfile(p) {
  const share = (msg) => ({
    whatsapp: `https://wa.me/?text=${encodeURIComponent(msg)}`,
    sms: `sms:?&body=${encodeURIComponent(msg)}`,
    email: `mailto:?subject=${encodeURIComponent('Have you thought about a gap year?')}&body=${encodeURIComponent(msg)}`,
  });
  const enrolled = p.referrals.filter((r) => /^Enrolled/.test(r.stage)).length;
  const rewardCol = p.kind === 'agent' ? 'Your commission' : p.kind === 'instructor' ? 'Your bonus' : 'Your reward';
  view().innerHTML = `
    <h1 class="serif">${p.firstName ? `Hi ${esc(p.firstName)}, here's your link` : "Here's your referral link"}</h1>
    <p class="lede">${esc(p.intro)}</p>
    <div class="linkbox"><code id="link">${esc(p.link)}</code><button class="btn btn--primary btn--sm" type="button" id="copy-link">Copy link</button></div>
    <h2 class="serif">Share it</h2>
    <div class="field"><label for="msg">Your message <span class="small">(edit it to sound like you)</span></label><textarea class="inp" id="msg">${esc(p.shareMessage)}</textarea></div>
    <div class="share">
      <button class="btn btn--sm${navigator.share ? '' : ' hidden'}" type="button" id="native">Share…</button>
      <a class="btn btn--sm" id="wa" target="_blank" rel="noopener">WhatsApp</a>
      <a class="btn btn--sm" id="sms">Text message</a>
      <a class="btn btn--sm" id="mail">Email</a>
      <button class="btn btn--sm" type="button" id="copy-msg">Copy message</button>
    </div>
    ${pageEditorHtml(p)}
    ${materialsHtml(p)}
    <h2 class="serif">Your referrals</h2>
    <div class="stats">
      <div class="stat"><b>${Number(p.clicks) || 0}</b><span>visits to your link</span></div>
      <div class="stat"><b>${p.referrals.length}</b><span>people referred</span></div>
      <div class="stat"><b>${enrolled}</b><span>enrolled</span></div>
    </div>
    ${p.referrals.length ? `<table class="refs"><thead><tr><th>Who</th><th>Where they're at</th>${p.noReward ? '' : `<th>${rewardCol}</th>`}</tr></thead><tbody>
      ${p.referrals.map((r) => `<tr><td>${esc(r.name)}</td><td><span class="pill${/^Enrolled/.test(r.stage) ? ' pill--ok' : ' pill--info'}">${esc(r.stage)}</span></td>${p.noReward ? '' : `<td>${r.reward ? `<span class="pill pill--ok">${esc(r.reward)}</span>` : '<span class="small">—</span>'}</td>`}</tr>`).join('')}
      </tbody></table>` : '<p class="muted">No one yet. When someone takes the quiz or starts an application through your link, they show up here.</p>'}
    <p class="small" style="margin-top:22px">${esc(p.smallPrint)}</p>
    <p class="small"><button class="btn btn--link" type="button" id="out">Sign out</button></p>`;
  const msg = $('#msg');
  const refresh = () => { const s = share(msg.value); $('#wa').href = s.whatsapp; $('#sms').href = s.sms; $('#mail').href = s.email; };
  msg.addEventListener('input', refresh); refresh();
  $('#copy-link').onclick = () => { copy(p.link, 'Link copied'); track('copy_link'); };
  $('#copy-msg').onclick = () => { copy(msg.value, 'Message copied'); track('copy_message'); };
  $('#native').onclick = async () => { try { await navigator.share({ title: 'Pacific Discovery', text: msg.value }); track('native'); } catch { /* cancelled */ } };
  $('#wa').addEventListener('click', () => track('whatsapp'));
  $('#sms').addEventListener('click', () => track('sms'));
  $('#mail').addEventListener('click', () => track('email'));
  $('#out').onclick = () => { store.del(SESSION_KEY); askEmail(); };
  wirePageEditor(p);
  $$('[data-copy-text]').forEach((b) => { b.onclick = () => { copy($(`#mt-${b.dataset.copyText}`).value, 'Copied'); track('copy_text', { id: b.dataset.copyText }); }; });
}

// ── /r/<code> ────────────────────────────────────────────────────────────────

function setRefCookie(code) {
  const domain = /(^|\.)pacificdiscovery\.org$/i.test(location.hostname) ? '; domain=.pacificdiscovery.org' : '';
  try { document.cookie = `${REF_COOKIE}=${encodeURIComponent(code)}; path=/; max-age=${REF_DAYS * 86400}; SameSite=Lax${domain}${location.protocol === 'https:' ? '; Secure' : ''}`; }
  catch { /* cookies blocked */ }
}

function withUtm(base, code) {
  const u = new URL(base, location.origin);
  u.searchParams.set('utm_source', 'student-referral');
  u.searchParams.set('utm_medium', 'referral');
  u.searchParams.set('utm_campaign', 'referral-link');
  u.searchParams.set('utm_content', code);
  return u.toString();
}

/** Plain text → paragraphs (blank line = new paragraph). */
const paras = (t) => String(t || '').split(/\n{2,}/).map((x) => `<p>${esc(x).replace(/\n/g, '<br>')}</p>`).join('');
const digits = (v) => String(v || '').replace(/[^\d+]/g, '');

/** "Questions? Ask Heleen" with their email/WhatsApp/phone/website, when they've added any. */
function contactHtml(inv) {
  const c = inv.contact || {};
  const links = [
    c.whatsapp && `<a class="btn btn--sm" href="https://wa.me/${esc(digits(c.whatsapp).replace(/^\+/, ''))}" target="_blank" rel="noopener">WhatsApp</a>`,
    c.email && `<a class="btn btn--sm" href="mailto:${esc(c.email)}">Email</a>`,
    c.phone && `<a class="btn btn--sm" href="tel:${esc(digits(c.phone))}">Call ${esc(c.phone)}</a>`,
    c.website && `<a class="btn btn--sm" href="${esc(c.website)}" target="_blank" rel="noopener nofollow">Website</a>`,
  ].filter(Boolean);
  if (!links.length) return '';
  return `<div class="ask"><div><b>Questions? Ask ${esc(inv.firstName || inv.referrer)}${inv.org ? ` at ${esc(inv.org)}` : ''}</b><span class="small">They'll help you with your application.</span></div><div class="ask-btns">${links.join('')}</div></div>`;
}

async function invite() {
  const code = decodeURIComponent(location.pathname.replace(/^\/r\/?/, '').replace(/\/+$/, '')).toLowerCase();
  const preview = new URL(location.href).searchParams.get('preview') === '1';
  let inv = null;
  if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(code)) {
    // `from` = the site they clicked the link on (WhatsApp, Instagram…), for the referrer's Activity.
    const from = document.referrer && !document.referrer.startsWith(location.origin) ? `&from=${encodeURIComponent(document.referrer.slice(0, 300))}` : '';
    try { inv = (await api(`invite?code=${encodeURIComponent(code)}${preview ? '&preview=1' : ''}${from}`)).invite; } catch { inv = null; }
  }
  const site = 'https://www.pacificdiscovery.org/';
  if (!inv) {
    view().classList.remove('card--invite');
    view().innerHTML = `<h1 class="serif">This invite link isn't active</h1>
      <p class="lede">You can still explore Pacific Discovery's gap semesters, mini semesters and summer programs.</p>
      <div class="btns"><a class="btn btn--primary" href="/">Start an application</a><a class="btn" href="/quiz">Take the gap year quiz</a><a class="btn" href="${site}">Explore programs</a></div>`;
    return;
  }
  if (!preview) setRefCookie(inv.code);
  document.title = `${inv.referrer} invited you — Pacific Discovery`;
  const c = inv.contact || {};
  view().innerHTML = `
    <div class="hero${c.image ? ' hero--logo' : ''}">
      ${c.image ? `<img class="hero-logo" src="${esc(c.image)}" alt="${esc(inv.org || inv.referrer)}">` : ''}
      ${inv.discount ? `<span class="badge">${esc(inv.discount)} off your tuition</span>` : ''}
      <h1 class="serif">${esc(inv.headline)}</h1>
      ${paras(inv.body)}
    </div>
    <div class="inv-body">
      <ul class="facts">
        <li><b>Small groups</b>1 instructor for every 7 students</li>
        <li><b>Gap semesters, mini semesters &amp; summers</b>For 17–22 year olds</li>
        <li><b>Real skills</b>Leadership and independence that last</li>
      </ul>
      <div class="btns">
        <a class="btn btn--primary" href="${esc(withUtm('/', inv.code))}">Start your application</a>
        <a class="btn btn--green" href="${esc(withUtm('/quiz', inv.code))}">Take the gap year quiz</a>
        <a class="btn" href="${esc(withUtm(site, inv.code))}">Explore programs</a>
      </div>
      ${contactHtml(inv)}
      <p class="small">Not ready yet? This invite is saved on this device for ${REF_DAYS} days, so come back any time. ${esc(inv.smallPrint)}</p>
    </div>`;
}

if (document.body.dataset.page === 'invite') invite();
else referrals();

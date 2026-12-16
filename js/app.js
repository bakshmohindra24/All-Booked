import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
// Read invite / password-reset info from the link BEFORE the Supabase client clears it from the address bar
const hashParams = new URLSearchParams(location.hash.replace(/^#\/?/, ''));
let needPassword = hashParams.get('type') === 'recovery';  // password resets only; first-time setup happens in nameView
const linkError = hashParams.get('error_description');
const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
const $ = s => document.querySelector(s), view = $('#view');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = d => d ? new Date(d).toLocaleDateString(undefined, {day:'numeric', month:'short'}) : '—';
const plain = h => new DOMParser().parseFromString(h || '', 'text/html').body.textContent.trim();
let me = null, current = null;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');

// ---------- EPUB reading (done by hand with JSZip: no dependence on epub.js for details) ----------
async function readEpub(buf) {
  const zip = await JSZip.loadAsync(buf);
  const read = async p => { const f = zip.file(p); return f ? f.async('string') : ''; };
  const xml = s => new DOMParser().parseFromString(s, 'application/xml');
  const tag = (d, n) => [...d.getElementsByTagNameNS('*', n)];
  const join = (dir, href) => { const out = [];
    for (const seg of (dir + decodeURIComponent(href.split('#')[0])).split('/')) { if (seg === '..') out.pop(); else if (seg && seg !== '.') out.push(seg); }
    return out.join('/'); };
  const opfPath = tag(xml(await read('META-INF/container.xml')), 'rootfile')[0].getAttribute('full-path');
  const opf = xml(await read(opfPath)), dir = opfPath.slice(0, opfPath.lastIndexOf('/') + 1);
  const dc = n => tag(opf, n).map(e => e.textContent.trim()).filter(Boolean);
  const items = tag(opf, 'item'), byId = id => items.find(i => i.getAttribute('id') === id), at = (i, a) => i.getAttribute(a) || '';
  const coverId = tag(opf, 'meta').find(m => m.getAttribute('name') === 'cover')?.getAttribute('content');
  const ci = [items.find(i => at(i, 'properties').includes('cover-image')), byId(coverId),
    items.find(i => /^image\//.test(at(i, 'media-type')) && /cover/i.test(at(i, 'id') + at(i, 'href')))]
    .find(i => i && /^image\//.test(at(i, 'media-type')));
  let cover = null;
  if (ci) { const f = zip.file(join(dir, at(ci, 'href'))); if (f) cover = new Blob([await f.async('uint8array')], { type: at(ci, 'media-type') }); }
  const clean = t => (t || '').replace(/\s+/g, ' ').trim();
  let chapters = [];
  const navItem = items.find(i => at(i, 'properties').split(' ').includes('nav'));
  if (navItem) {
    const d = new DOMParser().parseFromString(await read(join(dir, at(navItem, 'href'))), 'text/html');
    const nav = d.querySelector('nav[epub\\:type~="toc"]') || d.querySelector('nav');
    chapters = [...(nav?.querySelectorAll(':scope > ol > li') || [])].map(li => clean(li.querySelector(':scope > a, :scope > span')?.textContent));
  }
  if (!chapters.some(Boolean)) {
    const ncx = byId(tag(opf, 'spine')[0]?.getAttribute('toc')) || items.find(i => at(i, 'media-type') === 'application/x-dtbncx+xml');
    if (ncx) { const nm = tag(xml(await read(join(dir, at(ncx, 'href')))), 'navMap')[0];
      chapters = [...(nm?.children || [])].filter(n => n.localName === 'navPoint').map(n => clean(tag(n, 'text')[0]?.textContent)); }
  }
  return { title: dc('title')[0] || '', author: dc('creator').join(', '), description: plain(dc('description')[0]), publisher: dc('publisher')[0] || '',
    language: dc('language')[0] || null, published: (dc('date')[0] || '').slice(0, 10) || null, cover,
    chapters: chapters.filter(Boolean).map((title, i) => ({ key: String(i), title })) };
}
async function epubBuffer(book) {
  const { data, error } = await sb.storage.from('books').createSignedUrl(book.epub_path, 600);
  if (error) throw error;
  const r = await fetch(data.signedUrl); if (!r.ok) throw new Error('Download failed (' + r.status + ')');
  return r.arrayBuffer();
}
async function uploadCover(blob) {
  const ext = (blob.type.split('/')[1] || 'jpg').replace('jpeg', 'jpg').replace(/\+.*/, ''), path = Date.now() + '-cover.' + ext;
  const { error } = await sb.storage.from('books').upload(path, blob, { contentType: blob.type });
  if (error) throw error; return path;
}
async function chaptersOf(book) {
  if (book.chapters) return book.chapters;
  try { const info = await readEpub(await epubBuffer(book));
    if (me.is_mod) await sb.from('books').update({ chapters: info.chapters }).eq('id', book.id);
    return info.chapters; } catch { return []; }
}

// ---------- shared bits ----------
const getCurrent = async () => (await sb.from('books').select('*').eq('status', 'current').maybeSingle()).data;
const coverUrl = b => b?.cover_path ? sb.storage.from('books').getPublicUrl(b.cover_path).data.publicUrl : '';
const bookCard = (b, extra = '') => `<div class="book">${b.cover_path ? `<img src="${coverUrl(b)}" alt="">` : '<div class="ph"></div>'}
  <div><h1>${esc(b.title)}</h1><div class="mute">${esc(b.author)}${b.publisher ? ' · ' + esc(b.publisher) : ''}${b.published ? ' · ' + esc(b.published.slice(0, 4)) : ''}</div>
  ${b.description ? `<div class="mute" style="margin:.3rem 0">${esc(b.description.length > 220 ? b.description.slice(0, 220) + '…' : b.description)}</div>` : ''}
  <div class="mute">${fmt(b.start_date)} → ${fmt(b.end_date)}${b.total_pages ? ' · ' + b.total_pages + ' pages' : ''}</div>${extra}</div></div>`;
const signOut = async () => { await sb.auth.signOut(); location.hash = ''; boot(); };

// ---------- auth, first-time name, router ----------
async function boot() {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) return loginView();
  if (needPassword) return passwordView();
  const { data, error } = await sb.from('profiles').select('*').eq('id', session.user.id).single();
  if (error) { $('#top').hidden = true; view.innerHTML = `<div class="card">Couldn’t load your profile: ${esc(error.message)}<p><button id="out">Sign out</button></p></div>`; $('#out').onclick = signOut; return; }
  me = data; if (!me.name_set) return nameView();
  current = await getCurrent(); $('#top').hidden = false; $('#mng')?.remove();
  if (me.is_mod) $('nav').insertAdjacentHTML('beforeend', '<a id="mng" href="#/manage">Manage</a>');
  window.onhashchange = route; route();
}
function loginView() {
  $('#top').hidden = true;
  view.innerHTML = `<div class="login card"><h1>📚 All Booked</h1><p class="mute">Members only. Sign in with the email your moderator invited.</p>
    <input id="em" type="email" placeholder="Email"><input id="pw" type="password" placeholder="Password">
    <p><button class="pri" id="go">Sign in</button> <button class="link" id="fg">Forgot password?</button></p><p id="err" class="mute">${esc(linkError || '').replace(/\+/g, ' ')}</p></div>`;
  $('#fg').onclick = async () => { const email = $('#em').value.trim(); if (!email) return $('#err').textContent = 'Enter your email first.';
    const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
    $('#err').textContent = error ? error.message : 'Check your email for a link to set a new password.'; };
  $('#go').onclick = async () => {
    const { error } = await sb.auth.signInWithPassword({ email: $('#em').value, password: $('#pw').value });
    error ? $('#err').textContent = error.message : boot();
  };
}
function passwordView() {
  $('#top').hidden = true;
  view.innerHTML = `<div class="login card"><h1>Set your password</h1><p class="mute">You’ll use it to sign in next time.</p>
    <input id="p1" type="password" placeholder="New password (8+ characters)"><input id="p2" type="password" placeholder="Repeat password">
    <p><button class="pri" id="ps">Save</button> <span id="err" class="mute"></span></p></div>`;
  $('#ps').onclick = async () => { const a = $('#p1').value;
    if (a.length < 8) return $('#err').textContent = 'Use at least 8 characters.';
    if (a !== $('#p2').value) return $('#err').textContent = 'The passwords don’t match.';
    const { error } = await sb.auth.updateUser({ password: a });
    if (error) return $('#err').textContent = error.message; needPassword = false; boot(); };
}
function nameView() {
  $('#top').hidden = true;
  view.innerHTML = `<div class="login card"><h1>Welcome 👋</h1><p class="mute">Pick the name other members will see and set your own password for signing in.</p>
    <input id="dn" placeholder="Display name" maxlength="30"><input id="p1" type="password" placeholder="New password (8+ characters)"><input id="p2" type="password" placeholder="Repeat password">
    <p><button class="pri" id="dns">Continue</button> <span id="err" class="mute"></span></p></div>`;
  $('#dns').onclick = async () => { const name = $('#dn').value.trim(), pw = $('#p1').value, err = $('#err');
    if (name.length < 2) return err.textContent = 'Please enter a display name (at least 2 characters).';
    if (pw.length < 8) return err.textContent = 'Use a password of at least 8 characters.';
    if (pw !== $('#p2').value) return err.textContent = 'The passwords don’t match.';
    const u = await sb.auth.updateUser({ password: pw }); if (u.error) return err.textContent = u.error.message;
    const { error } = await sb.from('profiles').update({ name, name_set: true }).eq('id', me.id);
    error ? err.textContent = error.message : boot(); };
}
async function route() {
  const [, page, arg] = location.hash.split('/');
  document.querySelectorAll('nav a').forEach(a => a.classList.toggle('on', a.hash === '#/' + (page || '')));
  view.innerHTML = '<p class="mute">Loading…</p>';
  if (!page) return home();
  if (page === 'current') return current ? bookView(current.id) : view.innerHTML = '<p>No book is being read right now.</p>';
  if (page === 'book') return bookView(arg);
  if (page === 'past') return past();
  if (page === 'member') return profile(arg);
  if (page === 'profile') return profile();
  if (page === 'manage') return manage();
}

// ---------- home ----------
async function home() {
  if (!current) { view.innerHTML = '<div class="card">No book is being read right now. A moderator can make one current on the Manage page.</div><h2>Club discussion</h2><div id="forum"></div>';
    return forum($('#forum'), null, 'club'); }
  const [{ data: prog }, { data: people }] = await Promise.all([
    sb.from('progress').select('user_id,percent').eq('book_id', current.id),
    sb.from('profiles').select('id,name,points').order('points', { ascending: false })]);
  const pct = Object.fromEntries((prog || []).map(p => [p.user_id, p.percent])), who = p => `<a class="lnk" href="#/member/${p.id}">${esc(p.name)}</a>`;
  view.innerHTML = `<h2>Currently reading</h2><div class="card">${bookCard(current, `<p><button class="pri" id="open">Open in reader</button></p>`)}</div><div id="mypg"></div>
    <div class="grid"><div><h2>Everyone’s progress</h2><div class="card">${people.map(p =>
      `<div class="row"><span style="width:6.5rem">${who(p)}</span><div class="bar"><i style="width:${pct[p.id] || 0}%"></i></div><span class="mute">${Math.round(pct[p.id] || 0)}%</span></div>`).join('')}</div></div>
    <div><h2>Leaderboard</h2><div class="card">${people.map((p, i) =>
      `<div class="row"><span class="rank">${i + 1}</span><span style="flex:1">${who(p)}</span><b>${p.points}</b></div>`).join('')}</div></div></div>
    <h2>Club discussion</h2><div id="forum"></div>`;
  $('#open').onclick = () => openReader(current);
  progressBox($('#mypg'), current); forum($('#forum'), null, 'club');
}

// ---------- manual progress by page number ----------
async function progressBox(el, book) {
  const { data: p } = await sb.from('progress').select('*').eq('book_id', book.id).eq('user_id', me.id).maybeSingle();
  const tp = book.total_pages;
  el.innerHTML = `<div class="card"><b>My progress: ${Math.round(p?.percent || 0)}%</b>${p?.pages_read ? ` <span class="mute">(page ${p.pages_read}${tp ? ' of ' + tp : ''})</span>` : ''}
    ${tp ? `<div class="row"><span>I’m on page</span><input id="pg" type="number" min="0" max="${tp}" style="width:6rem" value="${p?.pages_read || ''}"><span class="mute">of ${tp}</span><button id="pgs">Update</button></div>`
      : '<p class="mute">Page-based progress needs the total page count. Ask the moderator to add it.</p>'}</div>`;
  if (tp) $('#pgs').onclick = async () => {
    const n = Math.max(0, Math.min(tp, parseInt($('#pg').value, 10) || 0)), percent = Math.round(n / tp * 1000) / 10;
    const { error } = await sb.from('progress').upsert({ user_id: me.id, book_id: book.id, pages_read: n, percent, updated_at: new Date() });
    error ? alert(error.message) : route();
  };
}

// ---------- book page: chapter-wise forums (current + past) ----------
async function bookView(id) {
  const { data: book } = await sb.from('books').select('*').eq('id', id).single();
  const isCur = book.id === current?.id, chs = await chaptersOf(book);
  view.innerHTML = `<div class="card">${bookCard(book, isCur ? '<p><button class="pri" id="open">Open in reader</button></p>' : '')}</div><div id="mypg"></div>
    <div class="grid"><div><h2>Chapters</h2><div class="card" id="chs"></div></div><div><h2 id="ft"></h2><div id="forum"></div></div></div>`;
  if (isCur) { $('#open').onclick = () => openReader(book); progressBox($('#mypg'), book); }
  const items = [{ key: 'general', title: 'General' }, ...chs];
  const pick = k => {
    $('#chs').innerHTML = items.map(c => `<div class="row chap ${c.key === k ? 'on' : ''}" data-k="${c.key}">${esc(c.title)}</div>`).join('');
    $('#chs').querySelectorAll('.chap').forEach(el => el.onclick = () => pick(el.dataset.k));
    $('#ft').textContent = items.find(c => c.key === k).title;
    forum($('#forum'), book.id, k);
  };
  pick('general');
}
async function past() {
  const { data } = await sb.from('books').select('*').eq('status', 'past').order('end_date', { ascending: false });
  view.innerHTML = '<h2>Past discussions</h2>' + (data?.length ? data.map(b =>
    `<div class="card"><a href="#/book/${b.id}" style="text-decoration:none;color:inherit">${bookCard(b)}</a>
    ${me.is_mod ? `<p><button class="link" data-delbook="${b.id}">🗑 Delete this book and its discussions</button></p>` : ''}</div>`).join('') : '<p class="mute">Nothing here yet.</p>');
  view.querySelectorAll('[data-delbook]').forEach(b => b.onclick = async () => { if (await deleteBook(data.find(x => x.id === b.dataset.delbook))) past(); });
}
async function deleteBook(book) {
  if (!confirm(`Delete “${book.title}”? This permanently removes the book, its files, and all its forum threads and reading progress. This can’t be undone.`)) return false;
  const { data, error } = await sb.from('books').delete().eq('id', book.id).select();
  if (error || !data?.length) { alert(error?.message || 'Couldn’t delete this book.'); return false; }
  const files = [book.epub_path, book.cover_path].filter(Boolean), r = await sb.storage.from('books').remove(files);
  if (r.error || (r.data?.length ?? 0) < files.length) alert('The book was deleted, but its files could not be removed from storage. See the storage delete step in the instructions.');
  current = await getCurrent(); return true;
}

// ---------- forum ----------
function tip(b, txt) {   // small popup showing who reacted (press and hold on touch screens)
  let t = $('#tip'); if (!t) { t = document.createElement('div'); t.id = 'tip'; document.body.appendChild(t); }
  t.textContent = txt; t.hidden = false; const r = b.getBoundingClientRect();
  t.style.left = Math.max(8, Math.min(r.left, innerWidth - 228)) + 'px'; t.style.top = Math.max(8, r.top - 42) + 'px';
  clearTimeout(t._t); t._t = setTimeout(() => t.hidden = true, 2500);
}
async function forum(el, bookId, key) {
  let q = sb.from('posts').select('*, profiles!user_id(name)').eq('chapter_key', key).order('created_at');
  const { data, error: loadErr } = await (bookId ? q.eq('book_id', bookId) : q.is('book_id', null));  // no book = the club-wide forum on Home
  if (loadErr) return el.innerHTML = `<div class="card">Couldn’t load the posts: ${esc(loadErr.message)}</div>`;
  const all = data || [], roots = all.filter(p => !p.parent_id);
  const rx = {}; if (all.length) { const [{ data: rr }, { data: pp }] = await Promise.all([sb.from('reactions').select('post_id,user_id,emoji').in('post_id', all.map(p => p.id)), sb.from('profiles').select('id,name')]);
    const nm = Object.fromEntries((pp || []).map(x => [x.id, x.name]));
    (rr || []).forEach(r => { const o = (rx[r.post_id] ??= {}), c = (o[r.emoji] ??= { n: 0, mine: false, who: [] }); c.n++; c.who.push(r.user_id === me.id ? 'You' : nm[r.user_id] || 'Someone'); if (r.user_id === me.id) c.mine = true; }); }
  const EMOJI = ['👍', '❤️', '😂', '😮', '😢', '🔥', '👏', '📚'];
  const rxHtml = p => `<div class="rx">${Object.entries(rx[p.id] || {}).map(([e, c]) => `<button class="pill ${c.mine ? 'on' : ''}" data-rx="${p.id}" data-e="${e}" data-who="${esc(c.who.join(', '))}" title="${esc(c.who.join(', '))}">${e} ${c.n}</button>`).join('')}
    <button class="pill" data-open="${p.id}">☺ +</button><span class="pal" hidden>${EMOJI.map(e => `<button class="pill" data-rx="${p.id}" data-e="${e}">${e}</button>`).join('')}</span></div>`;
  const post = p => `<div class="post ${p.parent_id ? 'reply' : ''}"><b>${esc(p.profiles?.name)}</b> <span class="mute">${fmt(p.created_at)}</span>
    ${p.user_id === me.id || me.is_mod ? `<button class="link" data-del="${p.id}" data-root="${p.parent_id ? '' : 1}">🗑 Delete</button>` : ''}<div>${esc(p.body).replace(/\n/g, '<br>')}</div>${rxHtml(p)}</div>`;
  const same = el._k === bookId + '|' + key; el._k = bookId + '|' + key;   // keep half-typed text when only reactions change
  const drafts = same ? [...el.querySelectorAll('[data-reply],#nt')].map(i => [i.id || 'r' + i.dataset.reply, i.value]) : [];
  el.innerHTML = `<div class="card">${roots.map(r => post(r) + all.filter(x => x.parent_id === r.id).map(post).join('') +
    `<div class="reply row"><input data-reply="${r.id}" placeholder="Write a reply…"><button data-send="${r.id}">Reply</button></div>`).join('') || '<p class="mute">No threads yet. Start one!</p>'}
    <textarea id="nt" rows="3" placeholder="Start a new thread…"></textarea><button class="pri" id="np">Post</button></div>`;
  drafts.forEach(([k, v]) => { const i = k === 'nt' ? el.querySelector('#nt') : el.querySelector(`[data-reply="${k.slice(1)}"]`); if (i && v) i.value = v; });
  const add = async (body, parent_id = null) => { if (!body.trim()) return;
    const { error } = await sb.from('posts').insert({ book_id: bookId, chapter_key: key, parent_id, user_id: me.id, body });
    error ? alert(error.message) : forum(el, bookId, key); };
  $('#np').onclick = () => add($('#nt').value);
  el.querySelectorAll('[data-reply]').forEach(i => i.onkeydown = e => { if (e.key === 'Enter') add(i.value, i.dataset.reply); });
  el.querySelectorAll('[data-send]').forEach(b => b.onclick = () => add(b.previousElementSibling.value, b.dataset.send));
  el.querySelectorAll('[data-open]').forEach(b => b.onclick = () => { b.nextElementSibling.hidden = !b.nextElementSibling.hidden; });
  el.querySelectorAll('[data-rx]').forEach(b => { if (b.dataset.who) {
      let timer; b.addEventListener('touchstart', () => { timer = setTimeout(() => { b._held = true; tip(b, b.dataset.e + ' ' + b.dataset.who); }, 450); }, { passive: true });
      ['touchend', 'touchmove', 'touchcancel'].forEach(ev => b.addEventListener(ev, () => { clearTimeout(timer); if (b._held) setTimeout(() => b._held = false, 400); }));
      b.oncontextmenu = e => e.preventDefault(); }
    b.onclick = async () => { if (b._held) { b._held = false; return; }
    const id = b.dataset.rx, emoji = b.dataset.e, mine = !!rx[id]?.[emoji]?.mine;
    const r = mine ? await sb.from('reactions').delete().eq('post_id', id).eq('user_id', me.id).eq('emoji', emoji)
      : await sb.from('reactions').insert({ post_id: id, user_id: me.id, emoji });
    r.error ? alert(r.error.message) : forum(el, bookId, key); }; });
  el.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
    if (!confirm(b.dataset.root ? 'Delete this thread and all its replies?' : 'Delete this reply?')) return;
    const { data: gone, error } = await sb.from('posts').delete().eq('id', b.dataset.del).select();
    error || !gone?.length ? alert(error?.message || 'Couldn’t delete this post.') : forum(el, bookId, key); });
}

// ---------- profile: points breakdown (+ awarding by moderators) ----------
async function profile(uid = me.id) {
  const [{ data: p }, { data: aw }, { data: crit }] = await Promise.all([
    sb.from('profiles').select('*').eq('id', uid).single(),
    sb.from('point_awards').select('*, criteria(name), books(title)').eq('user_id', uid).order('created_at', { ascending: false }),
    me.is_mod ? sb.from('criteria').select('*').order('name') : Promise.resolve({ data: [] })]);
  const own = uid === me.id, groups = {}, sign = n => (n > 0 ? '+' : '') + n;
  (aw || []).forEach(a => { const k = a.criteria?.name || 'Other'; groups[k] = (groups[k] || 0) + a.points; });
  view.innerHTML = `<h2>${own ? 'My profile' : 'Member'}</h2><div class="card"><h1 style="margin:0;font-size:1.3rem">${esc(p.name)} ${p.is_mod ? '<span class="mute">· moderator</span>' : ''}</h1>
    <p><b style="font-size:1.6rem">${p.points}</b> points</p>
    ${own ? '<input id="nm" value="' + esc(p.name) + '"><button id="sv">Save name</button> <button id="out">Sign out</button>' : ''}</div>
    <h2>Points breakdown</h2><div class="card">${Object.entries(groups).map(([k, v]) => `<div class="row"><span>${esc(k)}</span><b>${v}</b></div>`).join('') || '<p class="mute">No points yet.</p>'}</div>
    <h2>History</h2><div class="card">${(aw || []).map(a => `<div class="row"><span>${esc(a.criteria?.name || 'Other')}${a.note ? ' — ' + esc(a.note) : ''}${a.books ? ` <span class="mute">(${esc(a.books.title)})</span>` : ''}<br><span class="mute">${fmt(a.created_at)}</span></span>
      <span><b>${sign(a.points)}</b>${me.is_mod ? ` <button class="link" data-rm="${a.id}">remove</button>` : ''}</span></div>`).join('') || '<p class="mute">Nothing yet.</p>'}</div>` +
    (me.is_mod ? `<h2>Award points to ${esc(p.name)}</h2><div class="card">
      <select id="ac">${crit.map(c => `<option value="${c.id}" data-p="${c.default_points}">${esc(c.name)}</option>`).join('')}<option value="" data-p="">Other</option></select>
      <input id="ap" type="number" placeholder="Points (negative to deduct)"><input id="an" placeholder="Note (optional)">
      <button class="pri" id="aw">Award</button>${crit.length ? '' : '<p class="mute">Create scoring criteria on the Manage page.</p>'}</div>` : '');
  if (own) {
    $('#sv').onclick = async () => { const name = $('#nm').value.trim(); if (!name) return;
      await sb.from('profiles').update({ name }).eq('id', me.id); me.name = name; profile(uid); };
    $('#out').onclick = signOut;
  }
  if (me.is_mod) {
    const sel = $('#ac'), pts = $('#ap'), sync = () => pts.value = sel.selectedOptions[0].dataset.p;
    sel.onchange = sync; sync();
    $('#aw').onclick = async () => { const points = parseInt(pts.value, 10); if (!points) return alert('Enter a non-zero number of points.');
      const { error } = await sb.from('point_awards').insert({ user_id: uid, criterion_id: sel.value || null, points, note: $('#an').value.trim() || null, book_id: current?.id ?? null, awarded_by: me.id });
      error ? alert(error.message) : profile(uid); };
    view.querySelectorAll('[data-rm]').forEach(b => b.onclick = async () => {
      if (confirm('Remove this award?')) { await sb.from('point_awards').delete().eq('id', b.dataset.rm); profile(uid); } });
  }
}

// ---------- epub reader ----------
let rend = null, saveT = null, flushReader = async () => {};
addEventListener('pagehide', () => flushReader());
document.addEventListener('visibilitychange', () => document.hidden && flushReader());
async function openReader(book) {
  const box = $('#reader'), area = $('#rarea'); box.hidden = false; $('#rtitle').textContent = book.title; $('#rpct').textContent = '';
  box.requestFullscreen?.().catch(() => {});
  area.innerHTML = '<p class="mute" style="padding:1rem">Opening book…</p>';
  $('#rclose').onclick = async () => { await flushReader(); flushReader = async () => {};
    box.hidden = true; document.fullscreenElement && document.exitFullscreen(); rend?.destroy(); rend = null; route(); };
  try {
    const [buf, { data: saved }] = await Promise.all([epubBuffer(book), sb.from('progress').select('*').eq('book_id', book.id).eq('user_id', me.id).maybeSingle()]);
    area.innerHTML = '';
    const eb = ePub(buf); rend = eb.renderTo(area, { width: '100%', height: '100%', flow: 'paginated', spread: 'none' });
    let pending = null, located = false, last = saved?.cfi || null;
    const flush = async () => { clearTimeout(saveT); if (!pending) return; const row = pending; pending = null;
      const { error } = await sb.from('progress').upsert(row); if (error) { pending = row; $('#rpct').textContent = 'Not saved: ' + error.message; } };
    flushReader = flush;
    const queue = cfi => {   // remember the spot straight away; add the percentage once page locations are ready
      last = cfi; const row = { user_id: me.id, book_id: book.id, cfi, updated_at: new Date() };
      if (located) { const percent = Math.round(eb.locations.percentageFromCfi(cfi) * 1000) / 10; row.percent = percent; $('#rpct').textContent = percent + '%';
        if (book.total_pages) row.pages_read = Math.round(percent / 100 * book.total_pages); }
      pending = row; clearTimeout(saveT); saveT = setTimeout(flush, 800); };
    rend.on('relocated', loc => queue(loc.start.cfi));
    $('#rprev').onclick = () => rend.prev(); $('#rnext').onclick = () => rend.next();
    rend.on('keyup', e => { if (e.key === 'ArrowLeft') rend.prev(); if (e.key === 'ArrowRight') rend.next(); });
    await rend.display(saved?.cfi || undefined).catch(() => rend.display());
    (async () => { try {   // page locations are slow to build, so do it in the background and cache it
      await eb.ready; const key = 'all-booked-locs-' + book.id; let cached = null; try { cached = localStorage.getItem(key); } catch {}
      if (cached) eb.locations.load(cached); else { await eb.locations.generate(1200); try { localStorage.setItem(key, eb.locations.save()); } catch {} }
      located = true; if (last) queue(last);
    } catch {} })();
  } catch (e) { area.innerHTML = `<p style="padding:1rem">Couldn’t open this book: ${esc(e.message || e)}</p>`; }
}

// ---------- moderator: books + scoring criteria ----------
async function manage() {
  if (!me.is_mod) return view.innerHTML = '<p>Moderators only.</p>';
  const [{ data: books }, { data: crit }] = await Promise.all([
    sb.from('books').select('*').order('start_date', { ascending: false, nullsFirst: true }),
    sb.from('criteria').select('*').order('created_at')]);
  view.innerHTML = `<h2>Add a book</h2><div class="card">
    <label class="mute">EPUB file (title, author, cover, chapters and details are read from it)</label><input id="bf" type="file" accept=".epub,application/epub+zip">
    <div id="prev" class="book" hidden><img id="pc" alt=""><span class="mute" id="pinfo"></span></div>
    <input id="bt" placeholder="Title"><input id="ba" placeholder="Author"><textarea id="bd" rows="3" placeholder="Description"></textarea>
    <input id="bpub" placeholder="Publisher"><input id="btp" type="number" min="1" placeholder="Total pages (for page-based progress)">
    <label class="mute">Use a different cover (optional)</label><input id="bc" type="file" accept="image/*">
    <div class="grid"><div><label class="mute">Start date</label><input id="bs" type="date"></div><div><label class="mute">End date</label><input id="be" type="date"></div></div>
    <p><label><input type="checkbox" id="bn" style="width:auto"> Start reading it now (the current book moves to Past)</label></p>
    <p><button class="pri" id="badd">Add book</button> <span id="bmsg" class="mute"></span></p></div>
    <h2>Scoring criteria</h2><div class="card">${crit.map(c => `<div class="row" data-cid="${c.id}"><input data-cf="name" value="${esc(c.name)}">
      <input data-cf="pts" type="number" style="width:5rem" value="${c.default_points}"><button data-ca="save">Save</button><button class="link" data-ca="del">Delete</button></div>`).join('')}
    <div class="row"><input id="cn" placeholder="New criterion, e.g. Finished on time"><input id="cp" type="number" style="width:5rem" value="1"><button class="pri" id="cadd">Add</button></div>
    <p class="mute">The number is the default points. You can change it when awarding.</p></div>
    <h2>All books</h2>` + books.map(b => `<div class="card" data-id="${b.id}">${bookCard(b)}
    <div class="grid"><input type="date" data-f="start_date" value="${b.start_date || ''}"><input type="date" data-f="end_date" value="${b.end_date || ''}"><input type="number" data-f="total_pages" placeholder="Total pages" value="${b.total_pages || ''}"></div>
    <p><span class="mute">${b.status}</span> <button data-act="save">Save</button>
    ${b.status !== 'current' ? '<button data-act="current">Make current</button>' : '<button data-act="past">Mark as past</button>'}
    <button data-act="refresh">Re-read details from EPUB</button> <button class="link" data-act="delete">🗑 Delete</button></p></div>`).join('');
  const setCurrent = async id => { await sb.from('books').update({ status: 'past' }).eq('status', 'current'); await sb.from('books').update({ status: 'current' }).eq('id', id); };
  let info = null;
  $('#bf').onchange = async e => { const f = e.target.files[0]; if (!f) return; info = null; const msg = $('#bmsg'); msg.textContent = 'Reading book…';
    try { info = await readEpub(await f.arrayBuffer());
      $('#bt').value = info.title; $('#ba').value = info.author; $('#bd').value = info.description; $('#bpub').value = info.publisher;
      $('#prev').hidden = !info.cover; if (info.cover) $('#pc').src = URL.createObjectURL(info.cover);
      $('#pinfo').textContent = `${info.chapters.length} chapters found`;
      msg.textContent = 'Details filled in. Check them, add dates and the page count.';
    } catch (err) { msg.textContent = 'Couldn’t read details from this file (' + err.message + '). Fill them in by hand.'; } };
  $('#badd').onclick = async () => {
    const f = $('#bf').files[0], c = $('#bc').files[0], msg = $('#bmsg');
    if (!f || !$('#bt').value.trim()) return msg.textContent = 'Choose an EPUB and enter a title.';
    msg.textContent = 'Uploading…';
    try {
      const ep = Date.now() + '-' + f.name.replace(/[^\w.-]+/g, '_'), up = await sb.storage.from('books').upload(ep, f); if (up.error) throw up.error;
      const cover = c || info?.cover, cp = cover ? await uploadCover(cover) : null;
      const r = await sb.from('books').insert({ title: $('#bt').value.trim(), author: $('#ba').value.trim(), epub_path: ep, cover_path: cp,
        description: $('#bd').value.trim() || null, publisher: $('#bpub').value.trim() || null, language: info?.language ?? null, published: info?.published ?? null,
        chapters: info?.chapters ?? null, total_pages: parseInt($('#btp').value, 10) || null,
        start_date: $('#bs').value || null, end_date: $('#be').value || null, status: 'upcoming' }).select().single();
      if (r.error) throw r.error;
      if ($('#bn').checked) await setCurrent(r.data.id);
      current = await getCurrent(); manage();
    } catch (err) { msg.textContent = err.message; }
  };
  $('#cadd').onclick = async () => { const name = $('#cn').value.trim(); if (!name) return;
    await sb.from('criteria').insert({ name, default_points: parseInt($('#cp').value, 10) || 0 }); manage(); };
  view.querySelectorAll('[data-ca]').forEach(b => b.onclick = async () => { const row = b.closest('[data-cid]'), id = row.dataset.cid;
    if (b.dataset.ca === 'del') { if (!confirm('Delete this criterion? Past awards keep their points and show as “Other”.')) return; await sb.from('criteria').delete().eq('id', id); }
    else await sb.from('criteria').update({ name: row.querySelector('[data-cf=name]').value.trim(), default_points: parseInt(row.querySelector('[data-cf=pts]').value, 10) || 0 }).eq('id', id);
    manage(); });
  view.querySelectorAll('[data-act]').forEach(btn => btn.onclick = async () => {
    const card = btn.closest('.card'), id = card.dataset.id, act = btn.dataset.act, book = books.find(x => x.id === id);
    const v = f => card.querySelector(`[data-f=${f}]`).value || null;
    try {
      if (act === 'save') await sb.from('books').update({ start_date: v('start_date'), end_date: v('end_date'), total_pages: parseInt(v('total_pages'), 10) || null }).eq('id', id);
      if (act === 'current') await setCurrent(id);
      if (act === 'past') await sb.from('books').update({ status: 'past' }).eq('id', id);
      if (act === 'delete') await deleteBook(book);
      if (act === 'refresh') { btn.textContent = 'Reading…'; const i = await readEpub(await epubBuffer(book));
        const { error } = await sb.from('books').update({ title: i.title || book.title, author: i.author || book.author, description: i.description || null, publisher: i.publisher || null,
          language: i.language, published: i.published, chapters: i.chapters, cover_path: i.cover ? await uploadCover(i.cover) : book.cover_path }).eq('id', id);
        if (error) throw error; }
    } catch (err) { alert(err.message); }
    current = await getCurrent(); manage(); });
}
boot();

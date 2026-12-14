import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
const $ = s => document.querySelector(s), view = $('#view');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = d => d ? new Date(d).toLocaleDateString(undefined, {day:'numeric', month:'short'}) : '—';
let me = null, current = null;

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');

// ---------- data helpers ----------
const getCurrent = async () => (await sb.from('books').select('*').eq('status','current').maybeSingle()).data;
const coverUrl = b => b?.cover_path ? sb.storage.from('books').getPublicUrl(b.cover_path).data.publicUrl : '';
const bookCard = (b, extra = '') => `<div class="book">${b.cover_path ? `<img src="${coverUrl(b)}" alt="">` : '<div class="ph"></div>'}
  <div><h1>${esc(b.title)}</h1><div class="mute">${esc(b.author)}</div>
  <div class="mute">${fmt(b.start_date)} → ${fmt(b.end_date)}</div>${extra}</div></div>`;
async function tocOf(book) {
  const { data } = await sb.storage.from('books').createSignedUrl(book.epub_path, 3600);
  const eb = ePub(data.signedUrl); const nav = await eb.loaded.navigation;
  return nav.toc.map((t, i) => ({ key: String(i), title: t.label.trim() }));
}

// ---------- auth + router ----------
async function boot() {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) return loginView();
  me = (await sb.from('profiles').select('*').eq('id', session.user.id).single()).data;
  current = await getCurrent();
  $('#top').hidden = false;
  addEventListener('hashchange', route); route();
}
function loginView() {
  $('#top').hidden = true;
  view.innerHTML = `<div class="login card"><h1>📚 All Booked</h1><p class="mute">Members only. Sign in with the email your moderator invited.</p>
    <input id="em" type="email" placeholder="Email"><input id="pw" type="password" placeholder="Password">
    <p><button class="pri" id="go">Sign in</button> <span id="err" class="mute"></span></p></div>`;
  $('#go').onclick = async () => {
    const { error } = await sb.auth.signInWithPassword({ email: $('#em').value, password: $('#pw').value });
    error ? $('#err').textContent = error.message : boot();
  };
}
async function route() {
  const [, page, arg] = location.hash.split('/');
  document.querySelectorAll('nav a').forEach(a => a.classList.toggle('on', a.hash === '#/' + (page || '')));
  view.innerHTML = '<p class="mute">Loading…</p>';
  if (!page) return home();
  if (page === 'current') return current ? bookView(current.id) : view.innerHTML = '<p>No book is being read right now.</p>';
  if (page === 'book') return bookView(arg);
  if (page === 'past') return past();
  if (page === 'profile') return profile();
}

// ---------- home ----------
async function home() {
  if (!current) return view.innerHTML = '<div class="card">No book selected yet. Ask the moderator to add one.</div>';
  const [{ data: prog }, { data: people }] = await Promise.all([
    sb.from('progress').select('user_id,percent').eq('book_id', current.id),
    sb.from('profiles').select('id,name,points').order('points', { ascending: false })]);
  const pct = Object.fromEntries((prog || []).map(p => [p.user_id, p.percent]));
  view.innerHTML = `<h2>Currently reading</h2><div class="card">${bookCard(current,
    `<p><button class="pri" id="open">Open in reader</button></p>`)}</div>
    <div class="grid"><div><h2>Everyone's progress</h2><div class="card">${people.map(p =>
      `<div class="row"><span style="width:6.5rem">${esc(p.name)}</span><div class="bar"><i style="width:${pct[p.id] || 0}%"></i></div><span class="mute">${Math.round(pct[p.id] || 0)}%</span></div>`).join('')}</div></div>
    <div><h2>Leaderboard</h2><div class="card">${people.map((p, i) =>
      `<div class="row"><span class="rank">${i + 1}</span><span style="flex:1">${esc(p.name)}</span><b>${p.points}</b></div>`).join('')}</div></div></div>
    <h2>General discussion</h2><div id="forum"></div>`;
  $('#open').onclick = () => openReader(current);
  forum($('#forum'), current.id, 'general');
}

// ---------- book page: chapter-wise forums (used for current + past) ----------
async function bookView(id) {
  const { data: book } = await sb.from('books').select('*').eq('id', id).single();
  const toc = await tocOf(book).catch(() => []);
  view.innerHTML = `<div class="card">${bookCard(book, book.id === current?.id ? '<p><button class="pri" id="open">Open in reader</button></p>' : '')}</div>
    <div class="grid"><div><h2>Chapters</h2><div class="card" id="chs"></div></div><div style="grid-column:span 1"><h2 id="ft"></h2><div id="forum"></div></div></div>`;
  if ($('#open')) $('#open').onclick = () => openReader(book);
  const items = [{ key: 'general', title: 'General' }, ...toc];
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
    `<a href="#/book/${b.id}" style="text-decoration:none;color:inherit"><div class="card">${bookCard(b)}</div></a>`).join('') : '<p class="mute">Nothing here yet.</p>');
}

// ---------- forum: threads + replies ----------
async function forum(el, bookId, key) {
  const { data } = await sb.from('posts').select('*, profiles(name)').eq('book_id', bookId).eq('chapter_key', key).order('created_at');
  const roots = (data || []).filter(p => !p.parent_id);
  const post = p => `<div class="post ${p.parent_id ? 'reply' : ''}"><b>${esc(p.profiles?.name)}</b> <span class="mute">${fmt(p.created_at)}</span>
    ${p.user_id === me.id || me.is_mod ? `<a href="#" data-del="${p.id}" class="mute">delete</a>` : ''}<div>${esc(p.body).replace(/\n/g, '<br>')}</div></div>`;
  el.innerHTML = `<div class="card">${roots.map(r => post(r) + (data || []).filter(x => x.parent_id === r.id).map(post).join('') +
    `<div class="reply"><input data-reply="${r.id}" placeholder="Reply…"></div>`).join('') || '<p class="mute">No threads yet. Start one!</p>'}
    <textarea id="nt" rows="3" placeholder="Start a new thread…"></textarea><button class="pri" id="np">Post</button></div>`;
  const add = async (body, parent_id = null) => { if (!body.trim()) return;
    await sb.from('posts').insert({ book_id: bookId, chapter_key: key, parent_id, user_id: me.id, body }); forum(el, bookId, key); };
  $('#np').onclick = () => add($('#nt').value);
  el.querySelectorAll('[data-reply]').forEach(i => i.onkeydown = e => e.key === 'Enter' && add(i.value, i.dataset.reply));
  el.querySelectorAll('[data-del]').forEach(a => a.onclick = async e => { e.preventDefault(); await sb.from('posts').delete().eq('id', a.dataset.del); forum(el, bookId, key); });
}

// ---------- profile (+ moderator points) ----------
async function profile() {
  const { data: people } = await sb.from('profiles').select('*').order('name');
  view.innerHTML = `<h2>My profile</h2><div class="card"><input id="nm" value="${esc(me.name)}"><p><b>${me.points}</b> points ${me.is_mod ? '· moderator' : ''}</p>
    <button id="sv">Save name</button> <button id="out">Sign out</button></div>` + (me.is_mod ? `<h2>Moderator: award points</h2><div class="card">${people.map(p =>
    `<div class="row"><span style="flex:1">${esc(p.name)}</span><input type="number" style="width:6rem" data-pts="${p.id}" value="${p.points}"></div>`).join('')}<button class="pri" id="sp">Save points</button></div>` : '');
  $('#sv').onclick = async () => { await sb.from('profiles').update({ name: $('#nm').value }).eq('id', me.id); me.name = $('#nm').value; };
  $('#out').onclick = async () => { await sb.auth.signOut(); location.hash = ''; boot(); };
  if ($('#sp')) $('#sp').onclick = async () => { await Promise.all([...document.querySelectorAll('[data-pts]')].map(i =>
    sb.from('profiles').update({ points: +i.value }).eq('id', i.dataset.pts))); $('#sp').textContent = 'Saved ✓'; };
}

// ---------- epub reader ----------
let rend = null, saveT = null;
async function openReader(book) {
  const box = $('#reader'); box.hidden = false; $('#rtitle').textContent = book.title;
  box.requestFullscreen?.().catch(() => {});
  const { data } = await sb.storage.from('books').createSignedUrl(book.epub_path, 3600);
  const { data: saved } = await sb.from('progress').select('*').eq('book_id', book.id).eq('user_id', me.id).maybeSingle();
  const eb = ePub(data.signedUrl); $('#rarea').innerHTML = '';
  rend = eb.renderTo('rarea', { width: '100%', height: '100%', flow: 'paginated' });
  rend.display(saved?.cfi || undefined);
  eb.ready.then(() => eb.locations.generate(1200)).then(() => {
    rend.on('relocated', loc => {
      const percent = Math.round(eb.locations.percentageFromCfi(loc.start.cfi) * 1000) / 10;
      $('#rpct').textContent = percent + '%'; clearTimeout(saveT);
      saveT = setTimeout(() => sb.from('progress').upsert({ user_id: me.id, book_id: book.id, percent, cfi: loc.start.cfi, updated_at: new Date() }), 1500);
    });
    if (saved?.cfi) rend.display(saved.cfi);
  });
  $('#rprev').onclick = () => rend.prev(); $('#rnext').onclick = () => rend.next();
  $('#rclose').onclick = () => { box.hidden = true; document.fullscreenElement && document.exitFullscreen(); rend.destroy(); route(); };
}
boot();

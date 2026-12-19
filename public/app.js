import { html, render, useState, useEffect, useRef, useMemo } from '/vendor/htm-preact.js';
import { api, resizeToAvatar, mmss, faceFor, teamName } from './lib.js';
import { alarm, chime, blip, isMuted, setMuted } from './sound.js';

/* ------------------------------------------------------------------ state */
const S = { screen: 'boot', code: null, view: null, offset: 0, toast: null, flash: null, muted: isMuted(), connected: true, joinError: null };
const set = (patch) => { Object.assign(S, patch); draw(); };
const draw = () => render(html`<${App} />`, document.getElementById('app'));
let es = null;
let toastTimer = null;

function toast(msg) {
  clearTimeout(toastTimer);
  set({ toast: msg });
  toastTimer = setTimeout(() => set({ toast: null }), 3500);
}
const run = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message); } };
const post = (path, body) => api('POST', `/api/rooms/${S.code}/${path}`, body || {});

/* ------------------------------------------------------------- connection */
function disconnect() { es?.close(); es = null; }

function connect(code) {
  disconnect();
  es = new EventSource(`/api/rooms/${code}/events`);
  es.addEventListener('state', (e) => onState(JSON.parse(e.data)));
  es.addEventListener('kicked', () => { disconnect(); leave(true); toast('The host removed you from the room.'); });
  es.onopen = () => { if (!S.connected) set({ connected: true }); };
  es.onerror = async () => {
    if (S.connected) set({ connected: false });
    // EventSource retries by itself. If we were kicked or the room is gone, stop.
    try { await api('GET', `/api/rooms/${code}/state`); } catch (err) {
      if (err.status === 401 || err.status === 404) { disconnect(); leave(true); toast('You are no longer in that room.'); }
    }
  };
}

function onState(v) {
  const prev = S.view;
  const offset = v.now - Date.now();
  if (prev && prev.code === v.code) {
    if (v.phase === 'question' && prev.phase === 'explain') doAlarm('TIME!', 'Questions are open');
    else if (v.phase === 'decide' && prev.phase === 'question') doAlarm('TIME!', 'Make your call');
    else if (v.phase === 'reveal' && prev.phase !== 'reveal') chime();
    else if (v.phase === 'explain' && prev.phase !== 'explain') blip();
  }
  if (v.phase === 'lobby') { // a new game starts with empty forms, not last game's drafts
    try { for (const k of Object.keys(localStorage)) if (k.startsWith(`fc_draft_${v.code}_`)) localStorage.removeItem(k); } catch { /* ignore */ }
  }
  set({ view: v, offset, screen: 'room', connected: true });
}

let flashTimer = null;
function doAlarm(text, sub) {
  alarm();
  clearTimeout(flashTimer); // back-to-back alarms must not cut each other short
  set({ flash: { text, sub } });
  flashTimer = setTimeout(() => set({ flash: null }), 2600);
}

async function boot() {
  const code = (location.hash || '').replace('#', '').trim().toUpperCase();
  if (!code) {
    try {
      const me = await api('GET', '/api/me');
      if (me.room) { location.hash = me.room; return; }
    } catch { /* ignore */ }
    return set({ screen: 'home', code: null, view: null });
  }
  try {
    const v = await api('GET', `/api/rooms/${code}/state`);
    S.code = code;
    onState(v);
    connect(code);
  } catch (e) {
    if (e.status === 401) set({ screen: 'join', code, view: null });
    else { set({ screen: 'home', code: null }); toast(e.status === 404 ? `No room called ${code}.` : e.message); history.replaceState(null, '', location.pathname); }
  }
}

function leave(silent) {
  disconnect();
  api('POST', '/api/leave').catch(() => {}); // forget "my last room" so reloading / doesn't drag you back
  history.replaceState(null, '', location.pathname);
  set({ screen: 'home', code: null, view: null });
  void silent;
}
window.addEventListener('hashchange', boot);

try { navigator.wakeLock?.request('screen').catch(() => {}); } catch { /* optional */ }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    try { navigator.wakeLock?.request('screen').catch(() => {}); } catch { /* optional */ }
    if (S.code && S.screen === 'room') {
      // A phone that slept may have a dead stream: re-check we're still in, then reconnect if needed.
      api('GET', `/api/rooms/${S.code}/state`).then((v) => {
        onState(v);
        if (!es || es.readyState === EventSource.CLOSED) connect(S.code);
      }).catch((e) => {
        if (e.status === 401 || e.status === 404) { leave(true); toast('You are no longer in that room.'); }
      });
    }
  }
});

/* ---------------------------------------------------------------- helpers */
const playerOf = (v, id) => v.players.find((p) => p.id === id);
const meOf = (v) => playerOf(v, v.you);
const isHost = (v) => v.hostId === v.you;

function Avatar({ p, size = '', team }) {
  const f = faceFor(p.id);
  const cls = `avatar ${size} ${team ? p.team : ''}`;
  if (p.hasAvatar) return html`<img class=${cls} alt="" src=${`/avatar/${S.code}/${p.id}?v=${p.avatarV}`} />`;
  return html`<span class=${cls} style=${`background:${f.color}`} aria-hidden="true">${f.face}</span>`;
}

function useNow(ms = 200) {
  const [, tick] = useState(0);
  useEffect(() => { const i = setInterval(() => tick((x) => x + 1), ms); return () => clearInterval(i); }, [ms]);
  return Date.now() + S.offset;
}

const PHASE_TOTAL = { writing: 'writeSecs', explain: 'explainSecs', question: 'questionSecs', decide: 'decideSecs', reveal: 'revealSecs' };
function Timer({ v }) {
  const now = useNow();
  if (v.deadline == null) return null;
  const left = Math.max(0, v.deadline - now);
  const total = (v.settings[PHASE_TOTAL[v.phase]] || 1) * 1000;
  const frac = Math.min(1, left / total);
  const C = 2 * Math.PI * 40;
  return html`<div class=${`timer ${left < 10000 && v.phase !== 'reveal' ? 'low' : ''}`} role="timer" aria-label="time left" data-testid="timer">
    <svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" /><circle class="prog" cx="50" cy="50" r="40" stroke-dasharray=${C} stroke-dashoffset=${C * (1 - frac)} /></svg>
    <div class="t">${mmss(left)}</div>
  </div>`;
}

function Scores({ v }) {
  return html`<div class="score" data-testid="scores">
    <div class="r"><span>RED</span><span class="n" data-testid="score-red">${v.scores.red}</span></div>
    <div class="sep">VS</div>
    <div class="b"><span class="n" data-testid="score-blue">${v.scores.blue}</span><span>BLUE</span></div>
  </div>`;
}

// Skip carries the phase the host was looking at, so a double tap or a just-fired timer can't skip two phases.
let skipping = false;
const skip = (phase) => run(async () => {
  if (skipping) return;
  skipping = true;
  try { await post('skip', { phase }); } finally { skipping = false; }
});

function HostAway({ v }) {
  const host = playerOf(v, v.hostId);
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    setWaited(false);
    if (!host || host.connected || v.hostAway || v.hostId === v.you) return;
    const t = setTimeout(() => setWaited(true), 31_000);
    return () => clearTimeout(t);
  }, [v.hostId, host?.connected, v.hostAway, v.you]);
  if (!host || host.connected || v.hostId === v.you || (!v.hostAway && !waited)) return null;
  return html`<div class="card yellow row" data-testid="host-away"><span class="grow"><b>${host.name}</b> seems to have wandered off.</span>
    <button class="small" data-testid="claim-host" onClick=${run(() => post('claim-host'))}>👑 Take over</button></div>`;
}

function TopBar({ v }) {
  return html`<${HostAway} v=${v} /><div class="topbar">
    <span class="pill yellow">Room ${v.code}</span>
    <div class="row">
      ${!S.connected && html`<span class="pill pink">reconnecting…</span>`}
      <button class="tiny ghost" aria-label="toggle sound" onClick=${() => { setMuted(!S.muted); set({ muted: !S.muted }); }}>${S.muted ? '🔇' : '🔔'}</button>
      ${isHost(v) && v.deadline != null && html`<button class="tiny" data-testid="skip" onClick=${skip(v.phase)}>⏭ skip</button>`}
    </div>
  </div>`;
}

/* ------------------------------------------------------------ photo picker */
function PhotoPicker({ value, onChange, fallback }) {
  const input = useRef(null);
  const pick = run(async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    onChange(await resizeToAvatar(f));
    e.target.value = '';
  });
  return html`<div class="photo-pick">
    <label class="avatar lg" style=${value || !fallback ? '' : `background:${fallback.color}`} data-testid="photo-label">
      ${value ? html`<img src=${value} alt="your photo" class="avatar lg" style="border:0" />` : fallback ? fallback.face : '📸'}
      <input ref=${input} type="file" accept="image/*" capture="user" hidden data-testid="photo-input" onChange=${pick} />
    </label>
    <div class="row">
      <button type="button" class="tiny ghost" onClick=${() => input.current.click()}>${value ? 'Change photo' : 'Add a photo'}</button>
      ${value && html`<button type="button" class="tiny ghost" onClick=${() => onChange(null)}>Remove</button>`}
    </div>
  </div>`;
}

/* ------------------------------------------------------------------ home */
function Logo() {
  return html`<div class="logo"><div class="word">Fib<span>!</span> Club</div><p class="tag">Tell tall tales. Spot the porkies.</p></div>`;
}

function Home() {
  const [name, setName] = useState(localStorage.getItem('fc_name') || '');
  const [photo, setPhoto] = useState(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const fallback = useMemo(() => faceFor(name || 'x'), [name]);
  const go = (kind) => run(async () => {
    setBusy(true);
    try {
      localStorage.setItem('fc_name', name);
      const body = { name, ...(photo ? { avatar: photo } : {}) };
      const r = kind === 'create' ? await api('POST', '/api/rooms', body) : await api('POST', `/api/rooms/${code.toUpperCase()}/join`, body);
      if (r.photoSkipped) toast('Photo storage is full, so you are joining without a picture.');
      if (location.hash === `#${r.code}`) boot(); else location.hash = r.code;
    } finally { setBusy(false); }
  })();
  return html`<div class="stack">
    <${Logo} />
    <div class="card tilt-l stack">
      <${PhotoPicker} value=${photo} onChange=${setPhoto} fallback=${fallback} />
      <div><label class="field" for="nick">Your nickname</label>
        <input id="nick" data-testid="nickname" type="text" maxlength="20" autocomplete="off" placeholder="e.g. Honest Dave" value=${name} onInput=${(e) => setName(e.target.value)} /></div>
      <button class="big" data-testid="create" disabled=${busy || !name.trim()} onClick=${() => go('create')}>🎪 Host a new room</button>
    </div>
    <div class="card tilt-r yellow stack">
      <h3>…or join your mates</h3>
      <input class="code-input" data-testid="code" type="text" maxlength="4" placeholder="ABCD" autocapitalize="characters" autocomplete="off" value=${code} onInput=${(e) => setCode(e.target.value.toUpperCase())} />
      <button class="big mint" data-testid="join" disabled=${busy || !name.trim() || code.length !== 4} onClick=${() => go('join')}>🚪 Join room</button>
    </div>
  </div>`;
}

function Join() {
  const [name, setName] = useState(localStorage.getItem('fc_name') || '');
  const [photo, setPhoto] = useState(null);
  const [busy, setBusy] = useState(false);
  const fallback = useMemo(() => faceFor(name || 'x'), [name]);
  const submit = run(async () => {
    setBusy(true);
    try {
      localStorage.setItem('fc_name', name);
      const r = await api('POST', `/api/rooms/${S.code}/join`, { name, ...(photo ? { avatar: photo } : {}) });
      if (r.photoSkipped) toast('Photo storage is full, so you are joining without a picture.');
      await boot();
    } finally { setBusy(false); }
  });
  return html`<div class="stack">
    <${Logo} />
    <div class="card stack">
      <h2>Joining room <span class="rainbow">${S.code}</span></h2>
      <${PhotoPicker} value=${photo} onChange=${setPhoto} fallback=${fallback} />
      <div><label class="field" for="nick">Your nickname</label>
        <input id="nick" data-testid="nickname" type="text" maxlength="20" autocomplete="off" placeholder="e.g. Suspicious Sue" value=${name} onInput=${(e) => setName(e.target.value)} /></div>
      <button class="big mint" data-testid="join-room" disabled=${busy || !name.trim()} onClick=${submit}>🚪 Get in</button>
      <button class="ghost" onClick=${() => leave()}>← Back</button>
    </div>
  </div>`;
}

/* ----------------------------------------------------------------- lobby */
function Stepper({ label, value, step, min = 5, max = 900, onChange, id }) {
  return html`<div class="stepper"><span>${label}</span><span class="ctl">
    <button class="tiny" aria-label=${`less ${label}`} disabled=${value <= min} onClick=${() => onChange(Math.max(min, value - step))}>−</button>
    <output data-testid=${id}>${mmss(value * 1000)}</output>
    <button class="tiny" aria-label=${`more ${label}`} disabled=${value >= max} onClick=${() => onChange(Math.min(max, value + step))}>+</button>
  </span></div>`;
}
function Toggle({ label, on, onChange, id }) {
  return html`<div class="toggle"><span>${label}</span><button class=${`tiny ${on ? 'on' : ''}`} data-testid=${id} onClick=${() => onChange(!on)}>${on ? 'ON' : 'OFF'}</button></div>`;
}

function EditMe({ v, close }) {
  const me = meOf(v);
  const [name, setName] = useState(me.name);
  const [photo, setPhoto] = useState(undefined); // undefined = unchanged, null = remove
  const shown = photo === undefined ? (me.hasAvatar ? `/avatar/${S.code}/${me.id}?v=${me.avatarV}` : null) : photo;
  const save = run(async () => {
    const body = { name };
    if (photo !== undefined) body.avatar = photo;
    await post('profile', body);
    close();
  });
  return html`<div class="card stack">
    <${PhotoPicker} value=${shown} onChange=${setPhoto} fallback=${faceFor(me.id)} />
    <input type="text" maxlength="20" data-testid="edit-name" value=${name} onInput=${(e) => setName(e.target.value)} />
    <div class="row"><button class="grow mint" data-testid="save-profile" disabled=${!name.trim()} onClick=${save}>Save</button><button class="ghost" onClick=${close}>Cancel</button></div>
  </div>`;
}

function Lobby({ v }) {
  const [editing, setEditing] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const me = meOf(v);
  const host = isHost(v);
  const link = `${location.origin}/#${v.code}`;
  const st = v.settings;
  const setS = run((patch) => post('settings', patch));
  const canStart = v.players.some((p) => p.team === 'red') && v.players.some((p) => p.team === 'blue');
  const team = (t) => v.players.filter((p) => p.team === t);
  const copy = run(async () => { await navigator.clipboard.writeText(link); toast('Link copied. Go forth and invite.'); });
  const renderTeam = (t) => html`<div class=${`team ${t}`} data-testid=${`team-${t}`}>
    <h3><span>${t === 'red' ? '🔴 Red' : '🔵 Blue'}</span><span class=${`pill ${t}`}>${team(t).length}</span></h3>
    ${team(t).map((p) => html`<div class=${`pl ${p.id === v.you ? 'me' : ''} ${p.connected ? '' : 'off'}`} key=${p.id} data-testid="player">
      <${Avatar} p=${p} size="sm" />
      <span class="name">${p.id === v.hostId ? html`<span class="crown">👑 </span>` : ''}${p.name}</span>
      ${host && p.id !== v.you && html`<button class="tiny ghost" aria-label=${`kick ${p.name}`} onClick=${run(() => post('kick', { playerId: p.id }))}>✕</button>`}
      <span class="dot" title=${p.connected ? 'online' : 'away'}></span>
    </div>`)}
    ${me.team !== t && html`<button class="small ghost" style="margin-top:8px;width:100%" data-testid=${`join-${t}`} onClick=${run(() => post('team', { team: t }))}>Switch to ${teamName(t)}</button>`}
  </div>`;
  return html`<div class="stack">
    <${TopBar} v=${v} />
    <div class="row" style="justify-content:space-between">
      <div><h2>The lobby</h2><p class="muted">Pick a side. Bring snacks.</p></div>
      <div class="roomcode"><small>ROOM CODE</small><strong data-testid="room-code">${v.code}</strong></div>
    </div>
    <div class="row wrap"><button class="small" onClick=${copy}>🔗 Copy invite link</button><button class="small ghost" data-testid="edit-me" onClick=${() => setEditing(!editing)}>✏️ Edit me</button><button class="small ghost" onClick=${() => leave()}>Leave</button></div>
    ${editing && html`<${EditMe} v=${v} close=${() => setEditing(false)} />`}
    <div class="teams">${renderTeam('red')}${renderTeam('blue')}</div>
    ${host ? html`<div class="card stack">
      <button class="small ghost" data-testid="toggle-settings" onClick=${() => setShowSettings(!showSettings)}>⚙️ Game settings ${showSettings ? '▲' : '▼'}</button>
      ${showSettings && html`<div>
        <${Stepper} id="set-write" label="✍️ Writing time" value=${st.writeSecs} step=${15} onChange=${(x) => setS({ writeSecs: x })} />
        <${Stepper} id="set-explain" label="🎤 Explain time" value=${st.explainSecs} step=${5} onChange=${(x) => setS({ explainSecs: x })} />
        <${Stepper} id="set-question" label="🕵️ Question time" value=${st.questionSecs} step=${30} onChange=${(x) => setS({ questionSecs: x })} />
        <${Stepper} id="set-decide" label="🤔 Decision time" value=${st.decideSecs} step=${5} onChange=${(x) => setS({ decideSecs: x })} />
        <${Toggle} id="set-spicy" label="🌶️ Spicy ideas" on=${st.spicy} onChange=${(x) => setS({ spicy: x })} />
        <${Toggle} id="set-late" label="🚪 Allow late joiners" on=${st.allowLate} onChange=${(x) => setS({ allowLate: x })} />
      </div>`}
      <button class="big mint" data-testid="start" disabled=${!canStart} onClick=${run(() => post('start'))}>${canStart ? '🚀 Start the game' : 'Need a player on each team'}</button>
    </div>` : html`<div class="card yellow center"><b>Waiting for ${playerOf(v, v.hostId)?.name || 'the host'} to start…</b></div>`}
  </div>`;
}

/* --------------------------------------------------------------- writing */
function Writing({ v }) {
  const key = `fc_draft_${v.code}_${v.you}`;
  const blank = () => ['', '', '', ''];
  const initial = () => {
    if (v.mine) return [v.mine.filter((s) => s.truth), v.mine.filter((s) => !s.truth)].flat().map((s) => s.text);
    try { const d = JSON.parse(localStorage.getItem(key)); if (Array.isArray(d) && d.length === 4) return d; } catch { /* none */ }
    return blank();
  };
  const [slots, setSlots] = useState(initial);
  const [ideas, setIdeas] = useState([]);
  const [saved, setSaved] = useState(!!v.mine);
  const [busy, setBusy] = useState(false);
  const loadIdeas = run(async () => setIdeas((await api('GET', `/api/rooms/${v.code}/suggestions`)).items));
  useEffect(() => { loadIdeas(); }, []);
  const edit = (i, text) => {
    const next = slots.map((s, j) => (j === i ? text : s));
    setSlots(next);
    setSaved(false);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* ignore */ }
  };
  const useIdea = (text) => {
    const target = slots[2].trim() === '' ? 2 : slots[3].trim() === '' ? 3 : 3;
    edit(target, text);
  };
  const ready = slots.every((s) => s.trim());
  const submit = run(async () => {
    setBusy(true);
    try {
      await post('statements', { items: slots.map((text, i) => ({ text, truth: i < 2 })) });
      setSaved(true);
      try { localStorage.removeItem(key); } catch { /* ignore */ }
    } finally { setBusy(false); }
  });
  const kinds = [['truth', 'Truth #1', 'Something true about you that sounds fake'], ['truth', 'Truth #2', 'Another true thing. Make it weird.'], ['fib', 'Fib #1', 'A lie so smooth it could be butter'], ['fib', 'Fib #2', 'Your most committed fib']];
  return html`<div class="stack">
    <${TopBar} v=${v} />
    <div class="headline"><${Timer} v=${v} /><div class="grow"><h2>Write your tales</h2><p class="muted">2 truths + 2 fibs. Make them all sound equally unlikely.</p></div></div>
    <div class="card pink stack">
      <div class="row" style="justify-content:space-between"><h3>🎲 Fib starters</h3><button class="tiny" data-testid="shuffle" onClick=${loadIdeas}>Shuffle</button></div>
      ${ideas.map((t) => html`<button class="idea" key=${t} data-testid="idea" onClick=${() => useIdea(t)}>${t}</button>`)}
      <p class="muted" style="font-size:.85rem">Tap one to drop it into a fib slot, then make it your own (or true. We won't tell).</p>
    </div>
    ${kinds.map(([kind, label, ph], i) => html`<div class=${`slot ${kind}`} key=${i}>
      <span class=${`badge tag ${kind}`}>${label}</span>
      <textarea data-testid=${`slot-${i}`} maxlength="160" placeholder=${ph} value=${slots[i]} onInput=${(e) => edit(i, e.target.value)}></textarea>
      <span class="count">${slots[i].length}/160</span>
    </div>`)}
    <button class="big mint" data-testid="submit-statements" disabled=${!ready || busy || saved} onClick=${submit}>${saved ? '✅ Locked in (edit to resubmit)' : '🔒 Lock it in'}</button>
    <div class="card"><h3>Who's done</h3><div class="chips" style="margin-top:8px">
      ${v.players.map((p) => html`<span class=${`chip ${p.submitted ? 'done' : ''}`} key=${p.id}><${Avatar} p=${p} size="sm" />${p.name} ${p.submitted ? '✓' : '…'}</span>`)}
    </div></div>
  </div>`;
}

/* ------------------------------------------------------------------ turn */
function LieMeter() {
  return html`<svg class="meter" viewBox="0 0 150 82" aria-hidden="true">
    <path d="M10 75 A65 65 0 0 1 140 75" fill="#fff" stroke="#1d1235" stroke-width="4" />
    <path d="M18 75 A57 57 0 0 1 48 28" fill="none" stroke="#4fe3b0" stroke-width="10" />
    <path d="M102 28 A57 57 0 0 1 132 75" fill="none" stroke="#ff9ed1" stroke-width="10" />
    <g class="needle"><line x1="75" y1="75" x2="75" y2="20" stroke="#1d1235" stroke-width="4" stroke-linecap="round" /></g>
    <circle cx="75" cy="75" r="7" fill="#1d1235" />
  </svg>`;
}

function Turn({ v }) {
  const t = v.turn;
  const presenter = playerOf(v, t.playerId) || { id: t.playerId, name: 'Someone', team: t.team };
  const me = meOf(v);
  const iPresent = t.playerId === v.you;
  const iGuess = me.team === t.guessTeam;
  const reveal = v.phase === 'reveal';
  // A double tap can land after the vote closed (409): that's harmless, so say nothing.
  const call = async (choice) => { try { await post('vote', { choice }); } catch (e) { if (e.status !== 409) toast(e.message); } };
  const r = t.result;
  const phaseTitle = { explain: 'The telling', question: 'Grill time', decide: 'Make the call', reveal: 'The truth, revealed' }[v.phase];
  return html`<div class="stack">
    <${TopBar} v=${v} />
    <${Scores} v=${v} />
    <div class="headline"><${Timer} v=${v} />
      <div class="grow">
        <span class=${`pill ${t.team}`}>${t.tiebreak ? '⚡ Tie-break' : `Round ${t.round}/${t.totalRounds}`}</span>
        <h2 data-testid="phase-title" style="margin-top:6px">${phaseTitle}</h2>
      </div>
    </div>
    <div class=${`card ${t.team} stack`}>
      <div class="row"><${Avatar} p=${presenter} size="lg" team=${true} />
        <div class="grow"><b data-testid="presenter-name" style="font-size:1.2rem">${presenter.name}${iPresent ? ' (you!)' : ''}</b><div class="muted">${teamName(t.team)} team is on the spot</div></div></div>
      <div class="card stmt" data-testid="statement">${t.text}</div>
      ${(iPresent || reveal) && t.truth !== undefined && html`<div class="center"><span class=${`badge ${t.truth ? 'truth' : 'fib'}`} data-testid="answer">${t.truth ? '😇 THIS IS TRUE' : '🤥 THIS IS A FIB'}</span></div>`}
    </div>

    ${v.phase === 'explain' && html`<div class="card yellow center"><b data-testid="hint">${iPresent ? 'Sell it! Tell the story. Straight face.' : iGuess ? `Listen closely. ${presenter.name} is spinning a yarn.` : `Your teammate ${presenter.name} is on stage. Look innocent.`}</b></div>`}
    ${v.phase === 'question' && html`<div class="card yellow center"><b data-testid="hint">${iPresent ? 'Defend your tale. Do not crack.' : iGuess ? 'Grill them! Ask anything. Out loud. In person.' : 'No hints, no winking. Stay out of it.'}</b></div>`}

    ${v.phase === 'decide' && (iGuess ? html`<div class="stack">
      <${LieMeter} />
      <div class="vote">
        <button class=${`mint ${t.yourVote === 'truth' ? 'picked' : ''}`} data-testid="vote-truth" onClick=${() => call('truth')}>😇 TRUTH<small>I believe them</small></button>
        <button class=${`pink ${t.yourVote === 'lie' ? 'picked' : ''}`} data-testid="vote-lie" onClick=${() => call('lie')}>🤥 FIB<small>Pants on fire</small></button>
      </div>
      <p class="center muted" data-testid="vote-count">${t.votesIn}/${t.eligible} on your team have voted. Majority wins; a tie scores nothing.</p>
    </div>` : html`<div class="card yellow center"><b data-testid="hint">${teamName(t.guessTeam)} team is deciding… ${t.votesIn}/${t.eligible} voted</b></div>`)}

    ${reveal && r && html`<div class=${`card ${r.correct ? 'mint' : 'pink'} center stack`} data-testid="result">
      <div class="banner">${r.guess === null ? '🤷 No decision. No point.' : r.correct ? `🎉 ${teamName(r.guessTeam)} got it!` : `😈 ${teamName(r.guessTeam)} got fooled!`}</div>
      <div>${r.guess ? `They said ${r.guess === 'truth' ? 'TRUTH' : 'FIB'} (${r.truthVotes} truth / ${r.lieVotes} fib).` : `Votes: ${r.truthVotes} truth / ${r.lieVotes} fib.`}</div>
      ${t.tiebreak && html`<div><b>${teamName(v.winner)} wins the tie-break!</b></div>`}
    </div>`}
  </div>`;
}

/* -------------------------------------------------------------- finished */
function Confetti() {
  const bits = useMemo(() => Array.from({ length: 36 }, (_, i) => ({ left: (i * 37) % 100, delay: (i % 9) * 0.3, dur: 3 + (i % 5) * 0.7, color: ['#ff5a64', '#3f7bff', '#ffd23f', '#4fe3b0', '#ff9ed1'][i % 5] })), []);
  return html`<div class="confetti" aria-hidden="true">${bits.map((b) => html`<i style=${`left:${b.left}%;background:${b.color};animation-duration:${b.dur}s;animation-delay:${b.delay}s`}></i>`)}</div>`;
}

function Finished({ v }) {
  const w = v.winner;
  const mine = meOf(v)?.team === w;
  return html`<div class="stack">
    <${TopBar} v=${v} />
    ${w && html`<${Confetti} />`}
    <div class=${`card ${w || 'yellow'} center stack`}>
      <div class="winner" data-testid="winner">${w ? `${teamName(w)} team wins!` : 'Nobody wrote anything. Nobody wins.'}</div>
      <div>${w ? (mine ? '🏆 Glorious. Gloat responsibly.' : '🫠 Sore losers make the best fibbers.') : '🤷'}</div>
      ${v.tiebreak && html`<span class="pill yellow" style="align-self:center">Decided by a sudden-death tie-break</span>`}
    </div>
    <${Scores} v=${v} />
    <div class="teams">${['red', 'blue'].map((t) => html`<div class=${`team ${t}`} key=${t}><h3>${teamName(t)}</h3>${v.players.filter((p) => p.team === t).map((p) => html`<div class="pl" key=${p.id}><${Avatar} p=${p} size="sm" /><span class="name">${p.name}</span></div>`)}</div>`)}</div>
    ${isHost(v) ? html`<button class="big mint" data-testid="again" onClick=${run(() => post('again'))}>🔁 Play again</button>` : html`<div class="card yellow center"><b>Waiting for the host to start another round…</b></div>`}
    <button class="ghost" onClick=${() => leave()}>Leave room</button>
  </div>`;
}

/* ------------------------------------------------------------------ root */
function RoomView({ v }) {
  if (v.phase === 'lobby') return html`<${Lobby} v=${v} />`;
  if (v.phase === 'writing') return html`<${Writing} v=${v} />`;
  if (v.phase === 'finished') return html`<${Finished} v=${v} />`;
  if (v.turn) return html`<${Turn} v=${v} />`;
  return html`<div class="boot">…</div>`;
}

function App() {
  let body;
  if (S.screen === 'home') body = html`<${Home} />`;
  else if (S.screen === 'join') body = html`<${Join} />`;
  else if (S.screen === 'room' && S.view) body = html`<${RoomView} v=${S.view} />`;
  else body = html`<p class="boot">Warming up the fibs…</p>`;
  return html`<main data-screen=${S.screen} data-phase=${S.view?.phase || ''}>
    ${body}
    ${S.flash && html`<div class="alarm" role="alert" data-testid="alarm"><div>${S.flash.text}<small>${S.flash.sub}</small></div></div>`}
    ${S.toast && html`<div class="toast" role="status">${S.toast}</div>`}
  </main>`;
}

document.getElementById('app').textContent = ''; // drop the static loading text
draw();
boot();

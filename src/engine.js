// Pure game engine. No I/O, no timers: every function takes `now` (ms) and a ctx
// ({ rng, isPresent }) and mutates the room object it is given.

export class EngineError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const TEAMS = ['red', 'blue'];
export const other = (t) => (t === 'red' ? 'blue' : 'red');

export const DEFAULT_SETTINGS = Object.freeze({
  writeSecs: 90,
  explainSecs: 30,
  questionSecs: 180,
  decideSecs: 30,
  revealSecs: 10,
  spicy: true,
  allowLate: false,
});

const SECS_KEYS = ['writeSecs', 'explainSecs', 'questionSecs', 'decideSecs', 'revealSecs'];
export const MAX_NAME = 20;
export const MAX_STATEMENT = 160;

const defaultCtx = { rng: Math.random, isPresent: () => true };
const withCtx = (ctx) => ({ ...defaultCtx, ...(ctx || {}) });

export function shuffle(arr, rng = Math.random) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const pick = (arr, rng) => arr[Math.floor(rng() * arr.length)];

export function cleanName(name) {
  const n = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  if (!n) throw new EngineError('bad_name', 'Pick a nickname first.');
  return n;
}

export function newRoom({ code, hostId, now, settings }) {
  return {
    code,
    createdAt: now,
    hostId,
    settings: { ...DEFAULT_SETTINGS, ...(settings || {}) },
    phase: 'lobby', // lobby | writing | explain | question | decide | reveal | finished
    deadline: null,
    players: [],
    scores: { red: 0, blue: 0 },
    plan: [],
    turnIndex: -1,
    turn: null,
    tiebreak: false,
    winner: null,
    skipped: [],
  };
}

const find = (room, id) => room.players.find((p) => p.id === id);
const mustFind = (room, id) => {
  const p = find(room, id);
  if (!p) throw new EngineError('no_player', 'You are not in this room.', 401);
  return p;
};
const mustHost = (room, id) => {
  mustFind(room, id);
  if (room.hostId !== id) throw new EngineError('not_host', 'Only the host can do that.', 403);
};
const teamPlayers = (room, team) => room.players.filter((p) => p.team === team);

export function addPlayer(room, { id, tokenHash, name }, ctx) {
  const { rng } = withCtx(ctx);
  if (room.phase !== 'lobby' && !room.settings.allowLate) {
    throw new EngineError('started', 'This game has already started.', 409);
  }
  const red = teamPlayers(room, 'red').length;
  const blue = teamPlayers(room, 'blue').length;
  const team = red === blue ? pick(TEAMS, rng) : red < blue ? 'red' : 'blue';
  const player = {
    id,
    tokenHash,
    name: cleanName(name),
    team,
    avatarV: 0,
    statements: null,
  };
  room.players.push(player);
  return player;
}

export function setProfile(room, pid, { name }) {
  const p = mustFind(room, pid);
  if (name !== undefined) p.name = cleanName(name);
  return p;
}

export function markAvatar(room, pid, has) {
  const p = mustFind(room, pid);
  p.avatarV = has ? (p.avatarV || 0) + 1 : 0;
  p.hasAvatar = !!has;
}

export function setTeam(room, pid, team) {
  const p = mustFind(room, pid);
  if (!TEAMS.includes(team)) throw new EngineError('bad_team', 'Red or blue only.');
  if (room.phase !== 'lobby') throw new EngineError('locked', 'Teams are locked once the game starts.', 409);
  p.team = team;
}

export function updateSettings(room, pid, patch) {
  mustHost(room, pid);
  if (room.phase !== 'lobby') throw new EngineError('locked', 'Settings are locked once the game starts.', 409);
  const next = { ...room.settings };
  for (const k of SECS_KEYS) {
    if (patch[k] === undefined) continue;
    const v = Number(patch[k]);
    if (!Number.isFinite(v) || v < 1 || v > 3600) {
      throw new EngineError('bad_setting', `${k} must be between 1 and 3600 seconds.`);
    }
    next[k] = Math.round(v);
  }
  for (const k of ['spicy', 'allowLate']) {
    if (patch[k] !== undefined) next[k] = !!patch[k];
  }
  room.settings = next;
}

export function kick(room, pid, targetId, now, ctx) {
  mustHost(room, pid);
  if (targetId === pid) throw new EngineError('bad_kick', 'You cannot kick yourself.');
  const i = room.players.findIndex((p) => p.id === targetId);
  if (i === -1) throw new EngineError('no_player', 'No such player.', 404);
  room.players.splice(i, 1);
  // If the presenter was kicked mid-turn, skip the turn. If a voter left, re-check.
  if (room.turn && room.turn.playerId === targetId && ['explain', 'question', 'decide'].includes(room.phase)) {
    room.skipped.push({ round: room.turn.round, playerId: targetId, reason: 'kicked' });
    if (room.turn.tiebreak) {
      pickTiebreak(room, now, withCtx(ctx));
    } else {
      nextTurn(room, now, withCtx(ctx));
    }
  } else if (room.phase === 'writing') {
    maybeFinishWriting(room, now, withCtx(ctx));
  } else if (room.phase === 'decide') {
    maybeResolve(room, now, withCtx(ctx));
  }
}

export function startGame(room, pid, now) {
  mustHost(room, pid);
  if (room.phase !== 'lobby') throw new EngineError('bad_phase', 'Game already started.', 409);
  if (!teamPlayers(room, 'red').length || !teamPlayers(room, 'blue').length) {
    throw new EngineError('need_teams', 'Both teams need at least one player.', 409);
  }
  for (const p of room.players) p.statements = null;
  room.scores = { red: 0, blue: 0 };
  room.plan = [];
  room.turnIndex = -1;
  room.turn = null;
  room.tiebreak = false;
  room.winner = null;
  room.skipped = [];
  room.phase = 'writing';
  room.deadline = now + room.settings.writeSecs * 1000;
}

export function validateStatements(items) {
  if (!Array.isArray(items) || items.length !== 4) {
    throw new EngineError('bad_statements', 'Exactly 4 statements please: 2 truths and 2 fibs.');
  }
  const out = items.map((it) => ({
    text: String(it?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_STATEMENT),
    truth: !!it?.truth,
  }));
  if (out.some((s) => !s.text)) throw new EngineError('bad_statements', 'Every statement needs some words.');
  const truths = out.filter((s) => s.truth).length;
  if (truths !== 2) throw new EngineError('bad_statements', 'You need exactly 2 truths and 2 fibs.');
  return out;
}

export function submitStatements(room, pid, items, now, ctx) {
  const p = mustFind(room, pid);
  if (room.phase !== 'writing') throw new EngineError('bad_phase', 'Not the writing phase.', 409);
  p.statements = validateStatements(items);
  maybeFinishWriting(room, now, withCtx(ctx));
}

function maybeFinishWriting(room, now, ctx) {
  if (room.phase !== 'writing') return;
  const needed = room.players.filter((p) => !p.statements && ctx.isPresent(p));
  if (needed.length === 0) endWriting(room, now, ctx);
}

function endWriting(room, now, ctx) {
  const { rng } = ctx;
  const presenters = {};
  for (const t of TEAMS) presenters[t] = shuffle(teamPlayers(room, t).filter((p) => p.statements), rng);
  const rounds = Math.max(presenters.red.length, presenters.blue.length);
  const order = {};
  const plan = [];
  for (let k = 0; k < rounds; k++) {
    for (const team of TEAMS) {
      const list = presenters[team];
      if (!list.length) continue;
      const p = list[k % list.length];
      const occurrence = Math.floor(k / list.length);
      order[p.id] ||= shuffle([0, 1, 2, 3], rng);
      plan.push({ team, playerId: p.id, stmtIdx: order[p.id][occurrence % 4] });
    }
  }
  room.plan = plan;
  room.turnIndex = -1;
  if (!plan.length) {
    room.phase = 'finished';
    room.deadline = null;
    room.winner = null;
    return;
  }
  nextTurn(room, now, ctx);
}

function startTurn(room, now, { team, playerId, stmtIdx, tiebreak, round }) {
  const p = find(room, playerId);
  const st = p.statements[stmtIdx];
  room.turn = {
    team,
    playerId,
    stmtIdx,
    text: st.text,
    truth: st.truth,
    tiebreak,
    round,
    votes: {},
    result: null,
  };
  room.phase = 'explain';
  room.deadline = now + room.settings.explainSecs * 1000;
}

function nextTurn(room, now, ctx) {
  for (;;) {
    room.turnIndex++;
    if (room.turnIndex >= room.plan.length) return finishRounds(room, now, ctx);
    const entry = room.plan[room.turnIndex];
    const p = find(room, entry.playerId);
    if (!p || !p.statements) {
      room.skipped.push({ round: room.turnIndex + 1, playerId: entry.playerId, reason: 'gone' });
      continue;
    }
    if (!ctx.isPresent(p)) {
      room.skipped.push({ round: room.turnIndex + 1, playerId: entry.playerId, reason: 'absent' });
      continue;
    }
    return startTurn(room, now, { ...entry, tiebreak: false, round: room.turnIndex + 1 });
  }
}

function finishRounds(room, now, ctx) {
  if (room.scores.red !== room.scores.blue) {
    room.winner = room.scores.red > room.scores.blue ? 'red' : 'blue';
    room.phase = 'finished';
    room.deadline = null;
    room.turn = null;
    return;
  }
  pickTiebreak(room, now, ctx);
}

function pickTiebreak(room, now, ctx) {
  const { rng } = ctx;
  const candidates = TEAMS.filter((t) => teamPlayers(room, t).some((p) => p.statements));
  if (!candidates.length) {
    room.phase = 'finished';
    room.deadline = null;
    room.winner = null;
    room.turn = null;
    return;
  }
  const team = pick(candidates, rng);
  const present = teamPlayers(room, team).filter((p) => p.statements);
  const player = pick(present.filter((p) => ctx.isPresent(p)).length ? present.filter((p) => ctx.isPresent(p)) : present, rng);
  const used = new Set(room.plan.filter((e) => e.playerId === player.id).map((e) => e.stmtIdx));
  const fresh = [0, 1, 2, 3].filter((i) => !used.has(i));
  const stmtIdx = pick(fresh.length ? fresh : [0, 1, 2, 3], rng);
  room.tiebreak = true;
  startTurn(room, now, { team, playerId: player.id, stmtIdx, tiebreak: true, round: room.plan.length + 1 });
}

export function eligibleVoters(room, ctx) {
  if (!room.turn) return [];
  const gt = other(room.turn.team);
  return teamPlayers(room, gt).filter((p) => ctx.isPresent(p) || p.id in room.turn.votes);
}

export function vote(room, pid, choice, now, ctx) {
  const c = withCtx(ctx);
  const p = mustFind(room, pid);
  if (room.phase !== 'decide') throw new EngineError('bad_phase', 'Voting is not open.', 409);
  if (p.team !== other(room.turn.team)) throw new EngineError('not_guesser', 'Your team is not guessing this round.', 403);
  if (choice !== 'truth' && choice !== 'lie') throw new EngineError('bad_vote', 'Truth or lie?');
  room.turn.votes[pid] = choice;
  maybeResolve(room, now, c);
}

function maybeResolve(room, now, ctx) {
  if (room.phase !== 'decide') return;
  const voters = eligibleVoters(room, ctx);
  if (voters.length === 0 || voters.every((p) => p.id in room.turn.votes)) resolveVote(room, now);
}

function resolveVote(room, now) {
  const t = room.turn;
  const guessTeam = other(t.team);
  const valid = Object.entries(t.votes).filter(([id]) => find(room, id)?.team === guessTeam);
  const truthVotes = valid.filter(([, v]) => v === 'truth').length;
  const lieVotes = valid.filter(([, v]) => v === 'lie').length;
  const guess = truthVotes > lieVotes ? 'truth' : lieVotes > truthVotes ? 'lie' : null;
  const correct = guess !== null && (guess === 'truth') === t.truth;
  t.result = { guess, correct, truthVotes, lieVotes, guessTeam };
  if (t.tiebreak) {
    room.winner = correct ? guessTeam : t.team;
  } else if (correct) {
    room.scores[guessTeam]++;
  }
  room.phase = 'reveal';
  room.deadline = now + room.settings.revealSecs * 1000;
}

/** Advance whatever phase is due. Returns true if anything changed. */
export function tick(room, now, ctx) {
  const c = withCtx(ctx);
  if (room.deadline == null || now < room.deadline) return false;
  switch (room.phase) {
    case 'writing':
      endWriting(room, now, c);
      break;
    case 'explain':
      room.phase = 'question';
      room.deadline = now + room.settings.questionSecs * 1000;
      break;
    case 'question':
      room.phase = 'decide';
      room.deadline = now + room.settings.decideSecs * 1000;
      break;
    case 'decide':
      resolveVote(room, now);
      break;
    case 'reveal':
      if (room.turn.tiebreak) {
        room.phase = 'finished';
        room.deadline = null;
      } else {
        nextTurn(room, now, c);
      }
      break;
    default:
      return false;
  }
  return true;
}

/** Host fast-forwards the current phase. */
export function hostSkip(room, pid, now, ctx) {
  mustHost(room, pid);
  if (room.deadline == null) throw new EngineError('bad_phase', 'Nothing to skip.', 409);
  room.deadline = now;
  tick(room, now, ctx);
}

export function playAgain(room, pid) {
  mustHost(room, pid);
  if (room.phase !== 'finished') throw new EngineError('bad_phase', 'The game is not over yet.', 409);
  room.phase = 'lobby';
  room.deadline = null;
  room.scores = { red: 0, blue: 0 };
  room.plan = [];
  room.turnIndex = -1;
  room.turn = null;
  room.tiebreak = false;
  room.winner = null;
  room.skipped = [];
  for (const p of room.players) p.statements = null;
}

/** Per-player view: strips secrets (token hashes, other people's statements, the answer). */
export function viewFor(room, pid, now, ctx, presence = () => true) {
  const c = withCtx(ctx);
  const me = find(room, pid);
  const t = room.turn;
  const revealed = room.phase === 'reveal' || room.phase === 'finished';
  let turn = null;
  if (t) {
    const guessTeam = other(t.team);
    const eligible = room.phase === 'decide' ? eligibleVoters(room, c).map((p) => p.id) : [];
    turn = {
      team: t.team,
      playerId: t.playerId,
      text: t.text,
      tiebreak: t.tiebreak,
      round: t.round,
      totalRounds: room.plan.length,
      guessTeam,
      truth: me && (me.id === t.playerId || revealed) ? t.truth : undefined,
      votesIn: Object.keys(t.votes).filter((id) => find(room, id)?.team === guessTeam).length,
      eligible: eligible.length,
      yourVote: t.votes[pid] ?? null,
      votes: revealed ? { ...t.votes } : undefined,
      result: t.result || undefined,
    };
  }
  return {
    now,
    code: room.code,
    you: pid,
    hostId: room.hostId,
    settings: room.settings,
    phase: room.phase,
    deadline: room.deadline,
    scores: room.scores,
    winner: room.winner,
    tiebreak: room.tiebreak,
    skipped: room.skipped,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      team: p.team,
      hasAvatar: !!p.hasAvatar,
      avatarV: p.avatarV || 0,
      connected: presence(p),
      submitted: !!p.statements,
    })),
    mine: me?.statements || null,
    turn,
  };
}

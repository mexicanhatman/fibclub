import { describe, it, expect } from 'vitest';
import * as E from '../src/engine.js';

// deterministic rng (mulberry32)
const seeded = (seed = 1) => () => {
  seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const items = (tag = 'x') => [
  { text: `${tag} truth 1`, truth: true },
  { text: `${tag} truth 2`, truth: true },
  { text: `${tag} fib 1`, truth: false },
  { text: `${tag} fib 2`, truth: false },
];

function lobby(names = ['Ann', 'Bob', 'Cy', 'Di'], ctx = { rng: seeded(7) }) {
  const room = E.newRoom({ code: 'ABCD', hostId: 'p0', now: 0 });
  names.forEach((n, i) => E.addPlayer(room, { id: `p${i}`, tokenHash: `h${i}`, name: n }, ctx));
  return { room, ctx };
}

function started(opts) {
  const { room, ctx } = lobby(opts?.names, opts?.ctx);
  if (opts?.teams) opts.teams.forEach((t, i) => (room.players[i].team = t));
  else ['red', 'blue', 'red', 'blue'].slice(0, room.players.length).forEach((t, i) => (room.players[i].team = t));
  E.startGame(room, 'p0', 0);
  return { room, ctx };
}

function everyoneWrites(room, now, ctx) {
  for (const p of room.players) if (room.phase === 'writing') E.submitStatements(room, p.id, items(p.id), now, ctx);
}

const runToDecide = (room, ctx, t = 1000) => {
  room.deadline = t; E.tick(room, t, ctx); // explain -> question
  room.deadline = t; E.tick(room, t, ctx); // question -> decide
};

describe('lobby', () => {
  it('auto-balances teams', () => {
    const { room } = lobby(['a', 'b', 'c', 'd', 'e', 'f']);
    const red = room.players.filter((p) => p.team === 'red').length;
    expect(red).toBe(3);
  });

  it('puts an odd player on a side and keeps the difference at most 1', () => {
    const { room } = lobby(['a', 'b', 'c', 'd', 'e']);
    const red = room.players.filter((p) => p.team === 'red').length;
    expect(Math.abs(red - (5 - red))).toBe(1);
  });

  it('trims and requires nicknames', () => {
    expect(E.cleanName('  Bob   the  Builder ')).toBe('Bob the Builder');
    expect(() => E.cleanName('   ')).toThrow(/nickname/);
    expect(E.cleanName('x'.repeat(50))).toHaveLength(E.MAX_NAME);
  });

  it('lets players switch team in the lobby only', () => {
    const { room, ctx } = lobby();
    E.setTeam(room, 'p1', 'red');
    expect(room.players[1].team).toBe('red');
    expect(() => E.setTeam(room, 'p1', 'green')).toThrow();
    room.players.forEach((p, i) => (p.team = i % 2 ? 'blue' : 'red'));
    E.startGame(room, 'p0', 0);
    expect(() => E.setTeam(room, 'p1', 'red')).toThrow(/locked/);
    void ctx;
  });

  it('only the host edits settings, with validation, and only in the lobby', () => {
    const { room } = lobby();
    expect(() => E.updateSettings(room, 'p1', { writeSecs: 10 })).toThrow(/host/);
    expect(() => E.updateSettings(room, 'p0', { writeSecs: 0 })).toThrow();
    expect(() => E.updateSettings(room, 'p0', { questionSecs: 'abc' })).toThrow();
    E.updateSettings(room, 'p0', { writeSecs: 45, spicy: false, questionSecs: 120.4 });
    expect(room.settings).toMatchObject({ writeSecs: 45, spicy: false, questionSecs: 120 });
    room.players.forEach((p, i) => (p.team = i % 2 ? 'blue' : 'red'));
    E.startGame(room, 'p0', 0);
    expect(() => E.updateSettings(room, 'p0', { writeSecs: 10 })).toThrow(/locked/);
  });

  it('needs both teams to start, and only the host can start', () => {
    const { room } = lobby(['a', 'b']);
    room.players.forEach((p) => (p.team = 'red'));
    expect(() => E.startGame(room, 'p0', 0)).toThrow(/Both teams/);
    room.players[1].team = 'blue';
    expect(() => E.startGame(room, 'p1', 0)).toThrow(/host/);
    E.startGame(room, 'p0', 0);
    expect(room.phase).toBe('writing');
    expect(room.deadline).toBe(90_000);
  });

  it('refuses new players after the start unless allowLate', () => {
    const { room, ctx } = started();
    expect(() => E.addPlayer(room, { id: 'z', tokenHash: 'z', name: 'Late' }, ctx)).toThrow(/started/);
    room.settings.allowLate = true;
    expect(E.addPlayer(room, { id: 'z', tokenHash: 'z', name: 'Late' }, ctx).name).toBe('Late');
  });
});

describe('writing', () => {
  it('validates 2 truths + 2 fibs', () => {
    expect(() => E.validateStatements([])).toThrow();
    expect(() => E.validateStatements(items().slice(0, 3))).toThrow();
    const bad = items(); bad[2].truth = true;
    expect(() => E.validateStatements(bad)).toThrow(/2 truths/);
    const blank = items(); blank[0].text = '   ';
    expect(() => E.validateStatements(blank)).toThrow(/words/);
    expect(E.validateStatements(items())).toHaveLength(4);
  });

  it('caps statement length', () => {
    const long = items(); long[0].text = 'y'.repeat(1000);
    expect(E.validateStatements(long)[0].text).toHaveLength(E.MAX_STATEMENT);
  });

  it('allows editing before the deadline, rejects outside writing', () => {
    const { room, ctx } = started();
    E.submitStatements(room, 'p0', items('a'), 10, ctx);
    E.submitStatements(room, 'p0', items('b'), 20, ctx);
    expect(room.players[0].statements[0].text).toBe('b truth 1');
    const lobbyRoom = lobby().room;
    expect(() => E.submitStatements(lobbyRoom, 'p0', items(), 0, ctx)).toThrow(/writing/);
  });

  it('moves on as soon as everyone has submitted', () => {
    const { room, ctx } = started();
    everyoneWrites(room, 100, ctx);
    expect(room.phase).toBe('explain');
    expect(room.plan).toHaveLength(4);
    expect(room.turn.team).toBe('red');
  });

  it('moves on at the deadline and leaves non-writers out of the plan', () => {
    const { room, ctx } = started();
    E.submitStatements(room, 'p0', items(), 10, ctx);
    E.submitStatements(room, 'p1', items(), 10, ctx);
    expect(room.phase).toBe('writing');
    E.tick(room, 89_999, ctx);
    expect(room.phase).toBe('writing');
    E.tick(room, 90_000, ctx);
    expect(room.phase).toBe('explain');
    expect(room.plan.map((e) => e.playerId).sort()).toEqual(['p0', 'p1']);
  });

  it('does NOT end early just because other players are away (a backgrounded phone keeps its time)', () => {
    const { room } = started();
    const ctx = { rng: seeded(), isPresent: (p) => p.id === 'p0' };
    E.submitStatements(room, 'p0', items(), 5, ctx);
    expect(room.phase).toBe('writing');
    E.tick(room, 90_000, ctx);
    expect(room.phase).toBe('explain');
  });

  it('ends early when the last non-writer is kicked', () => {
    const { room, ctx } = started();
    for (const id of ['p0', 'p1', 'p2']) E.submitStatements(room, id, items(), 5, ctx);
    expect(room.phase).toBe('writing');
    E.kick(room, 'p0', 'p3', 6, ctx);
    expect(room.phase).toBe('explain');
  });

  it('a player who joins late (allowLate) can still write during the writing phase', () => {
    const { room, ctx } = started();
    room.settings.allowLate = true;
    E.addPlayer(room, { id: 'late', tokenHash: 'x', name: 'Late' }, ctx);
    for (const id of ['p0', 'p1', 'p2', 'p3']) E.submitStatements(room, id, items(), 5, ctx);
    expect(room.phase).toBe('writing'); // still waiting on the late joiner
    E.submitStatements(room, 'late', items('late'), 6, ctx);
    expect(room.phase).toBe('explain');
    expect(room.plan.some((e) => e.playerId === 'late')).toBe(true);
  });

  it('ends the game if nobody wrote anything', () => {
    const { room, ctx } = started();
    E.tick(room, 90_000, ctx);
    expect(room.phase).toBe('finished');
    expect(room.winner).toBeNull();
  });
});

describe('round plan', () => {
  it('alternates red/blue starting with red, with equal turns per team', () => {
    const { room, ctx } = started({ names: ['a', 'b', 'c', 'd', 'e', 'f'], teams: ['red', 'blue', 'red', 'blue', 'red', 'blue'] });
    everyoneWrites(room, 1, ctx);
    expect(room.plan.map((e) => e.team)).toEqual(['red', 'blue', 'red', 'blue', 'red', 'blue']);
  });

  it('uneven teams: the smaller team repeats presenters with different statements', () => {
    const { room, ctx } = started({ names: ['a', 'b', 'c'], teams: ['red', 'red', 'blue'] });
    everyoneWrites(room, 1, ctx);
    const blue = room.plan.filter((e) => e.team === 'blue');
    const red = room.plan.filter((e) => e.team === 'red');
    expect(red).toHaveLength(2);
    expect(blue).toHaveLength(2);
    expect(new Set(blue.map((e) => e.stmtIdx)).size).toBe(2);
    expect(room.plan.map((e) => e.team)).toEqual(['red', 'blue', 'red', 'blue']);
  });

  it('never repeats a statement for a presenter within 4 turns', () => {
    const { room, ctx } = started({ names: ['a', 'b'], teams: ['red', 'blue'] });
    everyoneWrites(room, 1, ctx);
    const idx = room.plan.filter((e) => e.playerId === 'p0').map((e) => e.stmtIdx);
    expect(new Set(idx).size).toBe(idx.length);
  });

  it('copes with a team that has no writers', () => {
    const { room, ctx } = started({ names: ['a', 'b'], teams: ['red', 'blue'] });
    E.submitStatements(room, 'p0', items(), 1, ctx);
    E.tick(room, 90_000, ctx);
    expect(room.plan.every((e) => e.team === 'red')).toBe(true);
    expect(room.phase).toBe('explain');
  });
});

describe('a turn', () => {
  function atExplain() {
    const s = started();
    everyoneWrites(s.room, 100, s.ctx);
    return s;
  }

  it('walks explain -> question -> decide -> reveal on the configured timers', () => {
    const { room, ctx } = atExplain();
    const t0 = room.deadline - room.settings.explainSecs * 1000;
    expect(room.phase).toBe('explain');
    expect(room.deadline - t0).toBe(30_000);
    E.tick(room, room.deadline - 1, ctx);
    expect(room.phase).toBe('explain');
    let now = room.deadline;
    E.tick(room, now, ctx);
    expect(room.phase).toBe('question');
    expect(room.deadline - now).toBe(180_000);
    now = room.deadline;
    E.tick(room, now, ctx);
    expect(room.phase).toBe('decide');
    expect(room.deadline - now).toBe(30_000);
    now = room.deadline;
    E.tick(room, now, ctx);
    expect(room.phase).toBe('reveal');
    expect(room.turn.result.guess).toBeNull();
  });

  it('scores a correct guess for the guessing team, majority wins', () => {
    const { room, ctx } = atExplain();
    runToDecide(room, ctx);
    const t = room.turn;
    const guessers = room.players.filter((p) => p.team === E.other(t.team));
    const right = t.truth ? 'truth' : 'lie';
    const wrong = t.truth ? 'lie' : 'truth';
    expect(guessers).toHaveLength(2);
    E.vote(room, guessers[0].id, right, 2000, ctx);
    expect(room.phase).toBe('decide'); // one voter still out
    E.vote(room, guessers[1].id, right, 2000, ctx);
    expect(room.phase).toBe('reveal');
    expect(room.turn.result.correct).toBe(true);
    expect(room.scores[E.other(t.team)]).toBe(1);
    expect(room.scores[t.team]).toBe(0);
    void wrong;
  });

  it('gives no point for a wrong or tied guess, or no guess', () => {
    for (const mode of ['wrong', 'tie', 'none']) {
      const { room, ctx } = atExplain();
      runToDecide(room, ctx);
      const t = room.turn;
      const [a, b] = room.players.filter((p) => p.team === E.other(t.team));
      const wrong = t.truth ? 'lie' : 'truth';
      if (mode === 'wrong') { E.vote(room, a.id, wrong, 2000, ctx); E.vote(room, b.id, wrong, 2000, ctx); }
      if (mode === 'tie') { E.vote(room, a.id, 'truth', 2000, ctx); E.vote(room, b.id, 'lie', 2000, ctx); }
      if (mode === 'none') { E.tick(room, room.deadline, ctx); }
      expect(room.phase).toBe('reveal');
      expect(room.scores).toEqual({ red: 0, blue: 0 });
      expect(room.turn.result.correct).toBe(false);
    }
  });

  it('lets voters change their mind before the vote closes', () => {
    const { room, ctx } = atExplain();
    runToDecide(room, ctx);
    const [a] = room.players.filter((p) => p.team === E.other(room.turn.team));
    E.vote(room, a.id, 'truth', 2000, ctx);
    E.vote(room, a.id, 'lie', 2000, ctx);
    expect(room.turn.votes[a.id]).toBe('lie');
  });

  it('rejects votes from the presenting team, outside decide, or garbage', () => {
    const { room, ctx } = atExplain();
    const t = room.turn;
    const guesser = room.players.find((p) => p.team === E.other(t.team));
    const mate = room.players.find((p) => p.team === t.team);
    expect(() => E.vote(room, guesser.id, 'truth', 5, ctx)).toThrow(/not open/);
    runToDecide(room, ctx);
    expect(() => E.vote(room, mate.id, 'truth', 5, ctx)).toThrow(/not guessing/);
    expect(() => E.vote(room, guesser.id, 'maybe', 5, ctx)).toThrow();
  });

  it('only waits for guessers who are present', () => {
    const { room } = started();
    const ctx = { rng: seeded(), isPresent: (p) => p.id !== 'p3' && p.id !== 'p2' };
    for (const p of room.players) if (p.id !== 'p2' && p.id !== 'p3') E.submitStatements(room, p.id, items(), 1, ctx);
    E.tick(room, 90_000, ctx); // the two absent players never wrote
    expect(room.phase).toBe('explain');
    // the next presenter may be blue; whichever the case, voters are present only
    runToDecide(room, ctx);
    const voters = E.eligibleVoters(room, ctx).map((p) => p.id);
    expect(voters.every((id) => id !== 'p2' && id !== 'p3')).toBe(true);
  });

  it('an absent presenter is replaced by a present teammate so turn counts stay equal', () => {
    const { room } = started({ names: ['a', 'b', 'c', 'd', 'e', 'f'], teams: ['red', 'red', 'red', 'blue', 'blue', 'blue'] });
    const present = {};
    const ctx = { rng: seeded(3), isPresent: (p) => present[p.id] !== false };
    everyoneWrites(room, 1, ctx);
    const second = room.plan[1]; // a blue presenter
    present[second.playerId] = false;
    const before = room.plan.filter((e) => e.team === 'blue').length;
    runToDecide(room, ctx);
    E.tick(room, room.deadline, ctx); // decide -> reveal
    E.tick(room, room.deadline, ctx); // reveal -> next turn (the blue one)
    expect(room.turnIndex).toBe(1);
    expect(room.turn.team).toBe('blue');
    expect(room.turn.playerId).not.toBe(second.playerId);
    expect(room.plan.filter((e) => e.team === 'blue')).toHaveLength(before);
    expect(room.skipped.find((s) => s.reason === 'substituted')).toMatchObject({ playerId: second.playerId });
    // the stand-in is not asked to repeat a statement already planned for them
    const standIn = room.plan[1];
    expect(room.plan.filter((e) => e.playerId === standIn.playerId && e.stmtIdx === standIn.stmtIdx)).toHaveLength(1);
  });

  it('skips the turn when nobody on that team can step in', () => {
    const { room } = started({ names: ['a', 'b'], teams: ['red', 'blue'] });
    const present = { p1: false };
    const ctx = { rng: seeded(3), isPresent: (p) => present[p.id] !== false };
    everyoneWrites(room, 1, ctx); // plan: red p0, blue p1
    runToDecide(room, ctx);
    E.tick(room, room.deadline, ctx);
    E.tick(room, room.deadline, ctx); // blue's turn: p1 is away, no teammate
    expect(room.skipped.some((s) => s.playerId === 'p1' && s.reason === 'absent')).toBe(true);
  });
});

describe('hiding secrets', () => {
  it('only the presenter sees the answer until the reveal; nobody sees hashes or others\' statements', () => {
    const { room, ctx } = started();
    everyoneWrites(room, 1, ctx);
    const t = room.turn;
    const presenter = E.viewFor(room, t.playerId, 5, ctx);
    const guesser = E.viewFor(room, room.players.find((p) => p.team !== t.team).id, 5, ctx);
    expect(typeof presenter.turn.truth).toBe('boolean');
    expect(guesser.turn.truth).toBeUndefined();
    expect(guesser.mine).not.toBeNull(); // own statements only
    expect(JSON.stringify(guesser)).not.toContain('h0'); // token hash
    const others = room.players.filter((p) => p.id !== guesser.you);
    for (const o of others) {
      const txt = o.statements.map((s) => s.text);
      // others' statements only leak via the current turn text
      for (const s of txt) if (s !== t.text) expect(JSON.stringify(guesser)).not.toContain(s);
    }
    runToDecide(room, ctx);
    expect(E.viewFor(room, guesser.you, 5, ctx).turn.truth).toBeUndefined();
    E.tick(room, room.deadline, ctx);
    expect(room.phase).toBe('reveal');
    expect(typeof E.viewFor(room, guesser.you, 5, ctx).turn.truth).toBe('boolean');
  });
});

describe('end of game and tie-break', () => {
  function playAll(room, ctx, strategy) {
    let guard = 0;
    while (room.phase !== 'finished' && guard++ < 200) {
      if (room.phase === 'decide') {
        const t = room.turn;
        for (const g of room.players.filter((p) => p.team === E.other(t.team))) {
          E.vote(room, g.id, strategy(t), room.deadline - 1, ctx);
        }
      } else {
        E.tick(room, room.deadline, ctx);
      }
    }
    return room;
  }

  it('declares the higher score the winner', () => {
    const { room, ctx } = started({ names: ['a', 'b'], teams: ['red', 'blue'] });
    everyoneWrites(room, 1, ctx);
    // blue always guesses right, red always wrong
    playAll(room, ctx, (t) => (t.team === 'red' ? (t.truth ? 'truth' : 'lie') : (t.truth ? 'lie' : 'truth')));
    expect(room.phase).toBe('finished');
    expect(room.scores.blue).toBe(1);
    expect(room.scores.red).toBe(0);
    expect(room.winner).toBe('blue');
    expect(room.tiebreak).toBe(false);
  });

  it('tie-break: opposing team guesses right -> they win', () => {
    for (const seed of [1, 2, 3, 4]) { // different seeds exercise both possible tie-break teams
      const { room, ctx } = started({ names: ['a', 'b'], teams: ['red', 'blue'], ctx: { rng: seeded(seed) } });
      everyoneWrites(room, 1, ctx);
      // everyone wrong in main rounds -> 0-0
      let guard = 0;
      while (!room.tiebreak && guard++ < 50) {
        if (room.phase === 'decide') {
          const t = room.turn;
          for (const g of room.players.filter((p) => p.team === E.other(t.team))) E.vote(room, g.id, t.truth ? 'lie' : 'truth', 1, ctx);
        } else E.tick(room, room.deadline, ctx);
      }
      expect(room.tiebreak).toBe(true);
      expect(room.scores).toEqual({ red: 0, blue: 0 });
      expect(room.turn.tiebreak).toBe(true);
      const t = room.turn;
      const used = room.plan.filter((e) => e.playerId === t.playerId).map((e) => e.stmtIdx);
      expect(used).not.toContain(t.stmtIdx);
      runToDecide(room, ctx);
      const g = room.players.find((p) => p.team === E.other(t.team));
      E.vote(room, g.id, t.truth ? 'truth' : 'lie', 5, ctx);
      expect(room.winner).toBe(E.other(t.team));
      E.tick(room, room.deadline, ctx);
      expect(room.phase).toBe('finished');
    }
  });

  it('tie-break: opposing team guesses wrong (or not at all) -> presenting team wins', () => {
    for (const mode of ['wrong', 'none']) {
      const { room, ctx } = started({ names: ['a', 'b'], teams: ['red', 'blue'] });
      everyoneWrites(room, 1, ctx);
      let guard = 0;
      while (!room.tiebreak && guard++ < 50) {
        if (room.phase === 'decide') {
          const t = room.turn;
          for (const g of room.players.filter((p) => p.team === E.other(t.team))) E.vote(room, g.id, t.truth ? 'lie' : 'truth', 1, ctx);
        } else E.tick(room, room.deadline, ctx);
      }
      const t = room.turn;
      runToDecide(room, ctx);
      if (mode === 'wrong') E.vote(room, room.players.find((p) => p.team === E.other(t.team)).id, t.truth ? 'lie' : 'truth', 5, ctx);
      else E.tick(room, room.deadline, ctx);
      expect(room.winner).toBe(t.team);
    }
  });

  it('tie-break is picked randomly between teams', () => {
    const seen = new Set();
    for (let s = 1; s < 40; s++) {
      const { room, ctx } = started({ names: ['a', 'b'], teams: ['red', 'blue'], ctx: { rng: seeded(s) } });
      everyoneWrites(room, 1, ctx);
      let guard = 0;
      while (!room.tiebreak && guard++ < 50) {
        if (room.phase === 'decide') {
          const t = room.turn;
          for (const g of room.players.filter((p) => p.team === E.other(t.team))) E.vote(room, g.id, t.truth ? 'lie' : 'truth', 1, ctx);
        } else E.tick(room, room.deadline, ctx);
      }
      seen.add(room.turn.team);
    }
    expect(seen.size).toBe(2);
  });

  it('play again returns to the lobby with players kept', () => {
    const { room, ctx } = started({ names: ['a', 'b'], teams: ['red', 'blue'] });
    E.tick(room, 90_000, ctx);
    expect(room.phase).toBe('finished');
    expect(() => E.playAgain(room, 'p1')).toThrow(/host/);
    E.playAgain(room, 'p0');
    expect(room.phase).toBe('lobby');
    expect(room.players).toHaveLength(2);
    expect(room.players.every((p) => p.statements === null)).toBe(true);
  });
});

describe('host controls', () => {
  it('skip fast-forwards the current phase; non-hosts cannot', () => {
    const { room, ctx } = started();
    everyoneWrites(room, 1, ctx);
    expect(() => E.hostSkip(room, 'p1', 2, ctx)).toThrow(/host/);
    E.hostSkip(room, 'p0', 2, ctx);
    expect(room.phase).toBe('question');
    E.hostSkip(room, 'p0', 3, ctx);
    expect(room.phase).toBe('decide');
    E.hostSkip(room, 'p0', 4, ctx);
    expect(room.phase).toBe('reveal');
  });

  it('kicking the presenter mid-turn skips their turn', () => {
    const { room, ctx } = started();
    everyoneWrites(room, 1, ctx);
    const presenter = room.turn.playerId;
    const host = presenter === 'p0' ? 'p1' : 'p0'; // the host can't kick themselves, so make someone else the host
    room.hostId = host;
    E.kick(room, host, presenter, 5, ctx);
    expect(room.turnIndex).toBe(1);
    expect(room.players.find((p) => p.id === presenter)).toBeUndefined();
    expect(room.turn.playerId).not.toBe(presenter);
  });

  it('cannot kick yourself or strangers; only host kicks', () => {
    const { room, ctx } = started();
    expect(() => E.kick(room, 'p0', 'p0', 1, ctx)).toThrow();
    expect(() => E.kick(room, 'p0', 'nope', 1, ctx)).toThrow();
    expect(() => E.kick(room, 'p1', 'p2', 1, ctx)).toThrow(/host/);
  });
});

// ---- review follow-ups -------------------------------------------------------
function toTiebreak(room, ctx) {
  let guard = 0;
  while (!room.tiebreak && guard++ < 60) {
    if (room.phase === 'decide') {
      const t = room.turn;
      for (const g of room.players.filter((p) => p.team === E.other(t.team))) {
        if (room.phase !== 'decide') break; // the vote may already have resolved (absent teammates)
        E.vote(room, g.id, t.truth ? 'lie' : 'truth', 1, ctx);
      }
    } else E.tick(room, room.deadline, ctx);
  }
  return room;
}

describe('host skip is phase-aware', () => {
  it('ignores a skip aimed at a phase that has already moved on (no double skip)', () => {
    const { room, ctx } = started();
    everyoneWrites(room, 1, ctx);
    expect(room.phase).toBe('explain');
    E.tick(room, room.deadline, ctx); // the timer wins the race: explain -> question
    E.hostSkip(room, 'p0', 5, ctx, 'explain'); // the host's tap was meant for explain
    expect(room.phase).toBe('question');
    E.hostSkip(room, 'p0', 6, ctx, 'question');
    expect(room.phase).toBe('decide');
    E.hostSkip(room, 'p0', 7, ctx, 'question'); // double tap
    expect(room.phase).toBe('decide');
  });
});

describe('removing players mid-turn', () => {
  it('kicking the last voter we were waiting on resolves the vote at once', () => {
    const { room, ctx } = started({ names: ['a', 'b', 'c', 'd', 'e', 'f'], teams: ['red', 'red', 'red', 'blue', 'blue', 'blue'] });
    everyoneWrites(room, 1, ctx);
    runToDecide(room, ctx);
    const t = room.turn;
    const [g1, g2, g3] = room.players.filter((p) => p.team === E.other(t.team));
    const right = t.truth ? 'truth' : 'lie';
    E.vote(room, g1.id, right, 2, ctx);
    E.vote(room, g2.id, right, 2, ctx);
    expect(room.phase).toBe('decide'); // g3 has not voted yet
    const host = room.players.find((p) => p.id !== t.playerId && p.id !== g3.id).id;
    room.hostId = host;
    E.kick(room, host, g3.id, 3, ctx);
    expect(room.phase).toBe('reveal');
    expect(room.turn.result.correct).toBe(true);
    expect(room.turn.result.truthVotes + room.turn.result.lieVotes).toBe(2);
  });

  it('a kicked voter\'s earlier vote is removed from the tally and the reveal', () => {
    const { room, ctx } = started({ names: ['a', 'b', 'c', 'd', 'e', 'f'], teams: ['red', 'red', 'red', 'blue', 'blue', 'blue'] });
    everyoneWrites(room, 1, ctx);
    runToDecide(room, ctx);
    const t = room.turn;
    const guessers = room.players.filter((p) => p.team === E.other(t.team));
    const host = room.players.find((p) => p.id !== t.playerId && p.team === t.team).id;
    room.hostId = host;
    E.vote(room, guessers[0].id, 'truth', 2, ctx);
    E.kick(room, host, guessers[0].id, 3, ctx);
    expect(room.turn.votes[guessers[0].id]).toBeUndefined();
  });

  it('kicking the tie-break presenter picks a replacement when another writer exists', () => {
    const { room, ctx } = started({ names: ['a', 'b', 'c', 'd'], teams: ['red', 'red', 'blue', 'blue'], ctx: { rng: seeded(5) } });
    everyoneWrites(room, 1, ctx);
    toTiebreak(room, ctx);
    const presenter = room.turn.playerId;
    room.hostId = room.players.find((p) => p.id !== presenter).id;
    E.kick(room, room.hostId, presenter, 9, ctx);
    expect(room.tiebreak).toBe(true);
    expect(room.turn.tiebreak).toBe(true);
    expect(room.turn.playerId).not.toBe(presenter);
    expect(room.phase).toBe('explain');
  });

  it('kicking the only possible tie-break presenters finishes cleanly with tiebreak=false', () => {
    const { room, ctx } = started({ names: ['a', 'b'], teams: ['red', 'blue'], ctx: { rng: seeded(2) } });
    room.players.push({ id: 'spec', tokenHash: 'z', name: 'Spec', team: 'red', avatarV: 0, statements: null }); // can vote, can't present
    for (const id of ['p0', 'p1']) E.submitStatements(room, id, items(id), 1, ctx);
    E.tick(room, 90_000, ctx); // the spectator never writes
    toTiebreak(room, ctx);
    const presenter = room.turn.playerId;
    room.hostId = 'spec';
    E.kick(room, 'spec', presenter, 9, ctx);
    const left = room.players.find((p) => p.statements);
    if (left) E.kick(room, 'spec', left.id, 10, ctx);
    expect(room.phase).toBe('finished');
    expect(room.tiebreak).toBe(false);
    expect(room.winner).toBeNull();
  });
});

describe('tie-break team choice', () => {
  it('prefers a team with a present writer over a team that is entirely away', () => {
    for (let s = 1; s <= 30; s++) {
      const { room } = started({ names: ['a', 'b', 'c', 'd'], teams: ['red', 'red', 'blue', 'blue'] });
      const away = { p0: true, p1: true }; // all of red is away at tie-break time
      const ctx = { rng: seeded(s), isPresent: (p) => !away[p.id] };
      for (const p of room.players) E.submitStatements(room, p.id, items(p.id), 1, { rng: seeded(s) });
      toTiebreak(room, ctx);
      expect(room.turn.team).toBe('blue');
    }
  });
});

describe('claiming the host role', () => {
  it('lets anyone take over only when the host has gone', () => {
    const { room } = lobby(['a', 'b', 'c']);
    expect(E.viewFor(room, 'p1', 0, { isPresent: () => true }).hostAway).toBe(false);
    expect(E.viewFor(room, 'p1', 0, { isPresent: (p) => p.id !== 'p0' }).hostAway).toBe(true);
    expect(() => E.claimHost(room, 'p1', { isPresent: () => true })).toThrow(/still around/);
    E.claimHost(room, 'p1', { isPresent: (p) => p.id !== 'p0' });
    expect(room.hostId).toBe('p1');
    // the new host can now act, the old one cannot
    expect(() => E.updateSettings(room, 'p0', { writeSecs: 20 })).toThrow(/host/);
    E.updateSettings(room, 'p1', { writeSecs: 20 });
    expect(room.settings.writeSecs).toBe(20);
  });
  it('rejects strangers', () => {
    const { room } = lobby(['a', 'b']);
    expect(() => E.claimHost(room, 'nobody', { isPresent: () => false })).toThrow();
  });
});

describe('late joiners can vote', () => {
  it('a player added during decide (allowLate) may vote if on the guessing team', () => {
    const { room, ctx } = started();
    room.settings.allowLate = true;
    everyoneWrites(room, 1, ctx);
    runToDecide(room, ctx);
    const gt = E.other(room.turn.team);
    const late = E.addPlayer(room, { id: 'late', tokenHash: 'x', name: 'Late' }, ctx);
    late.team = gt;
    E.vote(room, 'late', 'truth', 5, ctx);
    expect(room.turn.votes.late).toBe('truth');
  });
});

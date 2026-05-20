const fs = require("fs");
const vm = require("vm");

let seed = 123456789;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};

const PI = Math.PI;
const DT = 1 / 60;
const BASE_SPEED = 320;
const BALL_RADIUS = 35;
const { floor, max, min, hypot, atan2, abs, sign, cos, sin } = Math;
const distance = (x1, y1, x2, y2) => hypot(x2 - x1, y2 - y1);
const normalize = (vx, vy) => {
  const l = hypot(vx, vy);
  return l === 0 ? { x: 0, y: 0 } : { x: vx / l, y: vy / l };
};
const cloneProjs = arr => arr.map(p => ({ ...p, hitSet: p.hitSet ? new Set(p.hitSet) : undefined }));
const cloneBalls = arr => arr.map(b => ({ ...b, statuses: (b.statuses || []).map(s => ({ ...s })), snapshot: null }));
const sTxt = () => {};

const sandbox = {
  console, Math, Set, Date,
  PI, DT, BASE_SPEED, BALL_RADIUS, floor, max, min, hypot, atan2, abs, sign, cos, sin,
  random: rand, distance, normalize, cloneProjs, cloneBalls, sTxt,
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync("roster.js", "utf8") + "; globalThis.ROSTER = ROSTER;", sandbox);
const ROSTER = sandbox.ROSTER;

const banned = new Set(["fanatic_fan", "chess_piece", "endless_minion", "quzhe_phantom", "dummy"]);
const ids = Object.values(ROSTER)
  .filter(c => c.faction !== "Other" && !banned.has(c.id))
  .map(c => c.id);

function makeEngine(arenaSize = 700) {
  const engine = {
    arenaSize,
    scene: "default",
    balls: [],
    projectiles: [],
    waves: [],
    particles: [],
    obstacles: [],
    time: 0,
    healthPackTimer: 0,
    globalDamageMultiplier: 1,
    globalLostHp: 0,
    teamFleshMaterials: {},
    sound() {},
    spawnParticle() {},
    spawnProjectile(p) { this.projectiles.push(p); },
    spawnWave(w) { w.currentRadius = w.startRadius || 0; w.hitSet = new Set(); w.lingerTimer = 0; this.waves.push(w); },
    spawnObstacle(o) { this.obstacles.push({ ...o, hitSet: new Set(), buffSet: new Set() }); },
    applyHeal(t, a, src, allowOverheal = false) {
      if (!t || t.hp <= 0 || t.isBlank) return 0;
      const canOverheal = allowOverheal && this.balls.some(x => x.team === t.team && x.hp > 0 && (x.id === "ecmo" || x.copied === "ecmo"));
      const cap = canOverheal ? t.maxHp + 100 : t.maxHp;
      const h = min(cap - t.hp, a);
      if (h <= 0) return 0;
      t.hp += h;
      return h;
    },
    applyDamage(t, a, src, dT = "normal") {
      if (!t || t.hp <= 0) return 0;
      const sIdx = (t.statuses || []).findIndex(s => s.type === "shield");
      if (sIdx !== -1 && !["burn", "dot"].includes(dT)) {
        t.statuses.splice(sIdx, 1);
        return 0;
      }
      let fd = a * this.globalDamageMultiplier;
      const srcBall = this.balls.find(b => b.uniqueId === src);
      if (srcBall?.xintesiDisguised && !srcBall.xintesiRevealed) fd = 0;
      if (t.statuses?.some(s => s.type === "vulnerable")) fd *= 1.2;
      if (t.statuses?.some(s => s.type === "shield_dr")) fd *= 0.8;
      if (t.onTakeDamage) fd = max(0, t.onTakeDamage(t, fd, src, this, dT));
      if (t.hp - fd <= 0 && (t.id === "kongmie" || t.copied === "kongmie") && t.act === 1) {
        t.hp = t.maxHp; t.act = 2; t.path = "A"; t.waveTimer = 0; return 0;
      }
      if (t.hp - fd <= 0 && (t.id === "melis" || t.copied === "melis") && !t.hasRevived) {
        t.hp = 0.1; this.applyHeal(t, max(1, (t.damageDealt || 0) / 3)); t.hasRevived = true; return 0;
      }
      t.hp -= fd;
      if (src && fd > 0) {
        const sb = this.balls.find(b => b.uniqueId === src);
        let as = sb;
        if (sb?.summonerId) as = this.balls.find(b => b.uniqueId === sb.summonerId) || sb;
        if (as) {
          as.damageDealt = (as.damageDealt || 0) + fd;
          if (as.onDealDamage) as.onDealDamage(as, fd, t, this);
        }
      }
      return fd;
    },
    applyStatus(tid, type, d) {
      const t = this.balls.find(b => b.uniqueId === tid);
      if (!t) return;
      if (!t.statuses) t.statuses = [];
      const e = t.statuses.find(s => s.type === type);
      if (e) Object.assign(e, d, { timer: 0 });
      else t.statuses.push({ ...d, type, timer: 0 });
    },
    isEnemy(i1, i2) {
      const b1 = this.balls.find(b => b.uniqueId === i1), b2 = this.balls.find(b => b.uniqueId === i2);
      if ((b1?.xintesiDisguised && !b1.xintesiRevealed) || (b2?.xintesiDisguised && !b2.xintesiRevealed)) return false;
      return !b1 || !b2 || b1.team !== b2.team;
    },
    getNearestEnemy(src) {
      let nr = null, md = Infinity;
      this.balls.forEach(b => {
        if (b.hp > 0 && !b.isUntargetable && this.isEnemy(b.uniqueId, src.uniqueId) && !b.isBlank) {
          const d = distance(b.x, b.y, src.x, src.y);
          if (d < md) { md = d; nr = b; }
        }
      });
      return nr;
    },
    createBall(tmp, tm, uid, isM = false, mHp = 100, x = arenaSize / 2, y = arenaSize / 2) {
      const b = { ...tmp, uniqueId: uid, team: tm, isMain: isM, hp: mHp, maxHp: mHp, baseMaxHp: mHp, erodedMaxHp: 0, x, y, vx: (rand() - .5) * BASE_SPEED, vy: (rand() - .5) * BASE_SPEED, radius: BALL_RADIUS * (tmp.radiusMult || 1), statuses: [], damageDealt: 0 };
      if (b.initLogic) b.initLogic(b);
      return b;
    },
  };
  return engine;
}

function step(engine) {
  engine.time += DT;
  engine.balls.forEach(b => {
    if (b.hp <= 0) return;
    if (b.baseMaxHp === undefined) b.baseMaxHp = b.maxHp;
    const aS = new Set((b.statuses || []).map(s => s.type));
    const stopped = aS.has("hitstop") || aS.has("xintesi_vote");
    if (!stopped) { b.x += b.vx * DT; b.y += b.vy * DT; }
    const as = engine.arenaSize, r = b.radius;
    let bounced = false;
    if (b.x - r < 0) { b.x = r; b.vx *= -1; bounced = true; }
    else if (b.x + r > as) { b.x = as - r; b.vx *= -1; bounced = true; }
    if (b.y - r < 0) { b.y = r; b.vy *= -1; bounced = true; }
    else if (b.y + r > as) { b.y = as - r; b.vy *= -1; bounced = true; }
    if (bounced && !stopped && b.onWallBounce) b.onWallBounce(b, engine);
    if (b.statuses) {
      let cSM = 1;
      b.statuses.forEach(s => {
        s.timer += DT;
        if (s.type === "burn" && s.dps) engine.applyDamage(b, s.dps * DT, s.sourceId, "burn");
        if (s.type === "slow") cSM = 0.5;
        if (s.type === "haste") cSM *= 1.5;
        if (s.type === "haste_double") cSM *= 2;
        if (s.type === "stun") cSM = 0.05;
        if (s.type === "rooted" || s.type === "hitstop" || s.type === "xintesi_vote") cSM = 0;
        if (s.type === "regen") engine.applyHeal(b, 5 * DT);
        if (s.type === "regen_small") engine.applyHeal(b, 3.75 * DT);
      });
      if (!stopped) {
        const targetSpeed = BASE_SPEED * (b.speedMult || 1) * cSM, currentSpeed = hypot(b.vx, b.vy);
        if (currentSpeed > 0) {
          const ns = currentSpeed * (1 - (currentSpeed > targetSpeed ? .015 : .05)) + targetSpeed * (currentSpeed > targetSpeed ? .015 : .05);
          b.vx = (b.vx / currentSpeed) * ns; b.vy = (b.vy / currentSpeed) * ns;
        }
      }
      b.statuses = b.statuses.filter(s => s.timer < s.duration);
    }
    if (b.update && !aS.has("silenced") && !stopped) b.update(b, engine);
  });

  for (let i = engine.obstacles.length - 1; i >= 0; i--) {
    const o = engine.obstacles[i];
    if (o.type === "damage_field") {
      engine.balls.forEach(b => { if (b.hp > 0 && engine.isEnemy(b.uniqueId, o.ownerId) && distance(b.x, b.y, o.x, o.y) < o.radius + b.radius) engine.applyDamage(b, 10 * DT, o.ownerId, "magic"); });
    } else if (o.type === "heal_field") {
      engine.balls.forEach(b => { if (b.hp > 0 && b.team === o.team && distance(b.x, b.y, o.x, o.y) < o.radius + b.radius) engine.applyHeal(b, (o.healAmount || 3) * DT); });
    } else if (o.type === "thought_core") {
      engine.balls.forEach(b => {
        if (b.hp > 0 && distance(b.x, b.y, o.x, o.y) < b.radius + o.radius) {
          const owner = engine.balls.find(x => x.uniqueId === o.ownerId);
          if (owner && b.uniqueId === owner.uniqueId) owner.collectedCores = (owner.collectedCores || 0) + 1;
          else if (owner && engine.isEnemy(b.uniqueId, owner.uniqueId)) { engine.applyDamage(b, 8, owner.uniqueId, "magic"); if (owner.hitCount !== undefined) owner.hitCount++; }
          else engine.applyHeal(b, 5);
          o.lifespan = 0;
        }
      });
    } else if (o.type === "health_pack") {
      engine.balls.forEach(b => { if (b.hp > 0 && distance(b.x, b.y, o.x, o.y) < b.radius + o.radius) { engine.applyHeal(b, 50); o.lifespan = 0; } });
    } else if (o.type === "paint_puddle") {
      engine.balls.forEach(b => {
        if (b.hp > 0 && distance(b.x, b.y, o.x, o.y) < b.radius + o.radius) {
          if (o.paintType === "blue") engine.applyStatus(b.uniqueId, "slow", { duration: 0.2 });
          if (o.paintType === "yellow" && engine.isEnemy(b.uniqueId, o.ownerId)) engine.applyStatus(b.uniqueId, "vulnerable", { duration: 0.2 });
          if (o.paintType === "green" && !engine.isEnemy(b.uniqueId, o.ownerId)) engine.applyHeal(b, 10 * DT);
        }
      });
    } else if (o.type === "sacrament") {
      engine.balls.forEach(b => { if (b.hp > 0 && distance(b.x, b.y, o.x, o.y) < b.radius + o.radius) { engine.applyHeal(b, 30); o.lifespan = 0; } });
    }
    o.lifespan -= DT;
    if (o.lifespan <= 0) engine.obstacles.splice(i, 1);
  }

  for (let i = 0; i < engine.balls.length; i++) for (let j = i + 1; j < engine.balls.length; j++) {
    const b1 = engine.balls[i], b2 = engine.balls[j];
    if (b1.hp <= 0 || b2.hp <= 0 || b1.isBlank || b2.isBlank) continue;
    const d = distance(b1.x, b1.y, b2.x, b2.y);
    if (d < b1.radius + b2.radius) {
      const nx = (b2.x - b1.x) / d || 1, ny = (b2.y - b1.y) / d || 0, ov = (b1.radius + b2.radius - d) / 2, ms = b1.mass + b2.mass, r1 = b2.mass / ms, r2 = b1.mass / ms;
      b1.x -= nx * ov * 2 * r1; b2.x += nx * ov * 2 * r2;
      const kx = b1.vx - b2.vx, ky = b1.vy - b2.vy, rV = nx * kx + ny * ky;
      if (rV > 0) {
        const p = 2 * rV / ms;
        b1.vx -= p * b2.mass * nx; b1.vy -= p * b2.mass * ny; b2.vx += p * b1.mass * nx; b2.vy += p * b1.mass * ny;
        if (engine.isEnemy(b1.uniqueId, b2.uniqueId)) {
          const cD = (a, t) => max(0, a.modifyDamageOut ? a.modifyDamageOut(a, 5, engine, t) : 5);
          engine.applyDamage(b1, cD(b2, b1), b2.uniqueId, "collision");
          engine.applyDamage(b2, cD(b1, b2), b1.uniqueId, "collision");
          const rs = hypot(kx, ky);
          if (b1.onCollide) b1.onCollide(b1, b2, rs, engine);
          if (b2.onCollide) b2.onCollide(b2, b1, rs, engine);
        }
      }
    }
  }

  for (let i = engine.projectiles.length - 1; i >= 0; i--) {
    const p = engine.projectiles[i], owner = engine.balls.find(b => b.uniqueId === p.ownerId);
    if (p.customUpdate) p.customUpdate(p, DT, engine);
    if ((p.isTracking || p.isPageTracking) && owner) {
      const t = engine.getNearestEnemy({ uniqueId: p.ownerId, x: p.x, y: p.y });
      if (t) {
        const n = normalize(t.x - p.x, t.y - p.y), ms = p.isPageTracking ? 450 : (p.maxSpeed || 400);
        p.vx += n.x * (p.isPageTracking ? 12 : 25); p.vy += n.y * (p.isPageTracking ? 12 : 25);
        const s = hypot(p.vx, p.vy); if (s > ms) { p.vx = (p.vx / s) * ms; p.vy = (p.vy / s) * ms; }
      }
    }
    p.x += p.vx * DT; p.y += p.vy * DT; p.lifespan -= DT;
    let hitWall = false, as = engine.arenaSize, r = p.radius;
    if (p.x - r < 0) { p.x = r; p.vx *= -1; hitWall = true; } else if (p.x + r > as) { p.x = as - r; p.vx *= -1; hitWall = true; }
    if (p.y - r < 0) { p.y = r; p.vy *= -1; hitWall = true; } else if (p.y + r > as) { p.y = as - r; p.vy *= -1; hitWall = true; }
    if (hitWall && p.bounces !== undefined) { p.bounces--; if (p.bounces < 0 && !p.penetrating) p.lifespan = 0; if (p.hitSet) p.hitSet.clear(); }
    engine.balls.forEach(b => {
      if (b.hp > 0 && engine.isEnemy(b.uniqueId, p.ownerId) && !b.isBlank && distance(p.x, p.y, b.x, b.y) < p.radius + b.radius) {
        const dmg = p.damage || 0;
        if (p.penetrating) {
          if (!p.hitSet) p.hitSet = new Set();
          if (!p.hitSet.has(b.uniqueId)) { p.hitSet.add(b.uniqueId); if (dmg > 0) engine.applyDamage(b, dmg, p.ownerId, "projectile"); if (p.onHit) p.onHit(p, b, engine); }
        } else {
          if (dmg > 0) engine.applyDamage(b, dmg, p.ownerId, "projectile");
          if (p.onHit) p.onHit(p, b, engine);
          p.lifespan = 0;
        }
      }
    });
    if (p.lifespan <= 0) { if (p.onDeath) p.onDeath(p, engine); engine.projectiles.splice(i, 1); }
  }

  for (let i = engine.waves.length - 1; i >= 0; i--) {
    const w = engine.waves[i];
    if (w.currentRadius < w.maxRadius) w.currentRadius = min(w.maxRadius, w.currentRadius + w.speed * DT);
    else w.lingerTimer += DT;
    engine.balls.forEach(b => {
      if (b.hp > 0 && !b.isBlank && !w.hitSet.has(b.uniqueId) && distance(w.x, w.y, b.x, b.y) <= w.currentRadius + b.radius) {
        if (w.onHit) w.onHit(b);
        w.hitSet.add(b.uniqueId);
      }
    });
    if (w.lingerTimer >= (w.lingerDuration || 0)) engine.waves.splice(i, 1);
  }
}

function run(seconds, setup, runSeed = 123456789) {
  seed = runSeed >>> 0;
  const engine = makeEngine();
  setup(engine);
  const frames = floor(seconds / DT);
  for (let i = 0; i < frames; i++) step(engine);
  return engine;
}

function addMain(engine, id, team, hp, x, y) {
  const b = engine.createBall(ROSTER[id], team, `${team}_${id}_${engine.balls.length}`, true, hp, x, y);
  engine.balls.push(b);
  return b;
}

const testSeeds = [0xC0FFEE, 0xBAD5EED, 0x51A7E];
const ffaSeeds = [11, 22, 33, 44, 55, 66];
const teamSeeds = [101, 202, 303, 404, 505, 606];

function aliveMain(engine, team) {
  return engine.balls.filter(b => b.team === team && b.isMain && b.hp > 0 && !b.isBlank);
}

function resultFor(engine) {
  const a = aliveMain(engine, "p1");
  const b = aliveMain(engine, "p2");
  if (a.length && !b.length) return "p1";
  if (b.length && !a.length) return "p2";
  return "draw";
}

function sampleIds(exclude, count, runSeed) {
  const old = seed;
  seed = runSeed >>> 0;
  const pool = ids.filter(id => !exclude.includes(id));
  const out = [];
  while (out.length < count && pool.length) {
    const i = floor(rand() * pool.length);
    out.push(pool.splice(i, 1)[0]);
  }
  seed = old;
  return out;
}

function addTeam(engine, roster, team, hp, side) {
  const x = side === "left" ? 160 : engine.arenaSize - 160;
  const stepY = engine.arenaSize / (roster.length + 1);
  roster.forEach((id, i) => addMain(engine, id, team, hp, x, stepY * (i + 1)));
}

function runDuel(a, b, runSeed, seconds = 60) {
  return run(seconds, e => {
    addMain(e, a, "p1", 100, 180, 350);
    addMain(e, b, "p2", 100, 520, 350);
  }, runSeed);
}

const rows = Object.fromEntries(ids.map(id => [id, {
  id,
  name: ROSTER[id].name,
  oneVOne: { wins: 0, losses: 0, draws: 0, alive: 0, games: 0, damage: 0, hp: 0 },
  ffa: { alive: 0, games: 0, damage: 0, rankPoints: 0 },
  team3: { wins: 0, games: 0, alive: 0, damage: 0 },
  team4: { wins: 0, games: 0, alive: 0, damage: 0 },
  dummy: { earlyDps: 0, lateDps: 0 },
}]));

ids.forEach(id => {
  const early = run(30, e => { addMain(e, id, "p1", 100, 180, 350); addMain(e, "dummy", "p2", 5000, 520, 350); }, 7000 + ids.indexOf(id)).balls.find(b => b.team === "p1");
  const late = run(180, e => { addMain(e, id, "p1", 100, 180, 350); addMain(e, "dummy", "p2", 5000, 520, 350); }, 9000 + ids.indexOf(id)).balls.find(b => b.team === "p1");
  rows[id].dummy.earlyDps = +(early.damageDealt / 30).toFixed(2);
  rows[id].dummy.lateDps = +(late.damageDealt / 180).toFixed(2);
});

for (const a of ids) {
  for (const b of ids) {
    if (a === b) continue;
    testSeeds.forEach((s, idx) => {
      const e = runDuel(a, b, s + ids.indexOf(a) * 1009 + ids.indexOf(b) * 9176 + idx);
      const me = e.balls.find(x => x.team === "p1" && x.isMain);
      const r = resultFor(e);
      rows[a].oneVOne.games++;
      rows[a].oneVOne.damage += me?.damageDealt || 0;
      if (me?.hp > 0) { rows[a].oneVOne.alive++; rows[a].oneVOne.hp += me.hp; }
      if (r === "p1") rows[a].oneVOne.wins++;
      else if (r === "p2") rows[a].oneVOne.losses++;
      else rows[a].oneVOne.draws++;
    });
  }
}

ids.forEach(id => {
  ffaSeeds.forEach((s, idx) => {
    const roster = [id, ...sampleIds([id], 4, s + idx * 100 + ids.indexOf(id))];
    const e = run(120, eng => {
      roster.forEach((rid, i) => addMain(eng, rid, `p${i + 1}`, 100, 350 + cos(i * PI * 2 / roster.length) * 240, 350 + sin(i * PI * 2 / roster.length) * 240));
    }, s + ids.indexOf(id) * 77);
    const me = e.balls.find(b => b.id === id && b.isMain);
    const alive = e.balls.filter(b => b.isMain && b.hp > 0 && !b.isBlank).sort((x, y) => y.hp - x.hp);
    rows[id].ffa.games++;
    rows[id].ffa.damage += me?.damageDealt || 0;
    if (me?.hp > 0) rows[id].ffa.alive++;
    const rank = alive.findIndex(b => b.uniqueId === me?.uniqueId);
    rows[id].ffa.rankPoints += rank === -1 ? 0 : (5 - rank);
  });
});

ids.forEach(id => {
  teamSeeds.forEach((s, idx) => {
    const allies3 = sampleIds([id], 2, s + idx * 31 + ids.indexOf(id));
    const enemies3 = sampleIds([id, ...allies3], 3, s + idx * 313 + ids.indexOf(id));
    const e3 = run(90, eng => { addTeam(eng, [id, ...allies3], "p1", 500, "left"); addTeam(eng, enemies3, "p2", 500, "right"); }, s + ids.indexOf(id) * 13);
    const me3 = e3.balls.find(b => b.id === id && b.team === "p1" && b.isMain);
    rows[id].team3.games++; rows[id].team3.damage += me3?.damageDealt || 0; if (me3?.hp > 0) rows[id].team3.alive++; if (resultFor(e3) === "p1") rows[id].team3.wins++;

    const allies4 = sampleIds([id], 3, s + idx * 41 + ids.indexOf(id));
    const enemies4 = sampleIds([id, ...allies4], 4, s + idx * 419 + ids.indexOf(id));
    const e4 = run(90, eng => { addTeam(eng, [id, ...allies4], "p1", 250, "left"); addTeam(eng, enemies4, "p2", 250, "right"); }, s + ids.indexOf(id) * 17);
    const me4 = e4.balls.find(b => b.id === id && b.team === "p1" && b.isMain);
    rows[id].team4.games++; rows[id].team4.damage += me4?.damageDealt || 0; if (me4?.hp > 0) rows[id].team4.alive++; if (resultFor(e4) === "p1") rows[id].team4.wins++;
  });
});

const summary = Object.values(rows).map(r => {
  const one = r.oneVOne, ffa = r.ffa, t3 = r.team3, t4 = r.team4;
  const oneWin = one.wins / one.games;
  const oneAlive = one.alive / one.games;
  const oneDps = one.damage / one.games / 60;
  const oneHp = one.hp / max(1, one.alive);
  const ffaAlive = ffa.alive / ffa.games;
  const ffaDps = ffa.damage / ffa.games / 120;
  const teamWin = (t3.wins + t4.wins) / (t3.games + t4.games);
  const teamAlive = (t3.alive + t4.alive) / (t3.games + t4.games);
  const teamDps = (t3.damage + t4.damage) / (t3.games + t4.games) / 90;
  const cap = (v, limit) => min(v, limit);
  const survivalScore = oneAlive * 45 + oneWin * 25 + min(40, oneHp) * 0.45 + ffaAlive * 15 + teamAlive * 15;
  const damageScore = oneWin * 35 + cap(oneDps, 50) * 4 + cap(r.dummy.earlyDps, 60) * 0.3 + cap(r.dummy.lateDps, 60) * 0.15 + cap(ffaDps, 40) * 2 + cap(teamDps, 40) * 2;
  const lateScore = r.dummy.lateDps * 0.6 + ffaAlive * 18 + teamWin * 18 + teamAlive * 10 + oneWin * 14;
  const teamScore = teamWin * 45 + teamAlive * 25 + cap(teamDps, 40) * 3;
  const totalScore = survivalScore * 0.3 + damageScore * 0.25 + lateScore * 0.2 + teamScore * 0.25;
  return {
    id: r.id,
    name: r.name,
    oneVOneWin: +oneWin.toFixed(3),
    oneVOneAlive: +oneAlive.toFixed(3),
    oneVOneDps: +oneDps.toFixed(2),
    ffaAlive: +ffaAlive.toFixed(3),
    ffaDps: +ffaDps.toFixed(2),
    teamWin: +teamWin.toFixed(3),
    teamAlive: +teamAlive.toFixed(3),
    teamDps: +teamDps.toFixed(2),
    dummyEarlyDps: r.dummy.earlyDps,
    dummyLateDps: r.dummy.lateDps,
    survivalScore: +survivalScore.toFixed(2),
    damageScore: +damageScore.toFixed(2),
    lateScore: +lateScore.toFixed(2),
    teamScore: +teamScore.toFixed(2),
    totalScore: +totalScore.toFixed(2),
  };
});

const by = key => [...summary].sort((a, b) => b[key] - a[key]);
const report = {
  meta: {
    rosterCount: ids.length,
    oneVOneMatches: ids.length * (ids.length - 1) * testSeeds.length,
    oneVOneSeconds: 60,
    seedsPerPair: testSeeds.length,
    ffaGamesPerCharacter: ffaSeeds.length,
    team3GamesPerCharacter: teamSeeds.length,
    team4GamesPerCharacter: teamSeeds.length,
  },
  summary,
  rankings: {
    survival: by("survivalScore"),
    damage: by("damageScore"),
    late: by("lateScore"),
    team: by("teamScore"),
    total: by("totalScore"),
  },
};

fs.writeFileSync("balance_results.json", JSON.stringify(report, null, 2), "utf8");
console.log(JSON.stringify(report.meta, null, 2));
console.log("Top total:", report.rankings.total.slice(0, 10).map(x => `${x.name}(${x.totalScore})`).join(", "));
console.log("Wrote balance_results.json");

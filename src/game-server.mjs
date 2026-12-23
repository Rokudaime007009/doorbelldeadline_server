// Servidor de salas do DOORBELL DEADLINE — extraível e sem dependências.
//
// Contrato de API idêntico ao do harness de QA (~/workspace/game-casa/qa/harness):
//   POST /api/rooms                              criar sala (host)
//   POST /api/rooms/:code/join                   entrar com código
//   POST /api/rooms/:code/start                  iniciar (só host)
//   GET  /api/rooms/:code/state?playerId&token   polling de estado
//   POST /api/rooms/:code/pos                    posição/heartbeat (retorna estado)
//   POST /api/rooms/:code/tasks/:id/complete     concluir tarefa marcada
//   POST /api/rooms/:code/unstuck                desbugar (cooldown 20 s)
//   POST /api/rooms/:code/pause                  pause (solo congela o relógio)
//   POST /api/rooms/:code/leave                  sair (migração de host)
//   POST /api/rooms/:code/rejoin                 reconectar com o mesmo token
//   GET  /healthz                                health check (Render + wake-up)
//
// Estado 100% em memória: partidas de 3 min, 2–4 jogadores. Se o processo
// reiniciar/dormir (Render Free), as salas somem — o cliente recebe
// sala_nao_encontrada e volta ao menu com mensagem clara. Sem banco.
//
// Deck oficial de 20 tarefas (17 de deck + 3 só de cadeia), portado das
// fontes do workspace: docs-jogo/tarefas.md (lista/cadeias/regras),
// PROGRESS.md (deck de 17 instâncias únicas na Rodada 4; stands documentados
// de varrer (9,2;-2,0) e da caçamba (1,95;6,80) r=0,45; raios do E
// 0,75–0,95 m da Rodada 5) e moveis-separados/colisores_e_posicoes.json
// (posições reais dos móveis; stand = ponto acessível em frente ao móvel).
// ⚠️ Os stands exatos do artifact (rodada-14) só existem dentro dele; ao
// exportar o client, conferir estes pontos contra os do jogo e ajustar aqui
// se divergirem — as rotas/contrato não mudam.
import http from "node:http";
import { randomUUID, randomInt, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";

const MATCH_SEC = 180;
const UNSTUCK_COOLDOWN_SEC = 20;
const MAX_PLAYERS = 4;
const UNSTUCK_SPOT = { x: 9.3, z: -0.9 }; // porta da frente, olhando p/ dentro
const BODY_LIMIT = 64 * 1024;
const GHOST_AFTER_MS = 30_000;        // sem heartbeat: vaga reservada, depois sai
const LOBBY_TTL_MS = 30 * 60_000;     // lobby parado expira
const FINISHED_TTL_MS = 10 * 60_000;  // resultado expira
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // sem 0/O/1/I/L

// Deck oficial: 17 instâncias únicas (tarefa feita não volta na partida),
// compras na 1ª metade, marcadas iniciais em cômodos distintos (promote()).
// x/z = stand onde o E funciona (validação de distância da conclusão);
// marker = onde fica a bagunça/marcador quando difere do stand;
// pickup/dropoff nas tarefas de carregar (conclusão validada no dropoff).
const DECK = [
  { type: "guardar_compras", label: "Guardar as compras", kind: "carry", room: "despensa",
    x: 15.9, z: -6.15, radius: 0.9, // prateleiras da despensa (15,28–16,94; -6,93)
    pickup: { x: 1.95, z: 6.8, radius: 0.45 }, // caçamba da picape, só por trás
    dropoff: { x: 15.9, z: -6.15, radius: 0.9 } },
  { type: "arrumar_sofa", label: "Organizar o sofá", kind: "hold", room: "sala_estar",
    x: 8.35, z: -2.7, radius: 0.9, marker: { x: 7.52, z: -2.7 } },
  { type: "cozinhar", label: "Cozinhar no fogão", kind: "hold", room: "cozinha",
    x: 16.05, z: -3.02, radius: 0.8, marker: { x: 16.825, z: -3.02 } },
  { type: "arrumar_cama_casal", label: "Arrumar a cama de casal", kind: "hold", room: "quarto_principal",
    x: 6.74, z: -8.55, radius: 0.95, marker: { x: 6.74, z: -9.75 } },
  { type: "lavar_roupa", label: "Colocar roupa na máquina", kind: "hold", room: "lavanderia",
    x: 16.0, z: -8.12, radius: 0.8, marker: { x: 16.78, z: -8.12 } },
  { type: "arrumar_mesa", label: "Arrumar a mesa de jantar", kind: "hold", room: "sala_jantar",
    x: 12.1, z: -2.35, radius: 0.95, marker: { x: 12.1, z: -3.55 } },
  { type: "limpar_banheira", label: "Limpar a banheira", kind: "hold", room: "banheiro_1",
    x: 11.3, z: -11.15, radius: 0.85, marker: { x: 11.3, z: -11.91 } },
  { type: "organizar_garagem", label: "Organizar a garagem", kind: "hold", room: "garagem",
    x: 1.25, z: -2.9, radius: 0.9, marker: { x: 0.405, z: -2.9 } },
  { type: "varrer_sala", label: "Varrer a sala", kind: "hold", room: "sala_estar",
    x: 9.2, z: -2.0, radius: 0.85, marker: { x: 9.2, z: -2.85 } }, // stand documentado (Rodada 9)
  { type: "cha", label: "Fazer chá", kind: "hold", room: "cozinha",
    x: 16.05, z: -2.36, radius: 0.75, marker: { x: 16.825, z: -2.36 } },
  { type: "arrumar_cama_solteiro", label: "Arrumar a cama de solteiro", kind: "hold", room: "quarto_2",
    x: 1.55, z: -11.25, radius: 0.9, marker: { x: 0.62, z: -11.25 } },
  { type: "regar_plantas", label: "Regar as plantas", kind: "hold", room: "externo",
    x: 10.75, z: 1.05, radius: 0.8, marker: { x: 10.75, z: 0.38 } },
  { type: "lavar_louca", label: "Lavar a louça", kind: "hold", room: "cozinha",
    x: 16.05, z: -1.42, radius: 0.8, marker: { x: 16.825, z: -1.42 } },
  { type: "organizar_livros", label: "Organizar os livros", kind: "hold", room: "sala_estar",
    x: 9.3, z: -4.55, radius: 0.8, marker: { x: 9.3, z: -5.16 } },
  { type: "organizar_escrivaninha", label: "Organizar a escrivaninha", kind: "hold", room: "quarto_2",
    x: 2.35, z: -10.4, radius: 0.8, marker: { x: 3.21, z: -10.4 } },
  { type: "levar_caixa", label: "Levar a caixa para a sala", kind: "carry", room: "garagem",
    x: 8.6, z: -3.4, radius: 0.9, // marca da sala (destino)
    pickup: { x: 1.45, z: -0.45, radius: 0.8 }, // caixas da garagem (0,66; -0,45)
    dropoff: { x: 8.6, z: -3.4, radius: 0.9 } },
  { type: "organizar_pneus", label: "Organizar os pneus", kind: "hold", room: "garagem",
    x: 3.9, z: -1.45, radius: 0.85, marker: { x: 3.9, z: -0.66 } },
];
// Só nascem de cadeia (furando a fila, já marcadas): cozinhar/chá → louça
// (empilha na instância do deck se ela estiver ativa), lavar louça →
// guardar louça (50%), lavar roupa → tender (20 s) → guardar (30 s).
const CHAIN_TASKS = {
  lavar_louca: { label: "Lavar a louça", kind: "hold", room: "cozinha",
    x: 16.05, z: -1.42, radius: 0.8, marker: { x: 16.825, z: -1.42 } },
  guardar_louca: { label: "Guardar a louça", kind: "hold", room: "cozinha",
    x: 16.05, z: -0.44, radius: 0.8, marker: { x: 16.825, z: -0.44 } },
  tender_roupa: { label: "Tender a roupa", kind: "hold", room: "lavanderia",
    x: 15.15, z: -9.55, radius: 0.85, marker: { x: 15.15, z: -10.35 } },
  guardar_roupa: { label: "Guardar a roupa", kind: "hold", room: "quarto_principal",
    x: 6.5, z: -11.3, radius: 0.85, marker: { x: 6.5, z: -12.02 } },
};

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".png": "image/png",
  ".jpg": "image/jpeg", ".webp": "image/webp", ".glb": "model/gltf-binary",
  ".svg": "image/svg+xml", ".ico": "image/x-icon",
};

function tokenEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function createGameServer({ staticDir = null, corsOrigins = process.env.DD_CORS_ORIGINS || "*" } = {}) {
  const rooms = new Map();
  const startedAt = Date.now();
  const allowed = corsOrigins.split(",").map((s) => s.trim()).filter(Boolean);

  function corsHeaders(req) {
    const origin = req.headers.origin;
    let allow = null;
    if (allowed.includes("*")) allow = origin || "*";
    else if (origin && allowed.includes(origin)) allow = origin;
    // APK Capacitor usa https://localhost / capacitor://localhost; Electron pode
    // mandar Origin "null" (file://). Com "*" todos passam; sem "*", libere-os
    // explicitamente em DD_CORS_ORIGINS.
    if (!allow) return {};
    return {
      "access-control-allow-origin": allow,
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type",
      "access-control-max-age": "86400",
      vary: "Origin",
    };
  }

  function send(req, res, status, obj) {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...corsHeaders(req),
    });
    res.end(JSON.stringify(obj));
  }
  const err = (req, res, status, code, extra = {}) => send(req, res, status, { error: code, ...extra });

  function newCode() {
    for (let i = 0; i < 50; i++) {
      let code = "";
      for (let j = 0; j < 6; j++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      if (!rooms.has(code)) return code;
    }
    return randomUUID().slice(0, 8).toUpperCase();
  }

  function makePlayer(body, fallbackCharacter) {
    const name = String(body.playerName || "Jogador").slice(0, 24);
    return {
      playerId: randomUUID(), token: randomUUID(), playerName: name,
      character: body.character === "dou" || body.character === "ale" ? body.character : fallbackCharacter,
      carrying: null, x: 8.6, z: -3.4, rotY: 0, anim: "idle",
      lastSeenAt: Date.now(), lastUnstuckAt: 0, teleportSeq: 0,
    };
  }

  function makeTask(def, depth = 0) {
    const task = {
      id: `${def.type}-${randomUUID().slice(0, 8)}`, type: def.type, room: def.room,
      label: def.label ?? def.type, kind: def.kind ?? "hold",
      x: def.x, z: def.z, radius: def.radius ?? 0.85, stack: 1, depth, points: 100,
    };
    if (def.marker) task.marker = { ...def.marker };
    if (def.pickup) task.pickup = { ...def.pickup };
    if (def.dropoff) task.dropoff = { ...def.dropoff };
    return task;
  }

  function publicState(room) {
    tick(room);
    const remaining = room.status !== "playing" ? MATCH_SEC
      : Math.max(0, (room.endsAt - (room.pausedAt ?? Date.now())) / 1000);
    return {
      code: room.code, status: room.status, hostId: room.hostId,
      serverNow: Date.now(),
      players: room.players.map((p) => ({
        playerId: p.playerId, playerName: p.playerName, character: p.character,
        isHost: p.playerId === room.hostId, carrying: p.carrying,
        x: p.x, z: p.z, rotY: p.rotY, anim: p.anim,
        connected: Date.now() - p.lastSeenAt < GHOST_AFTER_MS,
      })),
      score: room.score,
      timer: { totalSec: MATCH_SEC, remainingSec: Math.round(remaining * 10) / 10, paused: room.pausedAt != null },
      tasks: {
        active: room.active.map((t) => ({ ...t })),
        deckRemaining: room.deck.length,
        completed: [...room.completedTypes],
      },
      events: room.events.slice(-20),
    };
  }

  // Prazos de cadeia vencem com o relógio (respeita pause solo).
  function tick(room) {
    if (room.status !== "playing" || room.pausedAt != null) return;
    const t = Date.now();
    room.pending = room.pending.filter((p) => {
      if (p.dueAt > t) return true;
      activate(room, makeTask({ type: p.type, ...CHAIN_TASKS[p.type] }, p.depth), true);
      room.events.push({ kind: "chain_activated", type: p.type });
      return false;
    });
    if (room.endsAt && t >= room.endsAt) {
      room.status = "finished";
      room.finishedAt = t;
      room.events.push({ kind: "time_up", score: room.score });
    }
  }

  function activate(room, task, front = false) {
    if (task.type === "lavar_louca") {
      const existing = room.active.find((t) => t.type === "lavar_louca");
      if (existing) {
        existing.stack += 1;
        room.events.push({ kind: "stacked", type: task.type, stack: existing.stack });
        return existing;
      }
    }
    if (front) room.active.unshift(task); else room.active.push(task);
    return task;
  }

  function promote(room) {
    const target = room.players.length + 2; // marcadas = jogadores + 2
    while (room.active.length < target && room.deck.length) {
      const idx = room.deck.findIndex((t) => !room.active.some((a) => a.room === t.room));
      activate(room, room.deck.splice(idx === -1 ? 0 : idx, 1)[0]);
    }
  }

  function chainOnComplete(room, task) {
    const spawn = (type, delaySec = 0) => {
      if (task.depth >= 2) return;
      if (delaySec > 0) room.pending.push({ type, depth: task.depth + 1, dueAt: Date.now() + delaySec * 1000 });
      else activate(room, makeTask({ type, ...CHAIN_TASKS[type] }, task.depth + 1), true);
      room.events.push({ kind: "chain_spawned", from: task.type, type, delaySec });
    };
    if (task.type === "cozinhar") spawn("lavar_louca");                    // sempre
    else if (task.type === "cha") { if (Math.random() < 0.7) spawn("lavar_louca"); }
    else if (task.type === "lavar_louca") { if (Math.random() < 0.5) spawn("guardar_louca"); }
    else if (task.type === "lavar_roupa") spawn("tender_roupa", 20);
    else if (task.type === "tender_roupa") spawn("guardar_roupa", 30);
  }

  function removePlayer(room, player) {
    const wasHost = player.playerId === room.hostId;
    room.players = room.players.filter((p) => p.playerId !== player.playerId);
    if (!room.players.length) { rooms.delete(room.code); return { roomClosed: true }; }
    if (wasHost) {
      room.hostId = room.players[0].playerId;
      room.events.push({ kind: "host_migrated", newHostId: room.hostId });
    }
    return { roomClosed: false };
  }

  // Limpeza periódica: fantasmas (sem heartbeat), lobbies/resultados velhos.
  // Durante a partida o polling (150 ms) mantém todo mundo "visto" e também
  // mantém o serviço acordado no Render — keep-alive legítimo, tráfego real.
  const sweep = setInterval(() => {
    const t = Date.now();
    for (const room of [...rooms.values()]) {
      for (const p of [...room.players]) {
        if (t - p.lastSeenAt > GHOST_AFTER_MS) {
          room.events.push({ kind: "player_timeout", playerId: p.playerId });
          if (removePlayer(room, p).roomClosed) break;
        }
      }
      if (!rooms.has(room.code)) continue;
      if (room.status === "lobby" && t - room.createdAt > LOBBY_TTL_MS) rooms.delete(room.code);
      else if (room.status === "finished" && t - (room.finishedAt || t) > FINISHED_TTL_MS) rooms.delete(room.code);
    }
  }, 10_000);
  sweep.unref?.();

  async function serveStatic(req, res, pathname) {
    if (!staticDir) return false;
    const rel = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, "");
    const file = join(staticDir, rel === "/" || rel === "." ? "index.html" : rel);
    try {
      const data = await readFile(file);
      res.writeHead(200, { "content-type": MIME[extname(file)] || "application/octet-stream", ...corsHeaders(req) });
      res.end(data);
      return true;
    } catch {
      try { // fallback SPA
        const data = await readFile(join(staticDir, "index.html"));
        res.writeHead(200, { "content-type": MIME[".html"], ...corsHeaders(req) });
        res.end(data);
        return true;
      } catch { return false; }
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean);

      if (req.method === "OPTIONS") { // preflight CORS (APK/PC/web)
        res.writeHead(204, corsHeaders(req));
        return res.end();
      }

      // Health check: Render usa para saber que subiu; o cliente usa como
      // wake-up ao abrir o menu (cold start). Resposta mínima e rápida.
      if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/health")) {
        let players = 0;
        for (const r of rooms.values()) players += r.players.length;
        return send(req, res, 200, {
          ok: true, service: "doorbell-deadline-server", version: "1.0.1",
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          rooms: rooms.size, players,
        });
      }

      if (parts[0] !== "api") {
        if (req.method === "GET" && (await serveStatic(req, res, url.pathname))) return;
        if (req.method === "GET" && url.pathname === "/") {
          return send(req, res, 200, { ok: true, service: "doorbell-deadline-server", health: "/healthz" });
        }
        return err(req, res, 404, "not_found");
      }
      if (parts[1] !== "rooms") return err(req, res, 404, "not_found");

      let body = {};
      if (req.method === "POST") {
        const chunks = [];
        let size = 0;
        for await (const c of req) {
          size += c.length;
          if (size > BODY_LIMIT) return err(req, res, 413, "corpo_grande_demais");
          chunks.push(c);
        }
        try { body = JSON.parse(Buffer.concat(chunks).toString() || "{}"); }
        catch { return err(req, res, 400, "json_invalido"); }
      }

      // POST /api/rooms — criar sala
      if (req.method === "POST" && parts.length === 2) {
        const player = makePlayer(body, "ale");
        const room = {
          code: newCode(), status: "lobby", hostId: player.playerId, players: [player],
          active: [], deck: [], pending: [], completedTypes: [], score: 0,
          endsAt: 0, pausedAt: null, events: [], createdAt: Date.now(), finishedAt: 0,
        };
        rooms.set(room.code, room);
        return send(req, res, 201, { code: room.code, playerId: player.playerId, token: player.token, ...publicState(room) });
      }

      const room = rooms.get(String(parts[2] || "").toUpperCase());
      if (!room) return err(req, res, 404, "sala_nao_encontrada");
      const action = parts[3];

      // POST /api/rooms/:code/join
      if (req.method === "POST" && action === "join") {
        if (room.status === "closed" || room.status === "finished") return err(req, res, 410, "sala_encerrada");
        if (room.players.length >= MAX_PLAYERS) return err(req, res, 409, "sala_cheia");
        const player = makePlayer(body, "dou");
        room.players.push(player);
        room.events.push({ kind: "player_joined", playerId: player.playerId });
        return send(req, res, 200, { code: room.code, playerId: player.playerId, token: player.token, ...publicState(room) });
      }

      // Demais rotas exigem auth (playerId + token secreto), body ou query.
      const auth = {
        playerId: body.playerId ?? url.searchParams.get("playerId"),
        token: body.token ?? url.searchParams.get("token"),
      };
      const player = room.players.find((p) => p.playerId === auth.playerId);
      if (!player || !tokenEq(player.token, auth.token)) return err(req, res, 401, "token_invalido");
      player.lastSeenAt = Date.now(); // heartbeat implícito em toda chamada

      if (req.method === "GET" && action === "state") return send(req, res, 200, publicState(room));

      if (req.method === "POST" && action === "rejoin") {
        return send(req, res, 200, { code: room.code, playerId: player.playerId, ...publicState(room) });
      }

      // Posição + heartbeat; devolve o estado (polling de mão única).
      if (req.method === "POST" && action === "pos") {
        if (Number.isFinite(body.x)) player.x = body.x;
        if (Number.isFinite(body.z)) player.z = body.z;
        if (Number.isFinite(body.rotY)) player.rotY = body.rotY;
        if (typeof body.anim === "string") player.anim = body.anim.slice(0, 24);
        if ("carrying" in body) player.carrying = body.carrying ?? null;
        return send(req, res, 200, publicState(room));
      }

      if (req.method === "POST" && action === "start") {
        if (player.playerId !== room.hostId) return err(req, res, 403, "somente_host");
        room.deck = DECK.map((d) => makeTask(d));
        // Sacolas de compras escalam com a equipe: 4 solo / 6 dupla / 8 trio+.
        const compras = room.deck.find((t) => t.type === "guardar_compras");
        if (compras) compras.bags = room.players.length === 1 ? 4 : room.players.length === 2 ? 6 : 8;
        room.active = []; room.pending = []; room.completedTypes = []; room.score = 0;
        room.status = "playing"; room.pausedAt = null; room.finishedAt = 0;
        room.endsAt = Date.now() + MATCH_SEC * 1000;
        promote(room);
        room.events.push({ kind: "started", players: room.players.length });
        return send(req, res, 200, publicState(room));
      }

      if (req.method === "POST" && action === "tasks" && parts[5] === "complete") {
        tick(room);
        const task = room.active.find((t) => t.id === parts[4]);
        if (!task) return err(req, res, 409, "task_not_active"); // não marcada / já feita
        const dist = Math.hypot((body.x ?? 1e9) - task.x, (body.z ?? 1e9) - task.z);
        if (dist > task.radius) return err(req, res, 409, "muito_longe", { dist, radius: task.radius });
        room.active = room.active.filter((t) => t.id !== task.id);
        room.completedTypes.push(task.type);
        room.score += task.points;
        chainOnComplete(room, task);
        promote(room);
        if (!room.active.length && !room.deck.length && !room.pending.length) {
          room.status = "finished";
          room.finishedAt = Date.now();
        }
        return send(req, res, 200, { completed: task.type, points: task.points, ...publicState(room) });
      }

      if (req.method === "POST" && action === "unstuck") {
        const since = (Date.now() - player.lastUnstuckAt) / 1000;
        if (player.lastUnstuckAt && since < UNSTUCK_COOLDOWN_SEC) {
          return err(req, res, 429, "unstuck_cooldown", { retryAfterSec: Math.ceil(UNSTUCK_COOLDOWN_SEC - since) });
        }
        player.lastUnstuckAt = Date.now();
        player.teleportSeq += 1;
        player.x = UNSTUCK_SPOT.x; player.z = UNSTUCK_SPOT.z;
        const carryingReturned = player.carrying; player.carrying = null; // item volta à origem
        return send(req, res, 200, { x: UNSTUCK_SPOT.x, z: UNSTUCK_SPOT.z, teleportSeq: player.teleportSeq, carryingReturned });
      }

      if (req.method === "POST" && action === "pause") {
        const solo = room.players.length === 1;
        if (body.paused && solo && room.pausedAt == null && room.status === "playing") room.pausedAt = Date.now();
        else if (!body.paused && room.pausedAt != null) {
          const shift = Date.now() - room.pausedAt;
          room.endsAt += shift;
          room.pending.forEach((p) => { p.dueAt += shift; });
          room.pausedAt = null;
        }
        // Multiplayer: pause é local, o relógio NÃO congela para os outros.
        return send(req, res, 200, publicState(room));
      }

      if (req.method === "POST" && action === "leave") {
        const { roomClosed } = removePlayer(room, player);
        if (roomClosed) return send(req, res, 200, { left: true, roomClosed: true });
        return send(req, res, 200, { left: true, roomClosed: false, ...publicState(room) });
      }

      return err(req, res, 404, "not_found");
    } catch (e) {
      console.error("[servidor] erro:", e);
      if (!res.headersSent) err(req, res, 500, "erro_interno");
      else res.end();
    }
  });

  server.on("close", () => clearInterval(sweep));
  return server;
}

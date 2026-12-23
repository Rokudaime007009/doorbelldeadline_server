// Servidor de salas do DOORBELL DEADLINE — extraível e sem dependências.
//
// Deck OFICIAL de 20 tarefas (rodada 15, exportado do artifact
// visita-em-5-minutos: server/src/game-data.ts + lógica de
// server/src/actions.ts portada para memória). Mesmas rotas do
// contrato anterior, mais a rota de pegar item:
//   POST /api/rooms                              criar sala (host; solo=true já joga)
//   POST /api/rooms/:code/join                   entrar com código (4 letras)
//   POST /api/rooms/:code/start                  iniciar (só host)
//   GET  /api/rooms/:code/state?playerId&token   polling de estado
//   POST /api/rooms/:code/pos                    posição/heartbeat (retorna estado)
//   POST /api/rooms/:code/tasks/:id/pickup       pegar sacola/caixa (marcada)
//   POST /api/rooms/:code/tasks/:id/complete     concluir tarefa marcada
//   POST /api/rooms/:code/unstuck                desbugar (cooldown 20 s)
//   POST /api/rooms/:code/pause                  pause (solo congela o relógio)
//   POST /api/rooms/:code/leave                  sair (migração de host)
//   POST /api/rooms/:code/rejoin                 reconectar com o mesmo token
//   GET  /healthz                                health check (Render + wake-up)
//
// Estado 100% em memória: partidas de 3 min, 1–2 jogadores. Se o processo
// reiniciar/dormir (Render Free), as salas somem — o cliente recebe
// sala_nao_encontrada e volta ao menu com mensagem clara. Sem banco.
// Regras idênticas ao artifact: só tarefa MARCADA pode ser feita, zona
// do E exata por tarefa, mãos ocupadas só entregam (pickup obrigatório
// antes do dropoff; carregando, outra tarefa é recusada), cadeias geram
// louça/tender/guardar, tarefa feita não volta na partida.
// Correções QA online (2026-12-23): start só em lobby/finished (host não
// reseta partida em andamento); join no meio da partida promove as
// marcadas para jogadores+2 na hora; fantasma tem graça de 90 s sem
// heartbeat mantendo vaga, token, host e item carregado (celular em
// segundo plano/tela bloqueada) — só depois disso sai da sala e o host
// migra. Recusas de regra voltam com erro tipado + state (o cliente lê
// ok:false sem lançar).
import http from "node:http";
import { gzipSync } from "node:zlib";
import { randomUUID, randomInt, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";

const MATCH_SEC = 180;
const MAX_PLAYERS = 2; // regra do Douglas: sala só p/ 2 jogadores
const PRESENT_MS = 6000; // avatar "presente" na tela (heartbeat recente)
const GHOST_GRACE_MS = 90_000; // sem heartbeat: mantém vaga/token por 90 s
const BODY_LIMIT = 64 * 1024;
const LOBBY_TTL_MS = 30 * 60_000;
const FINISHED_TTL_MS = 10 * 60_000;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // sem 0/O/1/I/L

// Deck oficial (20 tarefas: 16 do deck + 4 só de cadeia), stands e
// raios reais do jogo. Gerado de server/src/game-data.ts do artifact.
const TASK_DEFS = [{"type":"fogao","label":"Preparar a comida","hint":"Segure para cozinhar no fogão","room":"Cozinha","kind":"hold","marker":{"x":16.9,"z":-3.17},"stand":{"x":15.6,"z":-3.05},"holdSecs":3.2,"interactRadius":0.8,"points":100,"color":"#ff5d47","chain":"louca","chainChance":1},{"type":"louca","label":"Lavar a louça","hint":"Segure para lavar na pia","room":"Cozinha","kind":"hold","marker":{"x":16.7,"z":-1.4},"stand":{"x":15.6,"z":-1.4},"holdSecs":3,"interactRadius":0.8,"points":100,"color":"#4d96ff","chain":"guardar_louca","chainChance":0.5},{"type":"cama","label":"Arrumar a cama","hint":"Segure para arrumar a cama de casal","room":"Quarto principal","kind":"hold","marker":{"x":6.8,"z":-9.8},"stand":{"x":8.4,"z":-9.8},"holdSecs":3,"interactRadius":0.95,"points":100,"color":"#9b5de5"},{"type":"cama2","label":"Arrumar a cama do quarto 2","hint":"Segure para arrumar a cama de solteiro","room":"Quarto 2","kind":"hold","marker":{"x":0.65,"z":-11.2},"stand":{"x":1.8,"z":-11.2},"holdSecs":2.6,"interactRadius":0.85,"points":100,"color":"#f15bb5"},{"type":"roupa","label":"Colocar roupa na máquina","hint":"Segure para ligar a máquina de lavar","room":"Lavanderia","kind":"hold","marker":{"x":16.7,"z":-8.1},"stand":{"x":15.6,"z":-8.1},"holdSecs":2.8,"interactRadius":0.8,"points":100,"color":"#2ec4a6","chain":"tender","chainChance":1},{"type":"mesa","label":"Arrumar a mesa de jantar","hint":"Segure para pôr a mesa","room":"Sala de jantar","kind":"hold","marker":{"x":12.1,"z":-3.6},"stand":{"x":10.7,"z":-3.6},"holdSecs":3,"interactRadius":0.9,"points":100,"color":"#ffc53d"},{"type":"sofa","label":"Organizar o sofá","hint":"Segure para ajeitar as almofadas","room":"Sala de estar","kind":"hold","marker":{"x":7.5,"z":-2.7},"stand":{"x":8.55,"z":-2.7},"holdSecs":2.6,"interactRadius":0.85,"points":100,"color":"#00bbf9"},{"type":"banheira","label":"Limpar a banheira","hint":"Segure para esfregar a banheira","room":"Banheiro 1","kind":"hold","marker":{"x":11.3,"z":-11.85},"stand":{"x":11.3,"z":-10.6},"holdSecs":3,"interactRadius":0.85,"points":100,"color":"#43d17c"},{"type":"caixa","label":"Levar a caixa para a sala","hint":"Pegue a caixa na garagem e leve até a sala","room":"Garagem → Sala","kind":"carry","marker":{"x":9.3,"z":-0.65},"stand":{"x":9.3,"z":-1.35},"pickup":{"marker":{"x":0.7,"z":-0.55},"stand":{"x":1.9,"z":-0.7}},"holdSecs":0.9,"interactRadius":0.8,"points":150,"color":"#ff8c42"},{"type":"compras","label":"Guardar as compras","hint":"Pegue as sacolas na caçamba da picape e leve para a despensa","room":"Picape → Despensa","kind":"carry","marker":{"x":15.35,"z":-6.9},"stand":{"x":15.55,"z":-6.05},"pickup":{"marker":{"x":1.67,"z":5.37},"stand":{"x":1.95,"z":6.8},"radius":0.45},"holdSecs":0.9,"interactRadius":0.8,"points":150,"color":"#fee440","trips":4},{"type":"cha","label":"Fazer um chá","hint":"Segure para esquentar a chaleira e servir o chá","room":"Cozinha","kind":"hold","marker":{"x":16.96,"z":-3.17},"stand":{"x":15.6,"z":-3.45},"holdSecs":2.6,"interactRadius":0.8,"points":80,"color":"#e07a5f","chain":"louca","chainChance":0.7},{"type":"livros","label":"Organizar os livros","hint":"Segure para alinhar os livros da estante","room":"Sala de estar","kind":"hold","marker":{"x":9.3,"z":-5.16},"stand":{"x":9.3,"z":-4.3},"holdSecs":2.6,"interactRadius":0.8,"points":80,"color":"#e76f51"},{"type":"vasos","label":"Regar os vasos","hint":"Segure para regar os vasos da frente","room":"Exterior","kind":"hold","marker":{"x":10.75,"z":0.38},"stand":{"x":10.75,"z":1.55},"holdSecs":2.6,"interactRadius":0.85,"points":80,"color":"#57cc99"},{"type":"pia2","label":"Limpar a pia do banheiro 2","hint":"Segure para esfregar a pia","room":"Banheiro 2","kind":"hold","marker":{"x":3.9,"z":-9.2},"stand":{"x":4.7,"z":-9.2},"holdSecs":2.6,"interactRadius":0.75,"points":80,"color":"#48cae4"},{"type":"escrivaninha","label":"Organizar a escrivaninha","hint":"Segure para empilhar os papéis","room":"Quarto 2","kind":"hold","marker":{"x":3.21,"z":-10.4},"stand":{"x":2.05,"z":-10.4},"holdSecs":2.6,"interactRadius":0.75,"points":80,"color":"#f4a261"},{"type":"garagem","label":"Organizar a garagem","hint":"Segure para empilhar os pneus e as ferramentas","room":"Garagem","kind":"hold","marker":{"x":3.9,"z":-0.66},"stand":{"x":2.95,"z":-0.66},"holdSecs":3,"interactRadius":0.9,"points":100,"color":"#6c757d"},{"type":"varrer","label":"Varrer a sala","hint":"Segure para varrer a sujeira do chão","room":"Sala de estar","kind":"hold","marker":{"x":9.2,"z":-2.85},"stand":{"x":9.2,"z":-2},"holdSecs":3,"interactRadius":0.9,"points":100,"color":"#bc6c25"},{"type":"guardar_louca","label":"Guardar a louça limpa","hint":"Segure para guardar os pratos no armário","room":"Cozinha","kind":"hold","marker":{"x":16.7,"z":-0.44},"stand":{"x":15.55,"z":-1.25},"holdSecs":2.4,"interactRadius":0.8,"points":80,"color":"#90e0ef","chainOnly":true},{"type":"tender","label":"Tender a roupa lavada","hint":"A máquina terminou: segure para tender no varal","room":"Lavanderia","kind":"hold","marker":{"x":15.15,"z":-10.35},"stand":{"x":15.15,"z":-9.5},"holdSecs":3,"interactRadius":0.85,"points":100,"color":"#80ed99","chainOnly":true,"chain":"guardar_roupa","chainChance":1,"chainDelaySecs":20},{"type":"guardar_roupa","label":"Guardar a roupa seca","hint":"Segure para guardar a roupa no guarda-roupa","room":"Quarto principal","kind":"hold","marker":{"x":6.5,"z":-12.02},"stand":{"x":8.15,"z":-10.6},"holdSecs":2.8,"interactRadius":0.9,"points":100,"color":"#c77dff","chainOnly":true,"chainDelaySecs":30}];
const TASK_BY_TYPE = Object.fromEntries(TASK_DEFS.map((t) => [t.type, t]));
const SPAWNS = [{"x": 8.8, "z": -1.5}, {"x": 9.7, "z": -1.5}, {"x": 8.8, "z": -2.4}, {"x": 9.7, "z": -2.4}];
const FRONT_DOOR_SLOTS = [{"x": 9.3, "z": -0.9, "rot": 3.141592653589793}, {"x": 8.55, "z": -0.9, "rot": 3.141592653589793}, {"x": 7.8, "z": -0.9, "rot": 3.141592653589793}, {"x": 8.55, "z": -1.65, "rot": 3.141592653589793}];

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".glb": "model/gltf-binary", ".svg": "image/svg+xml", ".ico": "image/x-icon",
};

function tokenEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function createGameServer({ staticDir = null, corsOrigins = process.env.DD_CORS_ORIGINS || "*",
  ghostGraceMs = Number(process.env.DD_GHOST_GRACE_MS) || GHOST_GRACE_MS } = {}) {
  const rooms = new Map();
  const startedAt = Date.now();
  const allowed = corsOrigins.split(",").map((s) => s.trim()).filter(Boolean);

  function corsHeaders(req) {
    const origin = req.headers.origin;
    let allow = null;
    if (allowed.includes("*")) allow = origin || "*";
    else if (origin && allowed.includes(origin)) allow = origin;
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
    const body = Buffer.from(JSON.stringify(obj));
    const gz = body.length > 512 && /gzip/.test(req.headers["accept-encoding"] || "");
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(gz ? { "content-encoding": "gzip" } : {}),
      ...corsHeaders(req),
    });
    res.end(gz ? gzipSync(body) : body);
  }
  const err = (req, res, status, code, extra = {}) => send(req, res, status, { error: code, ...extra });

  function newCode() {
    for (let i = 0; i < 50; i++) {
      let code = "";
      for (let j = 0; j < 4; j++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      if (!rooms.has(code)) return code;
    }
    return randomUUID().slice(0, 4).toUpperCase();
  }

  function makePlayer(body, colorIdx) {
    const spawn = SPAWNS[colorIdx % SPAWNS.length] ?? SPAWNS[0];
    return {
      id: randomUUID(), token: randomUUID(),
      name: String(body.playerName || body.name || "Jogador").trim().slice(0, 16) || "Jogador",
      character: body.character === "dou" ? "dou" : "ale",
      colorIdx, x: spawn.x, z: spawn.z, rot: Math.PI, moving: false,
      carrying: null, carryCount: 0, carrySide: "",
      actionType: null, actionProgress: 0,
      points: 0, tasksDone: 0, paused: false, teleportSeq: 0,
      unstuckAt: 0, unstuckRequestId: "",
      joinedAt: Date.now(), lastSeenAt: Date.now(),
    };
  }

  const present = (room, now = Date.now()) =>
    room.players.filter((p) => now - p.lastSeenAt < PRESENT_MS);
  // Host = jogador mais antigo ainda na sala. Quem está dentro da graça
  // de fantasma continua na sala (vaga/token/host mantidos); a migração
  // só acontece na saída explícita ou quando a graça expira (pruneGhosts).
  const hostOf = (room) => room.players[0] ?? null;

  // Remove quem passou da graça sem heartbeat: devolve o item carregado
  // à origem, avisa a sala, migra o host e fecha a sala se esvaziar.
  // Sala solo pausada não expira ninguém (relógio congelado, ninguém é
  // prejudicado; o pause já se desfaz sozinho após 10 min em settle()).
  // Regra do Douglas: segundo jogador sair encerra a partida, mas a
  // sala continua — volta pro menu/lobby com o mesmo código pra outra
  // pessoa entrar. Anfitrião sair derruba a sala (ver leave/pruneGhosts).
  const bumpVersion = (room) => { room.version = (room.version || 1) + 1; };

  function resetRoomToLobby(room, noticeText) {
    room.createdAt = Date.now(); room.updatedAt = Date.now();
    Object.assign(room, { phase: "lobby", score: 0, tasksDone: 0, tasks: [],
      doneTypes: [], spawnedTypes: [], bonusAwarded: false, activeTarget: 3,
      deckTotal: 0, endsAt: null, pausedAt: null, finishedAt: 0 });
    for (const p of room.players) {
      Object.assign(p, { carrying: null, carryCount: 0, carrySide: "",
        actionType: null, actionProgress: 0, points: 0, tasksDone: 0, paused: false });
    }
    room.notice = noticeText;
    room.noticeSeq += 1;
    room.events.push({ kind: "match_ended_room_open", code: room.code });
    bumpVersion(room);
  }

  function pruneGhosts(room, now = Date.now()) {
    if (room.pausedAt) return [];
    const expired = room.players.filter((p) => now - p.lastSeenAt >= ghostGraceMs);
    if (!expired.length) return [];
    const wasHostId = room.players[0]?.id;
    for (const p of expired) returnCarried(room, p);
    room.players = room.players.filter((p) => !expired.includes(p));
    for (const p of expired) room.events.push({ kind: "player_timeout", playerId: p.id });
    const hostExpired = expired.some((p) => p.id === wasHostId);
    if (hostExpired || room.players.length === 0) {
      // Anfitrião saiu/caiu de vez: a sala é derrubada automaticamente.
      rooms.delete(room.code);
    } else {
      // Segundo jogador caiu: partida encerrada, sala volta ao lobby.
      resetRoomToLobby(room,
        `${expired[0].name} caiu — partida encerrada. Sala ${room.code} aberta para outra pessoa entrar.`);
    }
    return expired;
  }

  // --- deck / cadeias / promoção (mesma lógica do artifact) ---
  function createDeck(room, playerCount) {
    const pool = TASK_DEFS.filter((t) => !t.chainOnly);
    room.activeTarget = playerCount + 2;
    const shuffleDeck = () => {
      const deck = []; const remaining = [...pool]; let prevRoom = "";
      while (remaining.length) {
        const candidates = remaining.filter((t) => t.room !== prevRoom);
        const list = candidates.length ? candidates : remaining;
        const pick = list[Math.floor(Math.random() * list.length)];
        deck.push(pick); prevRoom = pick.room;
        remaining.splice(remaining.indexOf(pick), 1);
      }
      return deck;
    };
    let deck = shuffleDeck();
    for (let attempt = 0; attempt < 60; attempt++) {
      const comprasIdx = deck.findIndex((t) => t.type === "compras");
      const roupaIdx = deck.findIndex((t) => t.type === "roupa");
      const firstRooms = new Set(deck.slice(0, room.activeTarget).map((t) => t.room));
      if (comprasIdx >= 0 && comprasIdx < deck.length / 2 && roupaIdx >= 0 &&
          roupaIdx <= 9 && firstRooms.size === Math.min(room.activeTarget, deck.length)) break;
      deck = shuffleDeck();
    }
    const bags = playerCount <= 1 ? 4 : playerCount === 2 ? 6 : 8;
    room.tasks = deck.map((def, i) => ({
      id: randomUUID(), type: def.type,
      stage: def.kind === "carry" ? "pickup" : "do",
      carrierId: null,
      remaining: def.type === "compras" ? bags : (def.trips ?? 1),
      bagsTotal: def.type === "compras" ? bags : (def.trips ?? 1),
      active: i < room.activeTarget, deckOrder: i, availableAt: null,
      createdAt: Date.now(),
    }));
    room.deckTotal = deck.length;
    room.spawnedTypes = deck.map((t) => t.type);
  }

  function promoteTasks(room) {
    if (room.phase !== "playing" || room.pausedAt) return;
    const now = Date.now();
    let activeCount = room.tasks.filter((t) => t.active).length;
    const ordered = [...room.tasks].sort((a, b) => a.deckOrder - b.deckOrder || a.createdAt - b.createdAt);
    for (const task of ordered) {
      if (activeCount >= room.activeTarget) break;
      if (task.active) continue;
      if (task.availableAt && task.availableAt > now) continue;
      task.active = true; activeCount++; bumpVersion(room);
    }
  }

  function generateChainTask(room, type) {
    const def = TASK_BY_TYPE[type];
    if (!def) return false;
    const activeCount = room.tasks.filter((t) => t.active).length;
    const canMark = activeCount < room.activeTarget + 2;
    const pending = room.tasks.find((t) => t.type === type);
    if (pending) {
      pending.remaining += 1;
      pending.active = pending.active || canMark;
      bumpVersion(room);
      return true;
    }
    room.doneTypes = room.doneTypes.filter((t) => t !== type);
    if (!room.spawnedTypes.includes(type)) room.spawnedTypes.push(type);
    const delayMs = (def.chainDelaySecs ?? 0) * 1000;
    room.tasks.push({
      id: randomUUID(), type,
      stage: def.kind === "carry" ? "pickup" : "do",
      carrierId: null, remaining: 1, bagsTotal: 1, active: canMark,
      deckOrder: -1000 + room.tasks.length,
      availableAt: delayMs > 0 ? Date.now() + delayMs : null,
      createdAt: Date.now(),
    });
    bumpVersion(room);
    promoteTasks(room);
    return true;
  }

  function shiftDeadlines(room, deltaMs) {
    if (room.endsAt) room.endsAt += deltaMs;
    for (const t of room.tasks) if (t.availableAt) t.availableAt += deltaMs;
    room.pausedAt = null;
  }

  function settle(room) {
    const now = Date.now();
    if (room.phase === "playing" && !room.pausedAt && room.endsAt && now >= room.endsAt) {
      room.phase = "finished"; room.finishedAt = now;
      room.events.push({ kind: "time_up", score: room.score });
      bumpVersion(room);
    }
    // Item carregado só volta à origem quando a graça do carregador
    // expira (pruneGhosts) ou ele sai/desbuga — não aos 6 s de ausência.
    pruneGhosts(room, now);
    promoteTasks(room);
  }

  // Estado parcial no polling: se o cliente já tem esta versão
  // estrutural (tarefas/deck/fase), manda só o dinâmico (jogadores,
  // timer, placar). Corta a maior parte dos bytes a cada pos, sem
  // plano pago. Qualquer mudança estrutural sobe room.version e o
  // próximo pos volta completo.
  function publicState(room, knownVersion = null) {
    settle(room);
    const partial = knownVersion != null && knownVersion === (room.version || 1);
    const r3 = (v) => Math.round(v * 1000) / 1000;
    const now = Date.now();
    const host = hostOf(room, now);
    const remainingSec = room.phase !== "playing" || !room.endsAt ? MATCH_SEC
      : Math.max(0, ((room.endsAt + (room.pausedAt ? now - room.pausedAt : 0)) - now) / 1000);
    const state = {
      code: room.code, phase: room.phase, status: room.phase,
      stateVersion: room.version || 1, partial,
      hostId: host?.id ?? null,
      score: room.score, tasksDone: room.tasksDone,
      endsAt: room.endsAt ? room.endsAt + (room.pausedAt ? now - room.pausedAt : 0) : null,
      serverNow: now,
      timer: { totalSec: MATCH_SEC, remainingSec: Math.round(remainingSec * 10) / 10, paused: room.pausedAt != null },
      players: room.players.map((p) => ({
        id: p.id, playerId: p.id, name: p.name, playerName: p.name,
        character: p.character, colorIdx: p.colorIdx,
        x: r3(p.x), z: r3(p.z), rot: r3(p.rot), rotY: r3(p.rot), moving: p.moving,
        anim: p.actionType ?? (p.moving ? "walk" : "idle"),
        carrying: p.carrying, actionType: p.actionType, actionProgress: r3(p.actionProgress || 0),
        carryCount: p.carryCount, carrySide: p.carrySide,
        points: p.points, tasksDone: p.tasksDone,
        present: now - p.lastSeenAt < PRESENT_MS,
        connected: now - p.lastSeenAt < ghostGraceMs,
        host: p.id === host?.id, isHost: p.id === host?.id,
        paused: p.paused, teleportSeq: p.teleportSeq,
      })),
      activeTarget: room.activeTarget, soloPaused: room.pausedAt != null,
      notice: room.notice, noticeSeq: room.noticeSeq,
      events: room.events.slice(-20),
    };
    if (!partial) {
      state.tasks = room.tasks
        .slice()
        .sort((a, b) => a.deckOrder - b.deckOrder || a.createdAt - b.createdAt)
        .map((t) => ({
          id: t.id, type: t.type, stage: t.stage, carrierId: t.carrierId,
          remaining: t.remaining, active: t.active, availableAt: t.availableAt,
        }));
      state.activeTasks = room.tasks.filter((t) => t.active).map((t) => {
        const def = TASK_BY_TYPE[t.type];
        const point = t.stage === "pickup" && def?.pickup ? def.pickup.marker : def?.marker;
        return { id: t.id, type: t.type, room: def?.room, x: point?.x, z: point?.z,
          radius: t.stage === "pickup" && def?.pickup?.radius ? def.pickup.radius : def?.interactRadius,
          points: def?.points, stage: t.stage, remaining: t.remaining };
      });
      state.doneTypes = [...room.doneTypes];
      state.spawnedTypes = [...room.spawnedTypes];
      state.houseReady = room.bonusAwarded;
      state.deckTotal = room.deckTotal;
      state.ghostGraceSec = Math.round(ghostGraceMs / 1000);
    }
    return state;
  }

  function startMatch(room) {
    if (room.players.length > 1 && room.players[1].character === room.players[0].character) {
      room.players[1].character = room.players[0].character === "dou" ? "ale" : "dou";
    }
    room.players.forEach((p, i) => {
      const spawn = SPAWNS[i % SPAWNS.length] ?? SPAWNS[0];
      Object.assign(p, { x: spawn.x, z: spawn.z, rot: Math.PI, moving: false,
        carrying: null, carryCount: 0, carrySide: "", actionType: null,
        actionProgress: 0, points: 0, tasksDone: 0, paused: false });
    });
    Object.assign(room, { phase: "playing", score: 0, tasksDone: 0,
      doneTypes: [], spawnedTypes: [], bonusAwarded: false, pausedAt: null,
      endsAt: Date.now() + MATCH_SEC * 1000, finishedAt: 0 });
    createDeck(room, room.players.length);
    room.events.push({ kind: "started", players: room.players.length });
    bumpVersion(room);
  }

  function nearStand(player, taskType, stage) {
    const def = TASK_BY_TYPE[taskType];
    if (!def) return false;
    const stand = stage === "pickup" && def.pickup ? def.pickup.stand : def.stand;
    const radius = stage === "pickup" && def.pickup?.radius ? def.pickup.radius : def.interactRadius;
    return Math.hypot(player.x - stand.x, player.z - stand.z) <= radius;
  }

  function returnCarried(room, player) {
    for (const task of room.tasks) {
      if (task.carrierId === player.id) { task.stage = "pickup"; task.carrierId = null; }
    }
    player.carrying = null; player.carryCount = 0; player.carrySide = "";
    player.actionType = null; player.actionProgress = 0;
  }

  // Limpeza: fantasmas além da graça, lobbies/resultados velhos e
  // salas abandonadas (3 h). Requisições também podam na hora (handler).
  const sweep = setInterval(() => {
    const t = Date.now();
    for (const room of [...rooms.values()]) {
      pruneGhosts(room, t);
      if (!rooms.has(room.code)) continue;
      if (room.phase === "lobby" && t - Math.max(room.createdAt, room.updatedAt || 0) > LOBBY_TTL_MS) rooms.delete(room.code);
      else if (room.phase === "finished" && t - (room.finishedAt || t) > FINISHED_TTL_MS) rooms.delete(room.code);
      else if (t - room.updatedAt > 3 * 60 * 60_000) rooms.delete(room.code);
    }
  }, 15_000);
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
      try {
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

      if (req.method === "OPTIONS") {
        res.writeHead(204, corsHeaders(req));
        return res.end();
      }
      if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/health")) {
        let players = 0;
        for (const r of rooms.values()) players += r.players.length;
        return send(req, res, 200, {
          ok: true, service: "doorbell-deadline-server", version: "1.0.3",
          deck: "oficial-20", ghostGraceSec: Math.round(ghostGraceMs / 1000),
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
        const chunks = []; let size = 0;
        for await (const c of req) {
          size += c.length;
          if (size > BODY_LIMIT) return err(req, res, 413, "corpo_grande_demais");
          chunks.push(c);
        }
        try { body = JSON.parse(Buffer.concat(chunks).toString() || "{}"); }
        catch { return err(req, res, 400, "json_invalido"); }
      }

      // POST /api/rooms — criar sala (solo=true já começa a partida)
      if (req.method === "POST" && parts.length === 2) {
        const player = makePlayer(body, 0);
        const room = {
          code: newCode(), phase: "lobby", players: [player], tasks: [],
          score: 0, tasksDone: 0, doneTypes: [], spawnedTypes: [],
          bonusAwarded: false, activeTarget: 3, deckTotal: 0,
          endsAt: null, pausedAt: null, notice: "", noticeSeq: 0,
          events: [], version: 1, createdAt: Date.now(), updatedAt: Date.now(), finishedAt: 0,
        };
        rooms.set(room.code, room);
        if (body.solo) startMatch(room);
        const state = publicState(room);
        return send(req, res, 201, { code: room.code, playerId: player.id, token: player.token, ok: true, state });
      }

      const room = rooms.get(String(parts[2] || "").toUpperCase());
      if (!room) return err(req, res, 404, "sala_nao_encontrada");
      const action = parts[3];
      // Graça expirada sai antes de qualquer rota: token velho vira
      // token_invalido, vaga libera e sala vazia some (sala_nao_encontrada).
      pruneGhosts(room);
      if (!rooms.has(room.code)) return err(req, res, 404, "sala_nao_encontrada");
      room.updatedAt = Date.now();

      // POST /api/rooms/:code/join — inclusive no meio da partida:
      // as marcadas sobem para jogadores+2 na hora (promoção imediata).
      // Quem está na graça de fantasma continua ocupando a vaga.
      if (req.method === "POST" && action === "join") {
        const now = Date.now();
        if (room.players.length >= MAX_PLAYERS) return err(req, res, 409, "sala_cheia");
        const used = new Set(room.players.map((p) => p.colorIdx));
        let colorIdx = 0;
        while (used.has(colorIdx) && colorIdx < MAX_PLAYERS - 1) colorIdx++;
        // Regra do Douglas: o segundo jogador entra sempre com o
        // personagem que sobrou (anfitrião Dou -> entra Ale, e vice-versa),
        // mesmo que tenha escolhido o mesmo no menu.
        const taken = room.players[0]?.character === "dou" ? "dou" : "ale";
        const player = makePlayer({ ...body, character: taken === "dou" ? "ale" : "dou" }, colorIdx);
        room.players.push(player);
        room.events.push({ kind: "player_joined", playerId: player.id });
        bumpVersion(room);
        if (room.phase === "playing" && room.pausedAt) shiftDeadlines(room, now - room.pausedAt);
        if (room.phase === "playing") {
          const target = Math.min(MAX_PLAYERS, room.players.length) + 2;
          if (target > room.activeTarget) { room.activeTarget = target; promoteTasks(room); }
        }
        const state = publicState(room);
        return send(req, res, 200, { code: room.code, playerId: player.id, token: player.token, ok: true, state });
      }

      // Demais rotas exigem auth (token secreto; playerId opcional).
      const authId = body.playerId ?? url.searchParams.get("playerId");
      const authToken = body.token ?? url.searchParams.get("token");
      const player = room.players.find((p) =>
        (authId ? p.id === authId : true) && tokenEq(p.token, authToken));
      if (!player) return err(req, res, 401, "token_invalido");
      player.lastSeenAt = Date.now();

      if (req.method === "GET" && action === "state") {
        const state = publicState(room);
        return send(req, res, 200, { ok: true, state });
      }
      if (req.method === "POST" && action === "rejoin") {
        const state = publicState(room);
        return send(req, res, 200, { code: room.code, playerId: player.id, ok: true, state });
      }

      // Posição + heartbeat (polling); devolve o estado completo.
      if (req.method === "POST" && action === "pos") {
        if (Number.isFinite(body.x)) player.x = body.x;
        if (Number.isFinite(body.z)) player.z = body.z;
        if (Number.isFinite(body.rot)) player.rot = body.rot;
        else if (Number.isFinite(body.rotY)) player.rot = body.rotY;
        if (typeof body.moving === "boolean") player.moving = body.moving;
        if (typeof body.paused === "boolean") player.paused = body.paused;
        // Progresso só em tarefa MARCADA (e mãos ocupadas: só a do item).
        let actionType = null;
        if (body.actionType && TASK_BY_TYPE[body.actionType]) {
          const marked = room.tasks.some((t) =>
            t.type === body.actionType && t.active &&
            (!player.carrying || t.type === player.carrying) &&
            (!t.availableAt || t.availableAt <= Date.now()));
          if (marked) actionType = body.actionType;
        }
        player.actionType = actionType;
        player.actionProgress = Number.isFinite(body.actionProgress)
          ? Math.min(1, Math.max(0, body.actionProgress)) : 0;
        const state = publicState(room, Number.isFinite(body.stateVersion) ? body.stateVersion : null);
        return send(req, res, 200, { ok: true, state });
      }

      // Start só no lobby (ou "jogar de novo" no finished): em partida
      // em andamento ninguém reseta score/tarefas/timer da sala.
      if (req.method === "POST" && action === "start") {
        if (hostOf(room)?.id !== player.id) {
          const state = publicState(room);
          return send(req, res, 403, { ok: false, error: "somente_host", state });
        }
        if (room.phase === "playing") {
          const state = publicState(room);
          return send(req, res, 409, { ok: false, error: "partida_em_andamento", state });
        }
        startMatch(room);
        const state = publicState(room);
        return send(req, res, 200, { ok: true, state });
      }

      // Pegar sacola/caixa: só tarefa marcada em stage pickup (ou a 2ª
      // sacola de quem já carrega compras), de mãos livres, no ponto.
      if (req.method === "POST" && action === "tasks" && parts[5] === "pickup") {
        const task = room.tasks.find((t) => t.id === parts[4]);
        const secondBag = task?.type === "compras" && task.stage === "deliver" &&
          task.carrierId === player.id && player.carrying === "compras" &&
          player.carryCount < 2 && task.remaining > player.carryCount;
        const failPickup = (code) => {
          const state = publicState(room);
          return send(req, res, 409, { ok: false, error: code, state });
        };
        if (room.phase !== "playing") return failPickup("partida_nao_iniciada");
        if (!task || !task.active || (task.availableAt && task.availableAt > Date.now()))
          return failPickup("task_not_active");
        if (player.carrying && !secondBag) return failPickup("maos_ocupadas");
        if (task.stage === "deliver" && !secondBag) return failPickup("item_com_outro_jogador");
        if (task.stage !== "pickup" && !secondBag) return failPickup("task_not_active");
        if (!nearStand(player, task.type, "pickup")) return failPickup("muito_longe");
        if (!secondBag) { task.stage = "deliver"; task.carrierId = player.id; }
        player.carrying = task.type;
        player.carryCount = secondBag ? player.carryCount + 1 : 1;
        player.carrySide = task.type === "compras" ? (secondBag ? "lr" : "r") : "";
        player.actionType = null; player.actionProgress = 0;
        bumpVersion(room);
        const state = publicState(room);
        return send(req, res, 200, { ok: true, state });
      }

      if (req.method === "POST" && action === "tasks" && parts[5] === "complete") {
        // Posição pode vir no corpo (contrato antigo) ou do último pos.
        if (Number.isFinite(body.x)) player.x = body.x;
        if (Number.isFinite(body.z)) player.z = body.z;
        const task = room.tasks.find((t) => t.id === parts[4]);
        const fail = (code, extra = {}) => {
          const state = publicState(room);
          return send(req, res, 409, { ok: false, completed: false, points: 0,
            error: code, ...extra, generated: null, message: null, state });
        };
        // Mãos ocupadas/carry no servidor: dropoff exige pickup prévio
        // do próprio jogador; carregando, só o destino conclui.
        if (room.phase !== "playing") return fail("partida_nao_iniciada");
        if (!task || !task.active || (task.availableAt && task.availableAt > Date.now()))
          return fail("task_not_active");
        if (task.stage === "pickup") return fail("precisa_pegar_antes");
        if (task.stage === "deliver" && task.carrierId !== player.id)
          return fail("item_com_outro_jogador");
        if (player.carrying !== null &&
            !(task.stage === "deliver" && task.carrierId === player.id &&
              task.type === player.carrying)) return fail("maos_ocupadas");
        if (!nearStand(player, task.type, task.stage)) {
          const def0 = TASK_BY_TYPE[task.type];
          const stand = def0?.stand;
          return fail("muito_longe", stand ? {
            dist: Math.round(Math.hypot(player.x - stand.x, player.z - stand.z) * 100) / 100,
            radius: def0.interactRadius,
          } : {});
        }
        const def = TASK_BY_TYPE[task.type];
        const trips = task.bagsTotal ?? (def?.trips ?? 1);
        const perTrip = Math.round((def?.points ?? 100) / trips);

        if (task.type === "compras" && task.remaining > 1) {
          task.remaining -= 1;
          task.stage = player.carryCount > 1 ? "deliver" : "pickup";
          task.carrierId = player.carryCount > 1 ? player.id : null;
          const message = player.carryCount > 1
            ? "Sacola guardada na despensa! Guarda a outra também."
            : `Sacola guardada na despensa! Faltam ${task.remaining} na caçamba da picape.`;
          player.points += perTrip;
          player.carrying = player.carryCount > 1 ? "compras" : null;
          player.carryCount = Math.max(0, player.carryCount - 1);
          player.carrySide = player.carryCount > 0 ? "l" : "";
          player.actionType = null; player.actionProgress = 0;
          room.score += perTrip;
          bumpVersion(room);
          const state = publicState(room);
          return send(req, res, 200, { ok: true, completed: true, points: perTrip,
            generated: null, message, state });
        }

        room.tasks = room.tasks.filter((t) => t.id !== task.id);
        let totalPoints = perTrip;
        player.points += perTrip; player.tasksDone += 1;
        player.carrying = null; player.carryCount = 0; player.carrySide = "";
        player.actionType = null; player.actionProgress = 0;
        room.score += perTrip; room.tasksDone += 1;
        if (!room.doneTypes.includes(task.type)) room.doneTypes.push(task.type);

        let generated = null; let message = null;
        if (def?.chain && Math.random() < (def.chainChance ?? 1)) {
          if (generateChainTask(room, def.chain)) {
            generated = def.chain;
            message = generated === "louca" && task.type === "cha"
              ? "O chá sujou uma xícara — louça nova na pia!"
              : generated === "louca" ? "O almoço sujou a louça — pilha nova na pia!"
              : generated === "guardar_louca" ? "Louça limpa esperando para guardar!"
              : generated === "tender" ? "A máquina está lavando… daqui a pouco é tender."
              : generated === "guardar_roupa" ? "A roupa secou — hora de guardar!"
              : "Uma coisa puxou a outra…";
            room.events.push({ kind: "chain_spawned", from: task.type, type: generated });
          }
        }
        promoteTasks(room);
        if (room.tasks.length === 0 && room.phase === "playing" && !room.bonusAwarded) {
          const secsLeft = room.endsAt ? Math.max(0, Math.ceil((room.endsAt - Date.now()) / 1000)) : 0;
          const bonus = secsLeft * 5;
          totalPoints += bonus;
          player.points += bonus; room.score += bonus;
          room.phase = "finished"; room.bonusAwarded = true;
          room.endsAt = Date.now(); room.finishedAt = Date.now();
          message = `A casa está pronta! Bônus de ${bonus} pontos.`;
        }
        bumpVersion(room);
        const state = publicState(room);
        return send(req, res, 200, { ok: true, completed: true, points: totalPoints,
          generated, message, state });
      }

      if (req.method === "POST" && action === "pause") {
        const now = Date.now();
        if (body.paused) {
          if (room.phase !== "playing" || room.pausedAt) {
            const state = publicState(room);
            return send(req, res, 200, { ok: room.pausedAt != null, state });
          }
          if (present(room, now).length > 1) {
            const state = publicState(room);
            return send(req, res, 200, { ok: false, state });
          }
          room.pausedAt = now;
          bumpVersion(room);
        } else if (room.pausedAt) {
          shiftDeadlines(room, now - room.pausedAt);
          bumpVersion(room);
        }
        const state = publicState(room);
        return send(req, res, 200, { ok: true, state });
      }

      if (req.method === "POST" && action === "unstuck") {
        const now = Date.now();
        const requestId = String(body.requestId || "");
        if (requestId && player.unstuckRequestId === requestId && player.unstuckAt) {
          const state = publicState(room);
          return send(req, res, 200, { ok: true, x: player.x, z: player.z, rot: player.rot,
            cooldownSecs: 0, message: null, teleportSeq: player.teleportSeq,
            carryingReturned: false, state });
        }
        const sinceLast = player.unstuckAt ? now - player.unstuckAt : Infinity;
        if (sinceLast < 20_000) {
          const state = publicState(room);
          return send(req, res, 429, { ok: false, error: "unstuck_cooldown",
            retryAfterSec: Math.ceil((20_000 - sinceLast) / 1000),
            x: player.x, z: player.z, rot: player.rot,
            cooldownSecs: Math.ceil((20_000 - sinceLast) / 1000),
            message: "Desbugar de novo só daqui a pouco.",
            teleportSeq: player.teleportSeq, carryingReturned: false, state });
        }
        const others = present(room, now).filter((p) => p.id !== player.id);
        const slot = FRONT_DOOR_SLOTS.find((c) =>
          !others.some((p) => Math.hypot(p.x - c.x, p.z - c.z) < 0.55)) ?? FRONT_DOOR_SLOTS[0];
        const hadCarrying = player.carrying !== null;
        returnCarried(room, player);
        Object.assign(player, { x: slot.x, z: slot.z, rot: slot.rot, moving: false,
          teleportSeq: player.teleportSeq + 1, unstuckAt: now,
          unstuckRequestId: requestId });
        const state = publicState(room);
        return send(req, res, 200, { ok: true, x: slot.x, z: slot.z, rot: slot.rot,
          cooldownSecs: 20, teleportSeq: player.teleportSeq, carryingReturned: hadCarrying,
          message: hadCarrying
            ? "Você voltou para a porta da frente. O item na mão voltou para o lugar dele."
            : "Você voltou para a porta da frente.",
          state });
      }

      if (req.method === "POST" && action === "leave") {
        const wasHost = room.players[0]?.id === player.id;
        returnCarried(room, player);
        if (wasHost) {
          // Anfitrião sair derruba a sala automaticamente: o outro
          // jogador recebe sala_nao_encontrada no próximo sync e volta
          // ao menu. Sem migração de anfitrião.
          rooms.delete(room.code);
          return send(req, res, 200, { ok: true, left: true, roomClosed: true,
            hostId: null, events: room.events.slice(-20) });
        }
        room.players = room.players.filter((p) => p.id !== player.id);
        if (room.players.length === 0) {
          rooms.delete(room.code);
          return send(req, res, 200, { ok: true, left: true, roomClosed: true,
            hostId: null, events: room.events.slice(-20) });
        }
        // Segundo jogador sair encerra a partida, mas a sala continua:
        // volta pro menu/lobby com o código pra outra pessoa entrar.
        resetRoomToLobby(room,
          `${player.name} saiu — partida encerrada. Sala ${room.code} aberta para outra pessoa entrar.`);
        const state = publicState(room);
        return send(req, res, 200, { ok: true, left: true, roomClosed: false, state });
      }

      return err(req, res, 404, "not_found");
    } catch (e) {
      console.error("[servidor] erro interno", e);
      return err(req, res, 500, "erro_interno");
    }
  });

  return server;
}

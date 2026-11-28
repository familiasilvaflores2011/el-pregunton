// El Preguntón — juego de preguntas en familia sobre Cloudflare Workers.
import { DurableObject } from "cloudflare:workers";
import { BUILTIN_QUIZZES } from "./quizzes.js";
import APP_HTML from "./app-html.js";

const ROOM_TTL = 4 * 60 * 60 * 1000; // una sala inactiva se borra a las 4 h
const READY_MS = 3000; // segundos para leer la pregunta antes de responder
const MAX_PLAYERS = 60;

// ---------- utilidades ----------
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const toInt = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
};
const randId = (len = 10) => {
  const abc = "abcdefghijkmnpqrstuvwxyz23456789";
  const b = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(b, (x) => abc[x % abc.length]).join("");
};

export function parseYouTube(v) {
  if (!v) return null;
  const s = String(v).trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  const m =
    s.match(/youtu\.be\/([\w-]{11})/) ||
    s.match(/[?&]v=([\w-]{11})/) ||
    s.match(/\/(?:embed|shorts|live|v)\/([\w-]{11})/);
  return m ? m[1] : null;
}

export function cleanQuestion(q) {
  if (!q || typeof q !== "object") return null;
  const type = q.type === "tf" ? "tf" : "quiz";
  const text = String(q.text ?? "").trim().slice(0, 300);
  if (!text) return null;
  let options = Array.isArray(q.options)
    ? q.options.map((o) => String(o ?? "").trim().slice(0, 120)).filter(Boolean)
    : [];
  if (type === "tf") options = ["Verdadero", "Falso"];
  options = options.slice(0, 4);
  if (options.length < 2) return null;
  let correct = toInt(q.correct, 0);
  if (!(correct >= 0 && correct < options.length)) correct = 0;
  const out = { type, text, options, correct, time: clamp(toInt(q.time, 20), 5, 120) };
  if (q.explain) out.explain = String(q.explain).trim().slice(0, 240);
  if (q.image && /^https:\/\//i.test(String(q.image))) out.image = String(q.image).slice(0, 600);
  if (q.media && q.media.youtube) {
    const id = parseYouTube(q.media.youtube);
    if (id)
      out.media = {
        youtube: id,
        start: clamp(toInt(q.media.start, 0), 0, 36000),
        duration: clamp(toInt(q.media.duration, 15), 3, 120),
        show: !!q.media.show,
      };
  }
  return out;
}

function cleanQuiz(q) {
  const questions = (Array.isArray(q?.questions) ? q.questions : []).map(cleanQuestion).filter(Boolean).slice(0, 60);
  return {
    title: String(q?.title ?? "").trim().slice(0, 80) || "Cuestionario sin nombre",
    description: String(q?.description ?? "").trim().slice(0, 160),
    questions,
  };
}

async function sameSecret(a, b) {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b))),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}
async function isAdmin(env, key) {
  if (!env.ADMIN_KEY) return true; // sin clave configurada: uso familiar abierto
  const ok = await sameSecret(env.ADMIN_KEY, key);
  if (!ok && key) await new Promise((r) => setTimeout(r, 800)); // frena intentos a ciegas
  return ok;
}

// ---------- Biblioteca de cuestionarios creados por la familia ----------
export class Library extends DurableObject {
  async list() {
    const all = await this.ctx.storage.list({ prefix: "quiz:" });
    return [...all.values()]
      .map((q) => ({ id: q.id, title: q.title, description: q.description, count: q.questions.length, updatedAt: q.updatedAt }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async get(id) {
    const q = await this.ctx.storage.get("quiz:" + id);
    if (!q) return null;
    const { editToken, ...pub } = q;
    return pub;
  }
  async save(quiz, id, editToken, admin) {
    if (id) {
      const old = await this.ctx.storage.get("quiz:" + id);
      if (!old) return { error: "No existe" };
      if (!admin && old.editToken !== editToken) return { error: "Sin permiso para editar este cuestionario" };
      await this.ctx.storage.put("quiz:" + id, { ...old, ...quiz, id, updatedAt: Date.now() });
      return { id, editToken: old.editToken };
    }
    const count = (await this.ctx.storage.list({ prefix: "quiz:" })).size;
    if (count >= 300) return { error: "La biblioteca está llena" };
    const nid = "u-" + randId(8);
    const token = randId(20);
    await this.ctx.storage.put("quiz:" + nid, { ...quiz, id: nid, editToken: token, updatedAt: Date.now() });
    return { id: nid, editToken: token };
  }
  async remove(id, editToken, admin) {
    const old = await this.ctx.storage.get("quiz:" + id);
    if (!old) return { ok: true };
    if (!admin && old.editToken !== editToken) return { error: "Sin permiso" };
    await this.ctx.storage.delete("quiz:" + id);
    return { ok: true };
  }
}

// ---------- Sala de juego en vivo ----------
export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.s = (await ctx.storage.get("s")) || null;
    });
  }

  async save() {
    this.s.lastActivity = Date.now();
    await this.ctx.storage.put("s", this.s);
  }

  async init(code, quiz) {
    if (this.s && Date.now() - this.s.lastActivity < ROOM_TTL) return null; // código ocupado
    this.s = {
      code,
      quiz,
      hostToken: randId(24),
      phase: "lobby",
      qi: -1,
      qStart: 0,
      deadline: 0,
      players: {},
      answers: {},
      counts: [],
      lastActivity: Date.now(),
    };
    await this.save();
    await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL);
    return this.s.hostToken;
  }

  async fetch(req) {
    if (req.headers.get("Upgrade") !== "websocket") return new Response("Se esperaba WebSocket", { status: 426 });
    const url = new URL(req.url);
    const role = url.searchParams.get("role");
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    const reject = (msg) => {
      this.ctx.acceptWebSocket(server, ["dead"]);
      server.serializeAttachment({ role: "dead" });
      server.send(JSON.stringify({ t: "error", msg }));
      server.close(4000, "rechazado");
      return new Response(null, { status: 101, webSocket: client });
    };

    if (!this.s || Date.now() - this.s.lastActivity > ROOM_TTL) return reject("Esa sala no existe. Revisa el código.");

    if (role === "host") {
      if (url.searchParams.get("token") !== this.s.hostToken) return reject("No eres el anfitrión de esta sala.");
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({ role: "host" });
      server.send(JSON.stringify(this.hostView()));
      return new Response(null, { status: 101, webSocket: client });
    }

    const pid = url.searchParams.get("pid") || "";
    if (!/^[a-z0-9]{6,32}$/.test(pid)) return reject("Identificador inválido.");
    let p = this.s.players[pid];
    if (!p) {
      if (this.s.phase === "end") return reject("Esta partida ya terminó.");
      if (Object.keys(this.s.players).length >= MAX_PLAYERS) return reject("La sala está llena.");
      let name = (url.searchParams.get("name") || "").replace(/\s+/g, " ").trim().slice(0, 18);
      if (!name) return reject("Escribe tu nombre.");
      const taken = new Set(Object.values(this.s.players).map((x) => x.name.toLowerCase()));
      let base = name, n = 2;
      while (taken.has(name.toLowerCase())) name = `${base} ${n++}`;
      const avatar = [...(url.searchParams.get("avatar") || "🙂")].slice(0, 2).join("");
      p = this.s.players[pid] = { name, avatar, score: 0, streak: 0, lastGain: 0, joinedAt: Date.now() };
    }
    if (p.kicked) return reject("El anfitrión te sacó de la sala.");
    this.ctx.acceptWebSocket(server, ["player", "p:" + pid]);
    server.serializeAttachment({ role: "player", pid });
    await this.save();
    server.send(JSON.stringify(this.playerView(pid)));
    this.broadcastHost();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (!this.s) return;
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    const att = ws.deserializeAttachment() || {};
    if (m.t === "ping") return ws.send(JSON.stringify({ t: "pong", now: Date.now() }));

    if (att.role === "host") {
      if (m.t === "next") await this.advance();
      else if (m.t === "reveal" && this.s.phase === "question") await this.reveal();
      else if (m.t === "kick" && this.s.players[m.pid]) {
        this.s.players[m.pid].kicked = true;
        for (const w of this.ctx.getWebSockets("p:" + m.pid)) {
          try {
            w.send(JSON.stringify({ t: "error", msg: "El anfitrión te sacó de la sala." }));
            w.close(4001, "kick");
          } catch {}
        }
        await this.save();
        this.broadcastHost();
      } else if (m.t === "end") {
        this.s.phase = "end";
        await this.save();
        this.broadcast();
      }
      return;
    }

    if (att.role === "player" && m.t === "answer") {
      const s = this.s;
      const p = s.players[att.pid];
      const q = s.quiz.questions[s.qi];
      const now = Date.now();
      if (!p || p.kicked || s.phase !== "question" || m.qi !== s.qi || s.answers[att.pid]) return;
      if (now < s.qStart - 300 || now > s.deadline + 600) return;
      const choice = toInt(m.choice, -1);
      if (!(choice >= 0 && choice < q.options.length)) return;
      const ms = clamp(now - s.qStart, 0, q.time * 1000);
      const correct = choice === q.correct;
      s.answers[att.pid] = { choice, ms, correct };
      await this.save();
      const active = this.activePids();
      if (active.length && active.every((id) => s.answers[id])) await this.reveal();
      else {
        ws.send(JSON.stringify(this.playerView(att.pid)));
        this.broadcastHost();
      }
    }
  }

  async webSocketClose(ws, code) {
    try {
      ws.close(1000, "bye");
    } catch {}
    this.broadcastHost();
  }
  async webSocketError(ws) {
    this.broadcastHost();
  }

  activePids() {
    const ids = new Set();
    for (const w of this.ctx.getWebSockets("player")) {
      const a = w.deserializeAttachment();
      if (a?.pid && !this.s.players[a.pid]?.kicked) ids.add(a.pid);
    }
    return [...ids];
  }

  async advance() {
    const s = this.s;
    const last = s.qi >= s.quiz.questions.length - 1;
    if (s.phase === "lobby" || s.phase === "board") {
      if (last) s.phase = "end";
      else return this.startQuestion(s.qi + 1);
    } else if (s.phase === "question") {
      return this.reveal();
    } else if (s.phase === "reveal") {
      s.phase = last ? "end" : "board";
    } else return;
    await this.save();
    await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL);
    this.broadcast();
  }

  async startQuestion(i) {
    const s = this.s;
    const q = s.quiz.questions[i];
    s.phase = "question";
    s.qi = i;
    s.answers = {};
    s.counts = [];
    s.qStart = Date.now() + READY_MS;
    s.deadline = s.qStart + q.time * 1000;
    await this.save();
    await this.ctx.storage.setAlarm(s.deadline + 250);
    this.broadcast();
  }

  async reveal() {
    const s = this.s;
    if (s.phase !== "question") return;
    const q = s.quiz.questions[s.qi];
    s.phase = "reveal";
    s.counts = q.options.map(() => 0);
    for (const [pid, p] of Object.entries(s.players)) {
      const a = s.answers[pid];
      if (a) s.counts[a.choice]++;
      if (a?.correct) {
        const base = Math.round(1000 * (1 - a.ms / (q.time * 1000) / 2));
        const bonus = Math.min(p.streak, 5) * 100; // racha de aciertos
        p.lastGain = base + bonus;
        p.score += p.lastGain;
        p.streak++;
      } else {
        p.lastGain = 0;
        p.streak = 0;
      }
    }
    await this.save();
    await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL);
    this.broadcast();
  }

  async alarm() {
    if (!this.s) return;
    if (this.s.phase === "question" && Date.now() >= this.s.deadline) return this.reveal();
    if (Date.now() - this.s.lastActivity > ROOM_TTL) {
      for (const w of this.ctx.getWebSockets()) {
        try {
          w.close(1000, "expirada");
        } catch {}
      }
      this.s = null;
      await this.ctx.storage.deleteAll();
      return;
    }
    await this.ctx.storage.setAlarm(this.s.lastActivity + ROOM_TTL + 1000);
  }

  ranking() {
    return Object.entries(this.s.players)
      .filter(([, p]) => !p.kicked)
      .map(([pid, p]) => ({ pid, name: p.name, avatar: p.avatar, score: p.score, lastGain: p.lastGain, streak: p.streak }))
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  }

  questionFor(reveal) {
    const s = this.s;
    const q = s.quiz.questions[s.qi];
    if (!q) return null;
    const out = { type: q.type, text: q.text, options: q.options, time: q.time, image: q.image || null, media: q.media || null };
    if (reveal) {
      out.correct = q.correct;
      out.explain = q.explain || "";
    }
    return out;
  }

  hostView() {
    const s = this.s;
    const online = new Set(this.activePids());
    const rank = this.ranking().map((r) => ({ ...r, online: online.has(r.pid), answered: !!s.answers[r.pid] }));
    const revealish = s.phase === "reveal" || s.phase === "board" || s.phase === "end";
    return {
      t: "state",
      role: "host",
      now: Date.now(),
      code: s.code,
      title: s.quiz.title,
      phase: s.phase,
      qi: s.qi,
      total: s.quiz.questions.length,
      question: s.qi >= 0 ? this.questionFor(revealish) : null,
      qStart: s.qStart,
      deadline: s.deadline,
      players: rank,
      answered: Object.keys(s.answers).length,
      expected: online.size,
      counts: s.counts,
    };
  }

  playerView(pid) {
    const s = this.s;
    const p = s.players[pid];
    const rank = this.ranking();
    const pos = rank.findIndex((r) => r.pid === pid);
    const revealish = s.phase === "reveal" || s.phase === "board" || s.phase === "end";
    const q = s.qi >= 0 ? this.questionFor(revealish) : null;
    if (q && q.media) q.media = { show: q.media.show }; // el celular no reproduce el audio
    const a = s.answers[pid];
    return {
      t: "state",
      role: "player",
      now: Date.now(),
      code: s.code,
      title: s.quiz.title,
      phase: s.phase,
      qi: s.qi,
      total: s.quiz.questions.length,
      question: q,
      qStart: s.qStart,
      deadline: s.deadline,
      me: p
        ? { pid, name: p.name, avatar: p.avatar, score: p.score, lastGain: p.lastGain, streak: p.streak, rank: pos + 1, of: rank.length }
        : null,
      answer: a ? { choice: a.choice, correct: revealish ? a.correct : undefined } : null,
      podium: s.phase === "end" ? rank.slice(0, 3) : null,
      ahead: pos > 0 && s.phase === "board" ? { name: rank[pos - 1].name, diff: rank[pos - 1].score - p.score } : null,
    };
  }

  broadcastHost() {
    if (!this.s) return;
    const v = JSON.stringify(this.hostView());
    for (const w of this.ctx.getWebSockets("host")) {
      try {
        w.send(v);
      } catch {}
    }
  }

  broadcast() {
    this.broadcastHost();
    for (const w of this.ctx.getWebSockets("player")) {
      const a = w.deserializeAttachment();
      try {
        if (a?.pid) w.send(JSON.stringify(this.playerView(a.pid)));
      } catch {}
    }
  }
}

// ---------- Generación de preguntas con IA ----------
async function generateQuestions(env, { topic, count, level, tf }) {
  const levelTxt =
    { ninos: "niños de 6 a 10 años (lenguaje simple)", familia: "toda la familia, niños y adultos jugando juntos", adultos: "adultos, con más dificultad" }[
      level
    ] || "toda la familia, niños y adultos jugando juntos";
  const system =
    "Eres un creador de trivias educativas y entretenidas en español de Chile. Respondes SOLO con JSON válido, sin texto adicional ni bloques de código.";
  const prompt = `Crea ${count} preguntas de trivia sobre: "${topic}".
Público: ${levelTxt}.
Reglas:
- Cada pregunta tiene 4 opciones cortas (máx. 60 caracteres) y una sola correcta.${tf ? '\n- Puedes incluir algunas de verdadero/falso con type "tf" y options ["Verdadero","Falso"].' : ""}
- Datos verificables y correctos; evita ambigüedades.
- Varía la posición de la respuesta correcta.
- "explain": una frase breve y entretenida que enseñe algo sobre la respuesta.
- "time": segundos para responder (10 a 30 según dificultad).
Formato exacto: un arreglo JSON como
[{"type":"quiz","text":"¿...?","options":["A","B","C","D"],"correct":0,"explain":"...","time":20}]`;

  let text;
  if (env.ANTHROPIC_API_KEY) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: env.ANTHROPIC_MODEL || "claude-haiku-5-5", max_tokens: 4000, system, messages: [{ role: "user", content: prompt }] }),
    });
    if (!r.ok) throw new Error("La IA respondió con error " + r.status);
    const d = await r.json();
    text = d.content?.map((c) => c.text || "").join("");
  } else if (env.AI) {
    const r = await env.AI.run(env.AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
      max_tokens: 3500,
      temperature: 0.7,
    });
    text = typeof r.response === "string" ? r.response : JSON.stringify(r.response);
  } else throw new Error("No hay IA configurada en el servidor");

  const a = text.indexOf("["), b = text.lastIndexOf("]");
  if (a < 0 || b < a) throw new Error("La IA no devolvió preguntas válidas, intenta de nuevo");
  let arr;
  try {
    arr = JSON.parse(text.slice(a, b + 1));
  } catch {
    throw new Error("La IA no devolvió preguntas válidas, intenta de nuevo");
  }
  return arr.map(cleanQuestion).filter(Boolean).slice(0, count);
}

// ---------- Rutas ----------
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    const lib = () => env.LIBRARY.get(env.LIBRARY.idFromName("main"));
    const body = async () => {
      try {
        return await req.json();
      } catch {
        return {};
      }
    };

    try {
      if (path === "/" || path === "/index.html")
        return new Response(APP_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });

      const ws = path.match(/^\/ws\/(\d{4})$/);
      if (ws) return env.ROOMS.get(env.ROOMS.idFromName(ws[1])).fetch(req);

      if (path === "/api/config")
        return json({ ai: !!(env.AI || env.ANTHROPIC_API_KEY), keySet: !!env.ADMIN_KEY });

      if (path === "/api/quizzes" && req.method === "GET") {
        const builtin = BUILTIN_QUIZZES.map((q) => ({ id: q.id, title: q.title, description: q.description, count: q.questions.length, builtin: true }));
        return json({ quizzes: [...(await lib().list()), ...builtin] });
      }

      const qm = path.match(/^\/api\/quizzes\/([\w-]{1,40})$/);
      if (qm && req.method === "GET") {
        const b = BUILTIN_QUIZZES.find((q) => q.id === qm[1]);
        const q = b || (await lib().get(qm[1]));
        return q ? json(q) : json({ error: "No encontrado" }, 404);
      }

      if (path === "/api/quizzes" && req.method === "POST") {
        const d = await body();
        const quiz = cleanQuiz(d.quiz);
        if (!quiz.questions.length) return json({ error: "Agrega al menos una pregunta completa" }, 400);
        if (d.id && String(d.id).startsWith("b-")) return json({ error: "Los cuestionarios incluidos no se editan; guarda una copia" }, 400);
        const admin = d.key ? await isAdmin(env, d.key) : false;
        const r = await lib().save(quiz, d.id || null, d.editToken || "", admin);
        return r.error ? json(r, 403) : json(r);
      }

      if (qm && req.method === "DELETE") {
        const d = await body();
        const admin = d.key ? await isAdmin(env, d.key) : false;
        const r = await lib().remove(qm[1], d.editToken || "", admin);
        return r.error ? json(r, 403) : json(r);
      }

      if (path === "/api/check-key" && req.method === "POST") {
        const d = await body();
        return json({ ok: await isAdmin(env, d.key) });
      }

      if (path === "/api/generate" && req.method === "POST") {
        const d = await body();
        if (!(await isAdmin(env, d.key))) return json({ error: "Clave incorrecta" }, 401);
        const topic = String(d.topic || "").trim().slice(0, 200);
        if (!topic) return json({ error: "Escribe un tema" }, 400);
        const questions = await generateQuestions(env, {
          topic,
          count: clamp(toInt(d.count, 8), 1, 15),
          level: d.level,
          tf: d.tf !== false,
        });
        if (!questions.length) return json({ error: "La IA no devolvió preguntas válidas, intenta de nuevo" }, 502);
        return json({ questions });
      }

      if (path === "/api/rooms" && req.method === "POST") {
        const d = await body();
        let quiz;
        if (d.quizId) {
          const b = BUILTIN_QUIZZES.find((q) => q.id === d.quizId);
          quiz = b || (await lib().get(String(d.quizId)));
        }
        if (!quiz) return json({ error: "Cuestionario no encontrado" }, 404);
        quiz = cleanQuiz(quiz);
        if (!quiz.questions.length) return json({ error: "El cuestionario no tiene preguntas" }, 400);
        if (d.shuffle) quiz.questions.sort(() => Math.random() - 0.5);
        for (let i = 0; i < 12; i++) {
          const code = String(1000 + Math.floor(Math.random() * 9000));
          const token = await env.ROOMS.get(env.ROOMS.idFromName(code)).init(code, quiz);
          if (token) return json({ code, token });
        }
        return json({ error: "No se pudo crear la sala, intenta otra vez" }, 503);
      }

      return json({ error: "No encontrado" }, 404);
    } catch (e) {
      return json({ error: e.message || "Error inesperado" }, 500);
    }
  },
};

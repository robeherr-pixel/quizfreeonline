import express from "express";
import http from "http";
import { Server } from "socket.io";
import multer from "multer";
import pg from "pg";
import { parse } from "csv-parse/sync";
import XLSX from "xlsx";
import path from "path";
import { fileURLToPath } from "url";

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const server = http.createServer(app);
const io = new Server(server);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }
});

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

async function db(sql, params = []) {
  return pool.query(sql, params);
}

async function initDb() {
  await db(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      active_question INTEGER NOT NULL DEFAULT -1
    );

    CREATE TABLE IF NOT EXISTS questions (
      id SERIAL PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      text TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'single',
      options_json JSONB NOT NULL
    );

    CREATE TABLE IF NOT EXISTS responses (
      id BIGSERIAL PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
      participant TEXT,
      answer TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_questions_session ON questions(session_id, position);
    CREATE INDEX IF NOT EXISTS idx_responses_session ON responses(session_id);
    CREATE INDEX IF NOT EXISTS idx_responses_question ON responses(question_id);
  `);
}

async function getSession(id) {
  const s = (await db("SELECT * FROM sessions WHERE id=$1", [id])).rows[0];
  if (!s) return null;
  const questions = (await db(
    "SELECT id, position, text, type, options_json AS options FROM questions WHERE session_id=$1 ORDER BY position",
    [id]
  )).rows;
  return { ...s, questions };
}

function publicQuestion(q) {
  return q ? {
    id: q.id,
    position: q.position,
    text: q.text,
    type: q.type,
    options: q.options
  } : null;
}

async function broadcastState(sessionId) {
  const s = await getSession(sessionId);
  if (!s) return;
  io.to(`session:${sessionId}`).emit("state", {
    title: s.title,
    activeQuestion: s.active_question,
    question: s.active_question >= 0 ? publicQuestion(s.questions[s.active_question]) : null,
    totalQuestions: s.questions.length
  });
}

async function resultsFor(sessionId) {
  const s = await getSession(sessionId);
  if (!s) return [];
  const output = [];
  for (const q of s.questions) {
    const rows = (await db(
      `SELECT answer, COUNT(*)::int AS count
       FROM responses
       WHERE session_id=$1 AND question_id=$2
       GROUP BY answer ORDER BY count DESC`,
      [sessionId, q.id]
    )).rows;
    output.push({
      questionId: q.id,
      total: rows.reduce((a, b) => a + b.count, 0),
      counts: rows
    });
  }
  return output;
}

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/health", async (_req, res) => {
  try {
    await db("SELECT 1");
    res.json({ ok: true, app: "QuizFreeOnline" });
  } catch {
    res.status(503).json({ ok: false });
  }
});

app.post("/api/sessions", async (req, res) => {
  try {
    const title = String(req.body.title || "Mi presentación").trim().slice(0, 200);
    const id = Math.random().toString(36).slice(2, 8).toUpperCase();
    await db("INSERT INTO sessions(id,title) VALUES($1,$2)", [id, title]);
    res.json({
      id,
      title,
      presenterUrl: `/presenter.html?session=${id}`,
      audienceUrl: `/audience.html?session=${id}`
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "No se pudo crear la sesión." });
  }
});

app.get("/api/sessions/:id", async (req, res) => {
  const s = await getSession(req.params.id);
  if (!s) return res.status(404).json({ error: "Sesión no encontrada" });
  res.json({
    id: s.id,
    title: s.title,
    activeQuestion: s.active_question,
    questions: s.questions.map(publicQuestion)
  });
});

app.post("/api/sessions/:id/questions/import", upload.single("file"), async (req, res) => {
  const s = await getSession(req.params.id);
  if (!s) return res.status(404).json({ error: "Sesión no encontrada" });
  if (!req.file) return res.status(400).json({ error: "Falta el archivo." });

  let rows;
  const name = req.file.originalname.toLowerCase();

  try {
    if (name.endsWith(".xlsx") || name.endsWith(".xls")) {
      const wb = XLSX.read(req.file.buffer, { type: "buffer" });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
    } else if (name.endsWith(".csv")) {
      rows = parse(req.file.buffer.toString("utf8"), {
        columns: true,
        skip_empty_lines: true,
        bom: true,
        relax_column_count: true
      });
    } else {
      return res.status(400).json({ error: "Usa un archivo CSV o XLSX." });
    }
  } catch {
    return res.status(400).json({ error: "No se pudo leer el archivo." });
  }

  const normalize = (r) => {
    const text = r.question ?? r.pregunta ?? r.text ?? r.Question ?? "";
    const rawType = String(r.type ?? r.tipo ?? "single").toLowerCase().trim();
    const type = rawType === "multiple" ? "multiple" : "single";

    let rawOptions = r.options ?? r.opciones ?? r.answers ?? "";
    let options = String(rawOptions)
      .split("|")
      .map(x => x.trim())
      .filter(Boolean);

    if (options.length < 2) {
      options = [];
      for (let i = 1; i <= 10; i++) {
        const value = r[`option${i}`] ?? r[`opcion${i}`] ?? r[`Option ${i}`] ?? r[`Opción ${i}`];
        if (value !== undefined && String(value).trim()) options.push(String(value).trim());
      }
    }

    return {
      text: String(text).trim(),
      type,
      options: [...new Set(options)]
    };
  };

  const imported = rows
    .map(normalize)
    .filter(q => q.text && q.options.length >= 2);

  if (!imported.length) {
    return res.status(400).json({
      error: "No encontré preguntas válidas. Revisa las columnas question/type/options."
    });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM questions WHERE session_id=$1", [s.id]);

    for (let i = 0; i < imported.length; i++) {
      const q = imported[i];
      await client.query(
        "INSERT INTO questions(session_id,position,text,type,options_json) VALUES($1,$2,$3,$4,$5)",
        [s.id, i, q.text, q.type, JSON.stringify(q.options)]
      );
    }

    await client.query("UPDATE sessions SET active_question=-1 WHERE id=$1", [s.id]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    console.error(e);
    return res.status(500).json({ error: "No se pudieron guardar las preguntas." });
  } finally {
    client.release();
  }

  await broadcastState(s.id);
  res.json({ imported: imported.length });
});

app.post("/api/sessions/:id/activate", async (req, res) => {
  const s = await getSession(req.params.id);
  if (!s) return res.status(404).json({ error: "Sesión no encontrada" });

  const index = Number(req.body.index);
  if (!Number.isInteger(index) || index < -1 || index >= s.questions.length) {
    return res.status(400).json({ error: "Pregunta inválida" });
  }

  await db("UPDATE sessions SET active_question=$1 WHERE id=$2", [index, s.id]);
  await broadcastState(s.id);
  res.json({ ok: true });
});

app.get("/api/sessions/:id/results.csv", async (req, res) => {
  const s = await getSession(req.params.id);
  if (!s) return res.status(404).send("Sesión no encontrada");

  const rows = (await db(`
    SELECT q.position+1 AS question_number,
           q.text AS question,
           r.participant,
           r.answer,
           r.created_at
    FROM responses r
    JOIN questions q ON q.id=r.question_id
    WHERE r.session_id=$1
    ORDER BY q.position, r.id
  `, [s.id])).rows;

  const esc = value => `"${String(value ?? "").replaceAll('"', '""')}"`;
  const csv = [
    "question_number,question,participant,answer,created_at",
    ...rows.map(r => [
      r.question_number, r.question, r.participant, r.answer, r.created_at
    ].map(esc).join(","))
  ].join("\n");

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${s.id}-resultados.csv"`
  );
  res.send("\ufeff" + csv);
});

io.on("connection", socket => {
  socket.on("join", async ({ sessionId, role }) => {
    const s = await getSession(sessionId);
    if (!s) return socket.emit("errorMessage", "Sesión no encontrada.");

    socket.join(`session:${sessionId}`);
    socket.data.sessionId = sessionId;
    socket.data.role = role;
    await broadcastState(sessionId);
  });

  socket.on("answer", async ({ sessionId, questionId, participant, answer }) => {
    const s = await getSession(sessionId);
    if (!s || !questionId || answer == null) return;

    const q = s.questions.find(x => x.id === Number(questionId));
    if (!q) return;

    const normalized = Array.isArray(answer)
      ? answer.join(" | ")
      : String(answer);

    await db(
      `INSERT INTO responses(session_id,question_id,participant,answer)
       VALUES($1,$2,$3,$4)`,
      [
        sessionId,
        q.id,
        String(participant || "Anónimo").slice(0, 80),
        normalized.slice(0, 1000)
      ]
    );

    io.to(`session:${sessionId}`).emit(
      "results",
      await resultsFor(sessionId)
    );
  });

  socket.on("requestResults", async ({ sessionId }) => {
    if (await getSession(sessionId)) {
      socket.emit("results", await resultsFor(sessionId));
    }
  });
});

const port = process.env.PORT || 3000;

initDb()
  .then(() => {
    server.listen(port, () => {
      console.log(`QuizFreeOnline escuchando en el puerto ${port}`);
    });
  })
  .catch(error => {
    console.error("No se pudo iniciar la base de datos:", error);
    process.exit(1);
  });

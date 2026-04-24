require('dotenv').config();
const express = require('express');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const Stripe = require('stripe');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const app = express();
const db = new Database('flashmed.db');
const stripe = Stripe(process.env.STRIPE_SECRET_KEY || 'sk_test_placeholder');
const JWT_SECRET = process.env.JWT_SECRET || 'mude-esta-chave-em-producao';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'tmaranhaoneto@gmail.com';

// ── UPLOAD DE IMAGENS ────────────────────────────────────────────
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `card_${Date.now()}${ext}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|gif|webp/;
    cb(null, allowed.test(file.mimetype));
  }
});

// ── MIDDLEWARE ───────────────────────────────────────────────────
app.use(cors());
app.use('/webhook', express.raw({ type: 'application/json' }));
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname)));
app.use('/uploads', express.static(uploadDir));

// ── BANCO DE DADOS ───────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    name                TEXT NOT NULL,
    email               TEXT UNIQUE NOT NULL,
    password            TEXT NOT NULL,
    plan                TEXT DEFAULT 'free',
    stripe_customer_id  TEXT,
    created_at          DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS decks (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    chapter     TEXT,
    tag         TEXT,
    abn_order   INTEGER DEFAULT 999,
    locked      INTEGER DEFAULT 1,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS cards (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    deck_id       TEXT NOT NULL,
    category      TEXT,
    question      TEXT NOT NULL,
    answer        TEXT NOT NULL,
    image_front   TEXT,
    image_back    TEXT,
    card_order    INTEGER DEFAULT 999,
    created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (deck_id) REFERENCES decks(id)
  );

  -- Estado do algoritmo customizado por usuário/cartão
  CREATE TABLE IF NOT EXISTS sm2_state (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         INTEGER NOT NULL,
    card_id         INTEGER NOT NULL,
    -- FASE: 'initial' (ainda na sessão inicial) | 'longterm' (revisões de dias)
    phase           TEXT DEFAULT 'initial',
    -- Na fase initial: quantas vezes o cartão apareceu nessa fase (0,1,2...)
    phase_count     INTEGER DEFAULT 0,
    -- Qualidade da PRIMEIRA resposta (define a trilha de longo prazo)
    first_quality   INTEGER DEFAULT -1,
    -- Índice atual na trilha de longo prazo (0,1,2,...)
    lt_index        INTEGER DEFAULT 0,
    -- Data/hora para próxima aparição (ISO8601)
    due_at          TEXT DEFAULT (datetime('now')),
    -- Última qualidade respondida
    last_quality    INTEGER DEFAULT -1,
    -- Intervalo atual em minutos (fase inicial) ou dias (longo prazo)
    interval_val    REAL DEFAULT 0,
    updated_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, card_id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (card_id) REFERENCES cards(id)
  );

  CREATE TABLE IF NOT EXISTS purchases (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL,
    deck_id     TEXT NOT NULL,
    type        TEXT NOT NULL,
    stripe_id   TEXT,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, deck_id),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL,
    deck_id     TEXT,
    mode        TEXT,
    total       INTEGER DEFAULT 0,
    correct     INTEGER DEFAULT 0,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// Seed: deck MBA se não existir
const deckExists = db.prepare('SELECT id FROM decks WHERE id = ?').get('mba');
if (!deckExists) {
  db.prepare(`INSERT INTO decks (id, title, chapter, tag, abn_order, locked) VALUES
    ('mba',    'Meningite Bacteriana Aguda',  'Cap. 140', 'Neuroinfecção',        140, 0),
    ('men-cr', 'Meningites Crônicas',          'Cap. 141', 'Neuroinfecção',        141, 1),
    ('aids-sn','AIDS e Sistema Nervoso',        'Cap. 142', 'Neuroinfecção',        142, 1),
    ('encvir', 'Encefalite Viral',              'Cap. 143', 'Neuroinfecção',        143, 1),
    ('arbo',   'Arboviroses Neurológicas',      'Cap. 144', 'Neuroinfecção',        144, 1),
    ('cisticer','Neurocisticercose',            'Cap. 145', 'Neuroinfecção',        145, 1),
    ('parkin', 'Doença de Parkinson',           'Cap. 59',  'Distúrbios do Movimento', 59, 1),
    ('em',     'Esclerose Múltipla',            'Cap. 85-87','Neuroimunologia',     85,  1),
    ('alzheimer','Doença de Alzheimer',         'Cap. 98',  'Neurologia Cognitiva', 98,  1),
    ('epilepsia','Epilepsia',                   'Cap. 79-84','Epilepsia',           79,  1),
    ('avc',    'AVC Isquêmico Agudo',           'Cap. 51',  'Doenças Cerebrovasculares', 51, 1),
    ('ela',    'Esclerose Lateral Amiotrófica', 'Cap. 108', 'SNP – Neurônio Motor', 108, 1)
  `).run();
}

// ── ALGORITMO CUSTOMIZADO ──────────────────────────────────────
//
// FASE INITIAL (primeira vez / após reset por erro em longo prazo):
//   quality 1 → 3 min  (aparece mais 2x nessa fase)
//   quality 2 → 5 min  (aparece mais 2x)
//   quality 3 → 10 min (aparece mais 2x)
//   quality 4 → 20 min (aparece mais 1x)
//   quality 5 → 30 min (aparece mais 1x)
//
// FASE LONGTERM — trilhas de revisão diária:
//   first_quality >= 4: 1d→4d→7d→14d→28d→60d→120d→180d→365d
//   first_quality <= 3: 1d→2d→3d→4d→7d→14d→28d→60d→90d→120d→180d→270d→365d
//   Errou em longo prazo → volta para fase initial.

const INIT_MINS  = {1:3, 2:5, 3:10, 4:20, 5:30};
const INIT_REPS  = {1:2, 2:2, 3:2,  4:1,  5:1};
const LT_GOOD    = [1,4,7,14,28,60,120,180,365];
const LT_HARD    = [1,2,3,4,7,14,28,60,90,120,180,270,365];

function calcNext(state, quality) {
  const now = new Date();

  // longterm + erro (1-3) → reset para initial
  if (state.phase === 'longterm' && quality <= 3) {
    const mins = INIT_MINS[quality] || 3;
    return {
      phase: 'initial', phase_count: 1,
      first_quality: quality, lt_index: 0,
      due_at: new Date(now.getTime() + mins*60000).toISOString(),
      last_quality: quality, interval_val: mins,
      label: mins + ' min'
    };
  }

  if (state.phase === 'initial') {
    const firstQ = (state.first_quality && state.first_quality > 0) ? state.first_quality : quality;
    const count  = (state.phase_count || 0) + 1;
    const maxR   = INIT_REPS[quality] || 1;
    if (count <= maxR) {
      const mins = INIT_MINS[quality] || 3;
      return {
        phase: 'initial', phase_count: count,
        first_quality: firstQ, lt_index: 0,
        due_at: new Date(now.getTime() + mins*60000).toISOString(),
        last_quality: quality, interval_val: mins,
        label: mins + ' min'
      };
    }
    // Completou fase initial → entra em longterm no índice 0
    const track = firstQ >= 4 ? LT_GOOD : LT_HARD;
    const days  = track[0];
    return {
      phase: 'longterm', phase_count: 0,
      first_quality: firstQ, lt_index: 0,
      due_at: new Date(now.getTime() + days*86400000).toISOString(),
      last_quality: quality, interval_val: days,
      label: fmtDays(days)
    };
  }

  // longterm + acerto (4 ou 5) → avança na trilha
  const track   = (state.first_quality >= 4) ? LT_GOOD : LT_HARD;
  const nextIdx = Math.min((state.lt_index || 0) + 1, track.length - 1);
  const days    = track[nextIdx];
  return {
    phase: 'longterm', phase_count: 0,
    first_quality: state.first_quality,
    lt_index: nextIdx,
    due_at: new Date(now.getTime() + days*86400000).toISOString(),
    last_quality: quality, interval_val: days,
    label: fmtDays(days)
  };
}

function fmtDays(days) {
  if (days < 7)   return days + (days === 1 ? ' dia' : ' dias');
  if (days < 30)  return Math.round(days/7) + ' sem.';
  if (days < 365) return Math.round(days/30) + ' meses';
  return '1 ano';
}

function previewIntervals(state) {
  const r = {};
  [1,2,3,4,5].forEach(q => { r[q] = calcNext(state, q).label; });
  return r;
}



// ── AUTH MIDDLEWARE ──────────────────────────────────────────────
function auth(req, res, next) {
  const header = req.headers.authorization;
  if (!header) return res.status(401).json({ message: 'Token ausente.' });
  try {
    req.user = jwt.verify(header.split(' ')[1], JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ message: 'Token inválido.' });
  }
}

function adminOnly(req, res, next) {
  if (req.user.email !== ADMIN_EMAIL)
    return res.status(403).json({ message: 'Acesso restrito ao administrador.' });
  next();
}

// ── AUTH ─────────────────────────────────────────────────────────
app.post('/api/auth/register', async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password || password.length < 8)
    return res.status(400).json({ message: 'Dados inválidos.' });
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email))
    return res.status(409).json({ message: 'E-mail já cadastrado.' });
  const hash = await bcrypt.hash(password, 10);
  const result = db.prepare('INSERT INTO users (name, email, password) VALUES (?, ?, ?)').run(name, email, hash);
  const isAdmin = email === ADMIN_EMAIL;
  const token = jwt.sign({ id: result.lastInsertRowid, email, name, plan: 'free', isAdmin }, JWT_SECRET, { expiresIn: '30d' });
  res.json({ token, user: { name, email, plan: 'free', isAdmin } });
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !(await bcrypt.compare(password, user.password)))
    return res.status(401).json({ message: 'E-mail ou senha incorretos.' });
  const isAdmin = email === ADMIN_EMAIL;
  const token = jwt.sign({ id: user.id, email: user.email, name: user.name, plan: user.plan, isAdmin }, JWT_SECRET, { expiresIn: '30d' });
  res.json({ token, user: { name: user.name, email: user.email, plan: user.plan, isAdmin } });
});

app.get('/api/auth/me', auth, (req, res) => {
  const user = db.prepare('SELECT id, name, email, plan, created_at FROM users WHERE id = ?').get(req.user.id);
  res.json({ ...user, isAdmin: user.email === ADMIN_EMAIL });
});

app.put('/api/auth/me', auth, (req, res) => {
  const { name, email } = req.body;
  db.prepare('UPDATE users SET name = ?, email = ? WHERE id = ?').run(name, email, req.user.id);
  res.json({ message: 'Perfil atualizado.' });
});

app.put('/api/auth/password', auth, async (req, res) => {
  const { oldPassword, newPassword } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!(await bcrypt.compare(oldPassword, user.password)))
    return res.status(400).json({ message: 'Senha atual incorreta.' });
  const hash = await bcrypt.hash(newPassword, 10);
  db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hash, req.user.id);
  res.json({ message: 'Senha atualizada.' });
});

// ── DECKS ────────────────────────────────────────────────────────
app.get('/api/decks', auth, (req, res) => {
  const decks = db.prepare('SELECT * FROM decks ORDER BY abn_order ASC').all();
  const user = db.prepare('SELECT plan FROM users WHERE id = ?').get(req.user.id);
  const purchases = db.prepare('SELECT deck_id FROM purchases WHERE user_id = ?').all(req.user.id).map(p => p.deck_id);
  const result = decks.map(d => ({
    ...d,
    cardCount: db.prepare('SELECT COUNT(*) as n FROM cards WHERE deck_id = ?').get(d.id).n,
    hasAccess: !d.locked || user.plan === 'monthly' || user.plan === 'lifetime' || purchases.includes(d.id) || req.user.email === ADMIN_EMAIL
  }));
  res.json(result);
});

// ── CARDS ────────────────────────────────────────────────────────
app.get('/api/decks/:deckId/cards', auth, (req, res) => {
  const { deckId } = req.params;
  const cards = db.prepare('SELECT * FROM cards WHERE deck_id = ? ORDER BY card_order ASC, id ASC').all(deckId);
  res.json(cards);
});

// Cartões para estudo — usa due_at do algoritmo customizado
app.get('/api/study/:deckId', auth, (req, res) => {
  const { deckId } = req.params;
  const { mode } = req.query; // 'normal' | 'smart' | 'smart-all'
  const userId = req.user.id;
  const now = new Date().toISOString();

  let cards;
  if (mode === 'smart-all') {
    // Revisão Inteligente — todos os decks, cartões com last_quality <= 3 vencidos
    cards = db.prepare(`
      SELECT c.*, s.phase, s.phase_count, s.first_quality, s.lt_index,
             s.due_at, s.last_quality, s.interval_val
      FROM cards c
      JOIN sm2_state s ON s.card_id = c.id AND s.user_id = ?
      WHERE s.last_quality <= 3 AND s.due_at <= ?
      ORDER BY s.due_at ASC
    `).all(userId, now);
  } else if (mode === 'smart') {
    // Revisão Inteligente — deck específico, só cartões com erros
    cards = db.prepare(`
      SELECT c.*, s.phase, s.phase_count, s.first_quality, s.lt_index,
             s.due_at, s.last_quality, s.interval_val
      FROM cards c
      JOIN sm2_state s ON s.card_id = c.id AND s.user_id = ?
      WHERE c.deck_id = ? AND s.last_quality <= 3 AND s.due_at <= ?
      ORDER BY s.due_at ASC
    `).all(userId, deckId, now);
  } else {
    // Modo normal — todos os cartões vencidos (ou nunca vistos) do deck
    cards = db.prepare(`
      SELECT c.*,
        COALESCE(s.phase, 'initial') as phase,
        COALESCE(s.phase_count, 0) as phase_count,
        COALESCE(s.first_quality, -1) as first_quality,
        COALESCE(s.lt_index, 0) as lt_index,
        COALESCE(s.due_at, datetime('now')) as due_at,
        COALESCE(s.last_quality, -1) as last_quality,
        COALESCE(s.interval_val, 0) as interval_val
      FROM cards c
      LEFT JOIN sm2_state s ON s.card_id = c.id AND s.user_id = ?
      WHERE c.deck_id = ?
        AND (s.due_at IS NULL OR s.due_at <= ?)
      ORDER BY c.card_order ASC, c.id ASC
    `).all(userId, deckId, now);
  }
  // Anexar preview dos próximos intervalos a cada cartão
  cards = cards.map(card => ({
    ...card,
    next_intervals: previewIntervals({
      phase: card.phase || 'initial',
      phase_count: card.phase_count || 0,
      first_quality: card.first_quality || -1,
      lt_index: card.lt_index || 0
    })
  }));
  res.json(cards);
});

// Salvar resultado de um cartão — algoritmo customizado
app.post('/api/study/answer', auth, (req, res) => {
  const { cardId, quality } = req.body; // quality 1-5
  const userId = req.user.id;
  const existing = db.prepare('SELECT * FROM sm2_state WHERE user_id = ? AND card_id = ?').get(userId, cardId);
  const state = existing || { phase: 'initial', phase_count: 0, first_quality: -1, lt_index: 0 };
  const next = calcNext(state, quality);
  db.prepare(`
    INSERT INTO sm2_state
      (user_id, card_id, phase, phase_count, first_quality, lt_index, due_at, last_quality, interval_val)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, card_id) DO UPDATE SET
      phase         = excluded.phase,
      phase_count   = excluded.phase_count,
      first_quality = excluded.first_quality,
      lt_index      = excluded.lt_index,
      due_at        = excluded.due_at,
      last_quality  = excluded.last_quality,
      interval_val  = excluded.interval_val,
      updated_at    = CURRENT_TIMESTAMP
  `).run(userId, cardId, next.phase, next.phase_count, next.first_quality,
          next.lt_index, next.due_at, next.last_quality, next.interval_val);
  res.json({ label: next.label, interval_val: next.interval_val, phase: next.phase });
});

// Reiniciar progresso de um deck (zera SM-2)
app.delete('/api/study/reset/:deckId', auth, (req, res) => {
  const { deckId } = req.params;
  const userId = req.user.id;
  // Buscar IDs dos cartões deste deck
  const cardIds = db.prepare('SELECT id FROM cards WHERE deck_id = ?').all(deckId).map(c => c.id);
  if (cardIds.length > 0) {
    const placeholders = cardIds.map(() => '?').join(',');
    db.prepare(`DELETE FROM sm2_state WHERE user_id = ? AND card_id IN (${placeholders})`).run(userId, ...cardIds);
  }
  res.json({ message: 'Progresso reiniciado.', cards_reset: cardIds.length });
});

// Salvar sessão completa
app.post('/api/sessions', auth, (req, res) => {
  const { deckId, mode, total, correct } = req.body;
  db.prepare('INSERT INTO sessions (user_id, deck_id, mode, total, correct) VALUES (?, ?, ?, ?, ?)').run(req.user.id, deckId, mode, total, correct);
  res.json({ message: 'Sessão salva.' });
});

// ── PROGRESSO ────────────────────────────────────────────────────
app.get('/api/progress', auth, (req, res) => {
  const userId = req.user.id;
  const decks = db.prepare('SELECT id, title FROM decks').all();
  const result = decks.map(d => {
    const total = db.prepare('SELECT COUNT(*) as n FROM cards WHERE deck_id = ?').get(d.id).n;
    const studied = db.prepare('SELECT COUNT(*) as n FROM sm2_state s JOIN cards c ON c.id = s.card_id WHERE s.user_id = ? AND c.deck_id = ?').get(userId, d.id).n;
    const correct = db.prepare('SELECT COUNT(*) as n FROM sm2_state s JOIN cards c ON c.id = s.card_id WHERE s.user_id = ? AND c.deck_id = ? AND s.last_quality >= 3').get(userId, d.id).n;
    const due = db.prepare(`
      SELECT COUNT(*) as n FROM cards c
      LEFT JOIN sm2_state s ON s.card_id = c.id AND s.user_id = ?
      WHERE c.deck_id = ? AND (s.due_at IS NULL OR s.due_at <= datetime('now'))
    `).get(userId, d.id).n;
    return { deck_id: d.id, title: d.title, total, studied, correct, due };
  });
  res.json(result);
});

// ── ADMIN: GERENCIAR DECKS ───────────────────────────────────────
app.post('/api/admin/decks', auth, adminOnly, (req, res) => {
  const { id, title, chapter, tag, abn_order, locked } = req.body;
  try {
    db.prepare('INSERT INTO decks (id, title, chapter, tag, abn_order, locked) VALUES (?, ?, ?, ?, ?, ?)').run(id, title, chapter, tag, abn_order || 999, locked ? 1 : 0);
    res.json({ message: 'Deck criado.' });
  } catch (e) {
    res.status(400).json({ message: 'ID já existe ou dados inválidos.' });
  }
});

app.put('/api/admin/decks/:deckId', auth, adminOnly, (req, res) => {
  const { title, chapter, tag, abn_order, locked } = req.body;
  db.prepare('UPDATE decks SET title=?, chapter=?, tag=?, abn_order=?, locked=? WHERE id=?').run(title, chapter, tag, abn_order, locked ? 1 : 0, req.params.deckId);
  res.json({ message: 'Deck atualizado.' });
});

// ── ADMIN: GERENCIAR CARTÕES ─────────────────────────────────────
app.post('/api/admin/cards', auth, adminOnly, upload.fields([{ name: 'image_front' }, { name: 'image_back' }]), (req, res) => {
  const { deck_id, category, question, answer, card_order } = req.body;
  const image_front = req.files?.image_front?.[0]?.filename ? `/uploads/${req.files.image_front[0].filename}` : null;
  const image_back  = req.files?.image_back?.[0]?.filename  ? `/uploads/${req.files.image_back[0].filename}`  : null;
  const result = db.prepare(
    'INSERT INTO cards (deck_id, category, question, answer, image_front, image_back, card_order) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(deck_id, category, question, answer, image_front, image_back, card_order || 999);
  res.json({ id: result.lastInsertRowid, message: 'Cartão criado.' });
});

app.put('/api/admin/cards/:cardId', auth, adminOnly, upload.fields([{ name: 'image_front' }, { name: 'image_back' }]), (req, res) => {
  const { category, question, answer, card_order } = req.body;
  const card = db.prepare('SELECT * FROM cards WHERE id = ?').get(req.params.cardId);
  if (!card) return res.status(404).json({ message: 'Cartão não encontrado.' });
  const image_front = req.files?.image_front?.[0]?.filename ? `/uploads/${req.files.image_front[0].filename}` : card.image_front;
  const image_back  = req.files?.image_back?.[0]?.filename  ? `/uploads/${req.files.image_back[0].filename}`  : card.image_back;
  db.prepare('UPDATE cards SET category=?, question=?, answer=?, image_front=?, image_back=?, card_order=? WHERE id=?').run(category, question, answer, image_front, image_back, card_order || 999, req.params.cardId);
  res.json({ message: 'Cartão atualizado.' });
});

app.delete('/api/admin/cards/:cardId', auth, adminOnly, (req, res) => {
  const card = db.prepare('SELECT * FROM cards WHERE id = ?').get(req.params.cardId);
  if (!card) return res.status(404).json({ message: 'Cartão não encontrado.' });
  // Remove imagens do disco se existirem
  [card.image_front, card.image_back].forEach(img => {
    if (img) { try { fs.unlinkSync(path.join(__dirname, img)); } catch {} }
  });
  db.prepare('DELETE FROM sm2_state WHERE card_id = ?').run(req.params.cardId);
  db.prepare('DELETE FROM cards WHERE id = ?').run(req.params.cardId);
  res.json({ message: 'Cartão excluído.' });
});

// Import em lote (JSON array de cartões)
app.post('/api/admin/cards/bulk', auth, adminOnly, (req, res) => {
  const { deck_id, cards } = req.body;
  const insert = db.prepare('INSERT INTO cards (deck_id, category, question, answer, card_order) VALUES (?, ?, ?, ?, ?)');
  const insertMany = db.transaction((cards) => {
    cards.forEach((c, i) => insert.run(deck_id, c.category || '', c.question, c.answer, c.card_order || i));
  });
  insertMany(cards);
  res.json({ message: `${cards.length} cartões importados.` });
});

// ── PAGAMENTOS (STRIPE) ──────────────────────────────────────────
app.post('/api/checkout/subscription', auth, async (req, res) => {
  try {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    let customerId = user.stripe_customer_id;
    if (!customerId) {
      const customer = await stripe.customers.create({ email: user.email, name: user.name });
      customerId = customer.id;
      db.prepare('UPDATE users SET stripe_customer_id = ? WHERE id = ?').run(customerId, user.id);
    }
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'subscription',
      payment_method_types: ['card'],
      line_items: [{ price: process.env.STRIPE_PRICE_MONTHLY, quantity: 1 }],
      success_url: `${process.env.APP_URL}/dashboard.html?payment=success`,
      cancel_url:  `${process.env.APP_URL}/dashboard.html?payment=cancel`,
      metadata: { user_id: String(req.user.id), type: 'subscription' },
    });
    res.json({ url: session.url });
  } catch (e) {
    res.status(500).json({ message: 'Erro ao criar sessão de pagamento.' });
  }
});

app.post('/api/checkout/single/:deckId', auth, async (req, res) => {
  const priceMap = JSON.parse(process.env.STRIPE_DECK_PRICES || '{}');
  const priceId = priceMap[req.params.deckId];
  if (!priceId) return res.status(400).json({ message: 'Preço não configurado para este deck.' });
  try {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    let customerId = user.stripe_customer_id;
    if (!customerId) {
      const customer = await stripe.customers.create({ email: user.email, name: user.name });
      customerId = customer.id;
      db.prepare('UPDATE users SET stripe_customer_id = ? WHERE id = ?').run(customerId, user.id);
    }
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${process.env.APP_URL}/dashboard.html?payment=success`,
      cancel_url:  `${process.env.APP_URL}/dashboard.html?payment=cancel`,
      metadata: { user_id: String(req.user.id), deck_id: req.params.deckId, type: 'single' },
    });
    res.json({ url: session.url });
  } catch (e) {
    res.status(500).json({ message: 'Erro ao criar sessão de pagamento.' });
  }
});

app.post('/webhook', (req, res) => {
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (e) {
    return res.status(400).send(`Webhook error: ${e.message}`);
  }
  if (event.type === 'checkout.session.completed') {
    const s = event.data.object;
    const userId = parseInt(s.metadata.user_id);
    if (s.metadata.type === 'subscription') {
      db.prepare("UPDATE users SET plan = 'monthly' WHERE id = ?").run(userId);
    } else {
      db.prepare('INSERT OR IGNORE INTO purchases (user_id, deck_id, type, stripe_id) VALUES (?, ?, ?, ?)').run(userId, s.metadata.deck_id, 'single', s.id);
    }
  }
  if (event.type === 'customer.subscription.deleted') {
    const user = db.prepare('SELECT id FROM users WHERE stripe_customer_id = ?').get(event.data.object.customer);
    if (user) db.prepare("UPDATE users SET plan = 'free' WHERE id = ?").run(user.id);
  }
  res.json({ received: true });
});

// ── ADMIN: ESTATÍSTICAS ──────────────────────────────────────────
app.get('/api/admin/stats', auth, adminOnly, (req, res) => {
  const totalUsers   = db.prepare('SELECT COUNT(*) as n FROM users').get().n;
  const paidUsers    = db.prepare("SELECT COUNT(*) as n FROM users WHERE plan != 'free'").get().n;
  const totalDecks   = db.prepare('SELECT COUNT(*) as n FROM decks').get().n;
  const totalCards   = db.prepare('SELECT COUNT(*) as n FROM cards').get().n;
  const totalSessions= db.prepare('SELECT COUNT(*) as n FROM sessions').get().n;
  res.json({ totalUsers, paidUsers, totalDecks, totalCards, totalSessions });
});

app.get('/api/admin/users', auth, adminOnly, (req, res) => {
  const users = db.prepare('SELECT id, name, email, plan, created_at FROM users ORDER BY created_at DESC').all();
  res.json(users);
});

const PORT = process.env.PORT || 3000;
// ── PROXY IA: Extrair questões de PDF ────────────────────────────────────
const https = require('https');

app.post('/api/ai/extract-questions', auth, adminOnly, async (req, res) => {
  try {
    const { pdf_base64, deck_id } = req.body;
    if(!pdf_base64) return res.status(400).json({ error: 'PDF não enviado.' });

    const apiKey = process.env.ANTHROPIC_API_KEY;
    if(!apiKey) return res.status(500).json({ error: 'ANTHROPIC_API_KEY não configurada no servidor.' });

    const payload = JSON.stringify({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 8000,
      messages: [{
        role: 'user',
        content: [
          {
            type: 'document',
            source: { type: 'base64', media_type: 'application/pdf', data: pdf_base64 }
          },
          {
            type: 'text',
            text: 'Extraia TODAS as questões de múltipla escolha deste PDF. Para cada questão, retorne um JSON array com objetos no formato:\n[{\n  "stem": "enunciado completo",\n  "opt_a": "alternativa A",\n  "opt_b": "alternativa B",\n  "opt_c": "alternativa C",\n  "opt_d": "alternativa D",\n  "opt_e": "alternativa E ou null",\n  "correct": "letra minúscula do gabarito",\n  "explanation": "comentário/justificativa se disponível"\n}]\nRetorne APENAS o JSON array, sem texto adicional.'
          }
        ]
      }]
    });

    // Chamar API Anthropic via HTTPS
    const result = await new Promise((resolve, reject) => {
      const options = {
        hostname: 'api.anthropic.com',
        path: '/v1/messages',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'Content-Length': Buffer.byteLength(payload)
        }
      };
      const reqApi = https.request(options, (resApi) => {
        let data = '';
        resApi.on('data', chunk => data += chunk);
        resApi.on('end', () => {
          try { resolve(JSON.parse(data)); }
          catch(e) { reject(new Error('Resposta inválida da API')); }
        });
      });
      reqApi.on('error', reject);
      reqApi.write(payload);
      reqApi.end();
    });

    if(result.error) return res.status(500).json({ error: result.error.message });
    const text = result.content && result.content[0] && result.content[0].text || '';
    res.json({ text });

  } catch(e) {
    console.error('AI extract error:', e.message);
    res.status(500).json({ error: e.message });
  }
});


// Servir dashboard.html para qualquer rota não encontrada (SPA)
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'dashboard.html'));
});

app.listen(PORT, () => console.log('FlashMed v2 rodando na porta ' + PORT));

// ═══════════════════════════════════════════════════════════════════
// QUESTÕES E ATUALIZAÇÕES — tabelas e rotas
// ═══════════════════════════════════════════════════════════════════
db.exec(`
  CREATE TABLE IF NOT EXISTS questions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    deck_id     TEXT,
    category    TEXT,
    type        TEXT NOT NULL DEFAULT 'mcq',  -- 'mcq' | 'essay'
    stem        TEXT NOT NULL,
    opt_a       TEXT, opt_b TEXT, opt_c TEXT, opt_d TEXT, opt_e TEXT,
    correct     TEXT,       -- 'a'-'e' para mcq
    explanation TEXT,       -- gabarito comentado (mcq e essay)
    image_url   TEXT,
    locked      INTEGER DEFAULT 0,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS question_answers (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL,
    question_id INTEGER NOT NULL,
    chosen      TEXT,       -- 'a'-'e' ou null (essay)
    is_correct  INTEGER,    -- 1/0/null (essay)
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, question_id),
    FOREIGN KEY (user_id)     REFERENCES users(id),
    FOREIGN KEY (question_id) REFERENCES questions(id)
  );

  CREATE TABLE IF NOT EXISTS updates (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    title       TEXT NOT NULL,
    subtitle    TEXT,
    body        TEXT NOT NULL,
    image_url   TEXT,
    deck_id     TEXT,
    tag         TEXT,
    published   INTEGER DEFAULT 1,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// ── QUESTÕES: listar ─────────────────────────────────────────────
app.get('/api/questions', auth, (req, res) => {
  const { deck_id, category } = req.query;
  let sql = 'SELECT * FROM questions WHERE 1=1';
  const params = [];
  if (deck_id)   { sql += ' AND deck_id = ?';   params.push(deck_id); }
  if (category)  { sql += ' AND category = ?';  params.push(category); }
  sql += ' ORDER BY created_at DESC';
  const qs = db.prepare(sql).all(...params);
  // Para cada questão, anexar estatísticas globais e resposta do usuário
  const userId = req.user.id;
  const result = qs.map(q => {
    const stats = db.prepare(`
      SELECT COUNT(*) as total,
             SUM(CASE WHEN is_correct=1 THEN 1 ELSE 0 END) as correct
      FROM question_answers WHERE question_id=?
    `).get(q.id);
    const userAns = db.prepare(
      'SELECT chosen, is_correct FROM question_answers WHERE user_id=? AND question_id=?'
    ).get(userId, q.id);
    return { ...q, stats, userAnswer: userAns || null };
  });
  res.json(result);
});

// ── QUESTÕES: responder ──────────────────────────────────────────
app.post('/api/questions/:id/answer', auth, (req, res) => {
  const qId = parseInt(req.params.id);
  const userId = req.user.id;
  const { chosen } = req.body;
  const q = db.prepare('SELECT * FROM questions WHERE id=?').get(qId);
  if (!q) return res.status(404).json({ message: 'Questão não encontrada.' });
  const is_correct = q.type === 'mcq' ? (chosen === q.correct ? 1 : 0) : null;
  db.prepare(`
    INSERT INTO question_answers (user_id, question_id, chosen, is_correct)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id, question_id) DO UPDATE SET
      chosen=excluded.chosen, is_correct=excluded.is_correct, created_at=CURRENT_TIMESTAMP
  `).run(userId, qId, chosen, is_correct);
  const stats = db.prepare(`
    SELECT COUNT(*) as total,
           SUM(CASE WHEN is_correct=1 THEN 1 ELSE 0 END) as correct
    FROM question_answers WHERE question_id=?
  `).get(qId);
  res.json({ is_correct, correct_answer: q.correct, explanation: q.explanation, stats });
});

// ── ADMIN: criar questão ─────────────────────────────────────────
app.post('/api/admin/questions', auth, adminOnly, upload.single('image'), (req, res) => {
  const { deck_id, category, type, stem, opt_a, opt_b, opt_c, opt_d, opt_e, correct, explanation, locked } = req.body;
  if (!stem) return res.status(400).json({ message: 'Enunciado obrigatório.' });
  const image_url = req.file ? `/uploads/${req.file.filename}` : null;
  const result = db.prepare(`
    INSERT INTO questions (deck_id,category,type,stem,opt_a,opt_b,opt_c,opt_d,opt_e,correct,explanation,image_url,locked)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(deck_id||null, category||null, type||'mcq', stem, opt_a||null, opt_b||null, opt_c||null, opt_d||null, opt_e||null, correct||null, explanation||null, image_url, locked?1:0);
  res.json({ id: result.lastInsertRowid, message: 'Questão criada.' });
});

app.put('/api/admin/questions/:id', auth, adminOnly, upload.single('image'), (req, res) => {
  const { deck_id, category, type, stem, opt_a, opt_b, opt_c, opt_d, opt_e, correct, explanation, locked } = req.body;
  const q = db.prepare('SELECT * FROM questions WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ message: 'Questão não encontrada.' });
  const image_url = req.file ? `/uploads/${req.file.filename}` : q.image_url;
  db.prepare(`
    UPDATE questions SET deck_id=?,category=?,type=?,stem=?,opt_a=?,opt_b=?,opt_c=?,opt_d=?,opt_e=?,correct=?,explanation=?,image_url=?,locked=? WHERE id=?
  `).run(deck_id||null, category||null, type||'mcq', stem, opt_a||null, opt_b||null, opt_c||null, opt_d||null, opt_e||null, correct||null, explanation||null, image_url, locked?1:0, req.params.id);
  res.json({ message: 'Questão atualizada.' });
});

app.delete('/api/admin/questions/:id', auth, adminOnly, (req, res) => {
  db.prepare('DELETE FROM question_answers WHERE question_id=?').run(req.params.id);
  db.prepare('DELETE FROM questions WHERE id=?').run(req.params.id);
  res.json({ message: 'Questão excluída.' });
});

// ── ATUALIZAÇÕES: listar ─────────────────────────────────────────
app.get('/api/updates', auth, (req, res) => {
  const posts = db.prepare('SELECT * FROM updates WHERE published=1 ORDER BY created_at DESC').all();
  res.json(posts);
});

// ── ADMIN: criar/editar/excluir update ──────────────────────────
app.post('/api/admin/updates', auth, adminOnly, upload.single('image'), (req, res) => {
  const { title, subtitle, body, deck_id, tag, published } = req.body;
  if (!title || !body) return res.status(400).json({ message: 'Título e corpo obrigatórios.' });
  const image_url = req.file ? `/uploads/${req.file.filename}` : null;
  const result = db.prepare(`
    INSERT INTO updates (title,subtitle,body,image_url,deck_id,tag,published)
    VALUES (?,?,?,?,?,?,?)
  `).run(title, subtitle||null, body, image_url, deck_id||null, tag||null, published==='0'?0:1);
  res.json({ id: result.lastInsertRowid, message: 'Post criado.' });
});

app.put('/api/admin/updates/:id', auth, adminOnly, upload.single('image'), (req, res) => {
  const { title, subtitle, body, deck_id, tag, published } = req.body;
  const post = db.prepare('SELECT * FROM updates WHERE id=?').get(req.params.id);
  if (!post) return res.status(404).json({ message: 'Post não encontrado.' });
  const image_url = req.file ? `/uploads/${req.file.filename}` : post.image_url;
  db.prepare(`
    UPDATE updates SET title=?,subtitle=?,body=?,image_url=?,deck_id=?,tag=?,published=? WHERE id=?
  `).run(title, subtitle||null, body, image_url, deck_id||null, tag||null, published==='0'?0:1, req.params.id);
  res.json({ message: 'Post atualizado.' });
});

app.delete('/api/admin/updates/:id', auth, adminOnly, (req, res) => {
  db.prepare('DELETE FROM updates WHERE id=?').run(req.params.id);
  res.json({ message: 'Post excluído.' });
});

// ── PROGRESSO: questões por usuário ─────────────────────────────
app.get('/api/questions/stats/me', auth, (req, res) => {
  const userId = req.user.id;
  const total    = db.prepare('SELECT COUNT(*) as n FROM question_answers WHERE user_id=?').get(userId).n;
  const correct  = db.prepare('SELECT COUNT(*) as n FROM question_answers WHERE user_id=? AND is_correct=1').get(userId).n;
  res.json({ total, correct, pct: total > 0 ? Math.round(correct/total*100) : 0 });
});

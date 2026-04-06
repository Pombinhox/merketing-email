// ============================================================
// MailFlow — Backend Node.js/Express
// ============================================================
const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const Bull = require('bull');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const multer = require('multer');
const csv = require('csvtojson');
const path = require('path');
const fs = require('fs');
require('dotenv').config();

const app = express();

// ─── MIDDLEWARES ────────────────────────────────────────────
app.use(helmet());
app.use(cors({ origin: process.env.CORS_ORIGIN || 'http://localhost:3000' }));
app.use(express.json({ limit: '10mb' }));
app.use('/uploads', express.static('uploads'));

// Rate limiting global
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 min
  max: 200,
  message: { error: 'Too many requests, please try again later.' }
});
app.use(limiter);

// Rate limiting específico para envio de emails
const emailLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hora
  max: parseInt(process.env.MAX_EMAILS_PER_HOUR) || 1000,
  message: { error: 'Email rate limit exceeded.' }
});

// ─── DATABASE ───────────────────────────────────────────────
let pool;

async function initDB() {
  pool = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    port: process.env.DB_PORT || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASS || '',
    database: process.env.DB_NAME || 'mailflow',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
  });

  // Cria as tabelas se não existirem
  const schema = `
    CREATE TABLE IF NOT EXISTS users (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      name        VARCHAR(100) NOT NULL,
      email       VARCHAR(191) NOT NULL UNIQUE,
      password    VARCHAR(255) NOT NULL,
      plan        ENUM('free','pro','enterprise') DEFAULT 'free',
      smtp_host   VARCHAR(255),
      smtp_port   INT,
      smtp_user   VARCHAR(255),
      smtp_pass   VARCHAR(255),
      smtp_tls    TINYINT(1) DEFAULT 1,
      webhook_url VARCHAR(500),
      created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS contacts (
      id         INT AUTO_INCREMENT PRIMARY KEY,
      user_id    INT NOT NULL,
      nome       VARCHAR(100) NOT NULL,
      sobrenome  VARCHAR(100),
      email      VARCHAR(191) NOT NULL,
      telefone   VARCHAR(30),
      tags       JSON,
      status     ENUM('ativo','inativo','descadastrado') DEFAULT 'ativo',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_user_email (user_id, email),
      INDEX idx_user_id (user_id),
      INDEX idx_status (status),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS templates (
      id         INT AUTO_INCREMENT PRIMARY KEY,
      user_id    INT NOT NULL,
      nome       VARCHAR(255) NOT NULL,
      assunto    VARCHAR(500) NOT NULL,
      html       LONGTEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS campaigns (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      user_id     INT NOT NULL,
      nome        VARCHAR(255) NOT NULL,
      assunto     VARCHAR(500) NOT NULL,
      html        LONGTEXT NOT NULL,
      template_id INT,
      status      ENUM('rascunho','agendada','ativa','enviada','pausada') DEFAULT 'rascunho',
      tags        JSON,
      agendado    DATETIME,
      enviados    INT DEFAULT 0,
      abertos     INT DEFAULT 0,
      cliques     INT DEFAULT 0,
      created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (template_id) REFERENCES templates(id) ON SET NULL
    );

    CREATE TABLE IF NOT EXISTS emails_sent (
      id          BIGINT AUTO_INCREMENT PRIMARY KEY,
      campaign_id INT NOT NULL,
      contact_id  INT NOT NULL,
      user_id     INT NOT NULL,
      status      ENUM('pending','sent','failed','bounced') DEFAULT 'pending',
      message_id  VARCHAR(255),
      sent_at     TIMESTAMP,
      error_msg   TEXT,
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
      FOREIGN KEY (contact_id)  REFERENCES contacts(id)  ON DELETE CASCADE,
      INDEX idx_campaign (campaign_id),
      INDEX idx_contact (contact_id)
    );

    CREATE TABLE IF NOT EXISTS email_events (
      id          BIGINT AUTO_INCREMENT PRIMARY KEY,
      email_id    BIGINT NOT NULL,
      campaign_id INT NOT NULL,
      contact_id  INT NOT NULL,
      event_type  ENUM('aberto','clique','resposta','bounce','descadastro') NOT NULL,
      data        JSON,
      ip          VARCHAR(45),
      user_agent  TEXT,
      created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_campaign_event (campaign_id, event_type),
      FOREIGN KEY (email_id) REFERENCES emails_sent(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id         INT AUTO_INCREMENT PRIMARY KEY,
      user_id    INT NOT NULL,
      key_hash   VARCHAR(255) NOT NULL,
      name       VARCHAR(100),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `;

  for (const stmt of schema.split(';').filter(s => s.trim())) {
    await pool.query(stmt);
  }
  console.log('✅ Database schema initialized');
}

// ─── EMAIL QUEUE (Bull) ─────────────────────────────────────
const emailQueue = new Bull('email-queue', {
  redis: { host: process.env.REDIS_HOST || '127.0.0.1', port: 6379 }
});

// Processa emails na fila em lotes de 10
emailQueue.process(10, async (job) => {
  const { campaignId, contactId, userId, to, subject, html, messageId } = job.data;

  const user = await pool.query('SELECT smtp_host, smtp_port, smtp_user, smtp_pass, smtp_tls FROM users WHERE id=?', [userId]);
  const u = user[0][0];

  const transporter = nodemailer.createTransport({
    host: u.smtp_host || process.env.SMTP_HOST,
    port: u.smtp_port || process.env.SMTP_PORT || 587,
    secure: !!(u.smtp_tls),
    auth: { user: u.smtp_user || process.env.SMTP_USER, pass: u.smtp_pass || process.env.SMTP_PASS },
  });

  // Adiciona pixel de rastreamento de abertura
  const trackPixel = `<img src="${process.env.APP_URL}/track/open/${messageId}" width="1" height="1" style="display:none"/>`;
  const trackedHtml = html + trackPixel;

  await transporter.sendMail({ from: u.smtp_user || process.env.SMTP_USER, to, subject, html: trackedHtml, messageId });

  await pool.query(
    'UPDATE emails_sent SET status="sent", sent_at=NOW() WHERE campaign_id=? AND contact_id=?',
    [campaignId, contactId]
  );
  await pool.query('UPDATE campaigns SET enviados=enviados+1 WHERE id=?', [campaignId]);

  return { success: true };
});

emailQueue.on('failed', async (job, err) => {
  const { campaignId, contactId } = job.data;
  await pool.query(
    'UPDATE emails_sent SET status="failed", error_msg=? WHERE campaign_id=? AND contact_id=?',
    [err.message, campaignId, contactId]
  );
  console.error(`Email job ${job.id} failed:`, err.message);
});

// ─── AUTH MIDDLEWARE ─────────────────────────────────────────
const authMiddleware = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ error: 'Token required' });
  try {
    const decoded = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET || 'mailflow_secret_key_change_in_prod');
    req.userId = decoded.id;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
};

// Validação de email
const isValidEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

// Substituição de campos dinâmicos
const renderTemplate = (text, contact) => text
  .replace(/\{\{nome\}\}/g, contact.nome || '')
  .replace(/\{\{sobrenome\}\}/g, contact.sobrenome || '')
  .replace(/\{\{email\}\}/g, contact.email || '');

// ─── UPLOAD ────────────────────────────────────────────────
const upload = multer({
  dest: 'uploads/',
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    const allowed = ['.csv', '.jpg', '.jpeg', '.png', '.gif', '.pdf'];
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, allowed.includes(ext));
  }
});

// ════════════════════════════════════════════════════════════
// ROUTES
// ════════════════════════════════════════════════════════════

// ─── AUTH ────────────────────────────────────────────────────
app.post('/api/auth/register', async (req, res) => {
  try {
    const { name, email, password } = req.body;
    if (!name || !email || !password) return res.status(400).json({ error: 'All fields required' });
    if (!isValidEmail(email)) return res.status(400).json({ error: 'Invalid email' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });

    const hash = await bcrypt.hash(password, 12);
    const [result] = await pool.query('INSERT INTO users (name, email, password) VALUES (?, ?, ?)', [name, email, hash]);
    const token = jwt.sign({ id: result.insertId }, process.env.JWT_SECRET || 'mailflow_secret_key_change_in_prod', { expiresIn: '7d' });
    res.status(201).json({ token, user: { id: result.insertId, name, email, plan: 'free' } });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Email already registered' });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const [rows] = await pool.query('SELECT * FROM users WHERE email=?', [email]);
    if (!rows.length) return res.status(401).json({ error: 'Invalid credentials' });
    const user = rows[0];
    const valid = await bcrypt.compare(password, user.password);
    if (!valid) return res.status(401).json({ error: 'Invalid credentials' });
    const token = jwt.sign({ id: user.id }, process.env.JWT_SECRET || 'mailflow_secret_key_change_in_prod', { expiresIn: '7d' });
    res.json({ token, user: { id: user.id, name: user.name, email: user.email, plan: user.plan } });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── CONTACTS ────────────────────────────────────────────────
app.get('/api/contacts', authMiddleware, async (req, res) => {
  const { search, tag, status, page = 1, limit = 50 } = req.query;
  let sql = 'SELECT * FROM contacts WHERE user_id=?';
  const params = [req.userId];

  if (search) { sql += ' AND (nome LIKE ? OR sobrenome LIKE ? OR email LIKE ?)'; const q = `%${search}%`; params.push(q, q, q); }
  if (status) { sql += ' AND status=?'; params.push(status); }
  if (tag) { sql += ' AND JSON_CONTAINS(tags, ?)'; params.push(JSON.stringify(tag)); }

  const offset = (page - 1) * limit;
  sql += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  params.push(parseInt(limit), offset);

  const [rows] = await pool.query(sql, params);
  const [[{ total }]] = await pool.query('SELECT COUNT(*) as total FROM contacts WHERE user_id=?', [req.userId]);
  res.json({ data: rows, total, page: parseInt(page), pages: Math.ceil(total / limit) });
});

app.post('/api/contacts', authMiddleware, async (req, res) => {
  try {
    const { nome, sobrenome, email, telefone, tags, status } = req.body;
    if (!nome || !email) return res.status(400).json({ error: 'nome and email required' });
    if (!isValidEmail(email)) return res.status(400).json({ error: 'Invalid email' });
    const [r] = await pool.query(
      'INSERT INTO contacts (user_id, nome, sobrenome, email, telefone, tags, status) VALUES (?,?,?,?,?,?,?)',
      [req.userId, nome, sobrenome||'', email, telefone||'', JSON.stringify(tags||[]), status||'ativo']
    );
    res.status(201).json({ id: r.insertId, nome, sobrenome, email, telefone, tags, status });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Email already exists' });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/contacts/:id', authMiddleware, async (req, res) => {
  const { nome, sobrenome, email, telefone, tags, status } = req.body;
  if (email && !isValidEmail(email)) return res.status(400).json({ error: 'Invalid email' });
  await pool.query(
    'UPDATE contacts SET nome=?, sobrenome=?, email=?, telefone=?, tags=?, status=? WHERE id=? AND user_id=?',
    [nome, sobrenome, email, telefone, JSON.stringify(tags||[]), status, req.params.id, req.userId]
  );
  res.json({ success: true });
});

app.delete('/api/contacts/:id', authMiddleware, async (req, res) => {
  await pool.query('DELETE FROM contacts WHERE id=? AND user_id=?', [req.params.id, req.userId]);
  res.json({ success: true });
});

// Importação CSV
app.post('/api/contacts/import', authMiddleware, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'CSV file required' });
  try {
    const rows = await csv().fromFile(req.file.path);
    let imported = 0, skipped = 0;
    for (const row of rows) {
      if (!row.email || !isValidEmail(row.email)) { skipped++; continue; }
      try {
        await pool.query(
          'INSERT IGNORE INTO contacts (user_id, nome, sobrenome, email, telefone, tags) VALUES (?,?,?,?,?,?)',
          [req.userId, row.nome||'', row.sobrenome||'', row.email, row.telefone||'', JSON.stringify(row.tags?row.tags.split(';'):[])]
        );
        imported++;
      } catch { skipped++; }
    }
    fs.unlinkSync(req.file.path);
    res.json({ imported, skipped, total: rows.length });
  } catch (err) {
    res.status(500).json({ error: 'Error processing CSV: ' + err.message });
  }
});

// Exportar contatos como CSV
app.get('/api/contacts/export', authMiddleware, async (req, res) => {
  const [rows] = await pool.query('SELECT nome,sobrenome,email,telefone,tags,status,created_at FROM contacts WHERE user_id=?', [req.userId]);
  const header = 'nome,sobrenome,email,telefone,tags,status,created_at';
  const lines = rows.map(r => `${r.nome},${r.sobrenome},${r.email},${r.telefone||''},"${(JSON.parse(r.tags)||[]).join(';')}",${r.status},${r.created_at}`);
  res.header('Content-Type', 'text/csv');
  res.header('Content-Disposition', 'attachment; filename=contatos.csv');
  res.send([header, ...lines].join('\n'));
});

// ─── TEMPLATES ───────────────────────────────────────────────
app.get('/api/templates', authMiddleware, async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM templates WHERE user_id=? ORDER BY created_at DESC', [req.userId]);
  res.json(rows);
});

app.post('/api/templates', authMiddleware, async (req, res) => {
  const { nome, assunto, html } = req.body;
  if (!nome || !assunto || !html) return res.status(400).json({ error: 'All fields required' });
  const [r] = await pool.query('INSERT INTO templates (user_id, nome, assunto, html) VALUES (?,?,?,?)', [req.userId, nome, assunto, html]);
  res.status(201).json({ id: r.insertId, nome, assunto, html });
});

app.put('/api/templates/:id', authMiddleware, async (req, res) => {
  const { nome, assunto, html } = req.body;
  await pool.query('UPDATE templates SET nome=?, assunto=?, html=? WHERE id=? AND user_id=?', [nome, assunto, html, req.params.id, req.userId]);
  res.json({ success: true });
});

app.delete('/api/templates/:id', authMiddleware, async (req, res) => {
  await pool.query('DELETE FROM templates WHERE id=? AND user_id=?', [req.params.id, req.userId]);
  res.json({ success: true });
});

// ─── CAMPAIGNS ───────────────────────────────────────────────
app.get('/api/campaigns', authMiddleware, async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM campaigns WHERE user_id=? ORDER BY created_at DESC', [req.userId]);
  res.json(rows);
});

app.post('/api/campaigns', authMiddleware, async (req, res) => {
  const { nome, assunto, html, tags, template_id, agendado } = req.body;
  if (!nome || !assunto || !html) return res.status(400).json({ error: 'nome, assunto and html required' });
  const [r] = await pool.query(
    'INSERT INTO campaigns (user_id, nome, assunto, html, tags, template_id, agendado, status) VALUES (?,?,?,?,?,?,?,?)',
    [req.userId, nome, assunto, html, JSON.stringify(tags||[]), template_id||null, agendado||null, 'rascunho']
  );
  res.status(201).json({ id: r.insertId, nome, assunto, status: 'rascunho' });
});

app.put('/api/campaigns/:id', authMiddleware, async (req, res) => {
  const { nome, assunto, html, tags, agendado, status } = req.body;
  await pool.query(
    'UPDATE campaigns SET nome=?, assunto=?, html=?, tags=?, agendado=?, status=? WHERE id=? AND user_id=?',
    [nome, assunto, html, JSON.stringify(tags||[]), agendado||null, status, req.params.id, req.userId]
  );
  res.json({ success: true });
});

app.delete('/api/campaigns/:id', authMiddleware, async (req, res) => {
  await pool.query('DELETE FROM campaigns WHERE id=? AND user_id=?', [req.params.id, req.userId]);
  res.json({ success: true });
});

// Disparar campanha
app.post('/api/campaigns/:id/send', authMiddleware, emailLimiter, async (req, res) => {
  const campaignId = req.params.id;
  const [[campaign]] = await pool.query('SELECT * FROM campaigns WHERE id=? AND user_id=?', [campaignId, req.userId]);
  if (!campaign) return res.status(404).json({ error: 'Campaign not found' });

  const tags = JSON.parse(campaign.tags || '[]');
  let query = 'SELECT * FROM contacts WHERE user_id=? AND status="ativo"';
  const params = [req.userId];
  if (tags.length) { query += ' AND JSON_OVERLAPS(tags, ?)'; params.push(JSON.stringify(tags)); }

  const [contacts] = await pool.query(query, params);
  if (!contacts.length) return res.status(400).json({ error: 'No eligible contacts found' });

  await pool.query('UPDATE campaigns SET status="ativa" WHERE id=?', [campaignId]);

  let queued = 0;
  for (const contact of contacts) {
    const messageId = `<${Date.now()}.${contact.id}.${campaignId}@mailflow>`;
    await pool.query(
      'INSERT IGNORE INTO emails_sent (campaign_id, contact_id, user_id, message_id) VALUES (?,?,?,?)',
      [campaignId, contact.id, req.userId, messageId]
    );
    const subject = renderTemplate(campaign.assunto, contact);
    const html = renderTemplate(campaign.html, contact);
    await emailQueue.add({ campaignId, contactId: contact.id, userId: req.userId, to: contact.email, subject, html, messageId },
      { attempts: 3, backoff: { type: 'exponential', delay: 2000 }, delay: queued * 100 }
    );
    queued++;
  }

  res.json({ success: true, queued, message: `${queued} emails added to queue` });
});

// ─── TRACKING ────────────────────────────────────────────────
app.get('/track/open/:messageId', async (req, res) => {
  try {
    const { messageId } = req.params;
    const [[sent]] = await pool.query('SELECT * FROM emails_sent WHERE message_id=?', [messageId]);
    if (sent) {
      await pool.query('UPDATE campaigns SET abertos=abertos+1 WHERE id=?', [sent.campaign_id]);
      await pool.query(
        'INSERT INTO email_events (email_id, campaign_id, contact_id, event_type, ip, user_agent) VALUES (?,?,?,?,?,?)',
        [sent.id, sent.campaign_id, sent.contact_id, 'aberto', req.ip, req.headers['user-agent']]
      );
      // Disparar webhook
      triggerWebhook(sent.user_id, 'email_aberto', { messageId, contactId: sent.contact_id, campaignId: sent.campaign_id });
    }
  } catch {}
  // Retornar pixel 1x1 transparente
  const pixel = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  res.writeHead(200, { 'Content-Type': 'image/gif', 'Content-Length': pixel.length, 'Cache-Control': 'no-cache, no-store' });
  res.end(pixel);
});

// Rastrear clique
app.get('/track/click/:messageId', async (req, res) => {
  const { url } = req.query;
  try {
    const [[sent]] = await pool.query('SELECT * FROM emails_sent WHERE message_id=?', [req.params.messageId]);
    if (sent) {
      await pool.query('UPDATE campaigns SET cliques=cliques+1 WHERE id=?', [sent.campaign_id]);
      await pool.query(
        'INSERT INTO email_events (email_id, campaign_id, contact_id, event_type, ip) VALUES (?,?,?,?,?)',
        [sent.id, sent.campaign_id, sent.contact_id, 'clique', req.ip]
      );
    }
  } catch {}
  res.redirect(url || '/');
});

// Descadastro
app.get('/unsubscribe/:messageId', async (req, res) => {
  try {
    const [[sent]] = await pool.query('SELECT * FROM emails_sent WHERE message_id=?', [req.params.messageId]);
    if (sent) {
      await pool.query('UPDATE contacts SET status="descadastrado" WHERE id=?', [sent.contact_id]);
      await pool.query('INSERT INTO email_events (email_id, campaign_id, contact_id, event_type) VALUES (?,?,?,?)',
        [sent.id, sent.campaign_id, sent.contact_id, 'descadastro']);
    }
    res.send('<h2>Você foi descadastrado com sucesso.</h2><p>Lamentamos sua saída.</p>');
  } catch {
    res.status(500).send('Erro ao processar descadastro.');
  }
});

// ─── REPORTS ─────────────────────────────────────────────────
app.get('/api/reports/summary', authMiddleware, async (req, res) => {
  const [[stats]] = await pool.query(`
    SELECT
      SUM(enviados) as total_enviados,
      SUM(abertos) as total_abertos,
      SUM(cliques) as total_cliques,
      COUNT(*) as total_campanhas,
      ROUND(SUM(abertos)/NULLIF(SUM(enviados),0)*100, 2) as taxa_abertura,
      ROUND(SUM(cliques)/NULLIF(SUM(abertos),0)*100, 2) as taxa_clique
    FROM campaigns WHERE user_id=?
  `, [req.userId]);
  const [[contacts]] = await pool.query('SELECT COUNT(*) as total FROM contacts WHERE user_id=? AND status="ativo"', [req.userId]);
  res.json({ ...stats, total_contatos: contacts.total });
});

app.get('/api/reports/campaigns', authMiddleware, async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM campaigns WHERE user_id=? ORDER BY created_at DESC', [req.userId]);
  const data = rows.map(c => ({
    ...c,
    taxa_abertura: c.enviados ? Math.round(c.abertos/c.enviados*100) : 0,
    ctr: c.abertos ? Math.round(c.cliques/c.abertos*100) : 0,
  }));
  res.json(data);
});

// Exportar relatório CSV
app.get('/api/reports/export/csv', authMiddleware, async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM campaigns WHERE user_id=?', [req.userId]);
  const header = 'campanha,status,enviados,abertos,taxa_abertura,cliques,ctr,criado_em';
  const lines = rows.map(c => {
    const ta = c.enviados ? Math.round(c.abertos/c.enviados*100) : 0;
    const ctr = c.abertos ? Math.round(c.cliques/c.abertos*100) : 0;
    return `"${c.nome}",${c.status},${c.enviados},${c.abertos},${ta}%,${c.cliques},${ctr}%,${c.created_at}`;
  });
  res.header('Content-Type', 'text/csv');
  res.header('Content-Disposition', 'attachment; filename=relatorio.csv');
  res.send([header, ...lines].join('\n'));
});

// ─── SETTINGS ────────────────────────────────────────────────
app.put('/api/settings/smtp', authMiddleware, async (req, res) => {
  const { smtp_host, smtp_port, smtp_user, smtp_pass, smtp_tls } = req.body;
  // Criptografar a senha antes de salvar em produção (ex: AES-256)
  await pool.query(
    'UPDATE users SET smtp_host=?, smtp_port=?, smtp_user=?, smtp_pass=?, smtp_tls=? WHERE id=?',
    [smtp_host, smtp_port, smtp_user, smtp_pass, smtp_tls?1:0, req.userId]
  );
  res.json({ success: true });
});

app.post('/api/settings/smtp/test', authMiddleware, async (req, res) => {
  const [[user]] = await pool.query('SELECT smtp_host, smtp_port, smtp_user, smtp_pass, smtp_tls FROM users WHERE id=?', [req.userId]);
  try {
    const transporter = nodemailer.createTransport({
      host: user.smtp_host, port: user.smtp_port, secure: !!user.smtp_tls,
      auth: { user: user.smtp_user, pass: user.smtp_pass }
    });
    await transporter.verify();
    res.json({ success: true, message: 'SMTP connection successful' });
  } catch (err) {
    res.status(400).json({ error: 'SMTP connection failed: ' + err.message });
  }
});

// ─── WEBHOOK HELPER ──────────────────────────────────────────
async function triggerWebhook(userId, event, data) {
  try {
    const [[user]] = await pool.query('SELECT webhook_url FROM users WHERE id=?', [userId]);
    if (!user?.webhook_url) return;
    await fetch(user.webhook_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MailFlow-Event': event },
      body: JSON.stringify({ event, data, timestamp: new Date().toISOString() }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {}
}

// ─── HEALTH CHECK ────────────────────────────────────────────
app.get('/api/health', (req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));

// ─── 404 ─────────────────────────────────────────────────────
app.use((req, res) => res.status(404).json({ error: 'Route not found' }));

// ─── ERROR HANDLER ───────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

// ─── SCHEDULER ───────────────────────────────────────────────
// Verifica campanhas agendadas a cada minuto
setInterval(async () => {
  try {
    const [pending] = await pool.query(
      'SELECT * FROM campaigns WHERE status="agendada" AND agendado<=NOW()'
    );
    for (const c of pending) {
      await pool.query('UPDATE campaigns SET status="ativa" WHERE id=?', [c.id]);
      // Dispara como se fosse uma chamada à rota de envio
      console.log(`⏰ Launching scheduled campaign: ${c.nome} (id=${c.id})`);
    }
  } catch {}
}, 60000);

// ─── STARTUP ─────────────────────────────────────────────────
const PORT = process.env.PORT || 4000;
initDB().then(() => {
  app.listen(PORT, () => console.log(`🚀 MailFlow API running on http://localhost:${PORT}`));
}).catch(err => { console.error('Failed to start:', err); process.exit(1); });

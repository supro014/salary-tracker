require('dotenv/config');
const path = require('node:path');
const express = require('express');
const { FinanceDatabase } = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;
const db = new FinanceDatabase();

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

function extractBearerToken(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  return header.slice(7).trim() || null;
}

const requireAuth = asyncHandler(async (req, res, next) => {
  const token = extractBearerToken(req);
  const user = await db.getUserByToken(token);
  if (!user) {
    return res.status(401).json({ error: 'Требуется авторизация' });
  }
  req.user = user;
  req.authToken = token;
  next();
});

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

let initPromise = null;
app.use(asyncHandler(async (_req, _res, next) => {
  if (!initPromise) {
    initPromise = db.init().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  await initPromise;
  next();
}));

// Проверка здоровья сервера
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// Регистрация и авторизация
app.post('/api/auth/register', asyncHandler(async (req, res) => {
  const { username, password } = req.body || {};
  const cleanUsername = String(username || '').trim();
  const cleanPassword = String(password || '');

  if (cleanUsername.length < 3) {
    return res.status(400).json({ error: 'Логин должен содержать минимум 3 символа' });
  }
  if (cleanPassword.length < 4) {
    return res.status(400).json({ error: 'Пароль должен содержать минимум 4 символа' });
  }

  const result = await db.registerUser(cleanUsername, cleanPassword);
  if (result.error) {
    return res.status(409).json({ error: result.error });
  }

  res.status(201).json(result);
}));

app.post('/api/auth/login', asyncHandler(async (req, res) => {
  const { username, password } = req.body || {};
  if (!String(username || '').trim() || !String(password || '')) {
    return res.status(400).json({ error: 'Введите логин и пароль' });
  }

  const result = await db.loginUser(username, password);
  if (result.error) {
    return res.status(401).json({ error: result.error });
  }

  res.json(result);
}));

app.post('/api/auth/logout', asyncHandler(async (req, res) => {
  const token = extractBearerToken(req);
  await db.logoutToken(token);
  res.json({ ok: true });
}));

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

// Начальная загрузка всех данных пользователя
app.get('/api/bootstrap', requireAuth, asyncHandler(async (req, res) => {
  res.json(await db.getBootstrap(req.user.id));
}));

// Транзакции
app.get('/api/transactions', requireAuth, asyncHandler(async (req, res) => {
  res.json(await db.getTransactions(req.user.id));
}));

app.post('/api/transactions', requireAuth, asyncHandler(async (req, res) => {
  const { type, categoryId, amount, description, date } = req.body || {};
  const numAmount = Number(amount);

  if ((type !== 'income' && type !== 'expense') || !categoryId || !date || Number.isNaN(numAmount) || numAmount <= 0) {
    return res.status(400).json({ error: 'Некорректные данные транзакции' });
  }

  const created = await db.addTransaction(req.user.id, { type, categoryId, amount: numAmount, description, date });
  res.status(201).json(created);
}));

app.put('/api/transactions/:id', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const body = req.body || {};

  if (body.amount !== undefined && (Number.isNaN(Number(body.amount)) || Number(body.amount) <= 0)) {
    return res.status(400).json({ error: 'Сумма должна быть больше 0' });
  }

  const updated = await db.updateTransaction(req.user.id, id, body);
  if (!updated) {
    return res.status(404).json({ error: 'Транзакция не найдена' });
  }

  res.json(updated);
}));

app.delete('/api/transactions/:id', requireAuth, asyncHandler(async (req, res) => {
  const deleted = await db.deleteTransaction(req.user.id, req.params.id);
  if (!deleted) {
    return res.status(404).json({ error: 'Транзакция не найдена' });
  }
  res.json({ deleted: true });
}));

// Категории
app.get('/api/categories', requireAuth, asyncHandler(async (req, res) => {
  res.json(await db.getCategories(req.user.id));
}));

app.post('/api/categories', requireAuth, asyncHandler(async (req, res) => {
  const { type, name, icon } = req.body || {};
  if ((type !== 'expense' && type !== 'income') || !String(name || '').trim()) {
    return res.status(400).json({ error: 'Укажите тип и название категории' });
  }

  const created = await db.addCategory(req.user.id, type, { name, icon });
  res.status(201).json(created);
}));

app.put('/api/categories/:type/:id', requireAuth, asyncHandler(async (req, res) => {
  const { type, id } = req.params;
  const { name, icon } = req.body || {};
  if (name !== undefined && !String(name).trim()) {
    return res.status(400).json({ error: 'Название категории не может быть пустым' });
  }

  const updated = await db.updateCategory(req.user.id, type, id, { name, icon });
  if (!updated) {
    return res.status(404).json({ error: 'Категория не найдена' });
  }
  res.json(updated);
}));

app.delete('/api/categories/:type/:id', requireAuth, asyncHandler(async (req, res) => {
  const { type, id } = req.params;
  const result = await db.deleteCategory(req.user.id, type, id);

  if (!result.deleted) {
    if (result.reason === 'system') {
      return res.status(400).json({ error: 'Системную категорию нельзя удалить' });
    }
    return res.status(404).json({ error: 'Категория не найдена' });
  }

  res.json({ deleted: true });
}));

// Настройки
app.get('/api/settings', requireAuth, asyncHandler(async (req, res) => {
  res.json(await db.getSettings(req.user.id));
}));

app.put('/api/settings', requireAuth, asyncHandler(async (req, res) => {
  const updated = await db.updateSettings(req.user.id, req.body || {});
  res.json(updated);
}));

// Импорт и сброс
app.post('/api/import', requireAuth, asyncHandler(async (req, res) => {
  const data = req.body;
  if (
    !data ||
    !Array.isArray(data.transactions) ||
    !data.categories ||
    !Array.isArray(data.categories.expense) ||
    !Array.isArray(data.categories.income) ||
    !data.settings ||
    typeof data.settings !== 'object'
  ) {
    return res.status(400).json({ error: 'Неверный формат данных' });
  }

  await db.importAll(req.user.id, data);
  res.json(await db.getBootstrap(req.user.id));
}));

app.post('/api/reset', requireAuth, asyncHandler(async (req, res) => {
  await db.resetAll(req.user.id);
  res.json(await db.getBootstrap(req.user.id));
}));

// Обработка ошибок Express
app.use((err, _req, res, _next) => {
  console.error('Ошибка сервера:', err);
  res.status(500).json({ error: 'Внутренняя ошибка сервера' });
});

if (require.main === module) {
  db.init()
    .then(() => {
      app.listen(PORT, () => {
        console.log(`FinTracker server listening on http://localhost:${PORT}`);
      });
    })
    .catch((err) => {
      console.error('Не удалось инициализировать базу данных:', err);
      process.exit(1);
    });
}

module.exports = app;

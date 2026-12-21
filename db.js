const path = require('node:path');
const crypto = require('node:crypto');
const { createClient } = require('@libsql/client');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'finance.db');
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 дней

const defaultExpenseCategories = [
  { id: 'subscriptions', name: 'Подписки', icon: '📺', system: true },
  { id: 'utilities', name: 'Коммуналка', icon: '💡', system: true },
  { id: 'products', name: 'Продукты', icon: '🛒', system: true },
  { id: 'rent', name: 'Аренда', icon: '🏠', system: true },
  { id: 'transport', name: 'Транспорт', icon: '🚗', system: true },
  { id: 'health', name: 'Здоровье', icon: '💊', system: true },
  { id: 'entertainment', name: 'Развлечения', icon: '🎮', system: true },
  { id: 'clothing', name: 'Одежда', icon: '👕', system: true },
  { id: 'education', name: 'Образование', icon: '📚', system: true },
  { id: 'other_expense', name: 'Прочее', icon: '📦', system: true }
];

const defaultIncomeCategories = [
  { id: 'salary', name: 'Зарплата', icon: '💼', system: true },
  { id: 'freelance', name: 'Подработка', icon: '🔧', system: true },
  { id: 'bonus', name: 'Премия', icon: '🎁', system: true },
  { id: 'investments', name: 'Инвестиции', icon: '📈', system: true },
  { id: 'gifts', name: 'Подарки', icon: '🎉', system: true },
  { id: 'other_income', name: 'Прочее', icon: '💰', system: true }
];

const defaultSettings = {
  currency: '₽',
  theme: 'light'
};

function slugifyCategory(name) {
  const map = {
    а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh',
    з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o',
    п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts',
    ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya'
  };

  const transliterated = String(name)
    .trim()
    .toLowerCase()
    .split('')
    .map((ch) => (ch in map ? map[ch] : ch))
    .join('')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

  return transliterated || `cat_${Date.now().toString(36)}`;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  const [salt, key] = String(storedHash).split(':');
  if (!salt || !key) return false;
  const keyBuffer = Buffer.from(key, 'hex');
  const derivedBuffer = crypto.scryptSync(password, salt, 64);
  if (keyBuffer.length !== derivedBuffer.length) return false;
  return crypto.timingSafeEqual(keyBuffer, derivedBuffer);
}

class FinanceDatabase {
  constructor(options = {}) {
    const url = options.url || process.env.TURSO_DATABASE_URL || `file:${DB_PATH}`;
    const authToken = options.authToken || process.env.TURSO_AUTH_TOKEN;

    this.isLocalFile = url.startsWith('file:');
    this.client = createClient(authToken ? { url, authToken } : { url });
  }

  async init() {
    await this.initSchema();
  }

  async initSchema() {
    if (this.isLocalFile) {
      await this.client.execute('PRAGMA journal_mode = WAL;');
    }

    // Если осталась старая схема без user_id, пересоздаём таблицы под мультипользовательский режим
    const txInfo = await this.client.execute('PRAGMA table_info(transactions)');
    if (txInfo.rows.length > 0 && !txInfo.rows.some((r) => r.name === 'user_id')) {
      await this.client.executeMultiple(`
        DROP TABLE IF EXISTS transactions;
        DROP TABLE IF EXISTS categories;
        DROP TABLE IF EXISTS settings;
      `);
    }

    await this.client.executeMultiple(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);

      CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('income', 'expense')),
        category_id TEXT NOT NULL,
        amount REAL NOT NULL CHECK(amount > 0),
        description TEXT NOT NULL DEFAULT '',
        date TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_transactions_user_date
        ON transactions(user_id, date DESC, created_at DESC);

      CREATE TABLE IF NOT EXISTS categories (
        id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('income', 'expense')),
        name TEXT NOT NULL,
        icon TEXT NOT NULL DEFAULT '📦',
        system INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (id, user_id, type)
      );

      CREATE TABLE IF NOT EXISTS settings (
        user_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (user_id, key)
      );
    `);
  }

  async seedDefaultsForUser(userId, executor = this.client) {
    const countRes = await executor.execute({
      sql: 'SELECT COUNT(*) AS cnt FROM categories WHERE user_id = ?',
      args: [userId]
    });
    const catCount = Number(countRes.rows[0]?.cnt || 0);

    if (catCount === 0) {
      for (const c of defaultExpenseCategories) {
        await executor.execute({
          sql: 'INSERT INTO categories (id, user_id, type, name, icon, system) VALUES (?, ?, ?, ?, ?, ?)',
          args: [c.id, userId, 'expense', c.name, c.icon, c.system ? 1 : 0]
        });
      }
      for (const c of defaultIncomeCategories) {
        await executor.execute({
          sql: 'INSERT INTO categories (id, user_id, type, name, icon, system) VALUES (?, ?, ?, ?, ?, ?)',
          args: [c.id, userId, 'income', c.name, c.icon, c.system ? 1 : 0]
        });
      }
    }

    for (const [key, value] of Object.entries(defaultSettings)) {
      await executor.execute({
        sql: 'INSERT OR IGNORE INTO settings (user_id, key, value) VALUES (?, ?, ?)',
        args: [userId, key, String(value)]
      });
    }
  }

  // Авторизация и пользователи
  async registerUser(username, password) {
    const cleanUsername = String(username || '').trim().toLowerCase();
    const existing = await this.client.execute({
      sql: 'SELECT id FROM users WHERE username = ?',
      args: [cleanUsername]
    });
    if (existing.rows.length > 0) {
      return { error: 'Пользователь с таким логином уже существует' };
    }

    const userId = crypto.randomUUID();
    const passwordHash = hashPassword(String(password));
    const createdAt = Date.now();

    await this.client.execute({
      sql: 'INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)',
      args: [userId, cleanUsername, passwordHash, createdAt]
    });

    await this.seedDefaultsForUser(userId);
    const token = await this.createSession(userId);

    return { user: { id: userId, username: cleanUsername }, token };
  }

  async loginUser(username, password) {
    const cleanUsername = String(username || '').trim().toLowerCase();
    const res = await this.client.execute({
      sql: 'SELECT id, username, password_hash FROM users WHERE username = ?',
      args: [cleanUsername]
    });
    const user = res.rows[0];
    if (!user || !verifyPassword(String(password), user.password_hash)) {
      return { error: 'Неверный логин или пароль' };
    }

    const token = await this.createSession(user.id);
    return { user: { id: user.id, username: user.username }, token };
  }

  async createSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    await this.client.execute({
      sql: 'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
      args: [token, userId, now, now + SESSION_TTL_MS]
    });
    return token;
  }

  async getUserByToken(token) {
    if (!token) return null;
    const res = await this.client.execute({
      sql: `
        SELECT u.id, u.username
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token = ? AND s.expires_at > ?
      `,
      args: [token, Date.now()]
    });
    return res.rows[0] || null;
  }

  async logoutToken(token) {
    if (!token) return;
    await this.client.execute({
      sql: 'DELETE FROM sessions WHERE token = ?',
      args: [token]
    });
  }

  // Транзакции
  async getTransactions(userId) {
    const res = await this.client.execute({
      sql: `
        SELECT id, type, category_id AS categoryId, amount, description, date, created_at AS createdAt
        FROM transactions
        WHERE user_id = ?
        ORDER BY date DESC, created_at DESC
      `,
      args: [userId]
    });
    return res.rows;
  }

  async addTransaction(userId, tx) {
    const id = tx.id || crypto.randomUUID();
    const type = tx.type === 'income' ? 'income' : 'expense';
    const categoryId = String(tx.categoryId);
    const amount = Math.round(Number(tx.amount) * 100) / 100;
    const description = String(tx.description || '').trim();
    const date = String(tx.date);
    const createdAt = Number(tx.createdAt) || Date.now();

    await this.client.execute({
      sql: `
        INSERT INTO transactions (id, user_id, type, category_id, amount, description, date, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
      args: [id, userId, type, categoryId, amount, description, date, createdAt]
    });

    return { id, type, categoryId, amount, description, date, createdAt };
  }

  async updateTransaction(userId, id, updates) {
    const existingRes = await this.client.execute({
      sql: `
        SELECT id, type, category_id AS categoryId, amount, description, date, created_at AS createdAt
        FROM transactions
        WHERE id = ? AND user_id = ?
      `,
      args: [id, userId]
    });

    const existing = existingRes.rows[0];
    if (!existing) return null;

    const updated = {
      id: existing.id,
      type: updates.type === 'income' || updates.type === 'expense' ? updates.type : existing.type,
      categoryId: updates.categoryId !== undefined ? String(updates.categoryId) : existing.categoryId,
      amount: updates.amount !== undefined ? Math.round(Number(updates.amount) * 100) / 100 : existing.amount,
      description: updates.description !== undefined ? String(updates.description).trim() : existing.description,
      date: updates.date !== undefined ? String(updates.date) : existing.date,
      createdAt: existing.createdAt
    };

    await this.client.execute({
      sql: `
        UPDATE transactions
        SET type = ?, category_id = ?, amount = ?, description = ?, date = ?
        WHERE id = ? AND user_id = ?
      `,
      args: [updated.type, updated.categoryId, updated.amount, updated.description, updated.date, id, userId]
    });

    return updated;
  }

  async deleteTransaction(userId, id) {
    const result = await this.client.execute({
      sql: 'DELETE FROM transactions WHERE id = ? AND user_id = ?',
      args: [id, userId]
    });
    return result.rowsAffected > 0;
  }

  // Категории
  async getCategories(userId) {
    const res = await this.client.execute({
      sql: `
        SELECT id, type, name, icon, system
        FROM categories
        WHERE user_id = ?
        ORDER BY system DESC, rowid ASC
      `,
      args: [userId]
    });

    const grouped = { expense: [], income: [] };
    for (const row of res.rows) {
      grouped[row.type].push({
        id: row.id,
        name: row.name,
        icon: row.icon,
        system: Boolean(row.system)
      });
    }
    return grouped;
  }

  async addCategory(userId, type, category) {
    if (type !== 'expense' && type !== 'income') {
      throw new Error('Неверный тип категории');
    }

    const baseId = category.id ? slugifyCategory(category.id) : slugifyCategory(category.name);
    const existingRes = await this.client.execute({
      sql: 'SELECT id FROM categories WHERE user_id = ?',
      args: [userId]
    });
    const existingIds = new Set(existingRes.rows.map((r) => r.id));

    let uniqueId = baseId;
    let counter = 1;
    while (existingIds.has(uniqueId)) {
      uniqueId = `${baseId}_${counter++}`;
    }

    const name = String(category.name || '').trim();
    const icon = String(category.icon || '📦').trim() || '📦';

    await this.client.execute({
      sql: `
        INSERT INTO categories (id, user_id, type, name, icon, system)
        VALUES (?, ?, ?, ?, ?, 0)
      `,
      args: [uniqueId, userId, type, name, icon]
    });

    return { id: uniqueId, name, icon, system: false };
  }

  async updateCategory(userId, type, id, updates) {
    const existingRes = await this.client.execute({
      sql: `
        SELECT id, type, name, icon, system
        FROM categories
        WHERE id = ? AND user_id = ? AND type = ?
      `,
      args: [id, userId, type]
    });

    const existing = existingRes.rows[0];
    if (!existing) return null;

    const name = updates.name !== undefined ? String(updates.name).trim() : existing.name;
    const icon = updates.icon !== undefined ? (String(updates.icon).trim() || '📦') : existing.icon;

    await this.client.execute({
      sql: `
        UPDATE categories
        SET name = ?, icon = ?
        WHERE id = ? AND user_id = ? AND type = ?
      `,
      args: [name, icon, id, userId, type]
    });

    return { id, name, icon, system: Boolean(existing.system) };
  }

  async deleteCategory(userId, type, id) {
    const existingRes = await this.client.execute({
      sql: `
        SELECT id, system
        FROM categories
        WHERE id = ? AND user_id = ? AND type = ?
      `,
      args: [id, userId, type]
    });

    const existing = existingRes.rows[0];
    if (!existing) return { deleted: false, reason: 'not_found' };
    if (existing.system) return { deleted: false, reason: 'system' };

    await this.client.execute({
      sql: 'DELETE FROM categories WHERE id = ? AND user_id = ? AND type = ?',
      args: [id, userId, type]
    });
    return { deleted: true };
  }

  // Настройки
  async getSettings(userId, executor = this.client) {
    const res = await executor.execute({
      sql: 'SELECT key, value FROM settings WHERE user_id = ?',
      args: [userId]
    });
    const map = Object.fromEntries(res.rows.map((r) => [r.key, r.value]));
    return {
      currency: map.currency || defaultSettings.currency,
      theme: map.theme === 'dark' ? 'dark' : 'light'
    };
  }

  async updateSettings(userId, updates, executor = this.client) {
    const current = await this.getSettings(userId, executor);
    const next = {
      currency: updates.currency !== undefined ? String(updates.currency) : current.currency,
      theme: updates.theme === 'dark' ? 'dark' : (updates.theme === 'light' ? 'light' : current.theme)
    };

    const upsertSql = `
      INSERT INTO settings (user_id, key, value) VALUES (?, ?, ?)
      ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
    `;
    await executor.execute({ sql: upsertSql, args: [userId, 'currency', next.currency] });
    await executor.execute({ sql: upsertSql, args: [userId, 'theme', next.theme] });

    return next;
  }

  // Импорт и сброс
  async importAll(userId, data) {
    const tx = await this.client.transaction('write');
    try {
      await tx.execute({ sql: 'DELETE FROM transactions WHERE user_id = ?', args: [userId] });
      await tx.execute({ sql: 'DELETE FROM categories WHERE user_id = ?', args: [userId] });

      for (const c of data.categories.expense) {
        await tx.execute({
          sql: 'INSERT INTO categories (id, user_id, type, name, icon, system) VALUES (?, ?, ?, ?, ?, ?)',
          args: [String(c.id), userId, 'expense', String(c.name), String(c.icon || '📦'), c.system ? 1 : 0]
        });
      }
      for (const c of data.categories.income) {
        await tx.execute({
          sql: 'INSERT INTO categories (id, user_id, type, name, icon, system) VALUES (?, ?, ?, ?, ?, ?)',
          args: [String(c.id), userId, 'income', String(c.name), String(c.icon || '💰'), c.system ? 1 : 0]
        });
      }

      for (const t of data.transactions) {
        await tx.execute({
          sql: `
            INSERT INTO transactions (id, user_id, type, category_id, amount, description, date, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `,
          args: [
            String(t.id),
            userId,
            t.type === 'income' ? 'income' : 'expense',
            String(t.categoryId),
            Math.round(Number(t.amount) * 100) / 100,
            String(t.description || ''),
            String(t.date),
            Number(t.createdAt) || Date.now()
          ]
        });
      }

      await this.updateSettings(userId, data.settings, tx);
      await tx.commit();
    } catch (err) {
      await tx.rollback();
      throw err;
    }
  }

  async resetAll(userId) {
    const tx = await this.client.transaction('write');
    try {
      await tx.execute({ sql: 'DELETE FROM transactions WHERE user_id = ?', args: [userId] });
      await tx.execute({ sql: 'DELETE FROM categories WHERE user_id = ?', args: [userId] });
      await tx.execute({ sql: 'DELETE FROM settings WHERE user_id = ?', args: [userId] });
      await this.seedDefaultsForUser(userId, tx);
      await tx.commit();
    } catch (err) {
      await tx.rollback();
      throw err;
    }
  }

  async getBootstrap(userId) {
    const [transactions, categories, settings] = await Promise.all([
      this.getTransactions(userId),
      this.getCategories(userId),
      this.getSettings(userId)
    ]);

    return {
      transactions,
      categories,
      settings
    };
  }
}

module.exports = { FinanceDatabase };

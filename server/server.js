/* ============================================================================
*  NomerHunter — сервер мини-аппа. Node.js 18+, БЕЗ зависимостей.
*
*  ENV:
*    BOT_TOKEN    — токен бота (секрет!)
*    CHANNEL      — username канала без @ (default: NomerHunter)
*    ADMIN_ID     — числовой id админа (команда /refund)
*    MINIAPP_URL  — https-адрес игры (кнопка «Играть» у бота)
*    REF_REWARD   — награда за друга, ₽ (default: 2000)
*    REF_PERCENT  — % с покупок друга в рублях (default: 10, 0 = выкл)
*    PORT         — Render подставляет сам; локально default 10000
*
*  API (POST, тело { initData: "...", ... }, подпись Telegram проверяется):
*    /api/register    — вход, привязка реферала (start_param=ref_<id>)
*    /api/first-spin  — первая крутка → награда пригласившему
*    /api/invoice     — счёт Stars для пакета { pack: "s50" | ... }
*    /api/claim       — одноразово забрать все начисления (платежи+рефералка)
*    /api/check-sub   — честная проверка подписки на канал
*    /api/me          — состояние: начисления, реферальная статистика
*    GET /api/health  — пинг для cron-job.org
*
*  Награду за подписку (SUB_REWARD) начисляет сама игра — сервер только
*  проверяет факт подписки. Деньги от Stars и рефералки копятся на сервере
*  и выдаются через /api/claim.
* ==========================================================================*/
'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/* ---------------- Конфиг ---------------- */
const BOT_TOKEN   = (process.env.BOT_TOKEN || '').trim();
const CHANNEL     = (process.env.CHANNEL || 'NomerHunter').trim().replace(/^@/, '');
const ADMIN_ID    = String(process.env.ADMIN_ID || '').trim();
const MINIAPP_URL = (process.env.MINIAPP_URL || '').trim();
const REF_REWARD  = toInt(process.env.REF_REWARD, 2000);
const REF_PERCENT = toInt(process.env.REF_PERCENT, 10);
const PORT        = toInt(process.env.PORT, 10000);

const DATA_FILE    = path.join(__dirname, 'data.json');
const AUTH_TTL_SEC = 24 * 60 * 60; // initData считается свежей сутки

/* Пакеты — источник правды. Меняешь здесь → поправь витрину в index.html! */
const PACKS = {
  s50:   { stars: 50,   rub: 5000   },
  s250:  { stars: 250,  rub: 30000  },
  s1000: { stars: 1000, rub: 150000 },
  s5000: { stars: 5000, rub: 900000 },
};

/* ---------------- База (data.json рядом со скриптом) ---------------- */
let db = { users: {}, orders: {}, payments: {} };
try {
  if (fs.existsSync(DATA_FILE)) {
    db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
    console.log(`💾 База загружена: ${Object.keys(db.users).length} игроков, ${Object.keys(db.payments).length} платежей`);
  }
} catch (e) {
  console.error('⚠️ data.json не читается, начинаю с чистой базы:', e.message);
}

let dirty = false;
function save() { dirty = true; }
function saveNow() {
  if (!dirty) return;
  try {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DATA_FILE); // атомарная замена — файл не побьётся
    dirty = false;
  } catch (e) { console.error('save:', e.message); }
}
setInterval(saveNow, 2000).unref();

/* Чистка брошенных счетов старше суток */
setInterval(() => {
  const cut = Date.now() - 24 * 60 * 60 * 1000;
  for (const k in db.orders) if (db.orders[k].ts < cut) { delete db.orders[k]; save(); }
}, 60 * 60 * 1000).unref();

function ensureUser(uid) {
  if (!db.users[uid]) {
    db.users[uid] = { ref: null, firstSpin: false, credits: 0, createdAt: Date.now() };
    save();
  }
  return db.users[uid];
}

function refStats(uid) {
  let invited = 0, active = 0;
  for (const id in db.users) {
    const x = db.users[id];
    if (x.ref === uid) { invited++; if (x.firstSpin) active++; }
  }
  return { invited, active };
}

/* ---------------- Telegram Bot API ---------------- */
async function tg(method, params = {}) {
  const timeoutSec = (params.timeout || 15) + 10;
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(timeoutSec * 1000),
  });
  const data = await res.json();
  if (!data.ok) {
    const err = new Error(`${method}: ${data.description || res.status}`);
    err.description = data.description;
    throw err;
  }
  return data.result;
}

/* ---------------- Проверка подписи initData (подделать нельзя) ---------------- */
function verifyInitData(initData) {
  if (!BOT_TOKEN || typeof initData !== 'string' || !initData) return null;
  let params;
  try { params = new URLSearchParams(initData); } catch { return null; }
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return null;
  params.delete('hash');
  const dcs = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(dcs).digest();
  const given = Buffer.from(hash, 'hex');
  if (calc.length !== given.length || !crypto.timingSafeEqual(calc, given)) return null;
  const authDate = Number(params.get('auth_date') || 0);
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > AUTH_TTL_SEC) return null;
  let user = null;
  try { user = JSON.parse(params.get('user') || 'null'); } catch { /* ignore */ }
  if (!user || !user.id) return null;
  return { user, startParam: params.get('start_param') || '' };
}

/* ---------------- HTTP ---------------- */
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 100 * 1024) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

/* Алиасы — чтобы имя эндпоинта в игре не стало проблемой */
const ROUTES = {
  '/api/register': 'register',  '/api/init': 'register',
  '/api/first-spin': 'firstSpin', '/api/firstspin': 'firstSpin',
  '/api/invoice': 'invoice', '/api/create-invoice': 'invoice', '/api/invoice-link': 'invoice',
  '/api/buy': 'invoice', '/api/stars/invoice': 'invoice',
  '/api/claim': 'claim', '/api/claim-credits': 'claim',
  '/api/check-sub': 'checkSub', '/api/check-subscription': 'checkSub',
  '/api/subscription': 'checkSub', '/api/sub': 'checkSub',
  '/api/me': 'state', '/api/state': 'state', '/api/stats': 'state', '/api/ref': 'state',
};

let botUsername = '';

function stateResponse(uid, u) {
  const s = refStats(uid);
  return {
    ok: true,
    userId: uid,
    credits: u.credits || 0,
    firstSpin: !!u.firstSpin,
    ref: {
      code: `ref_${uid}`,
      link: botUsername ? `https://t.me/${botUsername}?startapp=ref_${uid}` : '',
      invited: s.invited,
      active: s.active,
      reward: REF_REWARD,
      percent: REF_PERCENT,
    },
    packs: PACKS,
    channel: CHANNEL,
  };
}

function bindReferral(u, uid, startParam) {
  if (u.ref || u.firstSpin) return;           // один пригласивший, только до первой крутки
  const m = /^ref_(\d{1,20})$/.exec(String(startParam || ''));
  if (!m) return;
  const refId = m[1];
  if (refId === uid) return;                  // сам себе нельзя
  u.ref = refId;
  u.refAt = Date.now();
  ensureUser(refId);
  save();
  console.log(`👥 Реферал: ${uid} приглашён игроком ${refId}`);
}

async function handleAction(action, req, res, body, auth) {
  const uid = String(auth.user.id);
  const u = ensureUser(uid);

  switch (action) {
    case 'register': {
      bindReferral(u, uid, auth.startParam);
      return json(res, 200, stateResponse(uid, u));
    }

    case 'state':
      return json(res, 200, stateResponse(uid, u));

    case 'firstSpin': {
      let rewarded = false;
      if (!u.firstSpin) {
        u.firstSpin = true;
        if (u.ref && REF_REWARD > 0) {
          ensureUser(u.ref).credits += REF_REWARD; // «мёртвые души» не оплачиваются
          rewarded = true;
        }
        save(); saveNow();
      }
      return json(res, 200, { ok: true, firstSpin: true, rewarded });
    }

    case 'invoice': {
      const packId = String(body.pack || body.packId || body.id || '');
      const pack = PACKS[packId];
      if (!pack) return json(res, 400, { ok: false, error: 'unknown pack' });
      const payload = `nh:${uid}:${packId}:${crypto.randomBytes(8).toString('hex')}`;
      db.orders[payload] = { uid, pack: packId, ts: Date.now() };
      save();
      try {
        const link = await tg('createInvoiceLink', {
          title: `NomerHunter — ${fmt(pack.rub)} ₽`,
          description: `Игровые рубли: ${fmt(pack.rub)} ₽ для NomerHunter. Зачисление сразу после оплаты.`,
          payload,
          provider_token: '',            // для Stars всегда пусто
          currency: 'XTR',
          prices: [{ label: `${fmt(pack.rub)} ₽`, amount: pack.stars }],
        });
        return json(res, 200, { ok: true, link, invoiceLink: link, pack: packId, stars: pack.stars, rub: pack.rub });
      } catch (e) {
        console.error('invoice:', e.message);
        return json(res, 502, { ok: false, error: 'telegram: ' + (e.description || e.message) });
      }
    }

    case 'claim': {
      const amount = u.credits || 0;
      if (amount > 0) { u.credits = 0; save(); saveNow(); } // выдача одноразовая
      return json(res, 200, { ok: true, amount, credits: amount, claimed: amount });
    }

    case 'checkSub': {
      try {
        const m = await tg('getChatMember', { chat_id: '@' + CHANNEL, user_id: Number(uid) });
        const subscribed = ['creator', 'administrator', 'member'].includes(m.status)
          || (m.status === 'restricted' && m.is_member);
        return json(res, 200, { ok: true, subscribed, isSubscribed: subscribed, status: m.status });
      } catch (e) {
        // чаще всего: бот не админ канала
        return json(res, 200, { ok: true, subscribed: false, error: e.description || e.message });
      }
    }
  }
  return json(res, 404, { ok: false, error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Telegram-Init-Data');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const route = (req.url.split('?')[0] || '/').replace(/\/+$/, '') || '/';
  try {
    if (req.method === 'GET' && (route === '/api/health' || route === '/health' || route === '/')) {
      return json(res, 200, {
        ok: true, service: 'NomerHunter', bot: botUsername || null, channel: CHANNEL,
        packs: Object.keys(PACKS),
        users: Object.keys(db.users).length, payments: Object.keys(db.payments).length,
        uptimeSec: Math.round(process.uptime()), time: new Date().toISOString(),
      });
    }
    if (req.method === 'GET' && route === '/api/packs') {
      return json(res, 200, { ok: true, packs: PACKS });
    }

    const action = ROUTES[route];
    if (req.method === 'POST' && action) {
      const body = await readBody(req);
      const initData = body.initData || body.init_data || req.headers['x-telegram-init-data'] || '';
      const auth = verifyInitData(initData);
      if (!auth) return json(res, 401, { ok: false, error: 'invalid initData' });
      return await handleAction(action, req, res, body, auth);
    }

    return json(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    console.error('http:', e.message);
    if (!res.headersSent) json(res, 500, { ok: false, error: 'server error' });
  }
});

/* ---------------- Бот: long polling ---------------- */
let offset = 0;

async function startBot() {
  if (!BOT_TOKEN) { console.log('⚠️ BOT_TOKEN не задан — бот выключен, /api/health работает.'); return; }
  try { await tg('deleteWebhook', { drop_pending_updates: false }); } catch { /* ignore */ }
  const me = await tg('getMe');
  botUsername = me.username;
  await tg('setMyCommands', { commands: [
    { command: 'start', description: '🎰 Играть' },
    { command: 'paysupport', description: 'Помощь с оплатой' },
  ] }).catch(() => {});
  console.log(`🤖 Бот @${botUsername} запущен (long polling)…`);

  for (;;) {
    try {
      const updates = await tg('getUpdates', { offset, timeout: 50, allowed_updates: ['message'] });
      for (const upd of updates) {
        offset = upd.update_id + 1;
        try { await handleUpdate(upd); } catch (e) { console.error('update:', e.message); }
      }
    } catch (e) {
      console.error('poll:', e.message);
      await sleep(3000);
    }
  }
}

async function handleUpdate(upd) {
  const msg = upd.message;
  if (!msg) return;
  if (msg.successful_payment) return handlePayment(msg);
  if (msg.chat.type !== 'private') return;

  const text = (msg.text || '').trim();
  const chatId = msg.chat.id;

  if (/^\/start\b/.test(text)) return sendPlayButton(chatId);
  if (/^\/paysupport\b/.test(text)) {
    return tg('sendMessage', {
      chat_id: chatId,
      text: '💳 <b>Помощь с оплатой</b>\n\nОпиши проблему одним сообщением (что купил, когда, сколько ⭐) — я передам его администратору. Возвраты звёзд оформляются вручную через Telegram.',
      parse_mode: 'HTML',
    });
  }
  if (/^\/refund\b/.test(text)) return handleRefund(msg, text);

  if (text && !text.startsWith('/')) {
    // произвольное сообщение = обращение в поддержку → форвард админу
    if (ADMIN_ID) {
      await tg('forwardMessage', { chat_id: Number(ADMIN_ID), from_chat_id: chatId, message_id: msg.message_id }).catch(() => {});
    }
    return sendPlayButton(chatId, '✉️ Сообщение передано админу. А пока — удачи, охотник!');
  }
}

async function sendPlayButton(chatId, extra) {
  const text = '🎰 <b>NomerHunter</b> — крути и лови красивые номера!\n\n' + (extra || 'Жми «Играть» 👇');
  const params = { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true };
  if (MINIAPP_URL) {
    params.reply_markup = { inline_keyboard: [[{ text: '🎰 Играть', web_app: { url: MINIAPP_URL } }]] };
  }
  await tg('sendMessage', params);
}

/* ---------------- Оплата: чек от Telegram ---------------- */
async function handlePayment(msg) {
  const sp = msg.successful_payment;
  const uid = String(msg.from.id);
  const chargeId = sp.telegram_payment_charge_id;
  if (db.payments[chargeId]) return; // дубль апдейта — чек уже использован

  const order = db.orders[sp.invoice_payload];
  // если data.json потерялся при редеплое — определяем пакет по сумме
  const packId = order ? order.pack : Object.keys(PACKS).find(k => PACKS[k].stars === sp.total_amount);
  const payerOk = !order || order.uid === uid;
  const amountOk = packId && sp.total_amount === PACKS[packId].stars;

  if (sp.currency !== 'XTR' || !payerOk || !amountOk) {
    db.payments[chargeId] = { uid, invalid: true, currency: sp.currency, stars: sp.total_amount, ts: Date.now() };
    save(); saveNow();
    console.warn(`⚠️ Платёж не прошёл проверку: charge=${chargeId} uid=${uid} ${sp.currency} ${sp.total_amount}`);
    await tg('sendMessage', {
      chat_id: msg.chat.id,
      text: '⚠️ Платёж получен, но не прошёл проверку. Напиши /paysupport — разберёмся и вернём звёзды.',
    }).catch(() => {});
    return;
  }

  const pack = PACKS[packId];
  const u = ensureUser(uid);
  u.credits += pack.rub;

  const payment = { uid, pack: packId, stars: pack.stars, rub: pack.rub, ts: Date.now(), refunded: false };

  if (u.ref && REF_PERCENT > 0) {
    const bonus = Math.floor(pack.rub * REF_PERCENT / 100);
    if (bonus > 0) {
      ensureUser(u.ref).credits += bonus;
      payment.refUid = u.ref;
      payment.refBonus = bonus;
    }
  }

  db.payments[chargeId] = payment;
  delete db.orders[sp.invoice_payload];
  save(); saveNow();
  console.log(`⭐ Оплата: ${uid} → ${pack.stars}⭐ = +${fmt(pack.rub)} ₽ (charge ${chargeId})`);

  await tg('sendMessage', {
    chat_id: msg.chat.id,
    text: `✅ Оплата прошла! Зачислено: <b>+${fmt(pack.rub)} ₽</b> 💰\nОткрой игру — рубли заберутся автоматически.`,
    parse_mode: 'HTML',
  }).catch(() => {});
}

/* ---------------- Возврат (только ADMIN_ID) ---------------- */
async function handleRefund(msg, text) {
  const chatId = msg.chat.id;
  if (!ADMIN_ID || String(msg.from.id) !== ADMIN_ID) {
    return tg('sendMessage', { chat_id: chatId, text: '⛔ Команда доступна только администратору.' });
  }
  const chargeId = text.split(/\s+/)[1];
  if (!chargeId) {
    return tg('sendMessage', { chat_id: chatId, text: 'Формат: /refund <charge_id>\ncharge_id хранится в data.json → payments.' });
  }
  const p = db.payments[chargeId];
  if (!p || p.invalid) return tg('sendMessage', { chat_id: chatId, text: '❌ Платёж не найден в базе.' });
  if (p.refunded) return tg('sendMessage', { chat_id: chatId, text: 'ℹ️ Этот платёж уже возвращён.' });

  try {
    await tg('refundStarPayment', { user_id: Number(p.uid), telegram_payment_charge_id: chargeId });
  } catch (e) {
    return tg('sendMessage', { chat_id: chatId, text: `❌ Telegram отказал: ${e.description || e.message}` });
  }

  p.refunded = true;
  // списываем неизрасходованные рубли (если игрок уже потратил — это ручная зона)
  const u = db.users[p.uid];
  if (u) u.credits = Math.max(0, (u.credits || 0) - p.rub);
  if (p.refUid && db.users[p.refUid]) {
    const r = db.users[p.refUid];
    r.credits = Math.max(0, (r.credits || 0) - (p.refBonus || 0));
  }
  save(); saveNow();
  await tg('sendMessage', { chat_id: chatId, text: `✅ Возврат ${p.stars}⭐ выполнен (charge ${chargeId}). Неизрасходованные рубли списаны.` });
}

/* ---------------- Утилиты и запуск ---------------- */
function toInt(v, d) { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; }
function fmt(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' '); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

server.listen(PORT, () => console.log(`🌐 API слушает порт ${PORT}`));
startBot().catch(e => console.error('⚠️ Бот не запустился:', e.message));
if (!MINIAPP_URL) console.log('⚠️ MINIAPP_URL не задан — у /start не будет кнопки «Играть».');

process.on('SIGINT', () => { saveNow(); process.exit(0); });
process.on('SIGTERM', () => { saveNow(); process.exit(0); });
process.on('unhandledRejection', e => console.error('unhandled:', e));


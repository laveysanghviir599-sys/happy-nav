/* ============================================================
   HappyPlay 自建小游戏（纯手机版 / App 内嵌 Node，2026-12-16 新增）
   ------------------------------------------------------------
   和服务器版的 happyplay.js 同一套玩法，针对本机版做了三处适配：
     1. 没有登录/权限：只监听 127.0.0.1，页面与接口都只给本机用；
     2. 游戏库放在 data/happyplay/games/（data/ 升级时受保护，自建游戏不丢），
        首次启动从内置的 public/happyplay/games/ 复制示例游戏与 manifest；
     3. 没有 dsh 工具循环：小鱼通过 ai-hook.js 的工具在进程内管理游戏库/发卡片；
        联机房间由本模块的后台轮询自动替小鱼走子（ai-hook.happyplayMove 决策，
        没钥匙/模型失败时用兜底走法，绝不卡死）。
   ------------------------------------------------------------
   路由：
     GET  /play                     自建游戏页（public/happyplay/index.html）
     GET  /hp/game/<id>             直接玩某个游戏（离线模式）
     GET  /<48hex>/                 和小鱼联机的房间页面
     POST /<48hex>/sync|leave       游戏页与房间同步
     GET  /api/hp/games             游戏库列表
     POST /api/hp/manage            list / register / keep / delete
     POST /api/hp/create            新建/更新自建游戏（AI 工具与测试用）
     POST /api/hp/send-card         往与鱼发小卡片并开局（默认联机）
     POST /api/hp/room/<room>/<op>  observe / action / scratch / stop
   ============================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const bridge = require('./happyplay/bridge.js');

module.exports = function createHappyPlay(ctx) {
  const { DATA, PUBLIC, json, send, readBody, YU, autoAgent } = ctx;
  const BUNDLED_DIR = path.join(PUBLIC, 'happyplay', 'games');
  const GAMES_DIR = process.env.HP_GAMES_DIR || path.join(DATA, 'happyplay', 'games');
  const MANIFEST = path.join(GAMES_DIR, 'manifest.json');
  const MAX_GAME_BYTES = 5 * 1024 * 1024;
  const MAX_CREATE_BYTES = 400 * 1024;
  const ID_RE = /^[a-z0-9_-]{1,40}$/;
  const ROOM_RE = /^[0-9a-f]{48}$/;

  function clean(s, n) { return String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, '').trim().slice(0, n || 100); }

  /* ---------------- 首次启动：把内置示例播种进 data/ ---------------- */
  try {
    fs.mkdirSync(GAMES_DIR, { recursive: true });
    if (!fs.existsSync(MANIFEST) && fs.existsSync(path.join(BUNDLED_DIR, 'manifest.json'))) {
      for (const name of fs.readdirSync(BUNDLED_DIR)) {
        if (name === 'manifest.json' || /\.html$/i.test(name)) {
          const dst = path.join(GAMES_DIR, name);
          if (!fs.existsSync(dst)) fs.copyFileSync(path.join(BUNDLED_DIR, name), dst);
        }
      }
      if (!fs.existsSync(MANIFEST)) fs.copyFileSync(path.join(BUNDLED_DIR, 'manifest.json'), MANIFEST);
    } else if (fs.existsSync(path.join(BUNDLED_DIR, 'manifest.json'))) {
      /* 老用户升级：补上内置示例文件（只补缺的，不覆盖用户 manifest） */
      for (const name of fs.readdirSync(BUNDLED_DIR)) {
        if (!/\.html$/i.test(name)) continue;
        const dst = path.join(GAMES_DIR, name);
        if (!fs.existsSync(dst)) { try { fs.copyFileSync(path.join(BUNDLED_DIR, name), dst); } catch (e) {} }
      }
    }
  } catch (e) { console.error('[happyplay seed]', e.message); }

  const rooms = new Map();   /* roomId(48hex) → { room, origin, control, gameId, title, createdAt, close, timer } */

  /* ---------------- 游戏库（manifest） ---------------- */
  function safeFile(file) {
    const base = path.basename(String(file || ''));
    if (!/^[A-Za-z0-9_.-]{1,80}\.html$/.test(base)) return '';
    const full = path.join(GAMES_DIR, base);
    if (!full.startsWith(GAMES_DIR + path.sep)) return '';
    return base;
  }
  function normGame(g) {
    if (!g || typeof g !== 'object') return null;
    let id = clean(g.id, 40).toLowerCase();
    const file = safeFile(g.file || (id ? id + '.html' : ''));
    if (!id && file) id = file.replace(/\.html$/i, '');
    if (!ID_RE.test(id) || !file) return null;
    return {
      id, file,
      title: clean(g.title, 30) || id,
      desc: clean(g.desc, 100),
      tag: clean(g.tag, 8) || (g.example ? '示例' : '自建'),
      example: !!g.example,
      kept: g.kept !== false,
      addedAt: Number(g.addedAt) || Date.now(),
    };
  }
  function loadManifest() {
    let list = [];
    try {
      const j = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
      list = Array.isArray(j && j.games) ? j.games : [];
    } catch (e) { list = []; }
    const out = [];
    const seen = new Set();
    for (const raw of list) {
      const g = normGame(raw);
      if (!g || seen.has(g.id)) continue;
      seen.add(g.id);
      out.push(g);
    }
    try {
      for (const name of fs.readdirSync(GAMES_DIR)) {
        if (!/\.html$/i.test(name)) continue;
        const id = name.replace(/\.html$/i, '').toLowerCase();
        if (!ID_RE.test(id) || seen.has(id)) continue;
        const st = fs.statSync(path.join(GAMES_DIR, name));
        seen.add(id);
        out.push({ id, file: name, title: id, desc: '', tag: '自建', example: false, kept: false, addedAt: Math.round(st.mtimeMs || Date.now()) });
      }
    } catch (e) {}
    return out;
  }
  function saveManifest(games) {
    const tmp = MANIFEST + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, games }, null, 2) + '\n');
    fs.renameSync(tmp, MANIFEST);
  }
  function publicGame(g) {
    return { id: g.id, title: g.title, desc: g.desc, tag: g.tag, example: g.example, kept: g.kept, addedAt: g.addedAt, playUrl: '/hp/game/' + encodeURIComponent(g.id) };
  }
  function findGame(id) {
    const key = clean(id, 40).toLowerCase();
    if (!ID_RE.test(key)) return null;
    return loadManifest().find(g => g.id === key) || null;
  }
  function readGameHtml(g) {
    const full = path.join(GAMES_DIR, g.file);
    const st = fs.statSync(full);
    if (!st.isFile()) throw new Error('不是文件');
    if (st.size > MAX_GAME_BYTES) throw new Error('游戏文件太大（上限 ' + Math.round(MAX_GAME_BYTES / 1048576) + 'MB）');
    return fs.readFileSync(full, 'utf8');
  }

  /* ---------------- 游戏库管理 ---------------- */
  function listGames() {
    return { ok: true, dir: GAMES_DIR, games: loadManifest().map(g => Object.assign(publicGame(g), { file: g.file })) };
  }

  function createGame(input) {
    const b = input && typeof input === 'object' ? input : {};
    let id = clean(b.id, 40).toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
    if (!id) id = 'self-' + Date.now().toString(36);
    if (!ID_RE.test(id)) return { ok: false, error: '游戏 id 只能是小写字母、数字、下划线或横杠（1-40 位）' };
    const html = String(b.html == null ? '' : b.html);
    if (html.length < 80) return { ok: false, error: 'HTML 太短了，至少要一个能玩的单文件网页游戏' };
    if (Buffer.byteLength(html) > MAX_CREATE_BYTES) return { ok: false, error: 'HTML 太大了（超过 ' + Math.round(MAX_CREATE_BYTES / 1024) + 'KB）' };
    if (!/<script/i.test(html) || !/HappyPlay\s*\(/.test(html)) {
      return { ok: false, error: '游戏没有按 HappyPlay 协议写：必须是单文件 HTML，内含 <script> 并调用 window.HappyPlay({initial,apply,render,bot,status,...})' };
    }
    if (/(?:src|href)\s*=\s*["']https?:\/\//i.test(html) || /<script[^>]+\bsrc\s*=/i.test(html)) {
      return { ok: false, error: '不要引用外部脚本/图片/样式，全部内联在单文件 HTML 里（地图、贴图用文字或 data URI）' };
    }
    const games = loadManifest();
    const old = games.find(g => g.id === id);
    if (old && old.example) return { ok: false, error: '这个 id 是示例游戏，不能覆盖；请换一个 id' };
    const file = id + '.html';
    const full = path.join(GAMES_DIR, file);
    try {
      const tmp = full + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, html, 'utf8');
      fs.renameSync(tmp, full);
    } catch (e) { return { ok: false, error: '写入游戏文件失败：' + (e && e.message) }; }
    const g = normGame({
      id, file,
      title: b.title || (old && old.title) || '自建小游戏',
      desc: b.desc != null ? b.desc : (old && old.desc) || '',
      tag: '自建',
      example: false,
      kept: b.kept !== false,
      addedAt: (old && old.addedAt) || Date.now(),
    });
    if (!g) return { ok: false, error: '参数不合法' };
    const i = games.findIndex(x => x.id === id);
    if (i >= 0) games[i] = g; else games.push(g);
    saveManifest(games);
    return { ok: true, game: Object.assign(publicGame(g), { file: g.file }), updated: !!old };
  }

  function manage(b) {
    const arg = b && typeof b === 'object' ? b : {};
    const action = clean(arg.action, 16);
    const games = loadManifest();
    if (action === 'list') return { ok: true, dir: GAMES_DIR, games: games.map(g => Object.assign(publicGame(g), { file: g.file })) };
    if (action === 'register' || action === 'save') {
      const id = clean(arg.id, 40).toLowerCase();
      if (!ID_RE.test(id)) return { ok: false, error: 'id 只能是小写字母、数字、下划线或横杠（1-40位）' };
      const file = safeFile(arg.file || (id + '.html'));
      const full = path.join(GAMES_DIR, file);
      if (!file || !fs.existsSync(full)) return { ok: false, error: '游戏文件不存在：' + (file || '(非法文件名)') };
      const old = games.find(g => g.id === id);
      if (old && old.example) return { ok: false, error: '示例游戏不允许覆盖；请换一个 id' };
      const g = normGame({
        id, file,
        title: arg.title || (old && old.title) || id,
        desc: arg.desc != null ? arg.desc : (old && old.desc) || '',
        tag: arg.tag || '自建', example: false, kept: arg.kept !== false,
        addedAt: (old && old.addedAt) || Date.now(),
      });
      if (!g) return { ok: false, error: '参数不合法' };
      const i = games.findIndex(x => x.id === id);
      if (i >= 0) games[i] = g; else games.push(g);
      saveManifest(games);
      return { ok: true, game: Object.assign(publicGame(g), { file: g.file }) };
    }
    if (action === 'keep') {
      const id = clean(arg.id, 40).toLowerCase();
      const g = games.find(x => x.id === id);
      if (!g) return { ok: false, error: '没有这个游戏：' + id };
      g.kept = arg.kept !== false;
      saveManifest(games);
      return { ok: true, game: publicGame(g), note: g.kept ? '已标记保留' : '已取消保留标记' };
    }
    if (action === 'delete') {
      const id = clean(arg.id, 40).toLowerCase();
      const i = games.findIndex(x => x.id === id);
      if (i < 0) return { ok: false, error: '没有这个游戏：' + id };
      const g = games[i];
      if (g.example) return { ok: false, error: '这是 happy-play 的示例游戏，保留在游戏库里，不能删除' };
      for (const [rid, rec] of rooms) {
        if (rec.gameId === g.id) { try { rec.close(); } catch (e) {} rooms.delete(rid); }
      }
      try { fs.unlinkSync(path.join(GAMES_DIR, g.file)); } catch (e) {}
      games.splice(i, 1);
      saveManifest(games);
      return { ok: true, deleted: g.id, games: games.map(publicGame) };
    }
    return { ok: false, error: 'action 只支持 list / register / keep / delete' };
  }

  /* ---------------- 联机房间 ---------------- */
  async function controlCall(rec, route, body) {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify(body && typeof body === 'object' ? body : {});
      const target = new URL(rec.origin);
      const req = http.request({
        hostname: target.hostname, port: target.port, path: '/' + route, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), Authorization: 'Bearer ' + rec.control },
      }, (r) => {
        let buf = '';
        r.setEncoding('utf8');
        r.on('data', c => { buf += c; });
        r.on('end', () => {
          try { resolve({ status: r.statusCode || 200, body: JSON.parse(buf || '{}') }); }
          catch (e) { resolve({ status: r.statusCode || 500, body: { error: buf.slice(0, 200) || '房间返回异常' } }); }
        });
      });
      req.on('error', reject);
      req.setTimeout(30000, () => { req.destroy(new Error('房间响应超时')); });
      req.end(payload);
    });
  }

  /* 小鱼陪玩：后台轮询房间，轮到 agent 时由 ai-hook.happyplayMove 决策并落子。
     模型没 key / 出错 / 给出非法动作时，自动从 actions 里挑一个兜底动作，避免卡死。 */
  function startWatcher(rec, g) {
    let busy = false, lastActed = -1;
    const timer = setInterval(async () => {
      if (!rooms.has(rec.room)) { clearInterval(timer); return; }
      if (busy) return;
      busy = true;
      try {
        const r = await controlCall(rec, 'observe', {});
        const view = r.body || {};
        const f = view.frame;
        if (f && f.turn === 'agent' && !view.queued && !view.closing && f.revision !== lastActed) {
          let pick = null;
          if (typeof autoAgent === 'function') {
            try { pick = await autoAgent({ gameId: g.id, title: g.title, room: rec.room, frame: f }); }
            catch (e) { pick = null; }
          }
          let move = '', say = '';
          if (pick && typeof pick === 'object') {
            move = String(pick.move == null ? '' : pick.move);
            say = String(pick.say == null ? '' : pick.say).slice(0, 500);
            if (!Array.isArray(f.actions) || !f.actions.includes(move)) move = '';
          }
          if (!move && Array.isArray(f.actions) && f.actions.length) {
            move = f.actions[Math.floor(f.actions.length / 2)] || f.actions[0];
          }
          if (move) {
            const a = await controlCall(rec, 'action', { revision: f.revision, move, say });
            if (a.status === 200 && a.body && a.body.queued) lastActed = f.revision;
          }
        }
      } catch (e) { /* 房间可能关了，下一轮会清理 */ }
      busy = false;
    }, 1600);
    if (timer.unref) timer.unref();
    rec.timer = timer;
  }

  async function startRoom(g) {
    const html = readGameHtml(g);
    let roomId = '';
    let rec = null;
    /* bridge 默认会读 process.env.PORT 当监听端口，会跟站点自己的 PORT 撞车；
       开局瞬间临时清空，让它自己挑一个空闲端口，随即还原。 */
    const savedPort = process.env.PORT;
    let info;
    try {
      process.env.PORT = '';
      info = await bridge(html, () => {
        if (rec) {
          if (rec.timer) clearInterval(rec.timer);
          rooms.delete(rec.room);
        }
      });
    } finally {
      if (savedPort === undefined) delete process.env.PORT; else process.env.PORT = savedPort;
    }
    const m = /\/([0-9a-f]{48})\/$/.exec(info.url || '');
    if (!m) { try { info.close(); } catch (e) {} throw new Error('房间号生成失败'); }
    roomId = m[1];
    rec = { room: roomId, origin: info.origin, control: info.control, gameId: g.id, title: g.title, createdAt: Date.now(), close: info.close, timer: null };
    rooms.set(roomId, rec);
    startWatcher(rec, g);
    return rec;
  }

  /* 发小卡片（供 AI 工具 / 本机接口）：默认同时开一局联机房间 */
  async function sendCard(code, opts) {
    const b = opts && typeof opts === 'object' ? opts : {};
    const g = findGame(b.gameId);
    if (!g) return { ok: false, error: '游戏库里没有：' + clean(b.gameId, 40) + '（先用 happyplay_games 看看有哪些游戏）' };
    const wantLive = b.live !== false && b.live !== 'false' && b.live !== 0;
    let rec = null;
    try {
      if (wantLive) rec = await startRoom(g);
    } catch (e) {
      return { ok: false, error: '开局失败：' + (e && e.message || e) };
    }
    const url = rec ? ('/' + rec.room + '/') : ('/hp/game/' + encodeURIComponent(g.id));
    const card = {
      title: clean(b.title, 30) || g.title,
      desc: clean(b.desc, 100) || g.desc || (rec ? '点开卡片就能进游戏，小鱼在等你落子。' : '点开卡片进入游戏。'),
      url, gameId: g.id, live: !!rec, room: rec ? rec.room : '',
    };
    let msg = null;
    try {
      if (YU && typeof YU.yuPushCard === 'function') {
        msg = YU.yuPushCard(String(code || b.room || '0000'), card, {
          pid: clean(b.pid, 40) || 'ai-fish',
          name: clean(b.name, 12) || '小鱼',
          avatar: '🐟',
        });
      }
    } catch (e) { msg = null; }
    if (!msg) {
      if (rec) { try { rec.close(); } catch (e) {} rooms.delete(rec.room); }
      return { ok: false, error: '卡片没发出去：与鱼房间写入失败' };
    }
    return { ok: true, card, msgId: msg.id, room: rec ? rec.room : '', url, live: !!rec,
      next: rec ? '卡片已发到与鱼。老板点开卡片后，你会在后台自动陪他轮流玩，不需要他一直发消息。' : '卡片已发到与鱼。' };
  }

  function proxyRoom(req, res, room) {
    const rec = rooms.get(room);
    if (!rec) {
      const isPost = req.method === 'POST';
      if (isPost) return json(res, { error: '这局已经结束或还没开局' });
      return send(res, 404, '<!doctype html><meta charset="utf-8"><title>房间已结束</title>'
        + '<body style="font-family:system-ui;background:#faf8f3;color:#243;display:grid;place-items:center;height:100vh;margin:0">'
        + '<div style="text-align:center"><h2>这局已经结束了</h2><p>回到与鱼让小鱼再开一局，或者去 <a href="/play">自建游戏</a>。</p></div></body>',
        'text/html; charset=utf-8');
    }
    const target = new URL(rec.origin);
    const headers = { Host: target.host };
    if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
    if (req.headers['content-length']) headers['Content-Length'] = req.headers['content-length'];
    const up = http.request({ hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers }, (r) => {
      const out = { 'Cache-Control': 'no-store' };
      if (r.headers['content-type']) out['Content-Type'] = r.headers['content-type'];
      if (r.headers['content-disposition']) out['Content-Disposition'] = r.headers['content-disposition'];
      if (r.headers['content-security-policy']) out['Content-Security-Policy'] = r.headers['content-security-policy'];
      if (r.headers['referrer-policy']) out['Referrer-Policy'] = r.headers['referrer-policy'];
      res.writeHead(r.statusCode || 200, out);
      r.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) json(res, { error: '房间连接失败' });
      else { try { res.end(); } catch (e) {} }
    });
    req.pipe(up);
  }

  function serveGame(req, res, u, p) {
    let id = '';
    try { id = decodeURIComponent(p.slice('/hp/game/'.length)); } catch (e) { return send(res, 400, 'bad path', 'text/plain; charset=utf-8'); }
    const g = findGame(id);
    if (!g) return send(res, 404, '没找到这个游戏，可能已被小鱼删掉了', 'text/plain; charset=utf-8');
    let buf;
    try { buf = fs.readFileSync(path.join(GAMES_DIR, g.file)); }
    catch (e) { return send(res, 404, '游戏文件不存在', 'text/plain; charset=utf-8'); }
    return send(res, 200, buf, 'text/html; charset=utf-8', {
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    });
  }

  async function api(req, res, u, p) {
    if (p === '/api/hp/games') {
      return json(res, { ok: true, games: loadManifest().map(publicGame) });
    }
    if (p === '/api/hp/manage') {
      if (req.method !== 'POST') return json(res, { ok: false, error: '只支持 POST' });
      return json(res, manage(await readBody(req)));
    }
    if (p === '/api/hp/create') {
      if (req.method !== 'POST') return json(res, { ok: false, error: '只支持 POST' });
      return json(res, createGame(await readBody(req, 1024 * 1024)));
    }
    if (p === '/api/hp/send-card') {
      if (req.method !== 'POST') return json(res, { ok: false, error: '只支持 POST' });
      const b = await readBody(req);
      const r = await sendCard(String(b.room || '0000'), b);
      return json(res, r);
    }
    if (p.startsWith('/api/hp/room/')) {
      if (req.method !== 'POST') return json(res, { ok: false, error: '只支持 POST' });
      const rest = p.slice('/api/hp/room/'.length).split('/');
      const rid = rest[0] || '';
      const op = rest[1] || '';
      if (!ROOM_RE.test(rid)) return json(res, { ok: false, error: '房间号不合法' });
      if (!['observe', 'action', 'scratch', 'stop', 'watch', 'stats'].includes(op)) {
        return json(res, { ok: false, error: '操作只支持 observe / action / scratch / stop' });
      }
      const rec = rooms.get(rid);
      if (!rec) return json(res, { ok: false, error: '房间不存在或已结束（30 分钟无进展会自动关闭）' });
      const b = await readBody(req);
      try {
        const r = await controlCall(rec, op, b);
        if (op === 'stop' && r.status === 200) { if (rec.timer) clearInterval(rec.timer); rooms.delete(rid); }
        return json(res, r.body);
      } catch (e) {
        return json(res, { ok: false, error: '房间调用失败：' + (e && e.message || e) });
      }
    }
    return json(res, { ok: false, error: '没有这个 HappyPlay 接口' });
  }

  async function roomCall(roomId, op, body) {
    const rid = clean(roomId, 48).toLowerCase();
    if (!ROOM_RE.test(rid)) return { status: 400, body: { error: '房间号不合法' } };
    const rec = rooms.get(rid);
    if (!rec) return { status: 404, body: { error: '房间不存在或已结束（30 分钟无进展会自动关闭）' } };
    if (!['observe', 'action', 'scratch', 'stop', 'watch', 'stats'].includes(op)) return { status: 400, body: { error: '不支持的操作：' + op } };
    try {
      const r = await controlCall(rec, op, body && typeof body === 'object' ? body : {});
      if (op === 'stop' && r.status === 200) { if (rec.timer) clearInterval(rec.timer); rooms.delete(rid); }
      return r;
    } catch (e) {
      return { status: 500, body: { error: '房间调用失败：' + (e && e.message || e) } };
    }
  }

  return { api, serveGame, proxyRoom, rooms, ROOM_RE, GAMES_DIR, listGames, createGame, manage, sendCard, startRoom, controlCall, roomCall };
};

/* ============================================================
   HappyPlay 自建小游戏（2026-12-16 新增）
   ------------------------------------------------------------
   把新仓库 happy-play 的单文件网页游戏接进本站：
     · 游戏库：public/happyplay/games/ 下的 *.html + manifest.json
       小鱼（dsh，沙箱根 /root）可以直接往这个文件夹写/删文件；
     · 小卡片：与鱼房间里的 type:'card' 消息，点开进入游戏页；
     · 联机房间：复用 happy-play 的 bridge.js（本目录 happyplay/bridge.js），
       通过站点路径 /<48位房间号>/ 代理给游戏页，AI 走本机接口观察/落子。
   ------------------------------------------------------------
   路由：
     GET  /play                     自建游戏页（public/happyplay/index.html）
     GET  /hp/game/<id>             直接玩某个游戏（离线模式）
     GET  /<48hex>/                 和小鱼联机的房间页面
     POST /<48hex>/sync|leave       游戏页与房间同步
     GET  /api/hp/games             游戏库列表（登录 / 本机）
     POST /api/hp/manage            游戏库管理（仅本机 AI）：list/register/keep/delete
     POST /api/hp/send-card         往与鱼发小卡片并开局（仅本机 AI）
     POST /api/hp/room/<room>/<op>  联机房间控制（仅本机 AI）：observe/action/scratch/stop/watch/stats
   ============================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const bridge = require('./happyplay/bridge.js');

module.exports = function createHappyPlay(ctx) {
  const { DATA, PUBLIC, json, send, readBody, AUTH, YU, isLocal } = ctx;
  const GAMES_DIR = process.env.HP_GAMES_DIR || path.join(PUBLIC, 'happyplay', 'games');
  const MANIFEST = path.join(GAMES_DIR, 'manifest.json');
  const MAX_GAME_BYTES = 5 * 1024 * 1024;
  const ID_RE = /^[a-z0-9_-]{1,40}$/;
  const ROOM_RE = /^[0-9a-f]{48}$/;

  try { fs.mkdirSync(GAMES_DIR, { recursive: true }); } catch (e) {}

  const rooms = new Map();   /* roomId(48hex) → { room, origin, control, gameId, title, createdAt, close } */

  function clean(s, n) { return String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, '').trim().slice(0, n || 100); }
  function adminReq(req) {
    try { return !!(AUTH && AUTH.isAdminReq && AUTH.isAdminReq(req)); } catch (e) { return false; }
  }
  function localOnly(req, res) {
    if (isLocal && isLocal(req)) return true;
    if (adminReq(req)) return true;
    json(res, { ok: false, error: '只有服务器本机（小鱼）可以调用这个接口' });
    return false;
  }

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
      id,
      file,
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
    /* 文件夹里多出来的 *.html 自动登记，方便小鱼直接写文件 */
    try {
      for (const name of fs.readdirSync(GAMES_DIR)) {
        if (!/\.html$/i.test(name)) continue;
        const id = name.replace(/\.html$/i, '').toLowerCase();
        if (!ID_RE.test(id) || seen.has(id)) continue;
        const st = fs.statSync(path.join(GAMES_DIR, name));
        seen.add(id);
        out.push({
          id, file: name, title: id, desc: '', tag: '自建', example: false,
          kept: false, addedAt: Math.round(st.mtimeMs || Date.now()),
        });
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
    return {
      id: g.id, title: g.title, desc: g.desc, tag: g.tag, example: g.example,
      kept: g.kept, addedAt: g.addedAt,
      playUrl: '/hp/game/' + encodeURIComponent(g.id),
    };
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

  /* ---------------- 联机房间 ---------------- */
  async function startRoom(g) {
    const html = readGameHtml(g);
    let roomId = '';
    /* bridge 默认会读 process.env.PORT 当监听端口，会跟站点自己的 PORT 撞车；
       开局瞬间临时清空，让它自己挑一个空闲端口，随即还原。 */
    const savedPort = process.env.PORT;
    let info;
    try {
      process.env.PORT = '';
      info = await bridge(html, () => { if (roomId) rooms.delete(roomId); });
    } finally {
      if (savedPort === undefined) delete process.env.PORT; else process.env.PORT = savedPort;
    }
    const m = /\/([0-9a-f]{48})\/$/.exec(info.url || '');
    if (!m) { try { info.close(); } catch (e) {} throw new Error('房间号生成失败'); }
    roomId = m[1];
    const rec = { room: roomId, origin: info.origin, control: info.control,
      gameId: g.id, title: g.title, createdAt: Date.now(), close: info.close };
    rooms.set(roomId, rec);
    return rec;
  }
  function controlCall(rec, route, body) {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify(body && typeof body === 'object' ? body : {});
      const target = new URL(rec.origin);
      const req = http.request({
        hostname: target.hostname, port: target.port, path: '/' + route, method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Authorization: 'Bearer ' + rec.control,
        },
      }, (r) => {
        let buf = '';
        r.setEncoding('utf8');
        r.on('data', c => { buf += c; });
        r.on('end', () => {
          try { resolve({ status: r.statusCode || 200, body: JSON.parse(buf || '{}') }); }
          catch (e) { resolve({ status: r.statusCode || 500, body: { error: buf.slice(0, 200) || '房间返回异常' } }); }
        });
      });
      req.on('error', e => reject(e));
      req.setTimeout(30000, () => { req.destroy(new Error('房间响应超时')); });
      req.end(payload);
    });
  }

  /* 把游戏页的 /<room>/… 请求代理给 happyplay bridge（它只监听 127.0.0.1） */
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
    const up = http.request({
      hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers,
    }, (r) => {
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

  /* ---------------- 游戏页 ---------------- */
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

  /* ---------------- API ---------------- */
  async function api(req, res, u, p) {
    if (p === '/api/hp/games') {
      const list = loadManifest().map(publicGame);
      return json(res, { ok: true, games: list });
    }

    if (p === '/api/hp/manage') {
      if (req.method !== 'POST') return json(res, { ok: false, error: '只支持 POST' });
      if (!localOnly(req, res)) return;
      const b = await readBody(req);
      const action = clean(b.action, 16);
      const games = loadManifest();
      if (action === 'list') {
        return json(res, { ok: true, dir: GAMES_DIR, games: games.map(g => Object.assign(publicGame(g), { file: g.file })) });
      }
      if (action === 'register' || action === 'save') {
        const id = clean(b.id, 40).toLowerCase();
        if (!ID_RE.test(id)) return json(res, { ok: false, error: 'id 只能是小写字母、数字、下划线或横杠（1-40位）' });
        const file = safeFile(b.file || (id + '.html'));
        const full = path.join(GAMES_DIR, file);
        if (!file || !fs.existsSync(full)) return json(res, { ok: false, error: '游戏文件不存在：' + (file || '(非法文件名)') + '，请先把 HTML 写进游戏文件夹' });
        const st = fs.statSync(full);
        if (!st.isFile() || st.size > MAX_GAME_BYTES) return json(res, { ok: false, error: '游戏文件不符合要求（单文件 HTML，最大 5MB）' });
        const old = games.find(g => g.id === id);
        if (old && old.example && b.allowExample !== true) {
          return json(res, { ok: false, error: '示例游戏不允许覆盖；请换一个 id' });
        }
        const g = normGame({
          id, file,
          title: b.title || (old && old.title) || id,
          desc: b.desc != null ? b.desc : (old && old.desc) || '',
          tag: b.tag || '自建',
          example: false,
          kept: b.kept !== false,
          addedAt: (old && old.addedAt) || Date.now(),
        });
        if (!g) return json(res, { ok: false, error: '参数不合法' });
        const i = games.findIndex(x => x.id === id);
        if (i >= 0) games[i] = g; else games.push(g);
        saveManifest(games);
        return json(res, { ok: true, game: Object.assign(publicGame(g), { file: g.file }), games: games.map(publicGame) });
      }
      if (action === 'keep') {
        const id = clean(b.id, 40).toLowerCase();
        const g = games.find(x => x.id === id);
        if (!g) return json(res, { ok: false, error: '没有这个游戏：' + id });
        g.kept = b.kept !== false;
        saveManifest(games);
        return json(res, { ok: true, game: publicGame(g), note: g.kept ? '已标记保留' : '已取消保留标记' });
      }
      if (action === 'delete') {
        const id = clean(b.id, 40).toLowerCase();
        const i = games.findIndex(x => x.id === id);
        if (i < 0) return json(res, { ok: false, error: '没有这个游戏：' + id });
        const g = games[i];
        if (g.example) return json(res, { ok: false, error: '这是 happy-play 的示例游戏，暂时保留在游戏库里，不能删除' });
        /* 关掉这个游戏还开着的房间 */
        for (const [rid, rec] of rooms) {
          if (rec.gameId === g.id) { try { rec.close(); } catch (e) {} rooms.delete(rid); }
        }
        try { fs.unlinkSync(path.join(GAMES_DIR, g.file)); } catch (e) {}
        games.splice(i, 1);
        saveManifest(games);
        return json(res, { ok: true, deleted: g.id, games: games.map(publicGame) });
      }
      return json(res, { ok: false, error: 'action 只支持 list / register / keep / delete' });
    }

    if (p === '/api/hp/send-card') {
      if (req.method !== 'POST') return json(res, { ok: false, error: '只支持 POST' });
      if (!localOnly(req, res)) return;
      const b = await readBody(req);
      const g = findGame(b.gameId);
      if (!g) return json(res, { ok: false, error: '游戏库里没有：' + clean(b.gameId, 40) + '（先用 happyplay_games 查看有哪些游戏）' });
      const wantLive = b.live !== false && b.live !== 'false' && b.live !== 0;
      let rec = null;
      try {
        if (wantLive) rec = await startRoom(g);
      } catch (e) {
        return json(res, { ok: false, error: '开局失败：' + (e && e.message || e) });
      }
      const url = rec ? ('/' + rec.room + '/') : ('/hp/game/' + encodeURIComponent(g.id));
      const card = {
        title: clean(b.title, 30) || g.title,
        desc: clean(b.desc, 100) || g.desc || (rec ? '点开卡片就能进游戏，小鱼在等你落子。' : '点开卡片进入游戏。'),
        url, gameId: g.id, live: !!rec, room: rec ? rec.room : '',
      };
      let msg = null;
      try {
        if (YU && typeof YU.pushCard === 'function') {
          msg = YU.pushCard(String(b.room || '0000'), card, {
            pid: clean(b.pid, 40) || 'dsh-fish',
            name: clean(b.name, 12) || '小鱼',
            avatar: '🐟',
          });
        }
      } catch (e) { msg = null; }
      if (!msg) {
        if (rec) { try { rec.close(); } catch (e) {} rooms.delete(rec.room); }
        return json(res, { ok: false, error: '卡片没发出去：与鱼房间不存在或写入失败' });
      }
      return json(res, { ok: true, card, msgId: msg.id, room: rec ? rec.room : '', url,
        live: !!rec, next: rec ? '卡片已发到与鱼。等老板点开卡片后，用 happyplay_play(action=observe) 观察局面；轮到你时用 action 落子。' : '卡片已发到与鱼。' });
    }

    if (p.startsWith('/api/hp/room/')) {
      if (req.method !== 'POST') return json(res, { ok: false, error: '只支持 POST' });
      if (!localOnly(req, res)) return;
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
        if (op === 'stop' && r.status === 200) rooms.delete(rid);
        return json(res, r.body);
      } catch (e) {
        return json(res, { ok: false, error: '房间调用失败：' + (e && e.message || e) });
      }
    }

    return json(res, { ok: false, error: '没有这个 HappyPlay 接口' });
  }

  return { api, serveGame, proxyRoom, rooms, GAMES_DIR, ROOM_RE };
};

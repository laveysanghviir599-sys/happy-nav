// HappyPlay 自建小游戏 · dsh 侧工具
//
// 与鱼里的「小鱼」是 dsh 驱动的，不是 agent-bot 的循环；这个插件把自建小游戏
// 的能力包装成模型工具，让它能：
//   1. 往与鱼发一张小卡片（点开进入游戏页/联机房间）；
//   2. 管理游戏库（登记新游戏、保留 / 删除自建游戏；示例游戏不动）；
//   3. 和老板联机对弈（observe 看局面 → action 落子 / 说话）。
//
// 真正的实现全在站点（server.js / happyplay.js），这里只做 HTTP 调用，
// 不重写规则，也不直接碰聊天记录。
import path from 'node:path';

const DSH_TOOLS_FALLBACK = '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js';
const defineTool = await (async () => {
  const candidates = [
    process.env.DSH_TOOLS_MODULE,
    '@deepseek-ai/dsh-tools',
    DSH_TOOLS_FALLBACK,
  ].filter(Boolean);
  for (const spec of candidates) {
    try {
      const m = await import(spec);
      if (m && typeof m.defineTool === 'function') return m.defineTool;
    } catch { /* 试下一个 */ }
  }
  throw new Error('[tool-happyplay] 找不到 @deepseek-ai/dsh-tools，可用 DSH_TOOLS_MODULE 指定入口文件');
})();

const HP_BASE = (process.env.HP_BASE || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const YU_ROOM = String(process.env.YU_ROOM || process.env.QQ_MEM_SESSION || '0000');

const TEXT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string', required: true } },
  },
  render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
};

async function hpPost(route, body) {
  try {
    const res = await fetch(HP_BASE + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok && !data.error) data.error = 'HTTP ' + res.status;
    return data;
  } catch (e) {
    return { ok: false, error: '连不上站点接口：' + (e && e.message ? e.message : e) };
  }
}

const GAMES_DIR = process.env.HP_GAMES_DIR || '/root/wanxiang/public/happyplay/games';
const SKILL_DIR = process.env.HP_SKILL_DIR || '/root/qq-workspace/tools/happy-play';

const name = 'tool-happyplay';
const inject = ['tools'];

function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'happyplay_games',
    description:
      '管理「自建小游戏」游戏库。游戏文件都放在 ' + GAMES_DIR + '（单文件 HTML + manifest.json）。\n' +
      '· action=list：看现在有哪些游戏（含示例、自建、保留标记）。\n' +
      '· action=register：把已经写进文件夹的新游戏登记到游戏库，需要 id（小写字母/数字/横杠）、title、desc；file 可省略（默认 id.html）。\n' +
      '· action=keep：把某个自建游戏标记保留（kept=true）或取消保留（kept=false）。\n' +
      '· action=delete：删除自建游戏的 HTML 文件和登记（示例游戏不能删）。\n' +
      '做新游戏前先读 ' + SKILL_DIR + '/SKILL.md 和 references/protocol.md，参考游戏库里已有示例；' +
      '用文件工具把 HTML 写进上面的文件夹，再调本工具 register。生成的自建游戏由你决定保留还是删除：好玩就 keep，不要了就 delete。',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'register', 'keep', 'delete'], description: '要做的操作' },
      id: { type: 'string', description: '游戏 id（register/keep/delete 用），小写字母、数字、下划线或横杠' },
      title: { type: 'string', description: '游戏标题（register 用，不超过 30 字）' },
      desc: { type: 'string', description: '一句话说明（register 用，不超过 100 字）' },
      file: { type: 'string', description: 'HTML 文件名（register 用，默认 id.html，必须在游戏文件夹内）' },
      kept: { type: 'boolean', description: 'keep 用：true 保留，false 取消保留' },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      const r = await hpPost('/api/hp/manage', args || {});
      if (!r || r.ok === false) return { text: '操作失败：' + ((r && r.error) || '未知错误') };
      if (args && args.action === 'list') {
        const list = (r.games || []).map(g =>
          `- ${g.id}｜${g.title}${g.example ? '（示例，不可删）' : ''}${g.kept ? '（已保留）' : ''}${g.desc ? '：' + g.desc : ''}`
        ).join('\n') || '（游戏库是空的）';
        return { text: `游戏库（${(r.games || []).length} 款，文件夹 ${r.dir || GAMES_DIR}）：\n${list}` };
      }
      if (args && args.action === 'register') {
        return { text: `已登记游戏「${(r.game && r.game.title) || args.id}」（id=${(r.game && r.game.id) || args.id}），现在可以用 happyplay_card 发小卡片了。` };
      }
      if (args && args.action === 'keep') {
        return { text: r.note || (r.game && r.game.kept ? '已标记保留' : '已取消保留') };
      }
      if (args && args.action === 'delete') {
        return { text: `已删除自建游戏 ${r.deleted}。` };
      }
      return { text: JSON.stringify(r) };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'happyplay_card',
    description:
      '在「与鱼」里发一张 HappyPlay 小卡片，老板点卡片就能进入游戏。' +
      '默认 live=true：同时开一局联机房间，卡片链接指向 /<房间号>/，老板点开后你们轮流走子（之后用 happyplay_play 观察和落子）。' +
      'live=false 只发离线游戏页卡片。gameId 必须来自 happyplay_games 的列表；' +
      '也可以先用可选的 title/desc 改一下卡片文案（比如邀请老板联机的一句话）。' +
      '发卡片不需要老板开新对话或去设置页，直接在当前对话调用即可。',
    parameters: {
      gameId: { type: 'string', required: true, description: '游戏 id，例如 orbit / word-duel / collector 或自建游戏的 id' },
      title: { type: 'string', description: '卡片标题（可选，默认用游戏标题）' },
      desc: { type: 'string', description: '卡片说明（可选，默认用游戏说明）' },
      live: { type: 'boolean', description: '是否开联机房间（默认 true）' },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      const a = args || {};
      const r = await hpPost('/api/hp/send-card', {
        gameId: a.gameId, title: a.title, desc: a.desc,
        live: a.live !== false, room: YU_ROOM,
      });
      if (!r || r.ok === false) return { text: '卡片没发出去：' + ((r && r.error) || '未知错误') };
      if (r.live) {
        return { text: `小卡片已发到与鱼（《${r.card && r.card.title}》）。联机房间号：${r.room}，链接：${r.url}。\n老板点开卡片后，用 happyplay_play(room="${r.room}", action="observe") 观察局面；轮到你时用 action 提交走法和一句话。` };
      }
      return { text: `小卡片已发到与鱼（《${r.card && r.card.title}》），链接：${r.url}。` };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'happyplay_play',
    description:
      '在 HappyPlay 联机房间里观察局面或落子（和老板一起玩）。\n' +
      '· action=observe：读取当前局面。返回 frame（revision、turn、actions、state）和 agentState（给你看的局面信息）。\n' +
      '  turn="human" 表示等老板走；turn="agent" 表示轮到你，从 frame.actions 里选一个 move。\n' +
      '· action=action：提交你的走法，需要 revision（=observe 拿到的 frame.revision）、move（必须在 actions 里）、say（对老板说的一句话，可空）。\n' +
      '· action=scratch：记一条自己的备忘。action=stop：结束并关闭这局。\n' +
      '等待老板时不要不停刷 observe：每次 observe 可以带 waitMs（0~19000，默认不等待）；' +
      '如果结果里 paused 或 turn 仍是 human，就跟老板说一句轮到他了，等老板说话再来 observe。' +
      '动作合法性、胜负全由游戏页面自己的规则判定，不要自己改 revision 或跳过回合。',
    parameters: {
      room: { type: 'string', required: true, description: '联机房间号（happyplay_card 返回的 48 位房间号）' },
      action: { type: 'string', required: true, enum: ['observe', 'action', 'scratch', 'stop'], description: '要做的操作' },
      revision: { type: 'number', description: 'action=action 时必填：当前 frame.revision' },
      move: { type: 'string', description: 'action=action 时必填：要提交的动作 id（必须在 frame.actions 里）' },
      say: { type: 'string', description: 'action=action 时可填：在游戏里对老板说的一句话' },
      scratch: { type: 'string', description: 'action=scratch 或 action=action 时可填：自己的备忘' },
      waitMs: { type: 'number', description: 'action=observe 时可填：最多等待多久（0~19000 毫秒）' },
      after: { type: 'number', description: 'action=observe 时可选：只看这个 revision 之后的变化' },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      const a = args || {};
      const room = String(a.room || '').trim();
      if (!/^[0-9a-f]{48}$/.test(room)) return { text: '房间号不合法：需要 48 位小写十六进制字符（用 happyplay_card 返回的房间号）' };
      const op = a.action;
      let body = {};
      if (op === 'observe') {
        body = { wait: !!(a.waitMs && a.waitMs > 0), waitMs: Math.max(0, Math.min(19000, Number(a.waitMs) || 0)) };
        if (Number.isSafeInteger(a.after)) body.after = a.after;
      } else if (op === 'action') {
        body = { revision: Number(a.revision), move: String(a.move || ''), say: String(a.say || '').slice(0, 500) };
        if (typeof a.scratch === 'string') body.scratch = a.scratch.slice(0, 2000);
      } else if (op === 'scratch') {
        body = { scratch: String(a.scratch || '').slice(0, 2000) };
      } else if (op === 'stop') {
        body = {};
      } else {
        return { text: 'action 只支持 observe / action / scratch / stop' };
      }
      const r = await hpPost(`/api/hp/room/${room}/${op}`, body);
      if (!r) return { text: '房间没有响应' };
      if (r.error) return { text: '房间返回错误：' + r.error };
      return { text: JSON.stringify(r).slice(0, 12000) };
    },
  }));
}

export { name, inject, apply };

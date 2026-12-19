/**
 * dsh-pet-see-live — 让 dsh-pet 实时"看见"屏幕、并"听见"同期声音后点评。
 *
 * 本插件做两件事：
 *   1. 把 dsh-see-now 出的图接到 dsh-pet 的 /chat（原样保留）；
 *   2. 复用 see-now 的 listener 采集系统回放音频，并用 see-now 自己的识别配置转写成台词，
 *      并进图集提示词，让 pet 同时"看到 + 听到"再点评。
 *
 * 采集/拼图/节奏/档位/听音参数全部跟随 see-now 自身的设置（~/.dsh/see-now.json 与
 * see-now 内置的 PACES/SIZES/LISTEN_DEFAULTS）。
 * 本插件自己的开关只有：音频开关 listenEnabled 与聚焦暂停 pauseOnFocus，存于 ~/.dsh/pet-see-live.json。
 * 与 see-now 一样，改设置后要重启 DSH 生效。
 *
 * 生命周期：随 dsh 加载/卸载；pet 关闭时自动停采集与听音，pet 再开自动恢复。
 * 跨平台：Windows / macOS / Linux（听音在 Windows 上依赖 pyaudiowpatch + numpy）。
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, appendFileSync, existsSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// 路径全部从 DSH_HOME / home 动态解析
function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh');
}
const PET_DIR = join(dshHome(), 'dsh-pet');
const WATCH_LOG = join(PET_DIR, 'screen-watch.log');
const SELF_LOG = join(PET_DIR, 'see-live-plugin.log');
const SEE_NOW_CFG = join(dshHome(), 'see-now.json');
const PET_SEE_CFG = join(dshHome(), 'pet-see-live.json');
// 独立于 see-now 自己的 ~/.dsh/see-now/audio：两个 listener 共用目录会互相杀进程、抢 seg-*.wav。
// dir 只是 WAV 暂存位置，不影响识别配置（识别仍走 see-now 的 resolveTranscriber / asr.json）。
const AUDIO_DIR = join(PET_DIR, 'see-live-audio');
const API_PREFIX = '/api/pet-see-live';

// 会话重置：每次发图前读一次 dsh-ntr 的 ACP 会话用量，超过阈值就关闭并重建。
// 阈值是 ACP 上下文 token（session/chat-list 的 usage.used），不是 pet 的 memory.json 条数。
const DEFAULT_SESSION_RESET_THRESHOLD = 200_000;
const DEFAULT_SESSION_RESET_ACTION = 'delete';  // 'delete' = 清空会话，'compact' = 发送压缩指令
const SESSION_RESET_MIN_GAP_MS = 60_000;        // 两次重置之间至少隔一分钟，防抖
const SESSION_RESET_FAIL_COOLDOWN_MS = 300_000; // RPC 失败后 5 分钟内不再试，避免刷日志
const SESSION_COMPACT_WAIT_MS = 180_000;        // 压缩指令发出后最多等 3 分钟看上下文是否回落
const SESSION_COMPACT_RETRY_MS = 180_000;       // 压缩失败/超时后的重试冷却
const SESSION_COMPACT_GRACE_MS = 60_000;        // 观察到压缩 turn 结束后，再给 usage 刷新留 60 秒
// 内置兜底映射：agentId → 压缩斜杠命令（不带 /）。优先使用 agent 自己通过 ACP 声明的 availableCommands。
const ACP_COMPACT_COMMAND_BY_AGENT = {
  codebuddy: 'compact',
  claude: 'compact',
  'claude-code': 'compact',
  'claude-code-acp': 'compact',
  codex: 'compact',
  'codex-acp': 'compact',
  opencode: 'compact',
  gemini: 'compress',
  'gemini-cli': 'compress',
  qwen: 'compress',
  'qwen-code': 'compress',
};
const ACP_AUTH_TTL_MS = 10 * 60_000;            // /connect 拿到的 cookie 复用 10 分钟
// CodeBuddy 把每个会话的 transcript 落在 ~/.codebuddy/projects/<project>/<sessionId>.jsonl。
// 只关闭 ACP 会话时 CodeBuddy 会在下一次 prompt 里重新加载这份 transcript，上下文并不会清空；
// 要真正重置，必须在 close 之后把这份文件删掉。
const CODEBUDDY_HOME_DIR = process.env.CODEBUDDY_HOME || join(homedir(), '.codebuddy');
const CODEBUDDY_PROJECTS = join(CODEBUDDY_HOME_DIR, 'projects');

const DEFAULT_COMMENT_STYLE = '自然随意地用短短一句说说你的想法，可以吐槽、夸奖或贬损。';

/** dsh-pet 自带的默认人设（条目级没人设时的最后兜底）。 */
function readDshPetDefaultPersona() {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require.resolve('dsh-pet/package.json');
    const file = join(dirname(pkg), 'assets', 'config.jsonc');
    const text = readFileSync(file, 'utf8');
    const m = text.match(/^\s*"whisperPrompt"\s*:\s*("(?:[^"\\]|\\.)*")/m);
    if (!m) return '';
    return String(JSON.parse(m[1]) || '').trim();
  } catch (e) {
    log(`dsh-pet default persona unavailable: ${e.message}`);
    return '';
  }
}
const DSH_PET_DEFAULT_PERSONA = readDshPetDefaultPersona();

/** 从一份成品 pet config 里取一只宠物的人设：实例 > 条目 > dsh-pet 默认。 */
function personaOf(entry, pet) {
  const own = pet?.whisperPrompt;
  if (typeof own === 'string' && own.trim() !== '') return own.trim();
  const inherited = entry?.whisperPrompt;
  if (typeof inherited === 'string' && inherited.trim() !== '') return inherited.trim();
  return DSH_PET_DEFAULT_PERSONA;
}

/**
 * 按 dsh-pet 设置页同样的顺序展开宠物：条目顺序 × 每个条目的 pets 数组顺序。
 * 返回的数组顺序就是设置页要渲染的顺序。
 */
function petCatalogOf(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return [];
  const out = [];
  for (const entry of Object.values(config)) {
    if (!entry || typeof entry !== 'object') continue;
    const provider = typeof entry.chatModel?.provider === 'string' ? entry.chatModel.provider : '';
    const pets = Array.isArray(entry.pets) ? entry.pets : [];
    for (const pet of pets) {
      if (!pet || typeof pet !== 'object' || typeof pet.id !== 'string' || pet.id === '') continue;
      const name = typeof pet.name === 'string' && pet.name.trim() !== '' ? pet.name.trim() : pet.id;
      out.push({
        id: pet.id,
        name,
        display: typeof pet.display === 'string' ? pet.display : 'desktop',
        provider,
        persona: personaOf(entry, pet),
      });
    }
  }
  return out;
}

/** 把每只宠物的设置并进 catalog，供设置页按顺序渲染。 */
function withPetSettings(catalog, petSettings) {
  const settings = petSettings && typeof petSettings === 'object' ? petSettings : {};
  return (Array.isArray(catalog) ? catalog : []).map((pet) => ({
    id: pet.id,
    name: pet.name,
    provider: pet.provider,
    display: pet.display,
    persona: pet.persona,
    enabled: settings[pet.id]?.enabled === true,
    commentStyle: typeof settings[pet.id]?.commentStyle === 'string' ? settings[pet.id].commentStyle : '',
  }));
}

/** 设置页提交的 pets 补丁：只收 enabled/commentStyle，非法整单拒绝。 */
function normalizePetsPatch(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out = {};
  for (const [id, value] of Object.entries(input)) {
    if (typeof id !== 'string' || id === '' || id.length > 128) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const next = {};
    if (Object.hasOwn(value, 'enabled')) {
      if (typeof value.enabled !== 'boolean') return null;
      next.enabled = value.enabled;
    }
    if (Object.hasOwn(value, 'commentStyle')) {
      if (typeof value.commentStyle !== 'string' || value.commentStyle.length > 1000) return null;
      next.commentStyle = value.commentStyle;
    }
    out[id] = next;
  }
  return out;
}

/** 删除 CodeBuddy 某个会话的 transcript；返回是否真的删掉了文件。 */
function deleteCodeBuddyTranscript(acpSessionId) {
  if (typeof acpSessionId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(acpSessionId)) return false;
  let dirs = [];
  try {
    dirs = readdirSync(CODEBUDDY_PROJECTS, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch { return false; }
  for (const dir of dirs) {
    const file = join(CODEBUDDY_PROJECTS, dir, `${acpSessionId}.jsonl`);
    if (!existsSync(file)) continue;
    try {
      unlinkSync(file);
      return true;
    } catch (e) {
      log(`session reset: transcript delete failed (${e.message})`);
      return false;
    }
  }
  return false;
}

function log(line) {
  const s = `${new Date().toISOString()} ${line}\n`;
  try { appendFileSync(SELF_LOG, s, 'utf8'); } catch { /* ignore */ }
}

// 前台信号由渲染端给：client.js 监听窗口 focus/blur 与 visibilitychange，事件变化立刻上报，
// 之后每 15s 一次心跳；宿主侧 30s 收不到心跳就当作"不可信"，一律按不在前台处理（保持抓屏），
// 这样渲染端崩溃 / 页面重载时最多退化成"不暂停"，不会把采集永久卡住。
const FOCUS_FRESH_MS = 30_000;

// see-now 的节奏/档位定义（捕获异常：缺失时优雅禁用）。
// 启动时最多重试 5 次，覆盖“DSH 启动瞬间依赖还没装好”的竞态；仍缺失则本次进程跳过。
let spawnFrames, createPipeline, PACES, SIZES, DEFAULT_PACE, DEFAULT_QUALITY;
let lastSeeNowError = null;
async function loadSeeNowCore() {
  try {
    ({ spawnFrames } = await import('dsh-see-now/capture'));
    ({ createPipeline } = await import('dsh-see-now/pipeline'));
    ({ PACES, SIZES, DEFAULT_PACE, DEFAULT_QUALITY } = await import('dsh-see-now/runner'));
    return true;
  } catch (e) {
    lastSeeNowError = e;
    return false;
  }
}
for (let i = 0; i < 5; i += 1) {
  if (await loadSeeNowCore()) break;
  if (i < 4) await new Promise((resolve) => setTimeout(resolve, 1000));
}
if (!spawnFrames || !createPipeline || !PACES) {
  log(`disabled: dsh-see-now not available (${lastSeeNowError?.message || 'unknown'}). Install it first.`);
}

// see-now 的设置读取器：与它自己的设置页共用同一份校验逻辑。
// `dsh-see-now` 的 exports 没有暴露 `./tuning`，所以从包根定位 `src/tuning.js`。
// 缺失时退回只读 see-now.json 的旧路径（至少 pace / fps 仍可用）。
async function importSeeNowFile(rel) {
  const require = createRequire(import.meta.url);
  const pkg = require.resolve('dsh-see-now/package.json');
  return import(pathToFileURL(join(dirname(pkg), rel)).href);
}

let readSeeNowTuning = null;
let LISTEN_DEFAULTS = null;
let TUNING_DEFAULTS = null;
try {
  ({ readTuning: readSeeNowTuning, LISTEN_DEFAULTS, TUNING_DEFAULTS } = await importSeeNowFile('src/tuning.js'));
} catch (e) {
  log(`tuning reader unavailable (${e.message}); only defaultPace/fps will follow see-now`);
}

// see-now 的 listener（音频采集 + 转写调度）同样不在 exports 里，从包根深路径导入。
// 导入失败只关掉听音功能，不影响抓屏。
// 转写完全交给 listener 自己：它内部用 see-now 的 resolveTranscriber，
// 读取 see-now 设置页的 prefer / live / silence 等以及 ~/.dsh/asr.json，本插件不另做识别配置。
let createListener = null;
try {
  ({ createListener } = await importSeeNowFile('src/listen.js'));
} catch (e) {
  log(`listener unavailable (${e.message}); audio listening disabled`);
}

/** 读本插件自己的设置：语音识别、聚焦暂停、ACP 会话重置。 */
function readPetSeeConfig() {
  let raw = {};
  try { raw = JSON.parse(readFileSync(PET_SEE_CFG, 'utf8')); } catch { /* 用默认 */ }
  const threshold = Number(raw.sessionResetThreshold);
  const pets = {};
  if (raw.pets && typeof raw.pets === 'object' && !Array.isArray(raw.pets)) {
    for (const [id, value] of Object.entries(raw.pets)) {
      if (typeof id !== 'string' || id === '' || !value || typeof value !== 'object') continue;
      pets[id] = {
        enabled: value.enabled === true,
        commentStyle: typeof value.commentStyle === 'string' ? value.commentStyle : '',
      };
    }
  }
  return {
    pets,
    listenEnabled: raw.listenEnabled === true,
    pauseOnFocus: raw.pauseOnFocus !== false,   // 默认开启
    sessionResetEnabled: raw.sessionResetEnabled === true,
    sessionResetAction: raw.sessionResetAction === 'compact' ? 'compact' : DEFAULT_SESSION_RESET_ACTION,
    sessionResetThreshold: Number.isFinite(threshold)
      ? Math.min(2_000_000, Math.max(4096, Math.round(threshold)))
      : DEFAULT_SESSION_RESET_THRESHOLD,
  };
}

/** 写设置（设置页落盘用；只在 POST /config 里调用）。 */
function writePetSeeConfig(patch) {
  let raw = {};
  try { raw = JSON.parse(readFileSync(PET_SEE_CFG, 'utf8')); } catch { /* 新建 */ }
  const next = { ...raw, ...patch };
  if (patch.pets) next.pets = { ...(raw.pets && typeof raw.pets === 'object' ? raw.pets : {}), ...patch.pets };
  writeFileSync(PET_SEE_CFG, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
}

/** 读 see-now 自己的配置（节奏 / fps / 档位参数），没有就用 see-now 的默认值。 */
function seeNowSettings() {
  let tuning = null;
  if (readSeeNowTuning) {
    try {
      tuning = readSeeNowTuning();
      if (Array.isArray(tuning.warnings) && tuning.warnings.length > 0) {
        log(`see-now tuning warnings: ${tuning.warnings.join('; ')}`);
      }
    } catch (e) {
      log(`readTuning failed: ${e.message}`);
      tuning = null;
    }
  }
  let raw = {};
  try { raw = JSON.parse(readFileSync(SEE_NOW_CFG, 'utf8')); } catch { /* 用默认 */ }
  const paceName = tuning?.defaultPace ?? raw.defaultPace;
  const pace = PACES[paceName] ? paceName : DEFAULT_PACE;
  const rawFps = Number(raw.fps);
  const fps = Number.isFinite(rawFps) && rawFps > 0 ? rawFps : (TUNING_DEFAULTS?.fps ?? 12);
  return { pace, fps, p: PACES[pace], tuning };
}

/** see-now 设置页里能落到 pipeline 的项：tierStyle 在 pipeline 里叫 strategy。 */
function pipelineTuningOf(tuning) {
  if (!tuning) return {};
  return {
    strategy: tuning.tierStyle,
    tierMap: tuning.tierMap,
    tierMode: tuning.tierMode,
    tierCurve: tuning.tierCurve,
    tierThresholds: tuning.tierThresholds,
    scoreNormalize: tuning.scoreNormalize,
    maxCrop: tuning.maxCrop,
  };
}

/** 找 ffmpeg：优先 DSH 自带，再 PATH。跨平台。 */
function resolveFfmpeg() {
  const name = platform() === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const explicit = process.env.DSH_FFMPEG_PATH || process.env.FFMPEG_PATH || '';
  if (explicit) return explicit;
  for (const p of [join(dshHome(), 'tools', 'ffmpeg', 'bin', name), join(dshHome(), 'bin', name)]) {
    if (existsSync(p)) return p;
  }
  return name;
}

// 正规接口：pet 的 HTTP 路由挂在 DSH 的 webServer 上，端口直接读它暴露的 port。
// dsh-pet 自己也用 ctx.webServer.port（见其 app.js），不再解析 logs.txt 里的 config 行。
/** 取 pet 的 HTTP 基址；webServer 注入晚于首次检查时回退读 ctx.webServer。 */
function petBaseOf(ctx, webServer) {
  let ws = webServer;
  if (!ws && ctx) {
    try { ws = ctx.webServer ?? null; } catch { /* 服务还没就绪 */ }
  }
  const port = typeof ws?.port === 'number' ? ws.port : 0;
  return port > 0 ? `http://127.0.0.1:${port}/dsh-pet-7340` : null;
}

/**
 * 宿主 web 现在默认要求认证；插件进程没有浏览器的 cookie，打 pet 路由的请求统一走这里：
 * 先换 cookie，401 再强换一次。取 cookie 的办法由宿主侧的 petAuthCookie 注入。
 */
let petAuthCookie = async () => "";
async function petFetch(url, init = {}) {
  const cookieOf = petAuthCookie;
  let cookie = "";
  try { cookie = await cookieOf(false); } catch { /* 拿不到就先裸试 */ }
  const headers = cookie ? { ...(init.headers || {}), cookie } : (init.headers || {});
  let r = await fetch(url, { ...init, headers });
  if (r.status === 401) {
    try { cookie = await cookieOf(true); } catch { cookie = ""; }
    if (cookie) r = await fetch(url, { ...init, headers: { ...(init.headers || {}), cookie } });
  }
  return r;
}

/**
 * 轻量探活：只打 /config/meta（返回几个路径字符串，不读全量配置），1s 超时。
 * 不再让心跳触发 dsh-pet 读盘 + 合并多层配置 + 解析 JSON；超时从 3s 降到 1s，
 * pet 假死最多卡 1s，不会长时间占住 tick 的出图关键路径。
 */
async function probePet(ctx, webServer) {
  const base = petBaseOf(ctx, webServer);
  if (!base) return { up: false, base: null };
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1000);
    let r;
    try { r = await petFetch(`${base}/config/meta`, { signal: ctrl.signal }); }
    finally { clearTimeout(t); }
    return { up: r.ok, base };
  } catch { return { up: false, base: null }; }
}

/** 读宠物目录（顺序 / 人设）：重操作，只在初始化、pet 上线、设置页需要时调用，不跟心跳。 */
async function readPetCatalog(base) {
  if (!base) return null;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 3000);
    let r;
    try { r = await petFetch(`${base}/config`, { signal: ctrl.signal }); }
    finally { clearTimeout(t); }
    if (!r.ok) return null;
    return petCatalogOf(await r.json());
  } catch { return null; }
}

/**
 * 宿主访问校验：让 DSH 自己判断这个请求是否被允许（浏览器里任意网页都能打到本地端口，
 * 不能只靠 origin 检查和 webServer 的 auth 选项——后者只有较新宿主才执行）。
 * 新宿主走 admit()，0.2.2 等旧宿主走 requestRejection()，两种都没有时 fail closed。
 * 返回 undefined 表示放行，返回数字表示拒绝的 HTTP 状态码。
 */
function hostAccessRejection(connection, req) {
  if (!connection) return 503;
  const admit = connection.admit;
  if (typeof admit === 'function') {
    try {
      const a = admit.call(connection, req);
      if (!a || typeof a !== 'object') return 503;
      if ('rejection' in a) return a.rejection || undefined;
      if ('peer' in a) return undefined;        // 有 peer = 放行
      return 503;
    } catch { return 503; }
  }
  const reject = connection.requestRejection;
  if (typeof reject !== 'function') return 503;
  try { return reject.call(connection, req) ?? undefined; }
  catch { return 503; }
}

/** 挂设置页用的同源 HTTP API：GET /status、POST /config、POST /clear-acp。 */
function installSettingsApi(ctx, focus, onWebServer, onConnection, host) {
  if (!ctx?.inject) return;
  try {
    ctx.inject(['webServer'], (scoped) => {
      onWebServer(scoped.webServer);   // 捕获 DSH 注入的 webServer，供探活读取端口
      scoped.effect(() => scoped.webServer.register({
        kind: 'prefix', path: API_PREFIX, auth: 'required',
        handler: (req, res, peer) => { void handleSettingsRequest(req, res, focus, host, peer); },
      }, 'dsh-pet-see-live: settings routes'));
    });
  } catch (e) {
    log(`settings API unavailable: ${e.message}`);
  }
  try {
    // 只用于读/关 dsh-ntr 的 ACP 会话；拿不到时重置功能静默跳过，不影响抓屏与设置页。
    ctx.inject(['connection'], (scoped) => { onConnection(scoped.connection); });
  } catch (e) {
    log(`connection unavailable: ${e.message}`);
  }
}

async function handleSettingsRequest(req, res, focus, host, peer) {
  const send = (status, obj) => {
    try {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(obj));
    } catch (e) { log(`settings API respond ERR: ${e.message}`); }
  };
  try {
    // 宿主门禁：不依赖较新宿主才执行的 auth:'required'，自己问 DSH 这个请求能不能放行。
    // origin 检查保留作纵深防御，但不能替代它（无 origin 的请求会绕过 origin 检查）。
    const rejection = peer ? undefined : hostAccessRejection(host?.getConnection?.(), req);
    if (rejection) {
      send(rejection, { ok: false, reason: 'forbidden' });
      return;
    }
    const origin = String(req.headers?.origin || '');
    if (origin && !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(origin)) {
      send(403, { ok: false, reason: 'forbidden' });
      return;
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && (url.pathname === API_PREFIX || url.pathname === `${API_PREFIX}/status`)) {
      const cfg = readPetSeeConfig();
      let catalog = [];
      try { catalog = host?.getPets ? await host.getPets() : []; } catch { /* pet 离线时保留空表 */ }
      send(200, { ok: true, ...cfg, pets: withPetSettings(catalog, cfg.pets) });
      return;
    }
    if (req.method === 'POST' && url.pathname === `${API_PREFIX}/config`) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { send(400, { ok: false, reason: 'bad-json' }); return; }
      const patch = {};
      let bad = false;
      if (Object.hasOwn(body, 'listenEnabled')) {
        if (typeof body.listenEnabled === 'boolean') patch.listenEnabled = body.listenEnabled;
        else bad = true;
      }
      if (Object.hasOwn(body, 'pauseOnFocus')) {
        if (typeof body.pauseOnFocus === 'boolean') patch.pauseOnFocus = body.pauseOnFocus;
        else bad = true;
      }
      if (Object.hasOwn(body, 'sessionResetEnabled')) {
        if (typeof body.sessionResetEnabled === 'boolean') patch.sessionResetEnabled = body.sessionResetEnabled;
        else bad = true;
      }
      if (Object.hasOwn(body, 'sessionResetThreshold')) {
        const n = Number(body.sessionResetThreshold);
        if (Number.isFinite(n) && n >= 4096 && n <= 2_000_000) patch.sessionResetThreshold = Math.round(n);
        else bad = true;
      }
      if (Object.hasOwn(body, 'sessionResetAction')) {
        if (body.sessionResetAction === 'delete' || body.sessionResetAction === 'compact') {
          patch.sessionResetAction = body.sessionResetAction;
        } else bad = true;
      }
      if (Object.hasOwn(body, 'pets')) {
        const pets = normalizePetsPatch(body.pets);
        if (pets === null) bad = true;
        else patch.pets = pets;
      }
      if (bad || Object.keys(patch).length === 0) {
        send(400, { ok: false, reason: 'bad-config' });
        return;
      }
      writePetSeeConfig(patch);
      const saved = readPetSeeConfig();
      let catalog = [];
      try { catalog = host?.getPets ? await host.getPets() : []; } catch { /* ignore */ }
      send(200, { ok: true, ...saved, pets: withPetSettings(catalog, saved.pets) });
      return;
    }
    if (req.method === 'POST' && url.pathname === `${API_PREFIX}/clear-acp`) {
      if (!host?.clearAcp) { send(500, { ok: false, reason: 'acp-unavailable' }); return; }
      try {
        const r = await host.clearAcp();
        send(200, { ok: true, ...r });
      } catch (e) {
        send(500, { ok: false, reason: e.message });
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === `${API_PREFIX}/compact-acp`) {
      if (!host?.compactAcp) { send(500, { ok: false, reason: 'acp-unavailable' }); return; }
      try {
        const r = await host.compactAcp();
        send(200, { ok: true, ...r });
      } catch (e) {
        send(500, { ok: false, reason: e.message });
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === `${API_PREFIX}/focus`) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { send(400, { ok: false, reason: 'bad-json' }); return; }
      if (typeof body?.focused !== 'boolean') {
        send(400, { ok: false, reason: 'bad-config' });
        return;
      }
      focus.report = { focused: body.focused, at: Date.now() };
      if (!focus.seen) {
        focus.seen = true;
        log(`focus signal from renderer: ${body.focused ? 'focused' : 'blurred'}`);
      }
      send(200, { ok: true });
      return;
    }
    send(404, { ok: false, reason: 'not-found' });
  } catch (e) {
    send(500, { ok: false, reason: e.message });
  }
}

/**
 * 把 see-now 图集的画面清单写成 pet 能读懂的时间顺序说明。
 *
 * 图里每格虽然烧了编号，但只发 PNG 的话模型不知道编号代表什么；
 * see-now 原本会在工具文本里附带 frame@时间码，这里补上同一份信息。
 * 人设取 dsh-pet 的 whisperPrompt（含兜底），风格/篇幅取设置页的 per-pet 值。
 */
const PET_SOURCE_TAG = '（来自dsh-pet）';

function sheetPrompt(sheet, pet) {
  const frames = Array.isArray(sheet?.frames) ? sheet.frames : [];
  const lines = linesBlock(sheet?.lines).trim();
  const first = Number(frames[0]?.t) || 0;
  const last = Number(frames[frames.length - 1]?.t) || first;
  const times = frames
    .map((f, i) => `${i + 1}=+${Math.max(0, (Number(f.t) || 0) - first).toFixed(1)}s`)
    .join('、');
  const persona = typeof pet?.persona === 'string' ? pet.persona.trim() : '';
  const style = typeof pet?.commentStyle === 'string' && pet.commentStyle.trim() !== ''
    ? pet.commentStyle.trim()
    : DEFAULT_COMMENT_STYLE;
  return [
    PET_SOURCE_TAG,
    persona,
    `这是按时间采样的连拍图集，一共 ${frames.length} 张画面，画面左上角的编号 1→${frames.length} 就是真实时间顺序（1 最早，${frames.length} 最晚）。`,
    `每张画面相对第一张的时刻：${times}；整段跨度 ${Math.max(0, last - first).toFixed(1)} 秒。`,
    lines,
    '按时间顺序看完（不要调用任何工具）。',
    style,
  ].filter(Boolean).join('\n');
}

/** 把 listener.between() 的台词条目写成 pet 能读懂的同期语音说明。 */
function linesBlock(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return '';
  const texts = lines
    .map((l) => (typeof l?.text === 'string' ? l.text.trim() : ''))
    .filter(Boolean)
    .slice(0, 8);
  if (texts.length === 0) return '';
  return `\n【屏幕同期语音（按时间顺序）】：${texts.join(' / ')}。结合画面和这些话一起评价。`;
}

/** 桌宠 /chat 对 attachment.data 的 base64 上限（对应 dsh-pet 的 MAX_BASE64_CHARS）。 */
const PET_MAX_B64 = Number(process.env.DSH_PET_MAX_B64 || 900_000);

/** PNG → JPEG：桌宠接受 image/jpeg，q=4 时 798×450 的截图通常只有原 PNG 的四分之一体积。 */
function pngToJpeg(png, ffmpegPath) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(ffmpegPath, [
        '-hide_banner', '-v', 'error',
        '-f', 'image2pipe', '-i', 'pipe:0',
        '-frames:v', '1', '-q:v', '4',
        '-f', 'image2pipe', 'pipe:1',
      ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (e) { reject(e); return; }
    const out = [];
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error('jpeg timeout'));
    }, 10_000);
    child.stdout?.on('data', (d) => out.push(d));
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && out.length > 0) resolve(Buffer.concat(out));
      else reject(new Error(`ffmpeg exit ${code}`));
    });
    child.stdin?.on('error', () => { /* 进程提前退出会 EPIPE，留给 close 判定 */ });
    child.stdin?.end(png);
  });
}

/** 按桌宠的上限挑一个能发出去的附件；JPEG 也放不下就返回 null（调用方跳过这张，不算失败）。 */
async function fitAttachment(png, ffmpegPath) {
  const pngB64 = png.toString('base64');
  if (pngB64.length <= PET_MAX_B64) return { mediaType: 'image/png', data: pngB64 };
  const jpg = await pngToJpeg(png, ffmpegPath).catch((e) => {
    log(`jpeg encode failed: ${e.message}`);
    return null;
  });
  if (jpg) {
    const jpgB64 = jpg.toString('base64');
    if (jpgB64.length <= PET_MAX_B64) return { mediaType: 'image/jpeg', data: jpgB64 };
  }
  log(`attachment too large after jpeg: pngB64=${pngB64.length}`);
  return null;
}

/** 把一张图喂给 pet（Node 原生 fetch，无 curl 依赖）。externalSignal 用于失焦时取消在途请求。 */
async function postImage(base, sheet, externalSignal, ffmpegPath, target) {
  const attachment = await fitAttachment(sheet.png, ffmpegPath);
  if (!attachment) return { skipped: true };
  const payload = JSON.stringify({
    text: sheetPrompt(sheet, target),
    attachment,
  });
  const petId = target?.id || 'main';
  const surface = target?.surface || 'desktop';
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 120000);
  const onAbort = () => ctrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort();
    else externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const r = await petFetch(`${base}/chat?pet=${encodeURIComponent(petId)}&surface=${surface}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: payload,
      signal: ctrl.signal,
    });
    return { status: r.status, body: (await r.text()).trim() };
  } finally {
    clearTimeout(t);
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
  }
}

/**
 * dsh 加载插件时调用。
 * @returns {() => void} dispose，dsh 卸载 / 关闭时调用。
 */
export async function apply(ctx) {
  if (!spawnFrames || !createPipeline || !PACES) {
    log('apply: skipped (dsh-see-now missing)');
    return () => {};
  }
  const { pace, fps, p, tuning } = seeNowSettings();
  const { listenEnabled, pauseOnFocus, sessionResetEnabled, sessionResetAction, sessionResetThreshold } = readPetSeeConfig();
  const quality = DEFAULT_QUALITY;
  const [width, height] = SIZES[quality];
  const wakeGapMs = p.wakeGapSec * 1000;   // see-now 自己的"多久叫醒一次"
  const ffmpegPath = resolveFfmpeg();
  log(
    `apply: pace=${pace} fps=${fps} ${width}x${height} quality=${quality}`
      + ` listen=${listenEnabled && createListener ? 'on' : 'off'} pauseOnFocus=${pauseOnFocus}`
      + ` reset=${sessionResetEnabled ? `${sessionResetThreshold}(${sessionResetAction})` : 'off'}`
      + ` wakeGap=${wakeGapMs}ms`
      + ` tier=${tuning ? `${tuning.tierStyle}/${tuning.tierMode}/${tuning.tierCurve}` : 'defaults'}`
      + ` ffmpeg=${ffmpegPath}`,
  );
  const focus = { report: null, seen: false };
  let webServer = null;
  let connection = null;
  let petCatalog = [];
  const settingsHost = {
    getPets: async () => {
      // 设置页打开时才读重端点：先轻量探活，在线再拉目录。
      const pet = await probePet(ctx, webServer);
      if (pet.up) {
        const catalog = await readPetCatalog(pet.base);
        if (catalog) petCatalog = catalog;
      }
      return petCatalog;
    },
    clearAcp: async () => clearAcpSession(),
    compactAcp: async () => compactAcpSession(),
    getConnection: () => connection,
  };
  installSettingsApi(ctx, focus, (ws) => { webServer = ws; }, (c) => { connection = c; }, settingsHost);

  let disposed = false;
  let petAlive = false;
  let petBase = null;
  let lastPetCheck = 0;
  let restartTimer = null;
  let ffmpeg = null;
  let captureOn = false;
  let pendingSheet = null;
  let lastSentAt = 0;
  let inflight = false;
  let drainAbort = null;
  // 宠物目录：顺序与 dsh-pet 设置页一致；由 /config 刷新。
  const petBackoff = new Map();
  const petFails = new Map();
  let lastNoTargetWarnAt = 0;
  // 听音状态：随 pet 上下线，与抓屏并行但独立
  let listener = null;
  let listenOn = false;
  let lastWallTo = 0;
  // 焦点状态：DSH 前台时暂停识图识音
  let dshFocused = false;
  // 听音细节全部沿用 see-now：listen 段直接来自它的 tuning（prefer / live / silence / maxSeg…）
  const listenCfg = {
    ...(LISTEN_DEFAULTS || {}),
    ...(tuning?.listen ?? {}),
  };

  const canRun = () => petAlive && !dshFocused && !disposed;

  /** 渲染端心跳新鲜才采信；过期视为"不在前台"。 */
  const focusState = () => {
    if (!focus.report || Date.now() - focus.report.at > FOCUS_FRESH_MS) return false;
    return focus.report.focused === true;
  };

  // 出图参数全部来自 see-now：pace 管 cutAbs / 兜底节奏，设置页的档位参数走 tuning
  const pipelineOpts = {
    width, height, fps,
    cutAbs: p.cutAbs,
    ...p.pipeline,
    ...pipelineTuningOf(tuning),
  };
  let pipeline = null;   // 由 startCapture 惰性创建，避免重建时白做一次

  function startCapture() {
    if (captureOn || disposed || dshFocused) return;
    try {
      // 每次重开 ffmpeg，帧时间戳都从 0 重来；pipeline 里的 lastCut / lastBound / sheetStart
      // 还是上一轮的秒数，时间轴回退后所有判据都不成立，会一直不出图。
      // 重建一根新管子：状态与时间轴一起归零，顺带丢掉上一轮的半成品。
      pipeline = createPipeline(pipelineOpts);
      pendingSheet = null;
      ffmpeg = spawnFrames({
        source: { kind: 'screen' }, width, height, fps, ffmpegPath,
        onFrame: (f) => pipeline.push(f), onStderr: null,
      });
      captureOn = true;
      log('capture started');
      void ffmpeg.done.catch((e) => {
        if (disposed || !captureOn) return;
        log(`ffmpeg exited: ${e.message} — restart in 3s`);
        captureOn = false; ffmpeg = null;
        clearTimeout(restartTimer);
        restartTimer = setTimeout(() => { if (canRun()) startCapture(); }, 3000);
      });
    } catch (e) { log(`spawnFrames FATAL: ${e.stack || e.message}`); }
  }

  function stopCapture() {
    if (!captureOn) return;
    captureOn = false;
    clearTimeout(restartTimer);
    const f = ffmpeg; ffmpeg = null;
    try { f?.stop(); } catch { /* ignore */ }
    pendingSheet = null;
    log('capture stopped');
  }

  /** 焦点切换：聚焦 DSH 时暂停抓屏/听音并取消在途喂图；离开后在 pet 在线时恢复。 */
  function setFocused(next) {
    if (next === dshFocused || !pauseOnFocus) return;
    dshFocused = next;
    if (next) {
      log('DSH focused → pause');
      try { drainAbort?.abort(); } catch { /* ignore */ }
      stopCapture();
      stopListen('DSH focused');
    } else {
      if (canRun()) {
        log('DSH unfocused → resume');
        startCapture();
        void startListen();
      }
    }
  }

  /** 开听音：pet 在线且设置打开才启动；缺依赖 / DSH_SEE_AUDIO=0 时 listener 自己会返回 ok=false。 */
  async function startListen() {
    if (listenOn || disposed || dshFocused || !listenEnabled || !createListener) return;
    listenOn = true;
    let l = null;
    try {
      l = createListener({
        ctx,                       // listener 内部用 ctx.get('speechToText') → see-now 的宿主识别
        dir: AUDIO_DIR,
        listen: listenCfg,         // see-now 的 listen 设置（prefer / live / silence…）
        log: (s) => log(`[listen] ${s}`),
        // 不注入 transcriber：让 listener 走 see-now 自己的 resolveTranscriber，
        // 读取 ~/.dsh/see-now.json 的 prefer 与 ~/.dsh/asr.json 的本地识别配置。
      });
      const r = await l.start();
      // await 期间 pet 可能已下线、插件被卸载或 DSH 变前台，立刻回滚
      if (!canRun()) {
        try { l.stop('race'); } catch { /* ignore */ }
        listenOn = false;
        return;
      }
      log(`listen start ${JSON.stringify(r)}`);
      if (r && r.ok) { listener = l; lastWallTo = 0; }
      else { try { l.stop('start failed'); } catch { /* ignore */ } listenOn = false; }
    } catch (e) {
      try { l?.stop('start failed'); } catch { /* ignore */ }
      log(`listen FATAL: ${e.stack || e.message}`);
      listenOn = false;
    }
  }

  /** 停听音：清掉台词游标，避免下次重启重复喂同一批台词。 */
  function stopListen(reason = 'pet offline') {
    if (!listenOn && !listener) return;
    listenOn = false;
    const l = listener;
    listener = null;
    lastWallTo = 0;
    try { l?.stop(reason); } catch { /* ignore */ }
    log(`listen stopped (${reason})`);
  }

  // ---- ACP 会话重置 -------------------------------------------------------
  // 插件的 /chat 请求使用的是 dsh-pet 固定的 ACP 会话 'dsh-pet'。这里通过 dsh-ntr 的
  // /acp RPC 读它的上下文用量（usage.used），超过阈值时关闭这个 ACP 会话；下一次 pet
  // 请求会重新建一个空会话，从而把 26 万 token 的基线清掉。
  // 只用公开 RPC，不碰 dsh-ntr 的文件；dsh-ntr 不在或接口不可用时静默跳过。
  let acpAuth = null;          // { cookie, at }
  let lastResetAt = 0;
  let resetRetryAt = 0;
  let lastUsageWarnAt = 0;
  let lastCompactAt = 0;
  let compactRetryAt = 0;
  let compactAwaiting = false;
  let firstReplyAfterCompact = false;
  let compactMeta = { command: '', agentId: '', modelId: '', sessionId: '', used: 0, idleSince: 0 };
  let lastUnavailableWarnAt = 0;

  function acpBase() {
    const port = typeof webServer?.port === 'number' ? webServer.port : 0;
    if (!port) return null;
    const scheme = webServer?.protocol === 'https:' ? 'https:' : 'http:';
    return `${scheme}//127.0.0.1:${port}`;
  }

  // 宿主 0.2.2-rc.2 起（含 0.3.x）移除了 connection.authenticatedUrl；带 token 的登录地址改为从
  // webserver/entry-url 收集。事件与 emit 都必须在注入了 webServer 的作用域里做，
  // 顶层 ctx 访问 ctx.webServer 会抛 "cannot get property ... without inject"。
  let loginEntry = "";
  let collectEntryUrls = null;
  try {
    ctx.inject(['webServer'], (scoped) => {
      scoped.on('webserver/entry-url', (baseUrl, entries) => {
        for (const e of entries || []) {
          if (typeof e?.url === 'string' && e.url.includes('token=')) {
            loginEntry = e.url;
          }
        }
      });
      collectEntryUrls = (base) => {
        const entries = [];
        scoped.emit(scoped.webServer, 'webserver/entry-url', base, entries);
        return entries;
      };
    });
  } catch { /* 老宿主：没有这个事件 */ }
  function launchLoginUrl(base) {
    if (loginEntry) return loginEntry;
    if (!collectEntryUrls) return '';
    let entries = [];
    try { entries = collectEntryUrls(base) || []; } catch { return ''; }
    const hit = (entries || []).find((e) => typeof e?.url === 'string' && e.url.includes('token='));
    if (hit) loginEntry = hit.url;
    return hit?.url || '';
  }

  /** 用 DSH 的 launch token 走一次 /connect，拿到能调 /acp 的 API cookie。 */
  async function acpCookie(force = false) {
    if (!force && acpAuth && Date.now() - acpAuth.at < ACP_AUTH_TTL_MS) return acpAuth.cookie;
    const base = acpBase();
    if (!base) throw new Error('webServer port unavailable');
    const login = launchLoginUrl(base);
    const token = login ? new URL(login).searchParams.get('token') : '';
    let url = token ? `${base}/connect?token=${encodeURIComponent(token)}` : '';
    // 0.2.2-rc.2 之前的宿主没有 webserver/entry-url：回落到它自己的 authenticatedUrl。
    if (!url && typeof connection?.authenticatedUrl === 'function') {
      try { url = connection.authenticatedUrl(`${base}/connect`) || ''; } catch { url = ''; }
    }
    if (!url) throw new Error('launch token unavailable');
    const r = await fetch(url, { redirect: 'manual' });
    const lines = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
    const raw = lines.length > 0 ? lines.join('\n') : (r.headers.get('set-cookie') || '');
    const hit = raw.match(/dsh-auth-[^=;\s]+=[^;]+/);
    if (!hit) throw new Error(`connect ${r.status}: no auth cookie`);
    acpAuth = { cookie: hit[0], at: Date.now() };
    return acpAuth.cookie;
  }

  // pet 的 HTTP 路由和 /acp 共用同一套宿主登录：把取 cookie 的办法借给模块级 petFetch。
  petAuthCookie = (force) => acpCookie(force);
  void petAuthCookie().catch(() => {});

  /** 调 dsh-ntr 的 /acp/<method>，返回 result.value；失败抛出带原因的 Error。 */
  async function acpRpc(method, payload, signal) {
    const base = acpBase();
    if (!base) throw new Error('webServer port unavailable');
    const call = async (cookie) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => { try { ctrl.abort(); } catch { /* ignore */ } }, 5000);
      const onAbort = () => { try { ctrl.abort(); } catch { /* ignore */ } };
      if (signal) {
        if (signal.aborted) ctrl.abort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        return await fetch(`${base}/acp/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload }),
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
    };
    let r = await call(await acpCookie(false));
    if (r.status === 401) r = await call(await acpCookie(true));
    if (!r.ok) throw new Error(`acp ${method} HTTP ${r.status}`);
    const body = await r.json();
    if (body?.type !== 'server-response') throw new Error(`acp ${method}: bad envelope`);
    const result = body.result;
    if (!result || result.ok !== true) {
      const code = result?.error?.code || 'failed';
      const msg = result?.error?.message || '';
      throw new Error(`acp ${method}: ${code}${msg ? ` ${msg}` : ''}`);
    }
    return result.value;
  }

  /** 取 chat 的会话元信息（不取 transcript 条目，afterSeq 给一个极大值）。 */
  async function acpSessionsMeta(signal) {
    const res = await acpRpc('session/chat-transcript', { dshSessionId: 'dsh-pet', afterSeq: 1e9 }, signal);
    return (Array.isArray(res?.views) ? res.views : [])
      .map((v) => v?.session)
      .filter(Boolean);
  }

  /** 关闭目标 ACP 会话并删除 CodeBuddy transcript。 */
  async function closeAcpSessions(rows, signal) {
    let meta = [];
    try {
      meta = await acpSessionsMeta(signal);
    } catch { /* 拿不到只影响 transcript 轮换，close 仍然做 */ }
    const transcripts = new Set();
    for (const s of rows) {
      const m = meta.find((v) => v.sessionId === s.sessionId);
      await acpRpc('session/close', { sessionId: s.sessionId }, signal);
      // CodeBuddy 会把关闭的会话保留在 transcript 里，下一次 prompt 又加载回来。
      // 只对 CodeBuddy 删文件；文件不存在时说明本来就没有可恢复的上下文。
      if (m?.agentId === 'codebuddy' && typeof m.acpSessionId === 'string') transcripts.add(m.acpSessionId);
    }
    // 给 agent 一点收尾时间，再删 transcript，避免它把旧内容又写回同一路径。
    await new Promise((resolve) => setTimeout(resolve, 300));
    let deleted = 0;
    for (const id of transcripts) {
      if (deleteCodeBuddyTranscript(id)) { deleted += 1; log(`session reset: transcript deleted (${id}.jsonl)`); }
      else log('session reset: transcript not found or delete failed; CodeBuddy may resume the old context');
    }
    return { closed: rows.length, transcripts: deleted };
  }

  /** 从 session/chat-list 的行里取出有效会话。 */
  function acpRowsOf(list) {
    return (Array.isArray(list?.sessions) ? list.sessions : [])
      .filter((s) => s && typeof s.sessionId === 'string');
  }

  /** 所有会话里的最大上下文用量。 */
  function acpUsedOf(rows) {
    return rows.reduce((max, s) => Math.max(max, Number(s.usage?.used) || 0), 0);
  }

  /** 内置映射兜底：agentId（含带后缀的变体）→ 压缩命令（不带 /）。 */
  function compactCommandByAgent(agentId) {
    const id = String(agentId || '').toLowerCase();
    if (!id) return null;
    if (ACP_COMPACT_COMMAND_BY_AGENT[id]) return ACP_COMPACT_COMMAND_BY_AGENT[id];
    for (const [key, cmd] of Object.entries(ACP_COMPACT_COMMAND_BY_AGENT)) {
      if (id === key || id.startsWith(key + '-') || id.startsWith(key + '_')) return cmd;
    }
    return null;
  }

  /** agent 自己通过 ACP 声明的可用命令里找压缩命令（不带 /）。 */
  function declaredCompactCommand(row) {
    const cmds = Array.isArray(row?.availableCommands) ? row.availableCommands : [];
    const entries = cmds.map((c) => {
      if (typeof c === 'string') return { name: c, description: '' };
      if (c && typeof c === 'object') {
        const name = typeof c.name === 'string' ? c.name : (typeof c.command === 'string' ? c.command : '');
        const description = typeof c.description === 'string' ? c.description : '';
        return { name, description };
      }
      return { name: '', description: '' };
    }).filter((e) => e.name !== '');
    const clean = (name) => String(name).toLowerCase().replace(/^\//, '');
    for (const want of ['compact', 'compress', 'summarize']) {
      const hit = entries.find((e) => {
        const n = clean(e.name);
        return n === want || n.startsWith(want + '-') || n.startsWith(want + '_');
      });
      if (hit) return clean(hit.name);
    }
    // 不按描述模糊匹配：例如 /context 的描述可能提到 context summary，误判会把非压缩命令发出去。
    return null;
  }

  /** 识别 ACP 会话的压缩指令：agent 已声明 availableCommands 时以它为准；未声明才按 agentId 兜底。 */
  function resolveCompactCommand(row) {
    if (Array.isArray(row?.availableCommands)) return declaredCompactCommand(row);
    return compactCommandByAgent(row?.agentId);
  }

  /**
   * 发图前检查一次 ACP 会话上限：
   * - 超过阈值时按设置执行 delete（关闭 + 删 transcript）或 compact（发送压缩指令）；
   * - 压缩指令发出后暂停喂图，等上下文回落或超时，避免并发 prompt 冲突；
   * - 不支持压缩的 CLI 只记日志并跳过，不自动删除会话。
   * @returns {Promise<false|'wait'|'reset'|'compacted'>}
   */
  async function maybeResetSession(signal) {
    const cfg = readPetSeeConfig();
    if (!connection) {
      if (Date.now() - lastUnavailableWarnAt > 600_000) {
        lastUnavailableWarnAt = Date.now();
        log('session reset: connection service unavailable, skipped');
      }
      return false;
    }
    if (!webServer?.port) return false;
    const now = Date.now();
    if (!compactAwaiting && !cfg.sessionResetEnabled) return false;
    if (!compactAwaiting && (now < resetRetryAt || now - lastResetAt < SESSION_RESET_MIN_GAP_MS)) return false;

    let list;
    try {
      list = await acpRpc('session/chat-list', { dshSessionId: 'dsh-pet' }, signal);
    } catch (e) {
      if (e?.name === 'AbortError') return false;
      resetRetryAt = Date.now() + SESSION_RESET_FAIL_COOLDOWN_MS;
      log(`session reset: chat-list failed (${e.message})`);
      return compactAwaiting ? 'wait' : false;
    }
    const rows = acpRowsOf(list);
    if (rows.length === 0) {
      if (compactAwaiting) { compactAwaiting = false; log('session compact: session ended while waiting'); }
      return false;
    }
    const used = acpUsedOf(rows);
    const running = rows.some((s) => s.running === true);

    // 压缩在途：等压缩 turn 结束、且目标会话的用量回落；期间跳过发图，避免与压缩 prompt 并发。
    if (compactAwaiting) {
      const elapsed = now - lastCompactAt;
      const baseUsed = Number(compactMeta.used) || 0;
      const targetRow = compactMeta.sessionId
        ? rows.find((s) => s.sessionId === compactMeta.sessionId)
        : undefined;
      if (!targetRow && compactMeta.sessionId) {
        compactAwaiting = false;
        log(`session compact: target session ended while waiting session=${compactMeta.sessionId} agent=${compactMeta.agentId || '?'} model=${compactMeta.modelId || '?'}`);
        return false;
      }
      const targetUsed = targetRow ? (Number(targetRow.usage?.used) || 0) : 0;
      if (!running) {
        if (targetUsed > 0 && baseUsed > 0 && targetUsed < baseUsed) {
          compactAwaiting = false;
          firstReplyAfterCompact = true;
          log(`session compact: completed used=${targetUsed} before=${baseUsed} threshold=${cfg.sessionResetThreshold} agent=${compactMeta.agentId || '?'} model=${compactMeta.modelId || '?'} cmd=/${compactMeta.command || '?'}`);
          return false;
        }
        // 压缩 turn 已结束：从第一次观察到空闲开始计时，给 usage 刷新留足时间。
        if (!compactMeta.idleSince) compactMeta.idleSince = now;
        if (now - compactMeta.idleSince >= SESSION_COMPACT_GRACE_MS) {
          compactAwaiting = false;
          firstReplyAfterCompact = true;
          compactRetryAt = now + SESSION_COMPACT_RETRY_MS;
          log(`session compact: no reduction after compact agent=${compactMeta.agentId || '?'} model=${compactMeta.modelId || '?'} used=${targetUsed} before=${baseUsed} threshold=${cfg.sessionResetThreshold}`);
          return false;
        }
      }
      if (elapsed >= SESSION_COMPACT_WAIT_MS) {
        compactAwaiting = false;
        compactRetryAt = now + SESSION_COMPACT_RETRY_MS;
        log(`session compact: timeout waiting for compaction agent=${compactMeta.agentId || '?'} model=${compactMeta.modelId || '?'} used=${targetUsed} running=${running}`);
        return 'wait';
      }
      return 'wait';
    }

    if (used <= 0) {
      if (Date.now() - lastUsageWarnAt > 600_000) {
        lastUsageWarnAt = Date.now();
        log('session reset: ACP usage unavailable, skipped');
      }
      return false;
    }
    if (used < cfg.sessionResetThreshold) return false;
    if (running) {
      resetRetryAt = Date.now() + 30_000;   // 等这一轮结束再试
      log(`session reset: skipped (turn running) used=${used} threshold=${cfg.sessionResetThreshold}`);
      return false;
    }

    if (cfg.sessionResetAction === 'compact') {
      if (now < compactRetryAt) return false;
      const sorted = rows.slice().sort((a, b) => (Number(b.usage?.used) || 0) - (Number(a.usage?.used) || 0));
      const target = sorted.find((s) => (Number(s.usage?.used) || 0) >= cfg.sessionResetThreshold) || sorted[0];
      const command = resolveCompactCommand(target);
      if (!command) {
        compactRetryAt = now + SESSION_COMPACT_RETRY_MS;
        log(`session compact: unsupported cli agent=${target.agentId || '?'} model=${target.modelId || '?'} used=${used} threshold=${cfg.sessionResetThreshold}`);
        return false;
      }
      try {
        await acpRpc('session/prompt', { sessionId: target.sessionId, text: `/${command}` }, signal);
      } catch (e) {
        if (e?.name === 'AbortError') return false;
        resetRetryAt = now + SESSION_RESET_FAIL_COOLDOWN_MS;
        log(`session compact: prompt failed (${e.message})`);
        return false;
      }
      lastCompactAt = Date.now();
      compactAwaiting = true;
      compactMeta = {
        command,
        agentId: target.agentId || '',
        modelId: target.modelId || '',
        sessionId: target.sessionId,
        used: Number(target.usage?.used) || 0,
        idleSince: 0,
      };
      log(`session compact: sent /${command} agent=${target.agentId || '?'} model=${target.modelId || '?'} used=${compactMeta.used} threshold=${cfg.sessionResetThreshold}`);
      return 'compacted';
    }

    const targets = rows.filter((s) => (Number(s.usage?.used) || 0) >= cfg.sessionResetThreshold);
    try {
      await closeAcpSessions(targets, signal);
    } catch (e) {
      if (e?.name === 'AbortError') return false;
      resetRetryAt = Date.now() + SESSION_RESET_FAIL_COOLDOWN_MS;
      log(`session reset: close failed (${e.message})`);
      return false;
    }
    lastResetAt = Date.now();
    log(`session reset: used=${used} threshold=${cfg.sessionResetThreshold} closed=${targets.length}`);
    return 'reset';
  }

  /** 手动压缩：识别当前 ACP 会话的 agent/model，发送对应压缩命令（跳过阈值与开关）。 */
  async function compactAcpSession() {
    if (!connection || !webServer?.port) throw new Error('ACP 接口不可用');
    if (inflight) throw new Error('正在发送点评，请稍后再试');
    if (compactAwaiting) throw new Error('ACP 会话正在压缩中，请稍后再试');
    const list = await acpRpc('session/chat-list', { dshSessionId: 'dsh-pet' });
    const rows = acpRowsOf(list);
    if (rows.length === 0) throw new Error('当前没有可压缩的 ACP 会话');
    if (rows.some((s) => s.running === true)) throw new Error('ACP 会话正在生成中，请稍后再试');
    const target = rows.slice().sort((a, b) => (Number(b.usage?.used) || 0) - (Number(a.usage?.used) || 0))[0];
    const command = resolveCompactCommand(target);
    if (!command) throw new Error(`当前 CLI 不支持自动压缩（agent=${target.agentId || 'unknown'}，model=${target.modelId || 'unknown'}）`);
    const used = Number(target.usage?.used) || 0;
    await acpRpc('session/prompt', { sessionId: target.sessionId, text: `/${command}` });
    lastCompactAt = Date.now();
    compactAwaiting = true;
    compactMeta = {
      command,
      agentId: target.agentId || '',
      modelId: target.modelId || '',
      sessionId: target.sessionId,
      used,
      idleSince: 0,
    };
    log(`session compact: manual sent /${command} agent=${target.agentId || '?'} model=${target.modelId || '?'} used=${used}`);
    return { compacted: 1, command: `/${command}`, agentId: target.agentId || '', modelId: target.modelId || '', used };
  }

  /** 手动清空：不看阈值/开关，直接关闭当前 dsh-pet 会话并删除 transcript。 */
  async function clearAcpSession() {
    if (!connection || !webServer?.port) throw new Error('ACP 接口不可用');
    const list = await acpRpc('session/chat-list', { dshSessionId: 'dsh-pet' });
    const rows = (Array.isArray(list?.sessions) ? list.sessions : [])
      .filter((s) => s && typeof s.sessionId === 'string');
    if (rows.length === 0) return { cleared: 0, transcripts: 0 };
    const r = await closeAcpSessions(rows);
    lastResetAt = Date.now();
    resetRetryAt = 0;
    log(`acp session cleared (manual) sessions=${r.closed}`);
    return { cleared: r.closed, transcripts: r.transcripts };
  }

  /** 当前该发给哪些宠物：API 每只独立；ACP 最多一只（按目录顺序取第一只已启用的）。 */
  function targetsForSend() {
    const cfg = readPetSeeConfig();
    const now = Date.now();
    const targets = [];
    let acpTaken = false;
    for (const pet of petCatalog) {
      const setting = cfg.pets[pet.id];
      if (!setting || setting.enabled !== true) continue;
      if (pet.display === 'none') continue;   // dsh-pet 对 none 的宠物拒绝 desktop/web 的 /chat
      if ((petBackoff.get(pet.id) || 0) > now) continue;
      if (pet.provider === 'acp') {
        if (acpTaken) continue;
        acpTaken = true;
      }
      targets.push({
        ...pet,
        surface: pet.display === 'web' ? 'web' : 'desktop',
        commentStyle: setting.commentStyle || '',
      });
    }
    return targets;
  }

  function petBackoffFor(id, reason) {
    const fails = (petFails.get(id) || 0) + 1;
    petFails.set(id, fails);
    const delay = Math.min(300000, 30000 * (2 ** Math.min(fails - 1, 5)));
    petBackoff.set(id, Date.now() + delay);
    log(`pet=${id} ${reason} → backoff ${delay}ms`);
  }

  function petOk(id) {
    petFails.delete(id);
    petBackoff.delete(id);
  }

  async function drain() {
    if (inflight || disposed || !canRun() || !petBase) return;
    const now = Date.now();
    if (now - lastSentAt < wakeGapMs) return;
    if (!pendingSheet) return;
    const sheet = pendingSheet;
    const targets = targetsForSend();
    if (targets.length === 0) {
      if (Date.now() - lastNoTargetWarnAt > 600_000) {
        lastNoTargetWarnAt = Date.now();
        log('drain skipped: no pet enabled (or all in backoff)');
      }
      return;   // 保留 pendingSheet，等用户开启宠物后再发
    }
    pendingSheet = null;
    inflight = true;
    const ac = new AbortController();
    drainAbort = ac;
    try {
      const acpTarget = targets.find((t) => t.provider === 'acp');
      let sessionAction = '';
      if (acpTarget) {
        // 只有存在启用的 ACP 宠物时才需要检查共享会话。
        await maybeResetSession(ac.signal).then((v) => { sessionAction = typeof v === 'string' ? v : ''; }).catch((e) => {
          if (e?.name !== 'AbortError') log(`session reset ERR: ${e.message}`);
        });
      }
      if (ac.signal.aborted || !canRun()) return;
      if (sessionAction === 'wait' || sessionAction === 'compacted') {
        // 压缩指令已发出或仍在压缩：本轮不发图，避免与压缩 turn 并发。
        log(`drain skipped: ACP session ${sessionAction === 'compacted' ? 'compaction sent' : 'compacting'}`);
        return;
      }
      // 刚重置或刚压缩完的第一轮回复可能为空/只发工具调用，允许重试一次。
      const retryFirstReply = sessionAction === 'reset' || firstReplyAfterCompact;
      if (firstReplyAfterCompact) firstReplyAfterCompact = false;

      let anyOk = false;
      for (const target of targets) {
        if (ac.signal.aborted || !canRun()) break;
        try {
          let result = await postImage(petBase, sheet, ac.signal, ffmpegPath, target);
          // 刚重置出来的新 CodeBuddy 会话第一轮可能只发工具调用、没有正文（pet 回“模型未返回文本”）。
          // 这一轮之后工具结果已经进历史，重发一次通常就能正常出短评。
          if (retryFirstReply && target.provider === 'acp' && !result.skipped) {
            let parsed;
            try { parsed = JSON.parse(result.body); } catch { /* 非 JSON 不重试 */ }
            if (parsed && parsed.ok === false && String(parsed.message || '').includes('模型未返回文本')) {
              log(`pet=${target.id} session ${sessionAction === 'reset' ? 'reset' : 'compact'}: first reply empty, retry once`);
              await new Promise((resolve) => setTimeout(resolve, 1200));
              if (ac.signal.aborted || !canRun()) break;
              result = await postImage(petBase, sheet, ac.signal, ffmpegPath, target);
            }
          }
          if (result.skipped) {
            // 所有宠物共用同一张图；放不下就整轮跳过，不进退避。
            log(`SKIP pet=${target.id} sheet@${sheet.at}s why=${sheet.why} (attachment over ${PET_MAX_B64} b64 chars)`);
            break;
          }
          // dsh-pet 的 /chat 用 okResult/failResult 包装，成功与失败都是 HTTP 200，
          // 区别只在 body 的 ok 字段。这里必须解 body，否则限流/超时会被当成成功继续喂图。
          let bodyOk = true;
          try {
            const parsed = JSON.parse(result.body);
            if (parsed && parsed.ok === false) bodyOk = false;
          } catch { /* 非 JSON 无法判断，按成功处理（pet 正常返回都是 JSON） */ }
          if (result.status >= 200 && result.status < 300 && bodyOk) {
            anyOk = true;
            petOk(target.id);
            log(`OK pet=${target.id} status=${result.status} sheet@${sheet.at}s why=${sheet.why} :: ${result.body.slice(0, 160)}`);
            try { appendFileSync(WATCH_LOG, `${new Date().toISOString()} OK pet=${target.id} ${result.body}\n`, 'utf8'); } catch { /* ignore */ }
          } else if (result.status === 429 || result.status >= 500) {
            petBackoffFor(target.id, `THROTTLE status=${result.status}`);
          } else if (result.status >= 200 && result.status < 300 && !bodyOk) {
            petBackoffFor(target.id, `SOFT-FAIL body.ok=false :: ${result.body.slice(0, 160)}`);
            try { appendFileSync(WATCH_LOG, `${new Date().toISOString()} SOFT-FAIL pet=${target.id} ${result.body}\n`, 'utf8'); } catch { /* ignore */ }
          } else {
            petBackoffFor(target.id, `FAIL status=${result.status} :: ${result.body.slice(0, 200)}`);
          }
        } catch (e) {
          if (e?.name === 'AbortError') {
            if (dshFocused) log('drain aborted (DSH focused)');
            break;
          }
          petBackoffFor(target.id, `ERR ${e.message}`);
        }
      }
      if (anyOk) lastSentAt = Date.now();
    } finally { inflight = false; drainAbort = null; }
  }

  let inTick = false;
  async function tick() {
    if (disposed || inTick) return;
    inTick = true;
    try {
      const now = Date.now();
      if (pauseOnFocus) setFocused(focusState());
      const pet = (now - lastPetCheck >= 2000) ? await probePet(ctx, webServer) : null;
      if (pet) {
        lastPetCheck = Date.now();
        if (pet.up && pet.base) petBase = pet.base;
        if (pet.up !== petAlive) {
          petAlive = pet.up;
          if (pet.up) {
            // 只在上线这一刻读一次重端点，刷新宠物目录/人设
            const catalog = await readPetCatalog(pet.base);
            if (catalog) petCatalog = catalog;
            if (canRun()) { log('pet ONLINE → start'); startCapture(); void startListen(); }
            else log('pet ONLINE → held (DSH focused)');
          } else { log('pet OFFLINE → stop'); stopCapture(); stopListen('pet offline'); }
        }
      }
      // 失焦期间 DSH 聚焦已暂停抓屏，这里直接返回，不再取帧/喂图
      if (!canRun() || !captureOn) return;
      try {
        const s = pipeline.take();
        if (s) {
          // 把与这张图集同期的台词附上，时间窗与 see-now runner 的 attachLines 一致
          if (listener) {
            try {
              const to = s.wallTo ?? Date.now();
              const from = lastWallTo || Math.min(s.wallFrom ?? to, to - 20_000);
              const got = listener.between(from - 400, to + 800, { maxChars: 600 });
              if (to > lastWallTo) lastWallTo = to;
              if (got && got.length) s.lines = got;
            } catch (e) { log(`listen between ERR: ${e.message}`); }
          }
          pendingSheet = s;
        }
      } catch (e) { log(`take ERR: ${e.message}`); }
      void drain();
    } finally { inTick = false; }
  }

  // 初始化：先读焦点与 pet 状态，再决定是否启动；最后才注册定时器，避免首个 tick 竞态。
  if (pauseOnFocus) dshFocused = focusState();
  const init = await probePet(ctx, webServer);
  petAlive = init.up;
  if (init.up) {
    petBase = init.base;
    const catalog = await readPetCatalog(init.base);   // 初始化读一次目录
    if (catalog) petCatalog = catalog;
  }
  lastPetCheck = Date.now();
  log(`initial pet: ${petAlive ? 'ONLINE' : 'OFFLINE'} dshFocused=${dshFocused}`);
  if (canRun()) { startCapture(); void startListen(); }
  const ticker = setInterval(() => { void tick(); }, 1000);

  return () => {
    if (disposed) return;
    disposed = true;
    log('dispose: cleaning up');
    clearInterval(ticker);
    clearTimeout(restartTimer);
    try { drainAbort?.abort(); } catch { /* ignore */ }
    stopListen('dispose');
    stopCapture();
  };
}

export default apply;

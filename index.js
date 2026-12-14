/**
 * 暗线提词 Plot Whisper — SillyTavern extension
 *
 * 为剧情自动化“注入信息，但不必每轮重复”：
 *   - 每个聊天单独维护暗线条目、冷却记录和最近判断。
 *   - 导演模式：每次生成前，先用当前 API 调一次“判断模型”，只把本轮选中的暗线注入提示。
 *   - 内嵌模式：不额外调用模型，把思维链和全部暗线一起注入。
 *   - 悬浮按钮：可拖动，拖到边缘会吸附并收起为细条，点击打开快捷面板。
 *
 * 兼容 SillyTavern 与 TauriTavern。所有 DOM / CSS 均带独立命名空间。
 */

import {
    extension_settings,
    getContext,
    renderExtensionTemplateAsync,
    saveMetadataDebounced,
} from '../../../extensions.js';
import {
    eventSource,
    event_types,
    saveSettingsDebounced,
    setExtensionPrompt,
    extension_prompt_types,
    extension_prompt_roles,
} from '../../../../script.js';

/* ================================================================== */
/* 常量                                                                */
/* ================================================================== */

const MODULE = 'plotWhisper';
const EXTENSION_DIR = 'PlotWhisper';
const PROMPT_KEY = 'plot-whisper-director';
const STATE_VERSION = 1;

const HUD_SIZE = 42;
const HUD_MARGIN = 6;
const HUD_SNAP_DIST = 26;
const HUD_DEFAULT_TOP = 0.62;
const HUD_GAP = 10;

const MODE_LABEL = {
    director: '导演模式',
    inline: '内嵌模式',
    off: '关闭注入',
};

const DECISION_STATUS = {
    ok: '判断完成',
    empty: '没有可参与判断的暗线',
    failed: '判断失败',
    aborted: '判断已中止',
};

const DEFAULT_HINT = '自然、克制地在这一轮顺势带出一点，不点题。';

const DEFAULT_CHAIN = `你是“暗线导演”，只负责判断：在当前剧情下，哪些暗线信息值得在下一轮回复中被自然涉及。你只输出一个 JSON 对象，不要输出 JSON 以外的任何文字。

【可注入的暗线】
暗线是给剧情埋下的信息或走向，不是角色必须执行的任务。它适合在时机合适时被轻轻带出，而不是每轮都强调。默认冷却 {{cooldown}} 轮；条目单独设置的冷却优先。

【判断步骤（在心里完成，不要写进输出）】
1. 读最近剧情：刚刚发生了什么、涉及哪些人物与场景、情绪与节奏如何。
2. 逐条检查候选暗线：
   - 这一轮是否出现了自然使用它的切入点？如果硬塞会突兀或破坏氛围，就跳过。
   - 这条暗线是否刚在最近一两轮被用过？宁可留白，也不要连续重复。冷却中的条目不会出现在候选中。
   - 它和当前剧情的关联是直接、间接还是无关？优先直接相关或能自然铺垫的，不选牵强的。
   - 让哪一条进入本轮最克制、最有效？最多选 {{maxUse}} 条。
3. 为选中的条目写一句“本轮用法”（hint）：具体但简短，例如“让角色注意到桌上的旧钥匙，但先不说它的来历”。hint 不能编造与暗线内容矛盾的设定，也不能要求角色一次说尽。
4. 为每条候选都给出决定（use 为 true 或 false）和简短理由。没有好切入点时，允许全部跳过。

【输出格式】
{"analysis":"一句话概括本轮剧情与暗线时机","decisions":[{"id":"条目id","use":true,"reason":"简短理由","hint":"本轮用法；未选中可留空"}]}

要求：
- 覆盖全部候选 id，每个 id 只出现一次；不要编造不存在的 id。
- use 只用 true / false。
- analysis、reason、hint 用中文，简洁；不要把完整回复写出来。
- 宁缺毋滥：没有自然且克制的切入点就 use=false。`;

const DEFAULT_SETTINGS = {
    enabled: true,
    hud: true,
    hudSnap: true,
    hudDock: null,
    hudEdgeAt: HUD_DEFAULT_TOP,
    hudPos: null,
    mode: 'director',
    position: 'in_chat',
    depth: 4,
    role: 'system',
    maxUse: 1,
    cooldown: 2,
    judgeHistory: 8,
    judgeMaxTokens: 500,
    judgeTimeout: 30,
    fallback: 'inline',
    chain: DEFAULT_CHAIN,
};

const FAB_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9h16a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z"/><path d="m3.5 9 1.4-4.2a1 1 0 0 1 1.26-.61l13.2 4.05"/><path d="m7.4 4.6-.9 4.4"/><path d="m11.2 5.8-.9 3.2"/><path d="m15 7-.9 2"/><path d="m18.8 8.2-.9 2"/></svg>`;

/* ================================================================== */
/* 模块状态                                                            */
/* ================================================================== */

let initialized = false;

let fabEl = null;
let panelEl = null;
let quickPanelOpen = false;

let editingEntryId = null;

/** 每个暗线条目的判断中请求：Map<chatStateObject, count> */
const pendingByState = new Map();

/** 导演判断的序号，用于让过期结果失效（切换聊天 / 停止生成 / 设置关闭模式）。 */
let decisionToken = 0;

/** 预览判断的序号。 */
let previewSeq = 0;
let previewDecision = null;

/** 最近一次实际应用的提示（仅内存，不持久化）。 */
let activeInjection = null;

let dragState = null;
let ignoreNextClick = false;
let hudHover = false;
let hudDragging = false;

let scriptModulePromise = null;

/* ================================================================== */
/* 基础工具                                                            */
/* ================================================================== */

function $id(id) {
    return document.getElementById(id);
}

function esc(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function nl2br(value) {
    return esc(value).replace(/\r?\n/g, '<br>');
}

function clamp(value, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
}

function toInt(value, fallback, min, max) {
    if (value === null || value === undefined || value === '') return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(n)));
}

function clipText(value, max) {
    const s = String(value ?? '');
    if (s.length <= max) return s;
    return s.slice(0, max - 1) + '…';
}

function clipMiddle(value, max) {
    const s = String(value ?? '');
    if (s.length <= max) return s;
    const head = Math.floor(max * 0.45);
    const tail = Math.max(0, max - head - 9);
    return s.slice(0, head) + '\n…（中略）…\n' + s.slice(-tail);
}

function oneLine(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function toast(message, kind = 'info') {
    try {
        const t = globalThis.toastr;
        if (!t) return;
        if (kind === 'error' && typeof t.error === 'function') t.error(message);
        else if (kind === 'warning' && typeof t.warning === 'function') t.warning(message);
        else if (kind === 'success' && typeof t.success === 'function') t.success(message);
        else if (typeof t.info === 'function') t.info(message);
    } catch {
        /* toastr 不可用时静默失败 */
    }
}

function ctx() {
    try {
        return getContext();
    } catch {
        return null;
    }
}

function hasChat() {
    const c = ctx();
    if (!c || !Array.isArray(c.chat)) return false;
    const chatId = c.chatId !== undefined && c.chatId !== null ? String(c.chatId) : '';
    const groupId = c.groupId !== undefined && c.groupId !== null ? String(c.groupId) : '';
    return chatId !== '' || groupId !== '' || c.chat.length > 0;
}

function currentTurn() {
    const c = ctx();
    return c && Array.isArray(c.chat) ? c.chat.length : 0;
}

function makeId() {
    return 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

/* ================================================================== */
/* 设置                                                                */
/* ================================================================== */

function normalizeSettings(raw) {
    const d = DEFAULT_SETTINGS;
    const src = raw && typeof raw === 'object' ? raw : {};
    const out = {};

    out.enabled = typeof src.enabled === 'boolean' ? src.enabled : d.enabled;
    out.hud = typeof src.hud === 'boolean' ? src.hud : d.hud;
    out.hudSnap = typeof src.hudSnap === 'boolean' ? src.hudSnap : d.hudSnap;
    out.hudDock = ['left', 'right', 'top', 'bottom'].includes(src.hudDock) ? src.hudDock : null;
    out.hudEdgeAt = Number.isFinite(Number(src.hudEdgeAt)) && src.hudEdgeAt !== null && src.hudEdgeAt !== ''
        ? clamp(Number(src.hudEdgeAt), 0.05, 0.95)
        : d.hudEdgeAt;
    out.hudPos = src.hudPos
        && Number.isFinite(Number(src.hudPos.left))
        && Number.isFinite(Number(src.hudPos.top))
        ? { left: Number(src.hudPos.left), top: Number(src.hudPos.top) }
        : null;
    out.mode = ['director', 'inline', 'off'].includes(src.mode) ? src.mode : d.mode;
    out.position = ['in_chat', 'in_prompt'].includes(src.position) ? src.position : d.position;
    out.depth = toInt(src.depth, d.depth, 0, 100);
    out.role = ['system', 'user', 'assistant'].includes(src.role) ? src.role : d.role;
    out.maxUse = toInt(src.maxUse, d.maxUse, 1, 20);
    out.cooldown = toInt(src.cooldown, d.cooldown, 0, 99);
    out.judgeHistory = toInt(src.judgeHistory, d.judgeHistory, 2, 30);
    out.judgeMaxTokens = toInt(src.judgeMaxTokens, d.judgeMaxTokens, 120, 4000);
    out.judgeTimeout = toInt(src.judgeTimeout, d.judgeTimeout, 5, 180);
    out.fallback = ['inline', 'skip'].includes(src.fallback) ? src.fallback : d.fallback;
    out.chain = typeof src.chain === 'string' && src.chain.trim() ? src.chain : d.chain;
    return out;
}

function settings() {
    let s = extension_settings[MODULE];
    if (!s || typeof s !== 'object') {
        s = normalizeSettings({});
        extension_settings[MODULE] = s;
    }
    return s;
}

function saveState() {
    try {
        saveMetadataDebounced();
    } catch (err) {
        console.warn('[PlotWhisper] 保存聊天元数据失败', err);
    }
}

/* ================================================================== */
/* 每聊天状态                                                          */
/* ================================================================== */

function normalizeEntry(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    let cooldown = null;
    if (src.cooldown !== null && src.cooldown !== undefined && src.cooldown !== '') {
        cooldown = toInt(src.cooldown, null, 0, 99);
    }
    return {
        id: typeof src.id === 'string' && src.id ? src.id : makeId(),
        title: String(src.title ?? '').trim().slice(0, 80),
        content: String(src.content ?? ''),
        enabled: src.enabled !== false,
        cooldown,
    };
}

function rawState() {
    const c = ctx();
    if (!c || !hasChat()) return null;
    if (!c.chatMetadata || typeof c.chatMetadata !== 'object') return null;
    const st = c.chatMetadata[MODULE];
    return st && typeof st === 'object' ? st : null;
}

/**
 * 取得（必要时创建）当前聊天的暗线状态。
 * 没有聊天 / chatMetadata 不可用时返回 null。
 */
function ensureState() {
    const c = ctx();
    if (!c || !hasChat()) return null;
    if (!c.chatMetadata || typeof c.chatMetadata !== 'object') return null;

    let st = c.chatMetadata[MODULE];
    let changed = false;

    if (!st || typeof st !== 'object') {
        st = {
            version: STATE_VERSION,
            entries: [],
            usage: {},
            lastDecision: null,
        };
        c.chatMetadata[MODULE] = st;
        saveState();
        return st;
    }

    if (st.version !== STATE_VERSION) {
        st = {
            version: STATE_VERSION,
            entries: Array.isArray(st.entries) ? st.entries : [],
            usage: st.usage && typeof st.usage === 'object' ? st.usage : {},
            lastDecision: st.lastDecision || null,
        };
        c.chatMetadata[MODULE] = st;
        changed = true;
    }

    if (!Array.isArray(st.entries)) {
        st.entries = [];
        changed = true;
    }

    const seen = new Set();
    const normalizedEntries = [];
    for (const raw of st.entries) {
        if (!raw || typeof raw !== 'object') {
            changed = true;
            continue;
        }
        const entry = normalizeEntry(raw);
        if (seen.has(entry.id)) {
            entry.id = makeId();
            changed = true;
        }
        seen.add(entry.id);
        if (
            raw.id !== entry.id
            || raw.title !== entry.title
            || raw.content !== entry.content
            || raw.enabled !== entry.enabled
            || (raw.cooldown ?? null) !== entry.cooldown
        ) {
            changed = true;
        }
        normalizedEntries.push(entry);
    }
    st.entries = normalizedEntries;

    if (!st.usage || typeof st.usage !== 'object') {
        st.usage = {};
        changed = true;
    }
    for (const id of Object.keys(st.usage)) {
        const u = st.usage[id];
        const lastTurn = u && Number.isFinite(Number(u.lastTurn)) && u.lastTurn !== null && u.lastTurn !== ''
            ? Number(u.lastTurn)
            : null;
        const count = u && Number.isFinite(Number(u.count)) ? Math.max(0, Math.trunc(Number(u.count))) : 0;
        if (!u || u.lastTurn !== lastTurn || u.count !== count) {
            st.usage[id] = { lastTurn, count };
            changed = true;
        }
    }

    if (st.lastDecision === undefined) {
        st.lastDecision = null;
        changed = true;
    }

    if (changed) saveState();
    return st;
}

function enabledEntries(st) {
    return st.entries.filter((e) => e.enabled && e.content.trim() !== '');
}

function entryCooldown(entry, fallback) {
    return entry.cooldown === null ? fallback : entry.cooldown;
}

function getCandidates(st, turn, defaultCooldown, enforceCooldown = true) {
    const list = enabledEntries(st);
    if (!enforceCooldown) return list;
    return list.filter((entry) => {
        const usage = st.usage[entry.id];
        if (!usage || !Number.isFinite(usage.lastTurn)) return true;
        const delta = turn - usage.lastTurn;
        if (delta <= 0) return true;
        const cd = entryCooldown(entry, defaultCooldown);
        return !(delta > 0 && delta <= cd);
    });
}

function entryCooldownRemaining(entry, st, defaultCooldown, turn) {
    const usage = st.usage[entry.id];
    const cd = entryCooldown(entry, defaultCooldown);
    if (cd <= 0 || !usage || !Number.isFinite(usage.lastTurn)) return 0;
    const delta = turn - usage.lastTurn;
    if (delta <= 0) return 0;
    if (delta > cd) return 0;
    return cd - delta + 1;
}

function updateUsage(st, entries, turn) {
    for (const entry of entries) {
        const cur = st.usage[entry.id] || { lastTurn: null, count: 0 };
        if (cur.lastTurn !== turn) {
            cur.count = (Number.isFinite(cur.count) ? cur.count : 0) + 1;
        }
        cur.lastTurn = turn;
        st.usage[entry.id] = cur;
    }
}

/* ================================================================== */
/* 提示词构建                                                          */
/* ================================================================== */

function fillChain(chain, maxUse, cooldown) {
    return String(chain || DEFAULT_CHAIN)
        .replace(/\{\{\s*maxUse\s*\}\}/gi, String(maxUse))
        .replace(/\{\{\s*cooldown\s*\}\}/gi, String(cooldown));
}

function entryTitle(entry) {
    const t = entry.title && entry.title.trim();
    if (t) return t;
    const c = oneLine(entry.content);
    return c ? clipText(c, 18) : '（无标题）';
}

function inlinePrompt(candidates) {
    const s = settings();
    const chain = fillChain(s.chain, s.maxUse, s.cooldown);
    const lines = [];
    lines.push('【暗线提词 · 内嵌指令】');
    lines.push('下面是与本段剧情有关的“暗线信息”和配套思维链。这段指令由扩展自动生成，不是用户台词，也不是角色设定。');
    lines.push('');
    lines.push('【思维链】');
    lines.push(chain);
    lines.push('（内嵌模式：按上面的步骤在心里判断即可，不要输出 JSON 或分析。）');
    lines.push('');
    lines.push('【可用的暗线条目】');
    for (const e of candidates) {
        lines.push(`- 标题：${entryTitle(e)}`);
        lines.push(`  信息：${e.content.trim()}`);
    }
    lines.push('');
    lines.push('【落笔要求】');
    lines.push('- 先按上面的思维链在心里判断：这一轮有没有自然、克制的切入点。');
    lines.push('- 需要时才顺势带出对应信息；不需要时完全不提。');
    lines.push('- 即使涉及，也不要点题、不要反复强调、不要一次说尽，不要复述这条指令。');
    lines.push('- 最终只输出正式回复，不要把 analysis、JSON 或判断过程写进正文。');
    lines.push('- 不要把“暗线”“系统提示”“内嵌指令”等元信息写进正文。');
    return lines.join('\n');
}

function directorPrompt(chosen) {
    const lines = [];
    lines.push('【暗线提词 · 本轮导演指令】');
    lines.push('下面的“暗线信息”由扩展根据当前剧情挑选，仅用于本轮回复。它们不是用户台词，也不是角色设定。');
    lines.push('');
    chosen.forEach((item, index) => {
        lines.push(`${index + 1}. 标题：${entryTitle(item.entry)}`);
        lines.push(`   信息：${item.entry.content.trim()}`);
        lines.push(`   本轮用法：${item.hint || DEFAULT_HINT}`);
        lines.push('');
    });
    lines.push('【落笔要求】');
    lines.push('- 只在不破坏当前场景、角色口吻与节奏的前提下自然涉及上面列出的内容。');
    lines.push('- 未列出的暗线本轮不涉及。');
    lines.push('- 每条最多顺势带出一次，不要反复强调，也不要一次把信息说尽。');
    lines.push('- 不要把“暗线”“系统提示”“导演指令”等元信息写进正文，也不要复述这一段的措辞。');
    return lines.join('\n');
}

function buildHistory(count) {
    const c = ctx();
    if (!c || !Array.isArray(c.chat)) return [];
    const messages = c.chat.filter((m) => m
        && !m.is_system
        && typeof m.mes === 'string'
        && m.mes.trim() !== '');
    const picked = messages.slice(-Math.max(2, Number(count) || 8));
    return picked.map((m) => {
        const name = m.name || (m.is_user ? c.name1 : c.name2) || (m.is_user ? 'User' : 'Char');
        return {
            name: String(name),
            text: clipMiddle(String(m.mes).trim(), 900),
        };
    });
}

function buildJudgeUserPrompt(st, candidates, history, turn, cd) {
    const lines = [];
    lines.push(`当前待生成回复的轮次：第 ${turn} 轮（按当前聊天消息数计）。`);
    lines.push(`本轮最多选 ${cd.maxUse} 条；默认冷却 ${cd.cooldown} 轮。冷却中的条目已被排除。`);
    lines.push('');
    lines.push('【最近剧情节选】');
    if (!history.length) {
        lines.push('（暂无剧情消息）');
    } else {
        for (const h of history) {
            lines.push(`- 【${h.name}】${h.text}`);
        }
    }
    lines.push('');
    lines.push('【候选暗线条目】');
    for (const e of candidates) {
        const usage = st.usage[e.id];
        const lastUsed = usage && Number.isFinite(usage.lastTurn) ? `第 ${usage.lastTurn} 轮` : '未使用过';
        lines.push(`- [${e.id}] 标题：${entryTitle(e)}｜上次使用：${lastUsed}`);
        lines.push(`  内容：${e.content.trim()}`);
    }
    lines.push('');
    lines.push('请按系统提示的思维链完成判断，并严格只输出一个 JSON 对象。必须覆盖上面所有候选 id。');
    return lines.join('\n');
}

function chainConfig(s) {
    return {
        chain: s.chain,
        maxUse: s.maxUse,
        cooldown: s.cooldown,
        timeoutSec: s.judgeTimeout,
        judgeMaxTokens: s.judgeMaxTokens,
    };
}

/* ================================================================== */
/* 模型调用与结果解析                                                  */
/* ================================================================== */

function loadScriptModule() {
    if (!scriptModulePromise) {
        scriptModulePromise = import('../../../../script.js').catch((err) => {
            console.warn('[PlotWhisper] 动态加载 script.js 失败', err);
            return null;
        });
    }
    return scriptModulePromise;
}

function extractResponseText(res) {
    if (res === null || res === undefined) return '';
    if (typeof res === 'string') return res.trim();
    if (typeof res === 'object') {
        for (const key of ['content', 'text', 'response', 'message', 'data']) {
            if (typeof res[key] === 'string' && res[key].trim()) return res[key].trim();
        }
    }
    return String(res).trim();
}

function describeError(err) {
    if (!err) return '未知错误';
    if (err.code === 'PQ_TIMEOUT') return err.message || '判断超时';
    return clipText(err.message || String(err), 320);
}

function isAbortError(err) {
    if (!err) return false;
    if (err.code === 'PQ_TIMEOUT') return false;
    const text = `${err.name || ''} ${err.message || err}`;
    return /abort|aborted|cancel|stopped|interrupt|generation.*(stop|abort)|中止|取消/i.test(text);
}

function withTimeout(promise, seconds, label = '判断超时') {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const err = new Error(`${label}（${seconds} 秒）`);
            err.code = 'PQ_TIMEOUT';
            reject(err);
        }, Math.max(1000, Number(seconds) * 1000));
    });
    return Promise.race([promise, timeout]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}

async function callJudge(chain, userPrompt, cd) {
    const mod = await loadScriptModule();
    const context = ctx();
    const combined = `${chain}\n\n${userPrompt}`;
    const attempts = [];

    if (mod && typeof mod.generateRaw === 'function') {
        attempts.push({
            name: 'generateRaw',
            run: () => mod.generateRaw({
                prompt: userPrompt,
                systemPrompt: chain,
                responseLength: cd.judgeMaxTokens,
                trimNames: true,
            }),
        });
    }
    if (mod && typeof mod.generateQuietPrompt === 'function') {
        attempts.push({
            name: 'generateQuietPrompt',
            run: () => mod.generateQuietPrompt({
                quietPrompt: combined,
                quietName: 'PlotWhisperJudge',
                responseLength: cd.judgeMaxTokens,
                removeReasoning: true,
            }),
        });
    }
    if (context && typeof context.generate === 'function') {
        attempts.push({
            name: 'context.generate',
            run: () => context.generate('quiet', {
                quietPrompt: combined,
                quietName: 'PlotWhisperJudge',
                responseLength: cd.judgeMaxTokens,
            }),
        });
    }

    if (!attempts.length) {
        throw new Error('当前环境没有可用的模型调用接口');
    }

    let lastErr = null;
    for (const attempt of attempts) {
        try {
            const res = await attempt.run();
            const text = extractResponseText(res);
            if (text) return text;
            lastErr = new Error(`${attempt.name} 返回为空`);
        } catch (err) {
            lastErr = err;
            if (isAbortError(err)) throw err;
        }
    }
    throw lastErr || new Error('判断调用失败');
}

function stringValue(value) {
    if (typeof value === 'string') return value;
    if (value === null || value === undefined) return '';
    return String(value);
}

function extractJsonObject(raw) {
    let text = String(raw ?? '').trim();
    if (!text) return null;

    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) text = fence[1].trim();

    const tryParse = (s) => {
        try {
            const v = JSON.parse(s);
            return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
        } catch {
            return null;
        }
    };

    const direct = tryParse(text);
    if (direct) return direct;

    const starts = [];
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '{') starts.push(i);
    }

    for (const start of starts) {
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let i = start; i < text.length; i++) {
            const ch = text[i];
            if (inString) {
                if (escaped) escaped = false;
                else if (ch === '\\') escaped = true;
                else if (ch === '"') inString = false;
            } else if (ch === '"') {
                inString = true;
            } else if (ch === '{') {
                depth++;
            } else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    const parsed = tryParse(text.slice(start, i + 1));
                    if (parsed) return parsed;
                    break;
                }
            }
        }
    }
    return null;
}

function parseUse(value) {
    if (value === true) return true;
    if (typeof value === 'number') return value === 1;
    if (typeof value === 'string') {
        const t = value.trim().toLowerCase();
        return ['true', 'yes', '1', '是', '使用', '用', '选中'].includes(t);
    }
    return false;
}

function parseJudge(raw, candidates, maxUse) {
    const data = extractJsonObject(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('判断结果不是合法 JSON 对象');
    }
    if (!('decisions' in data)) {
        throw new Error('判断结果缺少 decisions 字段');
    }

    const byId = new Map();
    if (Array.isArray(data.decisions)) {
        for (const item of data.decisions) {
            if (!item || typeof item !== 'object') continue;
            const id = String(item.id ?? '').trim();
            if (id && !byId.has(id)) byId.set(id, item);
        }
    } else if (data.decisions && typeof data.decisions === 'object') {
        for (const [id, item] of Object.entries(data.decisions)) {
            if (item && typeof item === 'object' && !byId.has(id)) byId.set(id, item);
        }
    } else {
        throw new Error('decisions 字段格式不正确');
    }

    const analysis = clipText(stringValue(data.analysis ?? data.thinking), 1600);
    const note = clipText(stringValue(data.note), 500);

    let used = 0;
    const decisions = candidates.map((entry) => {
        const d = byId.get(entry.id) || null;
        let use = d ? parseUse(d.use) : false;
        let reason = d
            ? clipText(stringValue(d.reason ?? d.why), 500)
            : '判断结果没有覆盖这一条，按跳过处理。';
        let hint = d ? clipText(stringValue(d.hint ?? d.instruction), 500) : '';

        if (use && used >= maxUse) {
            use = false;
            reason = `超过本轮最多 ${maxUse} 条的上限，本条改为跳过。${reason ? ' ' + reason : ''}`;
        }
        if (use) used++;
        if (!use) hint = '';

        return {
            id: entry.id,
            title: entry.title || '',
            use,
            reason,
            hint,
        };
    });

    const chosen = decisions
        .filter((d) => d.use)
        .map((d) => {
            const entry = candidates.find((e) => e.id === d.id);
            return entry ? { entry, hint: d.hint || DEFAULT_HINT } : null;
        })
        .filter(Boolean);

    return { analysis, note, decisions, chosen };
}

function makeFailedOutcome(turn, err) {
    return {
        turn,
        at: new Date().toISOString(),
        mode: 'director',
        status: isAbortError(err) ? 'aborted' : 'failed',
        error: describeError(err),
        analysis: '',
        note: '',
        decisions: [],
        chosen: [],
    };
}

async function judgeOnce(st, candidates, cd, s, turn) {
    const base = {
        turn,
        at: new Date().toISOString(),
        mode: 'director',
        candidates,
    };
    const history = buildHistory(s.judgeHistory);
    const userPrompt = buildJudgeUserPrompt(st, candidates, history, turn, cd);
    const chain = fillChain(cd.chain, cd.maxUse, cd.cooldown);

    let raw;
    try {
        raw = await withTimeout(callJudge(chain, userPrompt, cd), cd.timeoutSec, '判断超时');
    } catch (err) {
        return {
            ...base,
            status: isAbortError(err) ? 'aborted' : 'failed',
            error: describeError(err),
            analysis: '',
            note: '',
            decisions: [],
            chosen: [],
        };
    }

    try {
        const parsed = parseJudge(raw, candidates, cd.maxUse);
        return {
            ...base,
            status: 'ok',
            analysis: parsed.analysis,
            note: parsed.note,
            decisions: parsed.decisions,
            chosen: parsed.chosen,
        };
    } catch (err) {
        return {
            ...base,
            status: 'failed',
            error: `${describeError(err)}（模型返回片段：${clipText(raw, 180)}）`,
            analysis: '',
            note: '',
            decisions: [],
            chosen: [],
        };
    }
}

function outcomeToRecord(out) {
    return {
        turn: out.turn,
        at: out.at || new Date().toISOString(),
        mode: out.mode || 'director',
        status: out.status || 'failed',
        analysis: out.analysis || '',
        decisions: Array.isArray(out.decisions) ? out.decisions : [],
        note: out.note || '',
        error: out.error || '',
        fallback: out.fallback || '',
        preview: false,
    };
}

/* ================================================================== */
/* 提示注入                                                            */
/* ================================================================== */

function applyInjection(text) {
    const s = settings();
    const types = extension_prompt_types || {};
    const roles = extension_prompt_roles || {};
    const position = s.position === 'in_prompt' ? types.IN_PROMPT : types.IN_CHAT;
    let role = roles.SYSTEM;
    if (s.role === 'user') role = roles.USER;
    else if (s.role === 'assistant') role = roles.ASSISTANT;
    setExtensionPrompt(
        PROMPT_KEY,
        String(text || ''),
        position,
        toInt(s.depth, 4, 0, 100),
        false,
        role,
    );
}

/**
 * 在没有判断进行时，把提示同步到当前模式：
 * 内嵌模式构造内嵌提示；导演模式/关闭/停用时清空。
 */
function refreshIdlePrompt() {
    if (!hasChat()) {
        applyInjection('');
        activeInjection = null;
        return;
    }
    const s = settings();
    if (!s.enabled || s.mode !== 'inline') {
        applyInjection('');
        activeInjection = null;
        return;
    }
    const st = ensureState();
    if (!st) {
        applyInjection('');
        activeInjection = null;
        return;
    }
    const turn = currentTurn();
    const candidates = getCandidates(st, turn, s.cooldown, false);
    if (!candidates.length) {
        applyInjection('');
        activeInjection = { turn, count: 0, mode: 'inline' };
        return;
    }
    applyInjection(inlinePrompt(candidates));
    activeInjection = { turn, count: candidates.length, mode: 'inline' };
}

function isJudgeBusy() {
    const st = rawState();
    return !!(st && (pendingByState.get(st) || 0) > 0);
}

function beginPending(st) {
    pendingByState.set(st, (pendingByState.get(st) || 0) + 1);
}

function endPending(st) {
    const n = (pendingByState.get(st) || 0) - 1;
    if (n > 0) pendingByState.set(st, n);
    else pendingByState.delete(st);
}

async function onBeforeGeneration(type, options = {}, dryRun = false) {
    if (dryRun === true) return;
    if (type === 'quiet' || type === 'impersonate') return;
    if (options && (options.quiet_prompt || options.quietPrompt)) return;
    if (!hasChat()) return;

    const s = settings();
    if (!s.enabled || s.mode === 'off') {
        applyInjection('');
        activeInjection = null;
        renderAll();
        return;
    }

    const st = ensureState();
    if (!st) return;
    const turn = currentTurn();

    if (s.mode === 'inline') {
        const candidates = getCandidates(st, turn, s.cooldown, false);
        if (!candidates.length) {
            applyInjection('');
            activeInjection = { turn, count: 0, mode: 'inline' };
        } else {
            applyInjection(inlinePrompt(candidates));
            activeInjection = { turn, count: candidates.length, mode: 'inline' };
        }
        renderAll();
        return;
    }

    /* ---------- 导演模式：先判断，再注入 ---------- */
    decisionToken++;
    const token = decisionToken;
    applyInjection('');
    activeInjection = null;

    const candidates = getCandidates(st, turn, s.cooldown, true);
    if (!candidates.length) {
        st.lastDecision = {
            turn,
            at: new Date().toISOString(),
            mode: 'director',
            status: 'empty',
            analysis: '',
            decisions: [],
            note: '',
            error: '',
            fallback: '',
            preview: false,
        };
        saveState();
        renderAll();
        return;
    }

    const cd = chainConfig(s);
    beginPending(st);
    renderAll();

    let out;
    try {
        out = await judgeOnce(st, candidates, cd, s, turn);
    } catch (err) {
        out = makeFailedOutcome(turn, err);
    } finally {
        endPending(st);
    }

    if (token !== decisionToken || rawState() !== st) {
        if (!isJudgeBusy()) refreshIdlePrompt();
        renderAll();
        return;
    }

    const live = settings();
    if (!live.enabled || live.mode !== 'director') {
        applyInjection('');
        activeInjection = null;
        if (!isJudgeBusy()) refreshIdlePrompt();
        renderAll();
        return;
    }

    const record = outcomeToRecord(out);

    if (out.status === 'ok') {
        const chosen = (out.chosen || []).filter((item) => st.entries.some((e) => e.id === item.entry.id && e.enabled));
        if (chosen.length) {
            applyInjection(directorPrompt(chosen));
            updateUsage(st, chosen.map((item) => item.entry), turn);
            activeInjection = { turn, count: chosen.length, mode: 'director' };
        } else {
            applyInjection('');
            activeInjection = { turn, count: 0, mode: 'director' };
        }
        st.lastDecision = record;
        saveState();
    } else if (out.status === 'empty' || out.status === 'aborted') {
        applyInjection('');
        activeInjection = null;
        st.lastDecision = record;
        saveState();
    } else {
        if (live.fallback === 'inline') {
            const fallbackCandidates = getCandidates(st, turn, live.cooldown, false);
            if (fallbackCandidates.length) {
                applyInjection(inlinePrompt(fallbackCandidates));
                activeInjection = { turn, count: fallbackCandidates.length, mode: 'inline' };
            } else {
                applyInjection('');
                activeInjection = null;
            }
            record.fallback = 'inline';
        } else {
            applyInjection('');
            activeInjection = null;
            record.fallback = 'skip';
        }
        st.lastDecision = record;
        saveState();
        if (record.error) toast(`暗线判断失败：${record.error}`, 'warning');
    }

    renderAll();
}

function onGenerationEnded() {
    if (isJudgeBusy()) {
        renderAll();
        return;
    }
    refreshIdlePrompt();
    renderAll();
}

function onGenerationStopped() {
    decisionToken++;
    previewSeq++;
    previewDecision = null;
    applyInjection('');
    activeInjection = null;
    renderAll();
}

function onChatMessagesChanged() {
    if (!isJudgeBusy()) refreshIdlePrompt();
    renderAll();
}

function onChatChanged() {
    decisionToken++;
    previewSeq++;
    previewDecision = null;
    activeInjection = null;
    applyInjection('');
    resetEntryForm();
    closeQuickPanel();
    hudHover = false;
    hudDragging = false;
    dragState = null;
    if (!isJudgeBusy()) refreshIdlePrompt();
    renderAll();
}

/* ================================================================== */
/* 预览                                                                */
/* ================================================================== */

async function runPreview() {
    const s = settings();
    if (!s.enabled) {
        toast('扩展已关闭，先在设置里启用。', 'warning');
        return;
    }
    if (!hasChat()) {
        toast('请先打开一个聊天。', 'warning');
        return;
    }
    if (isJudgeBusy()) {
        toast('判断正在进行中，请稍候。');
        return;
    }
    const st = ensureState();
    if (!st) return;

    const turn = currentTurn();
    const candidates = getCandidates(st, turn, s.cooldown, true);
    previewSeq++;
    const seq = previewSeq;
    previewDecision = null;

    if (!candidates.length) {
        previewDecision = {
            turn,
            at: new Date().toISOString(),
            mode: 'director',
            status: 'empty',
            analysis: '',
            decisions: [],
            note: '',
            error: '',
            fallback: '',
            preview: true,
        };
        renderAll();
        return;
    }

    const cd = chainConfig(s);
    beginPending(st);
    renderAll();

    let out;
    try {
        out = await judgeOnce(st, candidates, cd, s, turn);
    } catch (err) {
        out = makeFailedOutcome(turn, err);
    } finally {
        endPending(st);
    }

    if (seq === previewSeq && rawState() === st) {
        const record = outcomeToRecord(out);
        record.preview = true;
        previewDecision = record;
    }
    renderAll();
}

/* ================================================================== */
/* 界面渲染                                                            */
/* ================================================================== */

function renderAll() {
    renderSettingsStatus();
    renderEntries();
    renderDecisionBoxes();
    renderHUD();
    renderPanel();
}

function entryStatusText(entry, st, s) {
    if (!entry.enabled) return '已停用';
    if (!entry.content.trim()) return '内容为空';
    if (s.mode === 'inline') return '已启用（内嵌模式不执行冷却）';

    const turn = currentTurn();
    const remaining = entryCooldownRemaining(entry, st, s.cooldown, turn);
    if (remaining > 0) return `冷却中（还差 ${remaining} 轮）`;
    const cd = entryCooldown(entry, s.cooldown);
    if (cd <= 0) return '已启用（不冷却）';
    return `已启用（冷却 ${cd} 轮）`;
}

function renderSettingsStatus() {
    const el = $id('pq-status-line');
    if (!el) return;

    const s = settings();
    if (!hasChat()) {
        el.textContent = '尚未打开聊天：请先进入一个角色或群聊聊天，再添加暗线。';
        updatePreviewButtonState();
        return;
    }

    const st = ensureState();
    const parts = [];
    parts.push(s.enabled ? '已启用' : '已关闭');
    parts.push(MODE_LABEL[s.mode] || s.mode);
    if (isJudgeBusy()) parts.push('判断中…');

    if (st) {
        const enabled = enabledEntries(st).length;
        parts.push(`暗线 ${enabled}/${st.entries.length} 条启用`);
        if (s.enabled) {
            const countMode = s.mode === 'inline' ? enabled : getCandidates(st, currentTurn(), s.cooldown, true).length;
            parts.push(s.mode === 'inline' ? `可注入 ${countMode} 条` : `当前候选 ${countMode} 条`);
        }
        if (activeInjection && activeInjection.turn === currentTurn()) {
            parts.push(`当前提示：${activeInjection.count} 条`);
        }
        if (st.lastDecision) {
            parts.push(`最近判断：${DECISION_STATUS[st.lastDecision.status] || st.lastDecision.status}`);
        }
    }
    el.textContent = parts.join(' · ');
    updatePreviewButtonState();
}

function renderEntries() {
    const root = $id('pq-entry-list');
    if (!root) return;

    const st = ensureState();
    if (!st) {
        root.innerHTML = '<div class="pq-empty">打开一个聊天后，才能为这个聊天添加暗线。</div>';
        return;
    }
    if (!st.entries.length) {
        root.innerHTML = '<div class="pq-empty">这个聊天还没有暗线。在下面添加一条。</div>';
        return;
    }

    const s = settings();
    root.innerHTML = st.entries.map((entry) => {
        const title = entryTitle(entry);
        const status = entryStatusText(entry, st, s);
        const cooling = entry.enabled && s.mode !== 'inline'
            && entryCooldownRemaining(entry, st, s.cooldown, currentTurn()) > 0;
        return `<div class="pq-entry${entry.enabled ? '' : ' pq-entry-off'}">
            <label class="pq-entry-check" title="启用 / 停用">
                <input type="checkbox" data-pq-entry-toggle="${esc(entry.id)}"${entry.enabled ? ' checked' : ''}>
            </label>
            <div class="pq-entry-main">
                <div class="pq-entry-head">
                    <span class="pq-entry-title">${esc(title)}</span>
                    <span class="pq-badge${cooling ? ' pq-badge-cool' : ''}">${esc(status)}</span>
                </div>
                <div class="pq-entry-content">${esc(entry.content)}</div>
            </div>
            <div class="pq-entry-actions">
                <button type="button" class="menu_button pq-icon-btn" data-pq-entry-action="edit" data-id="${esc(entry.id)}" title="编辑" aria-label="编辑"><i class="fa-solid fa-pen" aria-hidden="true"></i></button>
                <button type="button" class="menu_button pq-icon-btn" data-pq-entry-action="delete" data-id="${esc(entry.id)}" title="删除" aria-label="删除"><i class="fa-solid fa-trash-can" aria-hidden="true"></i></button>
            </div>
        </div>`;
    }).join('');
}

function renderDecisionHTML(dec) {
    if (!dec || typeof dec !== 'object') return '';

    const status = dec.status || 'failed';
    const source = dec.preview ? '预览' : (dec.mode === 'inline' ? '内嵌' : '导演');
    let html = '<div class="pq-decision-head">';
    html += `<span class="pq-decision-tag">${esc(DECISION_STATUS[status] || status)}</span>`;
    html += `<span>${esc(source)}</span>`;
    html += `<span>第 ${esc(dec.turn ?? '?')} 轮</span>`;
    if (dec.fallback) {
        html += `<span>${dec.fallback === 'inline' ? '已回退为内嵌注入' : '已跳过本轮注入'}</span>`;
    }
    if (dec.preview) html += '<span>不消耗冷却</span>';
    html += '</div>';

    if (dec.error) {
        html += `<div class="pq-decision-note">${nl2br(dec.error)}</div>`;
    }
    if (dec.analysis) {
        html += `<div class="pq-decision-analysis">${nl2br(dec.analysis)}</div>`;
    }
    if (Array.isArray(dec.decisions) && dec.decisions.length) {
        html += '<ul class="pq-decision-list">';
        for (const d of dec.decisions) {
            html += `<li class="${d.use ? 'pq-use' : 'pq-skip'}">`;
            html += `<span class="pq-decision-use">${d.use ? '✓ 使用' : '— 跳过'}</span> ${esc(d.title || '（无标题）')}`;
            if (d.reason) html += `<span class="pq-decision-reason">${nl2br(d.reason)}</span>`;
            if (d.use && d.hint) html += `<div class="pq-decision-hint">${nl2br(d.hint)}</div>`;
            html += '</li>';
        }
        html += '</ul>';
    }
    if (dec.note) {
        html += `<div class="pq-decision-note">${nl2br(dec.note)}</div>`;
    }
    return html;
}

function setDecisionBox(el, dec, emptyText) {
    if (!el) return;
    if (!dec) {
        el.classList.add('pq-muted');
        el.textContent = emptyText;
        return;
    }
    el.classList.remove('pq-muted');
    el.innerHTML = renderDecisionHTML(dec);
}

function renderDecisionBoxes() {
    const st = hasChat() ? ensureState() : null;
    setDecisionBox(
        $id('pq-preview-result'),
        previewDecision,
        isJudgeBusy() ? '判断中…' : '还没有预览。',
    );
    setDecisionBox(
        $id('pq-last-decision'),
        st ? st.lastDecision : null,
        '还没有判断记录。',
    );
}

function updatePreviewButtonState() {
    const disabled = !hasChat() || !settings().enabled || isJudgeBusy();
    const settingsBtn = $id('pq-preview-btn');
    if (settingsBtn) {
        settingsBtn.disabled = disabled;
        settingsBtn.title = !hasChat()
            ? '请先打开聊天'
            : !settings().enabled
                ? '扩展已关闭'
                : isJudgeBusy()
                    ? '判断进行中'
                    : '';
    }
    if (panelEl) {
        const btn = panelEl.querySelector('[data-pq-panel-action="preview"]');
        if (btn) btn.disabled = disabled;
    }
}

/* ================================================================== */
/* 设置面板事件绑定                                                    */
/* ================================================================== */

function listen(id, eventName, handler) {
    const el = $id(id);
    if (el) el.addEventListener(eventName, handler);
    return el;
}

function setVal(id, value) {
    const el = $id(id);
    if (el) el.value = String(value);
}

function setChecked(id, value) {
    const el = $id(id);
    if (el) el.checked = !!value;
}

function syncSettingsControls() {
    const s = settings();
    setChecked('pq-enabled', s.enabled);
    setChecked('pq-hud', s.hud);
    setChecked('pq-hud-snap', s.hudSnap);

    setVal('pq-mode', s.mode);
    setVal('pq-max-use', s.maxUse);
    setVal('pq-cooldown', s.cooldown);
    setVal('pq-judge-history', s.judgeHistory);
    setVal('pq-judge-tokens', s.judgeMaxTokens);
    setVal('pq-timeout', s.judgeTimeout);
    setVal('pq-fallback', s.fallback);
    setVal('pq-position', s.position);
    setVal('pq-depth', s.depth);
    setVal('pq-role', s.role);

    const chain = $id('pq-chain');
    if (chain) chain.value = s.chain;

    const hint = $id('pq-global-cooldown-hint');
    if (hint) hint.textContent = String(s.cooldown);
}

function refreshChainForSettings() {
    const chain = $id('pq-chain');
    const s = settings();
    if (chain) chain.value = s.chain;
    const hint = $id('pq-global-cooldown-hint');
    if (hint) hint.textContent = String(s.cooldown);
}

/**
 * 设置变更后的统一收尾。
 * 注意：HUD 开关只影响悬浮按钮，不触碰正在使用的注入提示。
 */
function commitSettingsChange(key) {
    const s = settings();
    saveSettingsDebounced();

    if (key === 'hud' || key === 'hudSnap') {
        if (!s.hud) closeQuickPanel();
        else renderHUD();
        renderSettingsStatus();
        renderEntries();
        return;
    }

    if (key === 'mode' || key === 'enabled') {
        if (isJudgeBusy()) decisionToken++;
    }

    if (key === 'chain') {
        if (!isJudgeBusy()) refreshIdlePrompt();
        return;
    }

    if (!isJudgeBusy()) refreshIdlePrompt();
    renderAll();
}

function bindNumber(id, key, fallback, min, max) {
    const el = $id(id);
    if (!el) return;

    el.addEventListener('input', () => {
        const raw = el.value.trim();
        if (raw === '') return;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < min || n > max) return;
        const s = settings();
        const next = Math.trunc(n);
        if (s[key] === next) return;
        s[key] = next;
        commitSettingsChange(key);
    });

    el.addEventListener('change', () => {
        const s = settings();
        const raw = el.value.trim();
        s[key] = raw === '' ? fallback : toInt(raw, fallback, min, max);
        el.value = String(s[key]);
        commitSettingsChange(key);
    });
}

function bindSelect(id, key) {
    const el = $id(id);
    if (!el) return;
    el.addEventListener('change', () => {
        settings()[key] = el.value;
        commitSettingsChange(key);
    });
}

function bindCheckbox(id, key) {
    const el = $id(id);
    if (!el) return;
    el.addEventListener('change', () => {
        const s = settings();
        if (key === 'hudSnap') {
            const next = !!el.checked;
            if (s.hudSnap && !next && s.hudDock && fabEl) {
                const rect = fabEl.getBoundingClientRect();
                s.hudPos = { left: rect.left, top: rect.top };
                s.hudDock = null;
            }
            s.hudSnap = next;
            if (next && !s.hudDock && fabEl) {
                trySnapToEdge(s, { left: fabEl.offsetLeft, top: fabEl.offsetTop });
            }
        } else {
            s[key] = !!el.checked;
        }
        commitSettingsChange(key);
    });
}

function bindEntryForm() {
    listen('pq-entry-save', 'click', saveEntryForm);
    listen('pq-entry-cancel', 'click', resetEntryForm);

    for (const id of ['pq-entry-title', 'pq-entry-content', 'pq-entry-cooldown']) {
        listen(id, 'keydown', (event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                saveEntryForm();
            }
        });
    }

    const list = $id('pq-entry-list');
    if (list) {
        list.addEventListener('click', (event) => {
            const btn = event.target.closest('[data-pq-entry-action]');
            if (!btn) return;
            const id = btn.getAttribute('data-id');
            const action = btn.getAttribute('data-pq-entry-action');
            const st = ensureState();
            if (!st) return;
            const entry = st.entries.find((e) => e.id === id);
            if (!entry) return;

            if (action === 'edit') {
                startEditEntry(entry);
            } else if (action === 'delete') {
                const ok = window.confirm(`删除暗线“${entryTitle(entry)}”？`);
                if (!ok) return;
                const idx = st.entries.findIndex((e) => e.id === id);
                if (idx >= 0) st.entries.splice(idx, 1);
                delete st.usage[id];
                if (editingEntryId === id) resetEntryForm();
                saveState();
                if (!isJudgeBusy()) refreshIdlePrompt();
                renderAll();
                toast('已删除该暗线。', 'info');
            }
        });

        list.addEventListener('change', (event) => {
            const cb = event.target.closest('input[data-pq-entry-toggle]');
            if (!cb) return;
            const id = cb.getAttribute('data-pq-entry-toggle');
            toggleEntry(id, cb.checked);
        });
    }
}

function bindSettings() {
    bindCheckbox('pq-enabled', 'enabled');
    bindCheckbox('pq-hud', 'hud');
    bindCheckbox('pq-hud-snap', 'hudSnap');

    bindSelect('pq-mode', 'mode');
    bindSelect('pq-fallback', 'fallback');
    bindSelect('pq-position', 'position');
    bindSelect('pq-role', 'role');

    bindNumber('pq-max-use', 'maxUse', DEFAULT_SETTINGS.maxUse, 1, 20);
    bindNumber('pq-cooldown', 'cooldown', DEFAULT_SETTINGS.cooldown, 0, 99);
    bindNumber('pq-judge-history', 'judgeHistory', DEFAULT_SETTINGS.judgeHistory, 2, 30);
    bindNumber('pq-judge-tokens', 'judgeMaxTokens', DEFAULT_SETTINGS.judgeMaxTokens, 120, 4000);
    bindNumber('pq-timeout', 'judgeTimeout', DEFAULT_SETTINGS.judgeTimeout, 5, 180);
    bindNumber('pq-depth', 'depth', DEFAULT_SETTINGS.depth, 0, 100);

    const chain = $id('pq-chain');
    if (chain) {
        chain.addEventListener('input', () => {
            settings().chain = chain.value;
            saveSettingsDebounced();
            if (!isJudgeBusy()) refreshIdlePrompt();
        });
        chain.addEventListener('change', () => {
            const s = settings();
            if (!chain.value.trim()) {
                s.chain = DEFAULT_CHAIN;
                chain.value = DEFAULT_CHAIN;
                toast('思维链不能为空，已恢复默认。', 'info');
            } else {
                s.chain = chain.value;
            }
            saveSettingsDebounced();
            if (!isJudgeBusy()) refreshIdlePrompt();
        });
    }

    listen('pq-chain-reset', 'click', () => {
        const s = settings();
        s.chain = DEFAULT_CHAIN;
        saveSettingsDebounced();
        refreshChainForSettings();
        if (!isJudgeBusy()) refreshIdlePrompt();
        renderAll();
        toast('已恢复默认思维链。', 'success');
    });

    listen('pq-preview-btn', 'click', () => {
        runPreview();
    });

    listen('pq-clear-cooldown', 'click', () => {
        const st = ensureState();
        if (!st) {
            toast('请先打开一个聊天。', 'warning');
            return;
        }
        const ok = window.confirm('清空本聊天的冷却记录？暗线与判断记录会保留。');
        if (!ok) return;
        st.usage = {};
        saveState();
        if (!isJudgeBusy()) refreshIdlePrompt();
        renderAll();
        toast('已清空冷却记录。', 'success');
    });

    listen('pq-open-hud-panel', 'click', () => {
        const s = settings();
        if (!s.hud) {
            s.hud = true;
            saveSettingsDebounced();
            setChecked('pq-hud', true);
            renderHUD();
        }
        toggleQuickPanel(true);
    });

    bindEntryForm();
}

function resetEntryForm() {
    editingEntryId = null;
    const title = $id('pq-entry-title');
    const content = $id('pq-entry-content');
    const cooldown = $id('pq-entry-cooldown');
    if (title) title.value = '';
    if (content) content.value = '';
    if (cooldown) cooldown.value = '';
    const formTitle = $id('pq-entry-form-title');
    if (formTitle) formTitle.textContent = '添加暗线';
    const saveBtn = $id('pq-entry-save');
    if (saveBtn) saveBtn.textContent = '添加';
    const cancel = $id('pq-entry-cancel');
    if (cancel) cancel.hidden = true;
}

function startEditEntry(entry) {
    editingEntryId = entry.id;
    const title = $id('pq-entry-title');
    const content = $id('pq-entry-content');
    const cooldown = $id('pq-entry-cooldown');
    if (title) title.value = entry.title || '';
    if (content) content.value = entry.content || '';
    if (cooldown) cooldown.value = entry.cooldown === null ? '' : String(entry.cooldown);
    const formTitle = $id('pq-entry-form-title');
    if (formTitle) formTitle.textContent = '编辑暗线';
    const saveBtn = $id('pq-entry-save');
    if (saveBtn) saveBtn.textContent = '保存修改';
    const cancel = $id('pq-entry-cancel');
    if (cancel) cancel.hidden = false;
    if (content) {
        content.focus();
        if (typeof content.scrollIntoView === 'function') content.scrollIntoView({ block: 'nearest' });
    }
}

function saveEntryForm() {
    const st = ensureState();
    if (!st) {
        toast('请先打开一个聊天。', 'warning');
        return;
    }

    const titleEl = $id('pq-entry-title');
    const contentEl = $id('pq-entry-content');
    const cooldownEl = $id('pq-entry-cooldown');
    const content = contentEl ? contentEl.value.trim() : '';
    if (!content) {
        toast('请填写暗线内容。', 'warning');
        if (contentEl) contentEl.focus();
        return;
    }
    const title = titleEl ? titleEl.value.trim().slice(0, 80) : '';

    let cooldown = null;
    const rawCooldown = cooldownEl ? cooldownEl.value.trim() : '';
    if (rawCooldown !== '') {
        const n = Number(rawCooldown);
        if (!Number.isFinite(n)) {
            toast('冷却轮数需要是数字。', 'warning');
            if (cooldownEl) cooldownEl.focus();
            return;
        }
        cooldown = toInt(n, 0, 0, 99);
    }

    if (editingEntryId) {
        const entry = st.entries.find((e) => e.id === editingEntryId);
        if (entry) {
            entry.title = title;
            entry.content = content;
            entry.cooldown = cooldown;
            toast('已保存修改。', 'success');
        } else {
            toast('这条暗线已不存在。', 'warning');
        }
    } else {
        st.entries.push({
            id: makeId(),
            title,
            content,
            enabled: true,
            cooldown,
        });
        toast('已添加暗线。', 'success');
    }

    saveState();
    resetEntryForm();
    if (!isJudgeBusy()) refreshIdlePrompt();
    renderAll();
}

function toggleEntry(id, enabled) {
    const st = ensureState();
    if (!st) return;
    const entry = st.entries.find((e) => e.id === id);
    if (!entry) return;
    entry.enabled = !!enabled;
    saveState();
    if (!isJudgeBusy()) refreshIdlePrompt();
    renderAll();
}

/* ================================================================== */
/* 悬浮按钮 HUD                                                        */
/* ================================================================== */

function trySnapToEdge(s, rect) {
    if (!s.hudSnap || !rect) return false;
    const W = window.innerWidth;
    const H = window.innerHeight;
    const left = Number(rect.left);
    const top = Number(rect.top);
    if (!Number.isFinite(left) || !Number.isFinite(top)) return false;

    const options = [
        { dock: 'left', dist: left },
        { dock: 'right', dist: W - (left + HUD_SIZE) },
        { dock: 'top', dist: top },
        { dock: 'bottom', dist: H - (top + HUD_SIZE) },
    ];
    let best = null;
    for (const opt of options) {
        if (opt.dist <= HUD_SNAP_DIST && (!best || opt.dist < best.dist)) best = opt;
    }
    if (!best) return false;

    s.hudDock = best.dock;
    s.hudPos = null;
    if (best.dock === 'left' || best.dock === 'right') {
        s.hudEdgeAt = clamp((top + HUD_SIZE / 2) / Math.max(1, H), 0.05, 0.95);
    } else {
        s.hudEdgeAt = clamp((left + HUD_SIZE / 2) / Math.max(1, W), 0.05, 0.95);
    }
    return true;
}

function placeHud() {
    if (!fabEl) return;
    const s = settings();
    const W = window.innerWidth;
    const H = window.innerHeight;

    const docked = !!(s.hudSnap && s.hudDock);
    const collapsed = docked && !hudHover && !hudDragging && !quickPanelOpen;

    fabEl.classList.toggle('pq-hidden', !s.hud);
    fabEl.classList.toggle('pq-docked', docked);
    for (const d of ['left', 'right', 'top', 'bottom']) {
        fabEl.classList.toggle(`pq-dock-${d}`, docked && s.hudDock === d);
    }
    fabEl.classList.toggle('pq-collapsed', collapsed);
    fabEl.setAttribute('aria-expanded', quickPanelOpen ? 'true' : 'false');
    fabEl.setAttribute('aria-label', collapsed ? '展开暗线提词' : '暗线提词悬浮按钮');
    fabEl.title = collapsed ? '展开暗线提词' : '点击打开面板，拖动可移动';

    let left;
    let top;
    if (docked) {
        const at = clamp(s.hudEdgeAt, 0.05, 0.95);
        if (s.hudDock === 'left') {
            left = 0;
            top = clamp(at * H - HUD_SIZE / 2, HUD_MARGIN, Math.max(HUD_MARGIN, H - HUD_SIZE - HUD_MARGIN));
        } else if (s.hudDock === 'right') {
            left = Math.max(0, W - HUD_SIZE);
            top = clamp(at * H - HUD_SIZE / 2, HUD_MARGIN, Math.max(HUD_MARGIN, H - HUD_SIZE - HUD_MARGIN));
        } else if (s.hudDock === 'top') {
            left = clamp(at * W - HUD_SIZE / 2, HUD_MARGIN, Math.max(HUD_MARGIN, W - HUD_SIZE - HUD_MARGIN));
            top = 0;
        } else {
            left = clamp(at * W - HUD_SIZE / 2, HUD_MARGIN, Math.max(HUD_MARGIN, W - HUD_SIZE - HUD_MARGIN));
            top = Math.max(0, H - HUD_SIZE);
        }
    } else {
        const pos = s.hudPos && Number.isFinite(s.hudPos.left) && Number.isFinite(s.hudPos.top)
            ? s.hudPos
            : { left: W - HUD_SIZE - 16, top: H * HUD_DEFAULT_TOP - HUD_SIZE / 2 };
        left = clamp(pos.left, 0, Math.max(0, W - HUD_SIZE));
        top = clamp(pos.top, 0, Math.max(0, H - HUD_SIZE));
    }

    fabEl.style.left = `${Math.round(left)}px`;
    fabEl.style.top = `${Math.round(top)}px`;
}

function onWindowResize() {
    placeHud();
    if (quickPanelOpen) positionPanel();
}

function onFabPointerDown(event) {
    if (!fabEl) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (!settings().hud) return;

    const rect = fabEl.getBoundingClientRect();
    dragState = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startLeft: rect.left,
        startTop: rect.top,
        moved: false,
        left: rect.left,
        top: rect.top,
    };
    try {
        fabEl.setPointerCapture(event.pointerId);
    } catch {
        /* 某些环境不支持 pointer capture，不影响点击 */
    }
}

function onFabPointerMove(event) {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    const dx = event.clientX - dragState.startX;
    const dy = event.clientY - dragState.startY;

    if (!dragState.moved) {
        if (Math.hypot(dx, dy) < 6) return;
        dragState.moved = true;
        hudDragging = true;
        hudHover = true;
        if (quickPanelOpen) closeQuickPanel();
        fabEl.classList.add('pq-dragging');
        fabEl.classList.remove('pq-collapsed');
    }

    const W = window.innerWidth;
    const H = window.innerHeight;
    const left = clamp(dragState.startLeft + dx, 0, Math.max(0, W - HUD_SIZE));
    const top = clamp(dragState.startTop + dy, 0, Math.max(0, H - HUD_SIZE));
    dragState.left = left;
    dragState.top = top;
    fabEl.style.left = `${Math.round(left)}px`;
    fabEl.style.top = `${Math.round(top)}px`;
    if (event.cancelable) event.preventDefault();
}

function onFabPointerUp(event) {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    const state = dragState;
    dragState = null;
    try {
        fabEl.releasePointerCapture(event.pointerId);
    } catch {
        /* ignore */
    }
    fabEl.classList.remove('pq-dragging');
    hudDragging = false;
    hudHover = false;

    if (!state.moved) {
        placeHud();
        return;
    }

    ignoreNextClick = true;
    setTimeout(() => {
        ignoreNextClick = false;
    }, 80);

    const s = settings();
    const W = window.innerWidth;
    const H = window.innerHeight;
    const left = clamp(state.left, 0, Math.max(0, W - HUD_SIZE));
    const top = clamp(state.top, 0, Math.max(0, H - HUD_SIZE));

    const snapped = trySnapToEdge(s, { left, top });
    if (!snapped) {
        s.hudDock = null;
        s.hudPos = { left, top };
    }
    saveSettingsDebounced();
    placeHud();
    renderSettingsStatus();
    renderPanel();
    if (quickPanelOpen) positionPanel();
}

function onFabPointerCancel(event) {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    dragState = null;
    hudDragging = false;
    hudHover = false;
    if (fabEl) {
        fabEl.classList.remove('pq-dragging');
        try {
            fabEl.releasePointerCapture(event.pointerId);
        } catch {
            /* ignore */
        }
    }
    placeHud();
}

function onFabClick() {
    if (ignoreNextClick) {
        ignoreNextClick = false;
        return;
    }
    toggleQuickPanel();
}

function onFabKeydown(event) {
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
        event.preventDefault();
        toggleQuickPanel();
    }
}

function onFabEnter() {
    if (dragState) return;
    hudHover = true;
    placeHud();
}

function onFabLeave() {
    if (dragState) return;
    hudHover = false;
    placeHud();
}

function ensureHud() {
    if (fabEl || !document.body) return;
    fabEl = document.createElement('div');
    fabEl.id = 'pq-fab';
    fabEl.className = 'pq-fab pq-hidden';
    fabEl.setAttribute('role', 'button');
    fabEl.setAttribute('tabindex', '0');
    fabEl.setAttribute('aria-label', '暗线提词悬浮按钮');
    fabEl.setAttribute('aria-haspopup', 'dialog');
    fabEl.setAttribute('aria-expanded', 'false');
    fabEl.innerHTML = `<span class="pq-fab-btn" aria-hidden="true"><span class="pq-fab-icon">${FAB_ICON}</span><span class="pq-fab-count" hidden></span></span><span class="pq-fab-tab" aria-hidden="true"></span>`;
    document.body.appendChild(fabEl);

    fabEl.addEventListener('pointerdown', onFabPointerDown);
    fabEl.addEventListener('pointermove', onFabPointerMove);
    fabEl.addEventListener('pointerup', onFabPointerUp);
    fabEl.addEventListener('pointercancel', onFabPointerCancel);
    fabEl.addEventListener('pointerenter', onFabEnter);
    fabEl.addEventListener('pointerleave', onFabLeave);
    fabEl.addEventListener('click', onFabClick);
    fabEl.addEventListener('keydown', onFabKeydown);
    window.addEventListener('resize', onWindowResize);
    window.addEventListener('orientationchange', onWindowResize);
}

function renderHUD() {
    if (!fabEl) return;
    const s = settings();
    if (!s.hud) closeQuickPanel();
    fabEl.classList.toggle('pq-busy', isJudgeBusy());

    const st = hasChat() ? ensureState() : null;
    const count = st ? enabledEntries(st).length : 0;
    const badge = fabEl.querySelector('.pq-fab-count');
    if (badge) {
        badge.textContent = String(count);
        badge.hidden = count <= 0;
    }
    placeHud();
}

/* ================================================================== */
/* 快捷面板                                                            */
/* ================================================================== */

function ensurePanel() {
    if (panelEl || !document.body) return;
    panelEl = document.createElement('div');
    panelEl.id = 'pq-panel';
    panelEl.className = 'pq-panel';
    panelEl.setAttribute('role', 'dialog');
    panelEl.setAttribute('aria-label', '暗线提词');
    panelEl.hidden = true;
    panelEl.innerHTML = `
        <div class="pq-panel-head">
            <span>暗线提词</span>
            <button type="button" class="pq-panel-close" data-pq-panel-action="close" aria-label="关闭">×</button>
        </div>
        <div class="pq-panel-body">
            <div class="pq-panel-status"></div>
            <div class="pq-panel-note"></div>
            <div class="pq-panel-section">本聊天的暗线（勾选启用 / 停用）</div>
            <div class="pq-panel-list"></div>
            <div class="pq-panel-section">最近判断</div>
            <div class="pq-panel-decision pq-decision"></div>
            <div class="pq-panel-section">判断预览</div>
            <div class="pq-panel-preview pq-decision"></div>
        </div>
        <div class="pq-panel-foot">
            <button type="button" class="menu_button pq-panel-btn" data-pq-panel-action="preview">试判断</button>
            <button type="button" class="menu_button pq-panel-btn" data-pq-panel-action="settings">完整设置</button>
        </div>`;
    document.body.appendChild(panelEl);

    panelEl.addEventListener('click', (event) => {
        const actionEl = event.target.closest('[data-pq-panel-action]');
        if (!actionEl) return;
        const action = actionEl.getAttribute('data-pq-panel-action');
        if (action === 'close') {
            closeQuickPanel();
        } else if (action === 'preview') {
            runPreview();
        } else if (action === 'settings') {
            openFullPanel();
        }
    });

    panelEl.addEventListener('change', (event) => {
        const cb = event.target.closest('input[data-pq-panel-entry]');
        if (!cb) return;
        const id = cb.getAttribute('data-pq-panel-entry');
        toggleEntry(id, cb.checked);
    });

    document.addEventListener('pointerdown', (event) => {
        if (!quickPanelOpen || !panelEl || !fabEl) return;
        if (panelEl.contains(event.target) || fabEl.contains(event.target)) return;
        closeQuickPanel();
    }, true);

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && quickPanelOpen) closeQuickPanel();
    });
}

function positionPanel() {
    if (!panelEl || panelEl.hidden || !fabEl) return;
    const s = settings();
    const W = window.innerWidth;
    const H = window.innerHeight;
    const rect = fabEl.getBoundingClientRect();
    const pw = panelEl.offsetWidth;
    const ph = panelEl.offsetHeight;
    const gap = HUD_GAP;
    const margin = 8;

    let left;
    let top;
    const dock = s.hudSnap ? s.hudDock : null;

    if (dock === 'left') {
        left = rect.right + gap;
        top = rect.top + rect.height / 2 - ph / 2;
    } else if (dock === 'right') {
        left = rect.left - pw - gap;
        top = rect.top + rect.height / 2 - ph / 2;
    } else if (dock === 'top') {
        left = rect.left + rect.width / 2 - pw / 2;
        top = rect.bottom + gap;
    } else if (dock === 'bottom') {
        left = rect.left + rect.width / 2 - pw / 2;
        top = rect.top - ph - gap;
    } else {
        const spaceLeft = rect.left - gap - margin;
        const spaceRight = W - rect.right - gap - margin;
        left = spaceRight >= pw || spaceRight >= spaceLeft
            ? rect.right + gap
            : rect.left - pw - gap;
        top = rect.top + rect.height / 2 - ph / 2;
    }

    left = clamp(left, margin, Math.max(margin, W - pw - margin));
    top = clamp(top, margin, Math.max(margin, H - ph - margin));
    panelEl.style.left = `${Math.round(left)}px`;
    panelEl.style.top = `${Math.round(top)}px`;
}

function toggleQuickPanel(force) {
    if (!panelEl) return;
    const want = typeof force === 'boolean' ? force : !quickPanelOpen;
    if (want) {
        if (!settings().hud) {
            toast('悬浮按钮已关闭。', 'info');
            return;
        }
        quickPanelOpen = true;
        panelEl.hidden = false;
        renderPanel();
        positionPanel();
        placeHud();
    } else {
        closeQuickPanel();
    }
}

function closeQuickPanel() {
    const wasOpen = quickPanelOpen;
    quickPanelOpen = false;
    if (panelEl) panelEl.hidden = true;
    if (fabEl) {
        fabEl.setAttribute('aria-expanded', 'false');
        if (wasOpen) placeHud();
    }
}

function openFullPanel() {
    closeQuickPanel();
    const content = document.getElementById('rm_extensions_block');
    const drawer = document.getElementById('extensions-settings-button');
    if (content && content.classList.contains('closedDrawer')) {
        const toggle = drawer ? drawer.querySelector('.drawer-toggle') : null;
        if (toggle) toggle.click();
    }
    setTimeout(() => {
        const root = document.querySelector('.plot-whisper-settings');
        const inner = root ? root.querySelector('.inline-drawer') : null;
        const innerContent = inner ? inner.querySelector('.inline-drawer-content') : null;
        const collapsed = !innerContent || getComputedStyle(innerContent).display === 'none';
        if (collapsed && inner) {
            const innerToggle = inner.querySelector('.inline-drawer-toggle');
            if (innerToggle) innerToggle.click();
        }
        setTimeout(() => {
            const target = document.querySelector('.plot-whisper-settings');
            if (!target) {
                toast('没有找到暗线提词的设置面板。', 'warning');
                return;
            }
            target.scrollIntoView({ block: 'start', behavior: 'smooth' });
            target.classList.add('pq-flash');
            setTimeout(() => target.classList.remove('pq-flash'), 1700);
        }, 220);
    }, 200);
}

function panelEntrySub(entry, st, s) {
    const status = entryStatusText(entry, st, s);
    const preview = clipText(oneLine(entry.content), 54);
    return preview ? `${status} · ${preview}` : status;
}

function renderPanel() {
    if (!panelEl) return;
    const s = settings();
    const st = hasChat() ? ensureState() : null;
    const busy = isJudgeBusy();

    const statusEl = panelEl.querySelector('.pq-panel-status');
    if (statusEl) {
        let html = `<span class="pq-chip">${esc(MODE_LABEL[s.mode] || s.mode)}</span>`;
        html += `<span class="pq-chip">${s.enabled ? '已启用' : '已关闭'}</span>`;
        if (busy) html += '<span class="pq-chip pq-chip-busy">判断中…</span>';
        if (st) {
            const enabled = enabledEntries(st).length;
            const count = s.mode === 'inline'
                ? enabled
                : (s.enabled ? getCandidates(st, currentTurn(), s.cooldown, true).length : 0);
            html += `<span class="pq-chip">${s.mode === 'inline' ? '已启用' : '本轮候选'} ${count}/${st.entries.length}</span>`;
        }
        statusEl.innerHTML = html;
    }

    const noteEl = panelEl.querySelector('.pq-panel-note');
    if (noteEl) {
        let note;
        if (!s.enabled) {
            note = '总开关已关闭，不会修改提示；暗线与记录仍会保留。';
        } else if (s.mode === 'director') {
            note = '导演模式：每次生成前先用判断思维链挑选条目，只注入选中的；冷却中的条目暂不参与。';
        } else if (s.mode === 'inline') {
            note = '内嵌模式：不额外调用模型，把思维链与全部已启用暗线一起注入，不执行冷却。';
        } else {
            note = '已关闭注入：不会修改提示，但暗线与记录会保留。';
        }
        noteEl.textContent = note;
    }

    const listEl = panelEl.querySelector('.pq-panel-list');
    if (listEl) {
        if (!st) {
            listEl.innerHTML = '<div class="pq-empty">打开一个聊天后，才能为它添加和启用暗线。</div>';
        } else if (!st.entries.length) {
            listEl.innerHTML = '<div class="pq-empty">这个聊天还没有暗线，点“完整设置”添加。</div>';
        } else {
            listEl.innerHTML = st.entries.map((entry) => {
                const off = entry.enabled ? '' : ' pq-panel-item-off';
                return `<label class="pq-panel-item${off}">
                    <input type="checkbox" data-pq-panel-entry="${esc(entry.id)}"${entry.enabled ? ' checked' : ''}>
                    <span class="pq-panel-item-main">
                        <span class="pq-panel-item-title">${esc(entryTitle(entry))}</span>
                        <span class="pq-panel-item-sub">${esc(panelEntrySub(entry, st, s))}</span>
                    </span>
                </label>`;
            }).join('');
        }
    }

    const decisionEl = panelEl.querySelector('.pq-panel-decision');
    if (decisionEl) {
        if (st && st.lastDecision) {
            decisionEl.innerHTML = renderDecisionHTML(st.lastDecision);
        } else {
            decisionEl.innerHTML = '<div class="pq-muted">还没有判断记录。</div>';
        }
    }

    const previewEl = panelEl.querySelector('.pq-panel-preview');
    if (previewEl) {
        if (previewDecision) {
            previewEl.innerHTML = renderDecisionHTML(previewDecision);
        } else {
            previewEl.innerHTML = `<div class="pq-muted">${busy ? '判断中…' : '还没有预览。'}</div>`;
        }
    }

    const previewBtn = panelEl.querySelector('[data-pq-panel-action="preview"]');
    if (previewBtn) {
        previewBtn.disabled = !s.enabled || !hasChat() || busy;
    }

    if (!panelEl.hidden) positionPanel();
}

/* ================================================================== */
/* 事件绑定与初始化                                                    */
/* ================================================================== */

function bindEvent(name, handler) {
    if (!name || !eventSource || typeof eventSource.on !== 'function') return;
    eventSource.on(name, handler);
}

function bindEvents() {
    bindEvent(event_types?.GENERATION_AFTER_COMMANDS, onBeforeGeneration);
    bindEvent(event_types?.GENERATION_ENDED, onGenerationEnded);
    bindEvent(event_types?.GENERATION_STOPPED, onGenerationStopped);
    bindEvent(event_types?.CHAT_CHANGED, onChatChanged);
    bindEvent(event_types?.CHAT_DELETED, onChatChanged);
    bindEvent(event_types?.CHAT_LOADED, onChatChanged);

    const messageEvents = [
        event_types?.MESSAGE_SENT,
        event_types?.MESSAGE_RECEIVED,
        event_types?.MESSAGE_SWIPED,
        event_types?.MESSAGE_SWIPE_DELETED,
        event_types?.MESSAGE_EDITED,
        event_types?.MESSAGE_DELETED,
        event_types?.MESSAGE_UPDATED,
        event_types?.CHARACTER_MESSAGE_RENDERED,
        event_types?.USER_MESSAGE_RENDERED,
    ];
    for (const ev of messageEvents) {
        bindEvent(ev, onChatMessagesChanged);
    }
}

async function fetchSettingsHtml() {
    try {
        const tpl = await renderExtensionTemplateAsync(`third-party/${EXTENSION_DIR}`, 'settings');
        if (tpl && tpl.trim()) return tpl;
    } catch (err) {
        console.warn('[PlotWhisper] renderExtensionTemplateAsync 失败，改用 fetch', err);
    }
    const url = new URL(
        `scripts/extensions/third-party/${EXTENSION_DIR}/settings.html`,
        window.location.href,
    ).href;
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`加载设置模板失败：HTTP ${res.status}`);
    return await res.text();
}

function attachSettings(html) {
    const host = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (!host) {
        throw new Error('找不到扩展设置容器（#extensions_settings2 / #extensions_settings）');
    }
    host.insertAdjacentHTML('beforeend', html);
}

async function init() {
    if (initialized) return;

    extension_settings[MODULE] = normalizeSettings(extension_settings[MODULE]);
    saveSettingsDebounced();

    const html = await fetchSettingsHtml();
    attachSettings(html);

    ensureHud();
    ensurePanel();
    bindSettings();
    bindEvents();
    syncSettingsControls();
    resetEntryForm();

    initialized = true;
    refreshIdlePrompt();
    renderAll();
}

jQuery(async () => {
    try {
        await init();
    } catch (err) {
        console.error('[PlotWhisper] 初始化失败', err);
        toast(`暗线提词初始化失败：${describeError(err)}`, 'error');
    }
});

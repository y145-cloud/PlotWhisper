/**
 * 暗线提词 Plot Whisper — SillyTavern extension
 *
 * 把当前聊天里启用中的“暗线”信息自动注入提示词：
 *   - 暗线按聊天保存在 chatMetadata，可逐条启用/停用、编辑。
 *   - 每次生成前自动注入全部已启用暗线；不调用额外模型，不内置判断思维链。
 *   - 是否在本轮涉及、如何带出，由用户预设里的思维链自行决定。
 *   - 悬浮按钮可拖动，拖到边缘会吸附并收起为细条，点击打开快捷面板。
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
const PROMPT_KEY = 'plot-whisper';
const STATE_VERSION = 2;

const HUD_SIZE = 42;
const HUD_MARGIN = 6;
const HUD_SNAP_DIST = 26;
const HUD_DEFAULT_TOP = 0.62;
const HUD_GAP = 10;

const DEFAULT_SETTINGS = {
    enabled: true,
    hud: true,
    hudSnap: true,
    hudDock: null,
    hudEdgeAt: HUD_DEFAULT_TOP,
    hudPos: null,
    position: 'in_chat',
    depth: 4,
    role: 'system',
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

/** 最近一次实际应用的提示（仅内存，不持久化）。 */
let activeInjection = null;

let dragState = null;
let ignoreNextClick = false;
let hudHover = false;
let hudDragging = false;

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
    out.position = ['in_chat', 'in_prompt'].includes(src.position) ? src.position : d.position;
    out.depth = toInt(src.depth, d.depth, 0, 100);
    out.role = ['system', 'user', 'assistant'].includes(src.role) ? src.role : d.role;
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
    return {
        id: typeof src.id === 'string' && src.id ? src.id : makeId(),
        title: String(src.title ?? '').trim().slice(0, 80),
        content: String(src.content ?? ''),
        enabled: src.enabled !== false,
    };
}

/**
 * 取得（必要时创建）当前聊天的暗线状态。
 * 没有聊天 / chatMetadata 不可用时返回 null。
 * 旧版本里的 usage / lastDecision / cooldown 不再使用，读取时自动丢弃。
 */
function ensureState() {
    const c = ctx();
    if (!c || !hasChat()) return null;
    if (!c.chatMetadata || typeof c.chatMetadata !== 'object') return null;

    const old = c.chatMetadata[MODULE];
    const wasObject = !!(old && typeof old === 'object');
    const rawEntries = wasObject && Array.isArray(old.entries) ? old.entries : [];
    let changed = !wasObject;
    const seen = new Set();
    const entries = [];

    for (const raw of rawEntries) {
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
        ) {
            changed = true;
        }
        entries.push(entry);
    }

    const next = { version: STATE_VERSION, entries };
    if (!wasObject || old.version !== next.version || !Array.isArray(old.entries)) changed = true;
    if (wasObject && Object.keys(old).some((k) => k !== 'version' && k !== 'entries')) changed = true;

    c.chatMetadata[MODULE] = next;
    if (changed) saveState();
    return next;
}

function enabledEntries(st) {
    return st.entries.filter((e) => e.enabled && e.content.trim() !== '');
}

/* ================================================================== */
/* 提示词构建                                                          */
/* ================================================================== */

function entryTitle(entry) {
    const t = entry.title && entry.title.trim();
    if (t) return t;
    const c = oneLine(entry.content);
    return c ? clipText(c, 18) : '（无标题）';
}

/**
 * 只注入暗线信息本身，不附带任何思维链或额外判断指令。
 * 是否涉及、如何带出由用户在预设里自己的思维链决定。
 */
function buildPrompt(entries) {
    const lines = [];
    lines.push('【剧情暗线】');
    lines.push('以下条目是本聊天的剧情暗线/可用信息，仅作为剧情背景；不属于用户发言或角色设定。本段由扩展自动注入，不要复述本标记。');
    for (const e of entries) {
        lines.push(`- 标题：${entryTitle(e)}`);
        lines.push(`  信息：${e.content.trim()}`);
    }
    return lines.join('\n');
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
 * 按当前聊天与设置同步提示：
 * 关闭 / 无聊天 / 无已启用暗线时清空，否则注入全部已启用暗线。
 */
function refreshIdlePrompt() {
    if (!hasChat()) {
        applyInjection('');
        activeInjection = null;
        return;
    }
    const s = settings();
    if (!s.enabled) {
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
    const list = enabledEntries(st);
    if (!list.length) {
        applyInjection('');
        activeInjection = { turn, count: 0 };
        return;
    }
    applyInjection(buildPrompt(list));
    activeInjection = { turn, count: list.length };
}

function onBeforeGeneration(type, options = {}, dryRun = false) {
    if (dryRun === true) return;
    if (type === 'quiet' || type === 'impersonate') return;
    if (options && (options.quiet_prompt || options.quietPrompt)) return;
    refreshIdlePrompt();
    renderAll();
}

function onGenerationEnded() {
    refreshIdlePrompt();
    renderAll();
}

function onGenerationStopped() {
    activeInjection = null;
    applyInjection('');
    renderAll();
}

function onChatMessagesChanged() {
    refreshIdlePrompt();
    renderAll();
}

function onChatChanged() {
    activeInjection = null;
    applyInjection('');
    resetEntryForm();
    closeQuickPanel();
    hudHover = false;
    hudDragging = false;
    dragState = null;
    refreshIdlePrompt();
    renderAll();
}

/* ================================================================== */
/* 界面渲染                                                            */
/* ================================================================== */

function renderAll() {
    renderSettingsStatus();
    renderEntries();
    renderHUD();
    renderPanel();
}

function entryStatusText(entry) {
    if (!entry.enabled) return '已停用';
    if (!entry.content.trim()) return '内容为空';
    return '已启用';
}

function renderSettingsStatus() {
    const el = $id('pq-status-line');
    if (!el) return;

    const s = settings();
    if (!hasChat()) {
        el.textContent = '尚未打开聊天：请先进入一个角色或群聊聊天，再添加暗线。';
        return;
    }

    const st = ensureState();
    const parts = [];
    parts.push(s.enabled ? '已启用' : '已关闭');
    if (st) {
        const enabled = enabledEntries(st).length;
        parts.push(`暗线 ${enabled}/${st.entries.length} 条启用`);
        if (s.enabled && activeInjection && activeInjection.turn === currentTurn()) {
            parts.push(`当前提示：${activeInjection.count} 条`);
        }
    }
    el.textContent = parts.join(' · ');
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

    root.innerHTML = st.entries.map((entry) => {
        const title = entryTitle(entry);
        const status = entryStatusText(entry);
        return `<div class="pq-entry${entry.enabled ? '' : ' pq-entry-off'}">
            <label class="pq-entry-check" title="启用 / 停用">
                <input type="checkbox" data-pq-entry-toggle="${esc(entry.id)}"${entry.enabled ? ' checked' : ''}>
            </label>
            <div class="pq-entry-main">
                <div class="pq-entry-head">
                    <span class="pq-entry-title">${esc(title)}</span>
                    <span class="pq-badge">${esc(status)}</span>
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
    setVal('pq-position', s.position);
    setVal('pq-depth', s.depth);
    setVal('pq-role', s.role);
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

    refreshIdlePrompt();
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

    for (const id of ['pq-entry-title', 'pq-entry-content']) {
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
                if (editingEntryId === id) resetEntryForm();
                saveState();
                refreshIdlePrompt();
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

    bindSelect('pq-position', 'position');
    bindSelect('pq-role', 'role');
    bindNumber('pq-depth', 'depth', DEFAULT_SETTINGS.depth, 0, 100);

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
    if (title) title.value = '';
    if (content) content.value = '';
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
    if (title) title.value = entry.title || '';
    if (content) content.value = entry.content || '';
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
    const content = contentEl ? contentEl.value.trim() : '';
    if (!content) {
        toast('请填写暗线内容。', 'warning');
        if (contentEl) contentEl.focus();
        return;
    }
    const title = titleEl ? titleEl.value.trim().slice(0, 80) : '';

    if (editingEntryId) {
        const entry = st.entries.find((e) => e.id === editingEntryId);
        if (entry) {
            entry.title = title;
            entry.content = content;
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
        });
        toast('已添加暗线。', 'success');
    }

    saveState();
    resetEntryForm();
    refreshIdlePrompt();
    renderAll();
}

function toggleEntry(id, enabled) {
    const st = ensureState();
    if (!st) return;
    const entry = st.entries.find((e) => e.id === id);
    if (!entry) return;
    entry.enabled = !!enabled;
    saveState();
    refreshIdlePrompt();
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
        </div>
        <div class="pq-panel-foot">
            <button type="button" class="menu_button pq-panel-btn" data-pq-panel-action="settings">完整设置</button>
        </div>`;
    document.body.appendChild(panelEl);

    panelEl.addEventListener('click', (event) => {
        const actionEl = event.target.closest('[data-pq-panel-action]');
        if (!actionEl) return;
        const action = actionEl.getAttribute('data-pq-panel-action');
        if (action === 'close') {
            closeQuickPanel();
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

function panelEntrySub(entry) {
    if (!entry.content.trim()) return '内容为空';
    const preview = clipText(oneLine(entry.content), 54);
    return `${entry.enabled ? '已启用' : '已停用'} · ${preview}`;
}

function renderPanel() {
    if (!panelEl) return;
    const s = settings();
    const st = hasChat() ? ensureState() : null;

    const statusEl = panelEl.querySelector('.pq-panel-status');
    if (statusEl) {
        let html = `<span class="pq-chip">${s.enabled ? '已启用' : '已关闭'}</span>`;
        if (st) {
            const enabled = enabledEntries(st).length;
            html += `<span class="pq-chip">已启用 ${enabled}/${st.entries.length}</span>`;
        }
        statusEl.innerHTML = html;
    }

    const noteEl = panelEl.querySelector('.pq-panel-note');
    if (noteEl) {
        noteEl.textContent = s.enabled
            ? '每次生成前自动注入全部已启用暗线；是否涉及由你在预设里的思维链决定，扩展不另行判断。'
            : '总开关已关闭，不会注入提示；暗线仍会保留。';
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
                        <span class="pq-panel-item-sub">${esc(panelEntrySub(entry))}</span>
                    </span>
                </label>`;
            }).join('');
        }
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
        const msg = err && err.message ? err.message : String(err);
        toast(`暗线提词初始化失败：${msg}`, 'error');
    }
});

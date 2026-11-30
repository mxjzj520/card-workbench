import { getContext, renderExtensionTemplateAsync } from '../../../extensions.js';
import { getRequestHeaders } from '../../../../script.js';
import { isAdmin } from '../../../user.js';

const EXTENSION_ID = `third-party/${decodeURIComponent(new URL('.', import.meta.url).pathname.split('/').at(-2))}`;
const EXTENSION_FOLDER = EXTENSION_ID.slice('third-party/'.length);
const AUTO_UPDATE_INTERVAL = 15 * 60_000;
let nextUpdateCheck = 0;
let updateInProgress = false;
let reloadRequired = false;
const APP_SOURCE = 'card-workbench-app';
const HOST_SOURCE = 'card-workbench-st-host';
const WORLD_NAME_INVALID = /[<>:"/\\|?*\u0000-\u001f]/;
const savedPresets = new Map();
let overlay = null;
let iframe = null;
let safeAreaObserver = null;
let restoreThemeColor = null;
let workbenchNight = false;
const mobileLayout = () => window.matchMedia('(max-width: 820px), (pointer: coarse) and (max-height: 500px)').matches;

function jsonClone(value) {
    return JSON.parse(JSON.stringify(value));
}

function postToWorkbench(message) {
    if (!iframe?.contentWindow) return;
    iframe.contentWindow.postMessage({ source: HOST_SOURCE, ...message }, location.origin);
}

function getOpenAiPresetManager() {
    const manager = getContext().getPresetManager('openai');
    if (!manager) throw new Error('当前酒馆没有可用的 Chat Completion 预设管理器');
    return manager;
}

function getPresetNames(manager) {
    const { preset_names } = manager.getPresetList('openai');
    const names = Array.isArray(preset_names) ? [...preset_names] : Object.keys(preset_names || {});
    for (const name of savedPresets.keys()) {
        if (!names.includes(name)) names.push(name);
    }
    return names;
}

function validateName(value, type) {
    const name = String(value || '').trim();
    if (!name) throw new Error(`${type}名称不能为空`);
    if (WORLD_NAME_INVALID.test(name)) throw new Error(`${type}名称不能包含文件名不支持的符号`);
    if (name.length > 120) throw new Error(`${type}名称不能超过 120 个字符`);
    return name;
}

function safeAvatarName(value) {
    const name = String(value || '').split(/[\\/]/).pop();
    if (!name || name === '.' || name === '..' || /[\u0000-\u001f]/.test(name)) return '';
    return name;
}

function toBase64(bytes) {
    let binary = '';
    const step = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += step) {
        binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + step, bytes.length)));
    }
    return btoa(binary);
}

function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
    const typeBytes = new TextEncoder().encode(type);
    const output = new Uint8Array(12 + data.length);
    const view = new DataView(output.buffer);
    view.setUint32(0, data.length);
    output.set(typeBytes, 4);
    output.set(data, 8);
    const crcInput = new Uint8Array(typeBytes.length + data.length);
    crcInput.set(typeBytes);
    crcInput.set(data, typeBytes.length);
    view.setUint32(8 + data.length, crc32(crcInput));
    return output;
}

function encodeCardText(card) {
    return toBase64(new TextEncoder().encode(JSON.stringify(card)));
}

function embedCardInPng(input, card) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (bytes.length < 8 || !signature.every((value, index) => bytes[index] === value)) {
        throw new Error('角色图片不是有效的 PNG');
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const outputChunks = [];
    const payload = encodeCardText(card);
    const makeText = key => makePngChunk('tEXt', new TextEncoder().encode(`${key}\0${payload}`));
    const isV3 = card?.spec === 'chara_card_v3' || card?.spec_version === '3.0';
    let offset = 8;
    let foundEnd = false;

    while (offset + 12 <= bytes.length) {
        const length = view.getUint32(offset);
        const type = new TextDecoder().decode(bytes.subarray(offset + 4, offset + 8));
        const end = offset + 12 + length;
        if (end > bytes.length) throw new Error('角色图片 PNG 数据不完整');
        let keep = true;

        if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
            const data = bytes.subarray(offset + 8, offset + 8 + length);
            const zero = data.indexOf(0);
            if (zero > 0) {
                const key = new TextDecoder().decode(data.subarray(0, zero)).toLowerCase();
                if (key === 'chara' || key === 'ccv3') keep = false;
            }
        }

        if (type === 'IEND') {
            outputChunks.push(makeText('chara'));
            if (isV3) outputChunks.push(makeText('ccv3'));
            outputChunks.push(bytes.slice(offset, end));
            foundEnd = true;
            break;
        }
        if (keep) outputChunks.push(bytes.slice(offset, end));
        offset = end;
    }

    if (!foundEnd) throw new Error('角色图片缺少 PNG 结束标记');
    const totalLength = 8 + outputChunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const result = new Uint8Array(totalLength);
    result.set(signature);
    let position = 8;
    for (const chunk of outputChunks) {
        result.set(chunk, position);
        position += chunk.length;
    }
    return result;
}

async function blobAsPng(blob) {
    if (!blob) throw new Error('请先为角色卡添加图片');
    if (blob.type === 'image/png') {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78) return bytes;
    }
    if (!globalThis.createImageBitmap) throw new Error('当前浏览器不能将角色图片转换为 PNG');
    const bitmap = await createImageBitmap(blob);
    try {
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('无法读取角色图片');
        context.drawImage(bitmap, 0, 0);
        const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        if (!png) throw new Error('角色图片转换失败');
        return new Uint8Array(await png.arrayBuffer());
    } finally {
        bitmap.close?.();
    }
}

async function getCharacterImageBlob(dataUrl, avatar) {
    if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) {
        const response = await fetch(dataUrl);
        if (!response.ok) throw new Error('无法读取工作台中的角色图片');
        return response.blob();
    }
    const safeName = safeAvatarName(avatar);
    if (safeName) {
        const response = await fetch(`/characters/${encodeURIComponent(safeName)}`, { cache: 'no-store' });
        if (response.ok) return response.blob();
    }
    throw new Error('请先为角色卡添加图片，再写入酒馆');
}

async function getCurrentCharacter() {
    const context = getContext();
    const index = Number(context.characterId);
    if (!Number.isInteger(index) || index < 0) throw new Error('酒馆当前没有选中的角色卡');
    let character = context.characters[index];
    if (!character?.avatar) throw new Error('无法识别酒馆当前角色卡');

    await context.getOneCharacter(character.avatar);
    character = context.characters.find(item => item?.avatar === character.avatar) || character;
    let card;
    try {
        card = JSON.parse(character.json_data || '');
    } catch {
        throw new Error('酒馆没有返回可读取的角色卡数据');
    }

    const imageResponse = await fetch(`/characters/${encodeURIComponent(safeAvatarName(character.avatar))}`, { cache: 'no-store' });
    if (!imageResponse.ok) throw new Error('读取当前角色图片失败');
    const imageBlob = await imageResponse.blob();
    const avatarData = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error || new Error('读取当前角色图片失败'));
        reader.readAsDataURL(imageBlob);
    });

    return {
        card,
        name: character.name || card?.data?.name || card?.name || '',
        avatar: character.avatar,
        chat: character.chat || '',
        createDate: character.create_date || '',
        avatarData,
    };
}

async function listSources() {
    const context = getContext();
    const manager = getOpenAiPresetManager();
    return {
        worldbooks: context.getWorldInfoNames().map(name => ({ name })),
        presets: getPresetNames(manager).map(name => ({ name })),
    };
}

async function readPreset(name) {
    const cached = savedPresets.get(name);
    if (cached) return jsonClone(cached);
    const preset = getOpenAiPresetManager().getCompletionPresetByName(name);
    if (!preset) throw new Error(`找不到 Chat Completion 预设：${name}`);
    const result = jsonClone(preset);
    result.name = result.name || name;
    return result;
}

async function saveCharacter(payload) {
    if (!payload?.card || typeof payload.card !== 'object') throw new Error('角色卡数据无效');
    const cardName = validateName(payload.card?.data?.name || payload.card?.name, '角色卡');
    const imageBlob = await getCharacterImageBlob(payload.avatarData, payload.avatar);
    const png = embedCardInPng(await blobAsPng(imageBlob), payload.card);
    const form = new FormData();
    form.append('avatar', new File([png], `${cardName}.png`, { type: 'image/png' }));
    form.append('file_type', 'png');
    const context = getContext();
    if (context.name1) form.append('user_name', context.name1);

    const previousAvatar = safeAvatarName(payload.avatar);
    if (previousAvatar) form.append('preserved_name', previousAvatar);

    const response = await fetch('/api/characters/import', {
        method: 'POST',
        headers: getRequestHeaders({ omitContentType: true }),
        body: form,
        cache: 'no-cache',
    });
    if (!response.ok) throw new Error(`酒馆拒绝导入角色卡（${response.status}）`);
    const result = await response.json();
    if (result.error || !result.file_name) throw new Error('酒馆没有返回新角色卡文件名');
    const avatar = String(result.file_name).toLowerCase().endsWith('.png') ? String(result.file_name) : `${result.file_name}.png`;

    let refreshedCharacter = null;
    if (typeof context.getCharacters === 'function') {
        const refreshed = await context.getCharacters();
        const characters = Array.isArray(refreshed) ? refreshed : context.characters;
        const avatarKey = avatar.toLowerCase();
        refreshedCharacter = Array.isArray(characters)
            ? characters.find(item => String(item?.avatar || '').toLowerCase() === avatarKey)
            : null;
    }
    return {
        avatar,
        chat: refreshedCharacter?.chat ?? payload.chat ?? '',
        createDate: refreshedCharacter?.create_date || '',
    };
}

async function saveWorldbook(payload) {
    const context = getContext();
    const name = validateName(payload?.name, '世界书');
    const book = payload?.book;
    if (!book || typeof book !== 'object' || !book.entries || typeof book.entries !== 'object') {
        throw new Error('世界书数据无效，缺少 entries');
    }
    const response = await fetch('/api/worldinfo/edit', {
        method: 'POST',
        headers: context.getRequestHeaders(),
        body: JSON.stringify({ name, data: book }),
    });
    if (!response.ok) throw new Error(`酒馆保存世界书失败（${response.status}）`);
    await context.eventSource.emit(context.eventTypes.WORLDINFO_UPDATED, name, book);
    await context.updateWorldInfoList();
    return { name };
}

async function savePreset(payload) {
    const name = validateName(payload?.name, '预设');
    const preset = payload?.preset;
    if (!preset || typeof preset !== 'object' || !Array.isArray(preset.prompts)) {
        throw new Error('这不是可写入的 Chat Completion 预设');
    }
    const copy = jsonClone(preset);
    copy.name = name;
    await getOpenAiPresetManager().savePreset(name, copy);
    savedPresets.set(name, copy);
    return { name };
}

async function handleAction(action, payload) {
    switch (action) {
        case 'assistant-generate': {
            const prompt = String(payload?.prompt || '');
            if (!prompt.trim() || prompt.length > 60000) throw new Error('助手请求为空或超出长度限制');
            const generate = getContext().generateQuietPrompt;
            if (typeof generate !== 'function') throw new Error('当前酒馆没有向扩展提供主模型生成接口');
            const text = await generate({ quietPrompt: prompt, quietToLoud: false, skipWIAN: true, quietName: '写卡助手' });
            return { text: String(text || '').trim() };
        }
        case 'list-sources': return listSources();
        case 'current-character': return getCurrentCharacter();
        case 'get-worldbook': {
            const name = validateName(payload?.name, '世界书');
            const book = await getContext().loadWorldInfo(name);
            if (!book) throw new Error(`找不到世界书：${name}`);
            return jsonClone(book);
        }
        case 'get-preset': return readPreset(validateName(payload?.name, '预设'));
        case 'save-character': return saveCharacter(payload);
        case 'save-worldbook': return saveWorldbook(payload);
        case 'save-preset': return savePreset(payload);
        default: throw new Error('不支持的同步操作');
    }
}

async function onWorkbenchMessage(event) {
    if (!iframe?.contentWindow || event.origin !== location.origin || event.source !== iframe.contentWindow) return;
    const message = event.data;
    if (!message || message.source !== APP_SOURCE) return;
    if (message.type === 'hello') {
        postToWorkbench({ type: 'ready' });
        syncWorkbenchLayout();
        return;
    }
    if (message.type === 'workbench-layout-ready') {
        overlay?.classList.add('card-workbench-inline-close');
        setWorkbenchTheme(message.night);
        syncWorkbenchLayout();
        return;
    }
    if (message.type === 'workbench-theme' && typeof message.night === 'boolean') {
        setWorkbenchTheme(message.night);
        return;
    }
    if (message.type === 'close-workbench') {
        closeWorkbench();
        return;
    }
    if (message.type !== 'request' || typeof message.id !== 'string' || message.id.length > 120 || typeof message.action !== 'string') return;

    try {
        const result = await handleAction(message.action, message.payload || {});
        postToWorkbench({ type: 'response', id: message.id, ok: true, result });
    } catch (error) {
        console.error(`[${EXTENSION_ID}] Workbench sync failed`, error);
        postToWorkbench({ type: 'response', id: message.id, ok: false, error: error?.message || '酒馆同步失败' });
    }
}

function closeWorkbench() {
    safeAreaObserver?.disconnect();
    safeAreaObserver = null;
    window.removeEventListener('resize', syncWorkbenchLayout);
    document.removeEventListener('fullscreenchange', syncWorkbenchLayout);
    document.removeEventListener('webkitfullscreenchange', syncWorkbenchLayout);
    restoreThemeColor?.();
    restoreThemeColor = null;
    document.documentElement.classList.remove('card-workbench-host-open');
    document.body.classList.remove('card-workbench-host-open');
    overlay?.remove();
    overlay = null;
    iframe = null;
    setWorkbenchTheme(false);
    document.getElementById('card_workbench_open')?.focus({ preventScroll: true });
}

function requestWorkbenchClose() {
    if (overlay?.classList.contains('card-workbench-inline-close')) postToWorkbench({ type: 'close-request' });
    else closeWorkbench();
}

function setWorkbenchTheme(night) {
    workbenchNight = night === true;
    document.documentElement.classList.toggle('card-workbench-host-night', workbenchNight);
    syncWorkbenchThemeColor();
}

function syncWorkbenchThemeColor() {
    if (overlay && mobileLayout()) {
        const existing = document.querySelector('meta[name="theme-color"]');
        const meta = existing || document.head.appendChild(document.createElement('meta'));
        const previous = meta.getAttribute('content');
        meta.name = 'theme-color';
        meta.content = workbenchNight ? '#080808' : '#ffffff';
        restoreThemeColor ??= () => {
            if (!existing) meta.remove();
            else if (previous === null) meta.removeAttribute('content');
            else meta.setAttribute('content', previous);
        };
    } else {
        restoreThemeColor?.();
        restoreThemeColor = null;
    }
}

function syncWorkbenchLayout() {
    if (!overlay || !iframe) return;
    const mobile = mobileLayout();
    syncWorkbenchThemeColor();
    const style = getComputedStyle(overlay.querySelector('.card-workbench-safe-area'));
    const outer = overlay.getBoundingClientRect();
    const frame = iframe.getBoundingClientRect();
    const gaps = { top: frame.top - outer.top, right: outer.right - frame.right, bottom: outer.bottom - frame.bottom, left: frame.left - outer.left };
    // Relay only the part of the unsafe area actually covered by the iframe.
    const insets = Object.fromEntries(Object.entries(gaps).map(([edge, gap]) => [edge, mobile ? Math.max(0, parseFloat(style.getPropertyValue(`padding-${edge}`)) - Math.max(0, gap)) : 0]));
    postToWorkbench({ type: 'workbench-layout', insets });
}

function openWorkbench() {
    if (overlay) return;
    document.documentElement.classList.add('card-workbench-host-open');
    document.body.classList.add('card-workbench-host-open');
    overlay = document.createElement('section');
    overlay.className = 'card-workbench-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '写卡工作台');

    const toolbar = document.createElement('div');
    toolbar.className = 'card-workbench-toolbar';
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.textContent = '×';
    closeButton.setAttribute('aria-label', '关闭写卡工作台');
    closeButton.title = '关闭';
    closeButton.addEventListener('click', requestWorkbenchClose);
    toolbar.append(closeButton);

    iframe = document.createElement('iframe');
    iframe.className = 'card-workbench-frame';
    iframe.title = '写卡工作台';
    iframe.allowFullscreen = true;
    const frameUrl = new URL('./workbench.html', import.meta.url);
    frameUrl.searchParams.set('v', '1.2.10');
    iframe.src = frameUrl.href;
    iframe.addEventListener('load', () => {
        postToWorkbench({ type: 'ready' });
        syncWorkbenchLayout();
    });
    overlay.addEventListener('click', event => {
        if (event.target === overlay) requestWorkbenchClose();
    });
    const safeArea = document.createElement('div');
    safeArea.className = 'card-workbench-safe-area';
    safeArea.setAttribute('aria-hidden', 'true');
    overlay.append(toolbar, iframe, safeArea);
    document.body.append(overlay);
    safeAreaObserver = new ResizeObserver(syncWorkbenchLayout);
    safeAreaObserver.observe(safeArea, { box: 'border-box' });
    window.addEventListener('resize', syncWorkbenchLayout);
    document.addEventListener('fullscreenchange', syncWorkbenchLayout);
    document.addEventListener('webkitfullscreenchange', syncWorkbenchLayout);
    syncWorkbenchLayout();
    closeButton.focus();
}

function onKeyDown(event) {
    if (event.key === 'Escape' && overlay && !document.fullscreenElement && !document.webkitFullscreenElement) requestWorkbenchClose();
}

function getUpdateSettings() {
    const settings = getContext().extensionSettings;
    return settings.cardWorkbench ??= {};
}

async function checkWorkbenchUpdate(status) {
    if (document.hidden || !navigator.onLine || updateInProgress || reloadRequired || Date.now() < nextUpdateCheck || getUpdateSettings().autoUpdate === false) return;
    nextUpdateCheck = Date.now() + AUTO_UPDATE_INTERVAL;
    updateInProgress = true;
    const check = async () => {
        const discovered = await fetch('/api/extensions/discover', { cache: 'no-cache', signal: AbortSignal.timeout(15_000) });
        if (!discovered.ok) throw new Error(`discover HTTP ${discovered.status}`);
        const extension = (await discovered.json()).find(item => item.name === EXTENSION_ID);
        if (!extension || !['global', 'local'].includes(extension.type) || (extension.type === 'global' && !isAdmin())) return;
        const request = (action, timeout) => fetch(`/api/extensions/${action}`, {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ extensionName: EXTENSION_FOLDER, global: extension.type === 'global' }),
            signal: AbortSignal.timeout(timeout),
        });
        const response = await request('version', 30_000);
        if (!response.ok) throw new Error(`version HTTP ${response.status}`);
        const version = await response.json();
        const officialRepo = /^https:\/\/github\.com\/mxjzj520\/card-workbench(?:\.git)?\/?$/i;
        if (version.currentBranchName !== 'main' || !officialRepo.test(version.remoteUrl || '')) {
            status.textContent = '自动更新适用于通过官方仓库链接安装的主分支。';
            return;
        }
        if (version.isUpToDate !== false || getUpdateSettings().autoUpdate === false) return;
        const result = await request('update', 60_000);
        if (!result.ok) throw new Error(`update HTTP ${result.status}`);
        await result.json();
        reloadRequired = true;
        status.textContent = '工作台新版已下载，保存后刷新酒馆即可使用。';
        globalThis.toastr?.info(status.textContent, '写卡工作台');
    };
    try {
        if (navigator.locks) {
            await navigator.locks.request(`card-workbench:update:${EXTENSION_FOLDER}`, { ifAvailable: true }, lock => lock && check());
        } else {
            await check();
        }
    } catch (error) {
        status.textContent = '暂未完成更新检查，请确认酒馆服务器能访问 GitHub。';
        console.warn('写卡工作台自动更新未完成', error);
    } finally {
        updateInProgress = false;
    }
}

export async function init() {
    const settingsContainer = document.getElementById('extensions_settings');
    if (!settingsContainer || document.getElementById('card_workbench_extension_settings')) return;
    const html = await renderExtensionTemplateAsync(EXTENSION_ID, 'settings');
    const wrapper = document.createElement('div');
    wrapper.innerHTML = html;
    const settings = wrapper.firstElementChild;
    if (!settings) return;
    settingsContainer.append(settings);
    settings.querySelector('#card_workbench_open')?.addEventListener('click', openWorkbench);
    const autoUpdate = settings.querySelector('#card_workbench_auto_update');
    const updateStatus = settings.querySelector('#card_workbench_update_status');
    if (autoUpdate && updateStatus) {
        autoUpdate.checked = getUpdateSettings().autoUpdate !== false;
        const check = () => void checkWorkbenchUpdate(updateStatus);
        autoUpdate.addEventListener('change', () => {
            getUpdateSettings().autoUpdate = autoUpdate.checked;
            getContext().saveSettingsDebounced();
            if (autoUpdate.checked) { nextUpdateCheck = 0; check(); }
        });
        setTimeout(check, 1500);
        setInterval(check, AUTO_UPDATE_INTERVAL);
        document.addEventListener('visibilitychange', check);
        window.addEventListener('online', check);
    }
    window.addEventListener('message', onWorkbenchMessage);
    window.addEventListener('keydown', onKeyDown);
}






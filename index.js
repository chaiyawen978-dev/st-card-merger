// 角色卡聊天合并 & 打包 —— SillyTavern 第三方扩展
// 功能：
//  1. 找出同名的重复角色卡（同一张卡导入了多次），把它们所有的聊天记录合并进一张卡；
//     每段聊天写入后都会重新读回、逐条比对，全部一致才算成功。
//  2. 把一张角色卡 + 它的全部聊天记录打成一个 .stbundle.json 文件，用于备份/转移；
//  3. 在另一台酒馆导入这个文件，自动恢复角色卡和全部聊天，并逐条核对。

const ctx = () => SillyTavern.getContext();
const headers = (omit = false) => ctx().getRequestHeaders(omit ? { omitContentType: true } : undefined);
const BUNDLE_FORMAT = 'st-card-chat-bundle';

let logEl = null;
function log(msg, cls = '') {
    console.log('[CardChatMerger]', msg);
    if (!logEl) return;
    const line = document.createElement('div');
    if (cls) line.className = cls;
    line.textContent = msg;
    logEl.appendChild(line);
    logEl.scrollTop = logEl.scrollHeight;
}

async function post(url, body) {
    const res = await fetch(url, { method: 'POST', headers: headers(), body: JSON.stringify(body), cache: 'no-cache' });
    if (!res.ok) throw new Error(`${url} 返回 ${res.status}`);
    return res;
}

// ---------- 底层：读写聊天 ----------
async function listChats(avatar) {
    const res = await post('/api/characters/chats', { avatar_url: avatar, simple: true });
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    return data.map(x => String(x.file_id ?? x.file_name).replace(/\.jsonl$/, ''));
}

async function getChat(avatar, fileId) {
    const res = await post('/api/chats/get', { avatar_url: avatar, file_name: fileId });
    const data = await res.json();
    return Array.isArray(data) ? data : [];
}

async function saveChat(avatar, fileId, chat) {
    const res = await post('/api/chats/save', { avatar_url: avatar, file_name: fileId, chat, force: true });
    const data = await res.json().catch(() => ({}));
    if (data.error) throw new Error('保存失败：' + data.error);
}

// 写入后读回，逐条比对（忽略 header 里的 integrity 字段差异）
function normalize(chat) {
    return chat.map((m, i) => {
        if (i === 0 && m && m.chat_metadata) {
            const c = structuredClone(m);
            delete c.chat_metadata.integrity;
            return JSON.stringify(c);
        }
        return JSON.stringify(m);
    });
}
async function verifyChat(avatar, fileId, expected) {
    const got = await getChat(avatar, fileId);
    if (got.length !== expected.length) return { ok: false, why: `条数不一致：应为 ${expected.length}，实际 ${got.length}` };
    const a = normalize(expected), b = normalize(got);
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return { ok: false, why: `第 ${i} 条内容不一致` };
    }
    return { ok: true };
}

function uniqueName(base, taken) {
    let name = base, n = 2;
    while (taken.has(name)) name = `${base} (${n++})`;
    taken.add(name);
    return name;
}

function cardName(c) { return (c?.data?.name || c?.name || '').trim(); }
function keyOf(c) { return cardName(c).toLowerCase().replace(/\s+/g, ' '); }

// ---------- 功能 1：合并重复角色卡 ----------
async function findDuplicateGroups() {
    await ctx().getCharacters();
    const chars = ctx().characters.filter(c => c && c.avatar);
    const groups = new Map();
    for (const c of chars) {
        const k = keyOf(c);
        if (!k) continue;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(c);
    }
    const result = [];
    for (const [, list] of groups) {
        if (list.length < 2) continue;
        const withCounts = [];
        for (const c of list) withCounts.push({ char: c, chats: await listChats(c.avatar) });
        withCounts.sort((x, y) => y.chats.length - x.chats.length);
        result.push(withCounts);
    }
    return result;
}

async function mergeGroup(group, targetAvatar, deleteAfter) {
    const target = group.find(g => g.char.avatar === targetAvatar);
    const sources = group.filter(g => g.char.avatar !== targetAvatar);
    const taken = new Set(await listChats(targetAvatar));
    log(`▶ 合并到「${cardName(target.char)}」(${targetAvatar})，原有 ${taken.size} 段聊天`);

    let moved = 0, failed = 0;
    const verifiedSources = [];
    for (const src of sources) {
        let srcOk = true;
        for (const fileId of src.chats) {
            try {
                const chat = await getChat(src.char.avatar, fileId);
                if (!chat.length) { log(`  · 跳过空聊天 ${fileId}`); continue; }
                const newId = uniqueName(fileId, taken);
                await saveChat(targetAvatar, newId, chat);
                const v = await verifyChat(targetAvatar, newId, chat);
                if (v.ok) { moved++; log(`  ✔ ${src.char.avatar} / ${fileId} → ${newId}（${chat.length} 条，核对一致）`, 'ccm-ok'); }
                else { failed++; srcOk = false; log(`  ✘ ${fileId}：${v.why}`, 'ccm-bad'); }
            } catch (e) {
                failed++; srcOk = false; log(`  ✘ ${fileId}：${e.message}`, 'ccm-bad');
            }
        }
        if (srcOk) verifiedSources.push(src);
    }
    log(`完成：成功 ${moved} 段，失败 ${failed} 段。`, failed ? 'ccm-bad' : 'ccm-ok');

    if (deleteAfter && failed === 0) {
        for (const src of verifiedSources) {
            await post('/api/characters/delete', { avatar_url: src.char.avatar, delete_chats: true });
            log(`  🗑 已删除重复卡 ${src.char.avatar}（其聊天已全部复制并核对）`);
        }
    } else if (deleteAfter && failed) {
        log('有失败项，为安全起见没有删除任何重复卡。', 'ccm-bad');
    }
    await ctx().getCharacters();
    return { moved, failed };
}

// ---------- 功能 2/3：打包导出 & 导入 ----------
async function blobToBase64(blob) {
    return new Promise((ok, err) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = err; r.readAsDataURL(blob); });
}
function base64ToBlob(b64, type = 'image/png') {
    const bin = atob(b64); const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type });
}

async function exportBundle(avatar) {
    const char = ctx().characters.find(c => c.avatar === avatar);
    log(`▶ 打包「${cardName(char)}」`);
    const res = await post('/api/characters/export', { avatar_url: avatar, format: 'png' });
    const png = await blobToBase64(await res.blob());
    const chats = [];
    let total = 0;
    for (const id of await listChats(avatar)) {
        const chat = await getChat(avatar, id);
        chats.push({ file_id: id, messages: chat });
        total += chat.length;
        log(`  · ${id}（${chat.length} 条）`);
    }
    const bundle = { format: BUNDLE_FORMAT, version: 1, exported_at: new Date().toISOString(), name: cardName(char), avatar, card_png_base64: png, chats, total_lines: total };
    const blob = new Blob([JSON.stringify(bundle)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${cardName(char) || 'character'}_${chats.length}段聊天.stbundle.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    log(`完成：${chats.length} 段聊天，共 ${total} 行，已下载。`, 'ccm-ok');
}

async function importBundle(file) {
    const bundle = JSON.parse(await file.text());
    if (bundle.format !== BUNDLE_FORMAT) throw new Error('不是本插件导出的打包文件');
    log(`▶ 导入「${bundle.name}」，${bundle.chats.length} 段聊天`);

    // 如果本机已有同名角色卡，询问是并入它还是新建
    await ctx().getCharacters();
    const existing = ctx().characters.find(c => keyOf(c) === bundle.name.trim().toLowerCase().replace(/\s+/g, ' '));
    let avatar;
    if (existing && confirm(`本机已有角色卡「${cardName(existing)}」。\n确定 = 把聊天并入这张卡\n取消 = 新导入一张卡`)) {
        avatar = existing.avatar;
    } else {
        const fd = new FormData();
        fd.append('avatar', new File([base64ToBlob(bundle.card_png_base64)], `${bundle.name || 'card'}.png`, { type: 'image/png' }));
        fd.append('file_type', 'png');
        const res = await fetch('/api/characters/import', { method: 'POST', headers: headers(true), body: fd, cache: 'no-cache' });
        const data = await res.json();
        if (!res.ok || data.error || !data.file_name) throw new Error('角色卡导入失败');
        avatar = `${data.file_name}.png`;
        log(`  ✔ 角色卡已导入：${avatar}`, 'ccm-ok');
    }

    const taken = new Set(await listChats(avatar));
    let ok = 0, bad = 0;
    for (const c of bundle.chats) {
        try {
            const id = uniqueName(c.file_id, taken);
            await saveChat(avatar, id, c.messages);
            const v = await verifyChat(avatar, id, c.messages);
            if (v.ok) { ok++; log(`  ✔ ${id}（${c.messages.length} 条，核对一致）`, 'ccm-ok'); }
            else { bad++; log(`  ✘ ${id}：${v.why}`, 'ccm-bad'); }
        } catch (e) { bad++; log(`  ✘ ${c.file_id}：${e.message}`, 'ccm-bad'); }
    }
    await ctx().getCharacters();
    log(`完成：成功 ${ok} 段，失败 ${bad} 段。`, bad ? 'ccm-bad' : 'ccm-ok');
}

// ---------- 界面 ----------
function fillCharSelect(sel) {
    sel.innerHTML = '';
    for (const c of [...ctx().characters].filter(c => c?.avatar).sort((a, b) => cardName(a).localeCompare(cardName(b)))) {
        const o = document.createElement('option');
        o.value = c.avatar; o.textContent = `${cardName(c)}  (${c.avatar})`;
        sel.appendChild(o);
    }
    const cur = ctx().characterId;
    if (cur !== undefined && ctx().characters[cur]) sel.value = ctx().characters[cur].avatar;
}

function renderGroups(container, groups) {
    container.innerHTML = '';
    if (!groups.length) { container.textContent = '没有找到重复的角色卡。'; return; }
    for (const group of groups) {
        const box = document.createElement('div'); box.className = 'ccm-group';
        const title = document.createElement('b');
        title.textContent = `${cardName(group[0].char)} —— ${group.length} 张重复卡，共 ${group.reduce((s, g) => s + g.chats.length, 0)} 段聊天`;
        box.appendChild(title);
        for (const g of group) {
            const d = document.createElement('div'); d.className = 'ccm-card';
            d.textContent = `• ${g.char.avatar}：${g.chats.length} 段聊天`;
            box.appendChild(d);
        }
        const row = document.createElement('div'); row.className = 'ccm-row';
        const sel = document.createElement('select'); sel.className = 'text_pole';
        for (const g of group) { const o = document.createElement('option'); o.value = g.char.avatar; o.textContent = `保留：${g.char.avatar}`; sel.appendChild(o); }
        const delLbl = document.createElement('label'); delLbl.className = 'checkbox_label';
        const del = document.createElement('input'); del.type = 'checkbox';
        delLbl.append(del, document.createTextNode(' 核对全部成功后删除其它重复卡'));
        const btn = document.createElement('div'); btn.className = 'menu_button'; btn.textContent = '合并聊天到这张卡';
        btn.onclick = async () => {
            if (del.checked && !confirm('合并全部核对成功后，将删除其它重复卡（聊天已复制到保留的卡）。继续？')) return;
            btn.classList.add('disabled');
            try { await mergeGroup(group, sel.value, del.checked); toastr.success('合并完成，详情见日志'); }
            catch (e) { log('出错：' + e.message, 'ccm-bad'); toastr.error(e.message); }
            btn.classList.remove('disabled');
        };
        row.append(sel, btn, delLbl);
        box.appendChild(row);
        container.appendChild(box);
    }
}

function buildPanel() {
    const html = `
<div id="ccm_panel" class="inline-drawer">
  <div class="inline-drawer-toggle inline-drawer-header">
    <b>角色卡聊天合并 & 打包</b>
    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
  </div>
  <div class="inline-drawer-content">
    <small>同一张卡导入多次产生的重复卡，可把所有聊天合并到一张；每段聊天写入后都会读回逐条核对。</small>
    <div class="ccm-row"><div id="ccm_scan" class="menu_button">扫描重复角色卡</div></div>
    <div id="ccm_groups"></div>
    <hr>
    <small>备份 / 转移：把一张卡和它全部聊天打成一个文件，到另一台酒馆导入。</small>
    <div class="ccm-row"><select id="ccm_char" class="text_pole"></select></div>
    <div class="ccm-row">
      <div id="ccm_export" class="menu_button">导出打包</div>
      <div id="ccm_import" class="menu_button">导入打包</div>
      <input id="ccm_file" type="file" accept=".json" hidden>
    </div>
    <div id="ccm_log" class="ccm-log"></div>
  </div>
</div>`;
    const target = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    target.insertAdjacentHTML('beforeend', html);
    logEl = document.getElementById('ccm_log');

    const charSel = document.getElementById('ccm_char');
    fillCharSelect(charSel);
    charSel.addEventListener('focus', () => fillCharSelect(charSel));

    document.getElementById('ccm_scan').onclick = async () => {
        const c = document.getElementById('ccm_groups'); c.textContent = '扫描中…';
        try { renderGroups(c, await findDuplicateGroups()); } catch (e) { c.textContent = '扫描失败：' + e.message; }
    };
    document.getElementById('ccm_export').onclick = async () => {
        if (!charSel.value) return toastr.warning('先选择角色卡');
        try { await exportBundle(charSel.value); } catch (e) { log('出错：' + e.message, 'ccm-bad'); toastr.error(e.message); }
    };
    const fileIn = document.getElementById('ccm_file');
    document.getElementById('ccm_import').onclick = () => fileIn.click();
    fileIn.onchange = async () => {
        const f = fileIn.files[0]; fileIn.value = '';
        if (!f) return;
        try { await importBundle(f); toastr.success('导入完成，详情见日志'); fillCharSelect(charSel); }
        catch (e) { log('出错：' + e.message, 'ccm-bad'); toastr.error(e.message); }
    };
}

jQuery(() => buildPanel());

// 合并角色卡 · SillyTavern 前端扩展
// 同一张角色卡导入了好几次？魔法棒 → 合并角色卡：所有聊天记录都搬进「最后导入的那张」，
// 这张卡的时间改回「第一次导入的时间」。
// 每段聊天搬过去后都会读回来逐条核对，全对上才删多余的卡；有一段不对就一张都不删。
// 还能把一张卡 + 全部聊天打成一个备份文件，换酒馆时一键导入。
(() => {
    const ctx = () => { try { return SillyTavern.getContext(); } catch (e) { return {}; } };
    const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const headers = (noType) => { try { return ctx().getRequestHeaders?.(noType ? { omitContentType: true } : undefined) || { 'Content-Type': 'application/json' }; } catch (e) { return { 'Content-Type': 'application/json' }; } };
    async function post(url, body) {
        const r = await fetch(url, { method: 'POST', headers: headers(), body: JSON.stringify(body), cache: 'no-cache' });
        if (!r.ok) throw new Error(`${url} ${r.status}`);
        return r;
    }
    function toast(msg, kind = 'info') { try { window.toastr?.[kind]?.(msg, '', { timeOut: 2600, preventDuplicates: true }); } catch (e) { } }
    const BUNDLE = 'st-card-chat-bundle';
    const nameOf = c => String(c?.data?.name || c?.name || '').trim();
    const keyOf = c => nameOf(c).toLowerCase().replace(/\s+/g, ' ');
    // 导入时间：卡里的 create_date，没有就用文件时间
    const timeOf = c => { const t = Date.parse(c?.create_date || ''); return Number.isFinite(t) ? t : (Number(c?.date_added) || 0); };
    const fmt = t => { if (!t) return ''; const d = new Date(t), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };

    /* ---------- 读写聊天 ---------- */
    async function listChats(avatar) {
        try {
            const d = await (await post('/api/characters/chats', { avatar_url: avatar, simple: true })).json();
            return Array.isArray(d) ? d.map(x => String(x.file_id ?? x.file_name).replace(/\.jsonl$/, '')) : [];
        } catch (e) { return []; }
    }
    async function getChat(avatar, id) {
        const d = await (await post('/api/chats/get', { avatar_url: avatar, file_name: id })).json();
        return Array.isArray(d) ? d : [];
    }
    async function saveChat(avatar, id, chat) {
        const r = await post('/api/chats/save', { avatar_url: avatar, file_name: id, chat, force: true });
        const d = await r.json().catch(() => ({}));
        if (d.error) throw new Error('保存失败');
    }
    // 逐条核对（开头那条的 integrity 每次保存会变，不算）
    const norm = chat => chat.map((m, i) => {
        if (i === 0 && m?.chat_metadata) { const c = structuredClone(m); delete c.chat_metadata.integrity; return JSON.stringify(c); }
        return JSON.stringify(m);
    });
    async function verify(avatar, id, want) {
        const got = await getChat(avatar, id);
        if (got.length !== want.length) return `条数不对（${got.length}/${want.length}）`;
        const a = norm(want), b = norm(got);
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return `第 ${i} 条不一致`;
        return '';
    }
    // 搬一段聊天：同名自动加 (2)(3)，绝不覆盖
    async function copyChat(avatar, id, chat, taken) {
        let name = id, n = 2;
        while (taken.has(name)) name = `${id} (${n++})`;
        taken.add(name);
        await saveChat(avatar, name, chat);
        return verify(avatar, name, chat);
    }

    /* ---------- 找重复卡 ---------- */
    let groups = []; // [{ key, title, cards:[{avatar, chats:[]}], keep, state, msg }]
    async function scan() {
        groups = []; busy = true; draw('正在找重复的卡…');
        try {
            await ctx().getCharacters?.();
            const map = new Map();
            for (const c of ctx().characters || []) {
                if (!c?.avatar) continue;
                const k = keyOf(c); if (!k) continue;
                if (!map.has(k)) map.set(k, { key: k, title: nameOf(c), cards: [] });
                map.get(k).cards.push({ avatar: c.avatar, chats: [], t: timeOf(c) });
            }
            for (const g of map.values()) {
                if (g.cards.length < 2) continue;
                for (const card of g.cards) card.chats = await listChats(card.avatar);
                g.cards.sort((a, b) => b.t - a.t); // 最后导入的排最前
                g.keep = g.cards[0].avatar;          // 默认留最后导入的那张
                g.first = Math.min(...g.cards.map(c => c.t).filter(Boolean)); // 第一次导入的时间 g.state = 'wait'; g.msg = '';
                groups.push(g);
            }
            groups.sort((a, b) => a.title.localeCompare(b.title, 'zh'));
        } catch (e) { toast('读不到角色列表', 'error'); }
        busy = false; draw();
    }

    async function merge(g, removeExtra) {
        g.state = 'busy'; g.msg = '搬聊天中…'; draw();
        const taken = new Set(await listChats(g.keep));
        let ok = 0, bad = 0, lines = 0;
        for (const card of g.cards) {
            if (card.avatar === g.keep) continue;
            for (const id of card.chats) {
                try {
                    const chat = await getChat(card.avatar, id);
                    if (!chat.length) continue;
                    const err = await copyChat(g.keep, id, chat, taken);
                    if (err) { bad++; console.warn('[合并角色卡]', card.avatar, id, err); }
                    else { ok++; lines += chat.length; }
                } catch (e) { bad++; console.warn('[合并角色卡]', card.avatar, id, e); }
                g.msg = `已搬 ${ok} 段${bad ? `，${bad} 段失败` : ''}`; draw();
            }
        }
        if (bad) { g.state = 'err'; g.msg = `${bad} 段没对上，多余的卡没删，可以重试`; draw(); toast(`「${g.title}」有 ${bad} 段聊天没对上，已保留原卡`, 'error'); return; }
        // 留下的卡，时间改回第一次导入的时间
        if (g.first && Number.isFinite(g.first)) {
            try { await post('/api/characters/merge-attributes', { avatar: g.keep, create_date: new Date(g.first).toISOString() }); }
            catch (e) { console.warn('[合并角色卡] 改时间失败', e); }
        }
        if (removeExtra) {
            for (const card of g.cards) {
                if (card.avatar === g.keep) continue;
                try { await post('/api/characters/delete', { avatar_url: card.avatar, delete_chats: true }); } catch (e) { }
            }
        }
        try { await ctx().getCharacters?.(); } catch (e) { }
        g.state = 'done'; g.canDelete = !removeExtra;
        g.msg = `${ok} 段聊天、${lines} 条消息全部核对一致${removeExtra ? '，已合成一张卡' : ''}，时间 ${fmt(g.first)}`;
        draw(); toast(`「${g.title}」合并好了`, 'success');
    }

    // 只搬聊天之后，再删旧卡（聊天已经核对过，旧卡连同旧聊天文件一起删，省空间）
    async function deleteOld(g) {
        const olds = g.cards.filter(c => c.avatar !== g.keep);
        if (!olds.length || !confirm(`删掉 ${olds.length} 张旧卡和它们的旧聊天文件？\n聊天已经搬进留下的卡并核对过。`)) return;
        g.state = 'busy'; g.msg = '删旧卡中…'; draw();
        let bad = 0;
        for (const c of olds) { try { await post('/api/characters/delete', { avatar_url: c.avatar, delete_chats: true }); } catch (e) { bad++; } }
        try { await ctx().getCharacters?.(); } catch (e) { }
        g.cards = g.cards.filter(c => c.avatar === g.keep); g.canDelete = false;
        g.state = 'done'; g.msg = bad ? `${bad} 张旧卡没删掉` : '旧卡已删，只剩一张';
        draw(); toast(bad ? `${bad} 张旧卡没删掉` : `「${g.title}」旧卡已删`, bad ? 'error' : 'success');
    }

    /* ---------- 备份打包 ---------- */
    const toB64 = blob => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = no; r.readAsDataURL(blob); });
    const fromB64 = b64 => { const s = atob(b64), a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return new Blob([a], { type: 'image/png' }); };
    function currentAvatar() { const c = ctx(); return c.characterId !== undefined && c.characterId !== null && c.characterId !== '' ? c.characters?.[c.characterId]?.avatar : ''; }

    async function exportOne(avatar) {
        const c = (ctx().characters || []).find(x => x.avatar === avatar);
        if (!c) return toast('先打开一个角色的聊天', 'warning');
        busy = true; draw(`正在打包「${nameOf(c)}」…`);
        try {
            const png = await toB64(await (await post('/api/characters/export', { avatar_url: avatar, format: 'png' })).blob());
            const chats = []; let lines = 0;
            for (const id of await listChats(avatar)) { const m = await getChat(avatar, id); chats.push({ file_id: id, messages: m }); lines += m.length; }
            const data = { format: BUNDLE, version: 1, exported_at: new Date().toISOString(), name: nameOf(c), avatar, card_png_base64: png, chats, total_lines: lines };
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
            a.download = `${nameOf(c) || 'character'}_${chats.length}段聊天.stbundle.json`;
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(a.href), 8000);
            toast(`已导出 ${chats.length} 段聊天`, 'success');
        } catch (e) { toast('导出失败', 'error'); }
        busy = false; draw();
    }

    async function importFile(file) {
        busy = true; draw('正在导入…');
        try {
            const b = JSON.parse(await file.text());
            if (b.format !== BUNDLE) throw new Error('不是合并角色卡导出的备份');
            await ctx().getCharacters?.();
            const k = String(b.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
            const same = (ctx().characters || []).find(c => keyOf(c) === k);
            let avatar = '';
            if (same && confirm(`已经有「${nameOf(same)}」了。\n确定：聊天并进这张卡\n取消：再导入一张新卡`)) avatar = same.avatar;
            else {
                const fd = new FormData();
                fd.append('avatar', new File([fromB64(b.card_png_base64)], `${b.name || 'card'}.png`, { type: 'image/png' }));
                fd.append('file_type', 'png');
                const r = await fetch('/api/characters/import', { method: 'POST', headers: headers(true), body: fd, cache: 'no-cache' });
                const d = await r.json();
                if (!r.ok || d.error || !d.file_name) throw new Error('角色卡导入失败');
                avatar = `${d.file_name}.png`;
            }
            const taken = new Set(await listChats(avatar));
            let ok = 0, bad = 0;
            for (const c of b.chats || []) {
                try { (await copyChat(avatar, c.file_id, c.messages, taken)) ? bad++ : ok++; }
                catch (e) { bad++; }
                draw(`导入聊天 ${ok + bad}/${b.chats.length}…`);
            }
            await ctx().getCharacters?.();
            toast(bad ? `导入完成，${bad} 段没对上` : `「${b.name}」${ok} 段聊天全部导入，核对一致`, bad ? 'error' : 'success');
        } catch (e) { toast(e.message || '导入失败', 'error'); }
        busy = false; draw();
        scan();
    }

    /* ---------- 页面 ---------- */
    let root = null, busy = false, picking = -1;
    const X = '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>';
    const OK = '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
    function open() {
        try { const m = document.getElementById('extensionsMenu'); if (m) m.style.display = 'none'; } catch (e) { }
        if (root) return;
        root = document.createElement('div'); root.id = 'cm_root';
        root.innerHTML = `<div class="cm-mask"></div><div class="cm-sheet"><div class="cm-grab"></div>
<div class="cm-hd"><div class="cm-name">合并角色卡</div><div class="cm-n"></div><button type="button" class="cm-x" data-act="close" aria-label="关闭">${X}</button></div>
<div class="cm-list"></div>
<div class="cm-foot"></div><input type="file" accept=".json" class="cm-file" hidden></div>`;
        document.body.appendChild(root);
        void root.offsetHeight; root.classList.add('in');
        root.querySelector('.cm-file').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) importFile(f); });
        root.addEventListener('click', e => {
            if (e.target.classList.contains('cm-mask')) return close();
            const b = e.target.closest('[data-act]'); if (!b || busy && b.dataset.act !== 'close') return;
            const a = b.dataset.act, g = groups[Number(b.dataset.i)];
            if (a === 'close') close();
            else if (a === 'scan') scan();
            else if (a === 'pick') { picking = picking === Number(b.dataset.i) ? -1 : Number(b.dataset.i); draw(); }
            else if (a === 'keep' && g) { g.keep = b.dataset.av; draw(); }
            else if (a === 'merge' && g) { picking = -1; merge(g, true); }
            else if (a === 'move' && g) { picking = -1; merge(g, false); }
            else if (a === 'del' && g) deleteOld(g);
            else if (a === 'export') exportOne(currentAvatar());
            else if (a === 'import') root.querySelector('.cm-file').click();
        });
        draw();
        if (!groups.length) scan();
    }
    function close() { if (!root) return; const r = root; root = null; picking = -1; r.classList.remove('in'); setTimeout(() => r.remove(), 200); }
    function draw(status) {
        if (!root) return;
        const left = groups.filter(g => g.state !== 'done').length;
        root.querySelector('.cm-n').textContent = status ? '' : (groups.length ? (left ? `${left} 组重复` : '都合并好了') : '');
        const list = root.querySelector('.cm-list');
        if (status) list.innerHTML = `<div class="cm-empty">${esc(status)}</div>`;
        else if (!groups.length) list.innerHTML = '<div class="cm-empty">没有重复的角色卡</div>';
        else list.innerHTML = groups.map((g, i) => {
            const total = g.cards.reduce((s, c) => s + c.chats.length, 0);
            const sub = g.msg || `${g.cards.length} 张卡 · ${total} 段聊天`;
            const right = g.state === 'done' && g.canDelete ? `<button type="button" class="cm-b ghost" data-act="del" data-i="${i}">删旧卡</button>`
                : g.state === 'done' ? `<span class="cm-ok">${OK}</span>`
                : g.state === 'busy' ? '<span class="cm-s">…</span>'
                : `<button type="button" class="cm-b ${g.state === 'err' ? 'ghost' : ''}" data-act="pick" data-i="${i}">${g.state === 'err' ? '重试' : '合并'}</button>`;
            const more = picking === i ? `<div class="cm-pick"><div class="cm-tip">聊天都搬进选中的卡（默认最后导入的），时间改回第一次导入：${esc(fmt(g.first))}</div>
${g.cards.map(c => `<div class="cm-opt ${c.avatar === g.keep ? 'on' : ''}" data-act="keep" data-i="${i}" data-av="${esc(c.avatar)}"><span class="cm-dot"></span><span class="cm-ot">${esc(fmt(c.t) || c.avatar)}${c === g.cards[0] ? ' · 最后导入' : ''}</span><span class="cm-oc">${c.chats.length} 段</span></div>`).join('')}
<div class="cm-btns"><button type="button" class="cm-sec" data-act="move" data-i="${i}">只搬聊天</button><button type="button" class="cm-main" data-act="merge" data-i="${i}">合成一张卡</button></div></div>` : '';
            return `<div class="cm-row s-${g.state}"><div class="cm-t"><div class="cm-ti">${esc(g.title)}</div><div class="cm-sub">${esc(sub)}</div></div>${right}</div>${more}`;
        }).join('');
        root.querySelector('.cm-foot').innerHTML = `<button type="button" class="cm-sec" data-act="import">导入备份</button><button type="button" class="cm-sec" data-act="export">备份当前角色</button><button type="button" class="cm-main" data-act="scan">重新查找</button>`;
    }

    /* ---------- 入口 ---------- */
    function wand() {
        if (document.getElementById('cm-wand')) return;
        const m = document.getElementById('extensionsMenu'); if (!m) return;
        const it = document.createElement('div'); it.id = 'cm-wand'; it.className = 'list-group-item flex-container flexGap5 interactable'; it.tabIndex = 0;
        it.innerHTML = '<div class="fa-fw fa-solid fa-object-group extensionsMenuExtensionButton"></div><span>合并角色卡</span>';
        it.addEventListener('click', open); m.appendChild(it);
    }
    function panel() {
        if (document.getElementById('cm-settings')) return;
        const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings'); if (!host) return;
        const el = document.createElement('div'); el.id = 'cm-settings';
        el.innerHTML = `<div class="inline-drawer"><div class="inline-drawer-toggle inline-drawer-header"><b>合并角色卡</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
<div class="inline-drawer-content"><div class="flex-container"><div class="menu_button" id="cm-open">打开合并角色卡</div></div>
<small>同一张卡导入多次时，把重复的卡合成一张，聊天全搬进去，逐条核对。入口也在魔法棒里。</small></div></div>`;
        host.appendChild(el);
        el.querySelector('#cm-open').addEventListener('click', open);
    }
    function init() {
        const ui = () => { wand(); panel(); };
        ui();
        let n = 0; const t = setInterval(() => { ui(); if ((document.getElementById('cm-wand') && document.getElementById('cm-settings')) || ++n > 30) clearInterval(t); }, 1000);
        window.CardMerger = { open };
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

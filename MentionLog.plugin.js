/**
 * @name MentionLog
 * @author Asteer
 * @version 1.0.0
 * @description Never miss a ping. MentionLog keeps a searchable history of every time you're mentioned (users, replies, @everyone, your roles) and lets you jump straight to the message. Fully rebindable hotkeys, unread badge, keyboard navigation.
 */

/* ----------------------------------------------------------------------------
 * MentionLog
 * Default hotkeys (all rebindable in the plugin settings):
 *   Ctrl+Alt+M  Open / close the mention log
 *   Ctrl+Alt+J  Jump to your oldest unread mention
 *   Ctrl+Alt+R  Mark all mentions as read
 * Inside the log: Up/Down select, Enter jump, Shift+Delete remove, Esc close.
 * Requires BetterDiscord 1.8.0 or newer.
 * ------------------------------------------------------------------------- */

const DEFAULT_KEYBINDS = {
    toggle:   { ctrl: true, alt: true, shift: false, meta: false, code: "KeyM" },
    next:     { ctrl: true, alt: true, shift: false, meta: false, code: "KeyJ" },
    markRead: { ctrl: true, alt: true, shift: false, meta: false, code: "KeyR" }
};

const DEFAULT_SETTINGS = {
    logEveryone: true,          // @everyone / @here
    logRoles: true,             // mentions of roles you have
    logReplies: true,           // replies to your messages that ping you
    ignoreMuted: false,         // skip muted servers / channels
    skipFocusedChannel: true,   // skip the channel you're looking at right now
    autoReadOnView: false,      // mark mentions read when you open that channel
    showToast: true,
    buttonMode: "auto",         // "auto" = chat bar (floating bell if unavailable) | "floating" | "hidden"
    maxEntries: 200,
    btnPos: null,
    keybinds: DEFAULT_KEYBINDS
};

const ACTION_LABELS = {
    toggle: "Open / close the mention log",
    next: "Jump to next unread mention",
    markRead: "Mark all mentions as read"
};

const CHANGELOG = [
    {
        title: "Added",
        type: "added",
        items: [
            "Initial public release."
        ]
    }
];

const MODIFIER_CODES = ["ControlLeft", "ControlRight", "AltLeft", "AltRight", "ShiftLeft", "ShiftRight", "MetaLeft", "MetaRight"];

module.exports = class MentionLog {
    constructor(meta) {
        this.meta = meta || {};
        this.version = this.meta.version || "1.0.0";

        const saved = BdApi.Data.load("MentionLog", "settings") || {};
        this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
        if (saved.buttonMode === undefined && saved.showButton === false) this.settings.buttonMode = "hidden";
        delete this.settings.showButton;
        this.settings.keybinds = {};
        for (const k of Object.keys(DEFAULT_KEYBINDS)) {
            this.settings.keybinds[k] = Object.assign({}, DEFAULT_KEYBINDS[k], (saved.keybinds || {})[k]);
        }

        this.log = BdApi.Data.load("MentionLog", "log") || [];
        this.panelOpen = false;
        this.recording = false;
        this.tab = "all";
        this.query = "";
        this.sel = 0;
        this.helpOpen = false;
    }

    /* ============================== lifecycle ============================== */

    start() {
        const W = BdApi.Webpack;
        const store = (name) => (W.getStore ? W.getStore(name) : null);

        this.UserStore = store("UserStore");
        this.ChannelStore = store("ChannelStore");
        this.GuildStore = store("GuildStore");
        this.GuildMemberStore = store("GuildMemberStore");
        this.SelectedChannelStore = store("SelectedChannelStore");
        this.GuildSettings = store("UserGuildSettingsStore");

        this.Dispatcher =
            W.getByKeys("subscribe", "unsubscribe", "dispatch") ||
            (this.UserStore && this.UserStore._dispatcher);
        this.transitionTo = W.getByStrings("transitionTo - Transitioning to", { searchExports: true });
        this.MessageActions = W.getByKeys("jumpToMessage");

        if (!this.Dispatcher || !this.UserStore) {
            BdApi.UI.showToast("MentionLog: couldn't find Discord internals. Discord may have updated; check for a plugin update.", { type: "error" });
            return;
        }

        this.onMessage = this.onMessage.bind(this);
        this.onDelete = this.onDelete.bind(this);
        this.onChannelSelect = this.onChannelSelect.bind(this);
        this.Dispatcher.subscribe("MESSAGE_CREATE", this.onMessage);
        this.Dispatcher.subscribe("MESSAGE_DELETE", this.onDelete);
        this.Dispatcher.subscribe("MESSAGE_DELETE_BULK", this.onDelete);
        this.Dispatcher.subscribe("CHANNEL_SELECT", this.onChannelSelect);

        this.onKey = this.onKey.bind(this);
        document.addEventListener("keydown", this.onKey, true);

        this.onDocClick = (e) => {
            if (!this.panelOpen) return;
            if (this.panel?.contains(e.target) || this.isOwnButton(e.target)) return;
            this.closePanel();
        };
        document.addEventListener("mousedown", this.onDocClick, true);

        this.onResize = () => {
            this.clampButton();
            this.positionPanel();
            this.queueLayout();
        };
        window.addEventListener("resize", this.onResize);

        BdApi.DOM.addStyle("MentionLog", this.css());
        this.buildFloatingButton();
        this.buildInlineButton();
        this.startButtonWatcher();
        this.updateBadge();
        this.firstRunAndChangelog();
    }

    stop() {
        this.Dispatcher?.unsubscribe("MESSAGE_CREATE", this.onMessage);
        this.Dispatcher?.unsubscribe("MESSAGE_DELETE", this.onDelete);
        this.Dispatcher?.unsubscribe("MESSAGE_DELETE_BULK", this.onDelete);
        this.Dispatcher?.unsubscribe("CHANNEL_SELECT", this.onChannelSelect);
        document.removeEventListener("keydown", this.onKey, true);
        document.removeEventListener("mousedown", this.onDocClick, true);
        window.removeEventListener("resize", this.onResize);
        this.recording = false;
        clearTimeout(this.clearTimer);
        this.closePanel();
        this.observer?.disconnect();
        this.observer = null;
        clearTimeout(this.fallbackTimer);
        this.fallbackTimer = null;
        this.inlineBtn?.remove();
        this.floatBtn?.remove();
        this.inlineBtn = null;
        this.floatBtn = null;
        this.floatShown = false;
        BdApi.DOM.removeStyle("MentionLog");
    }

    save() { BdApi.Data.save("MentionLog", "log", this.log); }
    saveSettings() { BdApi.Data.save("MentionLog", "settings", this.settings); }

    firstRunAndChangelog() {
        const info = BdApi.Data.load("MentionLog", "info") || {};
        try {
            if (!info.welcomed) {
                this.showGuide(true);
            } else if (info.lastVersion && info.lastVersion !== this.version && BdApi.UI.showChangelogModal) {
                BdApi.UI.showChangelogModal({
                    title: "MentionLog",
                    subtitle: `v${this.version}`,
                    changes: CHANGELOG
                });
            }
        } catch (err) {
            console.error("[MentionLog]", err);
        }
        BdApi.Data.save("MentionLog", "info", { welcomed: true, lastVersion: this.version });
    }

    showGuide(isWelcome) {
        const R = BdApi.React;
        const kb = this.settings.keybinds;
        const line = (text) => R.createElement("div", { style: { marginBottom: "8px" } }, text);
        const content = R.createElement("div", null,
            line("MentionLog keeps a history of everyone who pinged you, and lets you jump straight to the message."),
            line(`${this.fmt(kb.toggle)}: open / close the log`),
            line(`${this.fmt(kb.next)}: jump to your oldest unread mention`),
            line(`${this.fmt(kb.markRead)}: mark everything as read`),
            line("Inside the log: Up/Down to select, Enter to jump, Shift+Delete to remove, Esc to close."),
            line("You can also click the bell button in the chat bar, right next to the gift button. If Discord changes its layout and it can't be placed there, a draggable floating bell appears instead. Hotkeys can be changed in the plugin settings.")
        );
        BdApi.UI.showConfirmationModal(isWelcome ? "Welcome to MentionLog" : "MentionLog guide", content, {
            confirmText: "Got it",
            cancelText: "Open the log",
            onCancel: () => this.openPanel()
        });
    }

    /* ============================== detection ============================== */

    isMentioned(message, guildId) {
        const me = this.UserStore.getCurrentUser();
        if (!me) return null;
        if (message.author?.id === me.id) return null;

        if (message.mentions?.some((u) => (u.id ?? u) === me.id)) {
            const replied = message.referenced_message?.author?.id === me.id;
            if (replied && !this.settings.logReplies) return null;
            return replied ? "reply" : "user";
        }

        if (this.settings.logEveryone && message.mention_everyone) return "everyone";

        if (this.settings.logRoles && guildId && message.mention_roles?.length) {
            const member = this.GuildMemberStore?.getMember(guildId, me.id);
            if (member?.roles?.some((r) => message.mention_roles.includes(r))) return "role";
        }
        return null;
    }

    isMuted(guildId, channelId) {
        try {
            const s = this.GuildSettings;
            if (!s) return false;
            return !!((s.isChannelMuted && s.isChannelMuted(guildId, channelId)) || (guildId && s.isMuted && s.isMuted(guildId)));
        } catch { return false; }
    }

    onMessage(event) {
        try {
            const { message, optimistic } = event;
            if (!message || optimistic || message.state === "SENDING") return;

            const channelId = event.channelId || message.channel_id;
            const guildId = event.guildId || message.guild_id || null;
            const kind = this.isMentioned(message, guildId);
            if (!kind) return;

            if (this.settings.ignoreMuted && this.isMuted(guildId, channelId)) return;

            const viewing = this.SelectedChannelStore?.getChannelId() === channelId && document.hasFocus();
            if (viewing && this.settings.skipFocusedChannel) return;

            if (this.log.some((e) => e.id === message.id)) return;

            const entry = {
                id: message.id,
                channelId,
                guildId,
                kind,
                authorId: message.author?.id,
                authorName: message.member?.nick || message.author?.global_name || message.author?.username || "Unknown",
                avatar: message.author?.avatar || null,
                content: this.cleanContent(message),
                timestamp: message.timestamp ? new Date(message.timestamp).getTime() : Date.now(),
                read: false
            };

            this.log.unshift(entry);
            if (this.log.length > this.settings.maxEntries) this.log.length = this.settings.maxEntries;
            this.save();
            this.updateBadge();
            if (this.panelOpen) this.renderList();

            if (this.settings.showToast) {
                BdApi.UI.showToast(`Mention from ${entry.authorName} in ${this.locationName(entry)}`, { type: "info" });
            }
        } catch (err) {
            console.error("[MentionLog]", err);
        }
    }

    onDelete(event) {
        const ids = event.ids || (event.id ? [event.id] : []);
        if (!ids.length) return;
        const before = this.log.length;
        this.log = this.log.filter((e) => !ids.includes(e.id));
        if (this.log.length !== before) {
            this.save();
            this.updateBadge();
            if (this.panelOpen) this.renderList();
        }
    }

    onChannelSelect(event) {
        if (!this.settings.autoReadOnView || !event?.channelId) return;
        let changed = false;
        for (const e of this.log) {
            if (e.channelId === event.channelId && !e.read) { e.read = true; changed = true; }
        }
        if (changed) {
            this.save();
            this.updateBadge();
            if (this.panelOpen) this.renderList();
        }
    }

    cleanContent(message) {
        let text = message.content || "";
        const names = {};
        (message.mentions || []).forEach((u) => { if (u?.id) names[u.id] = u.global_name || u.username; });
        text = text
            .replace(/<@!?(\d+)>/g, (_, id) => "@" + (names[id] || "user"))
            .replace(/<@&\d+>/g, "@role")
            .replace(/<#(\d+)>/g, (_, id) => "#" + (this.ChannelStore?.getChannel(id)?.name || "channel"))
            .replace(/<a?:(\w+):\d+>/g, ":$1:")
            .trim();
        if (!text && message.attachments?.length) text = "[attachment]";
        if (!text && message.embeds?.length) text = "[embed]";
        return text.length > 240 ? text.slice(0, 240) + "…" : text;
    }

    locationName(entry) {
        const ch = this.ChannelStore?.getChannel(entry.channelId);
        if (!entry.guildId) return ch?.name || "Direct message";
        const guild = this.GuildStore?.getGuild(entry.guildId);
        return `${guild?.name || "Server"} › #${ch?.name || "unknown"}`;
    }

    /* ============================== actions ============================== */

    jumpTo(entry) {
        if (entry.guildId && this.GuildStore && !this.GuildStore.getGuild(entry.guildId)) {
            BdApi.UI.showToast("You're no longer in that server.", { type: "error" });
            return;
        }

        entry.read = true;
        this.save();
        this.updateBadge();
        this.closePanel();

        const sameChannel = this.SelectedChannelStore?.getChannelId() === entry.channelId;
        if (sameChannel && this.MessageActions?.jumpToMessage) {
            this.MessageActions.jumpToMessage({
                channelId: entry.channelId,
                messageId: entry.id,
                flash: true,
                jumpType: "ANIMATED"
            });
            return;
        }

        const path = `/channels/${entry.guildId || "@me"}/${entry.channelId}/${entry.id}`;
        if (this.transitionTo) {
            this.transitionTo(path);
        } else {
            window.history.pushState(null, "", path);
            window.dispatchEvent(new PopStateEvent("popstate"));
        }
    }

    jumpToNextUnread() {
        const unread = this.log.filter((e) => !e.read);
        if (!unread.length) return BdApi.UI.showToast("No unread mentions. You're all caught up!", { type: "info" });
        this.jumpTo(unread[unread.length - 1]); // oldest unread first
    }

    markAllRead(silent) {
        const n = this.log.filter((e) => !e.read).length;
        this.log.forEach((e) => (e.read = true));
        this.save();
        this.updateBadge();
        if (this.panelOpen) this.renderList();
        if (!silent) BdApi.UI.showToast(n ? `Marked ${n} mention${n === 1 ? "" : "s"} as read.` : "Nothing to mark as read.", { type: "info" });
    }

    clearAll() {
        this.log = [];
        this.sel = 0;
        this.save();
        this.updateBadge();
        if (this.panelOpen) this.renderList();
    }

    removeEntry(id) {
        this.log = this.log.filter((x) => x.id !== id);
        this.save();
        this.updateBadge();
        this.renderList();
    }

    copyLink(entry) {
        const url = `https://discord.com/channels/${entry.guildId || "@me"}/${entry.channelId}/${entry.id}`;
        try {
            if (typeof DiscordNative !== "undefined" && DiscordNative.clipboard?.copy) DiscordNative.clipboard.copy(url);
            else navigator.clipboard.writeText(url);
            BdApi.UI.showToast("Message link copied.", { type: "success" });
        } catch {
            BdApi.UI.showToast("Couldn't copy the link.", { type: "error" });
        }
    }

    /* ============================== hotkeys ============================== */

    matches(e, b) {
        return e.code === b.code && !!e.ctrlKey === !!b.ctrl && !!e.altKey === !!b.alt &&
               !!e.shiftKey === !!b.shift && !!e.metaKey === !!b.meta;
    }

    sameBind(a, b) {
        return a.code === b.code && !!a.ctrl === !!b.ctrl && !!a.alt === !!b.alt && !!a.shift === !!b.shift && !!a.meta === !!b.meta;
    }

    codeLabel(code) {
        if (code.startsWith("Key")) return code.slice(3);
        if (code.startsWith("Digit")) return code.slice(5);
        return code.replace("Arrow", "").replace("Numpad", "Num ");
    }

    fmt(b) {
        const mac = /Mac/i.test(navigator.platform);
        const parts = [];
        if (b.ctrl) parts.push(mac ? "⌃" : "Ctrl");
        if (b.alt) parts.push(mac ? "⌥" : "Alt");
        if (b.shift) parts.push("Shift");
        if (b.meta) parts.push(mac ? "⌘" : "Win");
        parts.push(this.codeLabel(b.code));
        return parts.join("+");
    }

    runAction(action) {
        if (action === "toggle") this.togglePanel();
        else if (action === "next") this.jumpToNextUnread();
        else if (action === "markRead") this.markAllRead();
    }

    onKey(e) {
        if (this.recording) return;

        if (e.key === "Escape" && this.panelOpen) {
            e.preventDefault();
            e.stopPropagation();
            if (this.helpOpen) { this.helpOpen = false; this.renderPanelShell(); return; }
            if (this.ui?.search && this.query) {
                this.query = "";
                this.ui.search.value = "";
                this.sel = 0;
                this.renderList();
            } else {
                this.closePanel();
            }
            return;
        }

        for (const [action, bind] of Object.entries(this.settings.keybinds)) {
            if (this.matches(e, bind)) {
                e.preventDefault();
                e.stopPropagation();
                this.runAction(action);
                return;
            }
        }
    }

    /* ============================== UI helpers ============================== */

    h(tag, props = {}, ...children) {
        const el = document.createElement(tag);
        for (const [k, v] of Object.entries(props || {})) {
            if (v == null || v === false) continue;
            if (k === "class") el.className = v;
            else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v);
            else el.setAttribute(k, v === true ? "" : v);
        }
        for (const c of children.flat()) {
            if (c == null || c === false) continue;
            el.append(c.nodeType ? c : document.createTextNode(String(c)));
        }
        return el;
    }

    timeAgo(ts) {
        const s = Math.max(1, Math.floor((Date.now() - ts) / 1000));
        if (s < 60) return s + "s";
        if (s < 3600) return Math.floor(s / 60) + "m";
        if (s < 86400) return Math.floor(s / 3600) + "h";
        return Math.floor(s / 86400) + "d";
    }

    /* ============================== bell buttons ============================== */

    // The bell normally lives in the chat bar, left of the gift button. If Discord's
    // layout changes (or there is no chat bar on screen), a draggable floating bell
    // takes over so the plugin always stays reachable.

    makeBellButton(extraClass) {
        const el = this.h("div", { class: "ml-btn " + extraClass, role: "button", tabindex: "0", "aria-label": "Open mention log" });
        // static, trusted markup only
        el.innerHTML =
            '<svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-5.5V11a7 7 0 0 0-5.5-6.84V3.5a1.5 1.5 0 0 0-3 0v.66A7 7 0 0 0 5 11v5.5l-2 2V20h18v-1.5l-2-2Z"/></svg>';
        el.append(this.h("span", { class: "ml-badge" }));
        el.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); this.togglePanel(); }
        });
        return el;
    }

    buildInlineButton() {
        const el = this.makeBellButton("ml-inline");
        // Keep clicks from reaching Discord's chat box (it would steal focus from our search field).
        el.addEventListener("mousedown", (e) => e.stopPropagation());
        el.addEventListener("click", (e) => { e.stopPropagation(); this.togglePanel(); });
        this.inlineBtn = el;
        this.updateButtonTooltip();
    }

    buildFloatingButton() {
        const btn = this.makeBellButton("ml-float");
        btn.style.display = "none"; // shown only when the chat bar isn't available
        this.floatShown = false;

        const pos = this.settings.btnPos;
        if (pos) Object.assign(btn.style, { left: pos.left + "px", top: pos.top + "px", right: "auto", bottom: "auto" });

        let startX, startY, origX, origY, moved = false, dragging = false;
        btn.addEventListener("pointerdown", (e) => {
            dragging = true; moved = false;
            startX = e.clientX; startY = e.clientY;
            const r = btn.getBoundingClientRect();
            origX = r.left; origY = r.top;
            btn.setPointerCapture(e.pointerId);
        });
        btn.addEventListener("pointermove", (e) => {
            if (!dragging) return;
            const dx = e.clientX - startX, dy = e.clientY - startY;
            if (Math.abs(dx) + Math.abs(dy) > 4) moved = true;
            if (!moved) return;
            const left = Math.min(Math.max(0, origX + dx), window.innerWidth - 44);
            const top = Math.min(Math.max(0, origY + dy), window.innerHeight - 44);
            Object.assign(btn.style, { left: left + "px", top: top + "px", right: "auto", bottom: "auto" });
        });
        btn.addEventListener("pointerup", (e) => {
            dragging = false;
            try { btn.releasePointerCapture(e.pointerId); } catch {}
            if (moved) {
                const r = btn.getBoundingClientRect();
                this.settings.btnPos = { left: Math.round(r.left), top: Math.round(r.top) };
                this.saveSettings();
                this.positionPanel();
            } else {
                this.togglePanel();
            }
        });

        document.body.append(btn);
        this.floatBtn = btn;
        this.updateButtonTooltip();
    }

    findButtonsContainer() {
        // The row of icons (gift / GIF / sticker / emoji) inside the chat box.
        const list = document.querySelectorAll('[class*="channelTextArea"] [class*="buttons_"]');
        for (const el of list) {
            if (this.panel?.contains(el)) continue;
            if (el.getClientRects().length) return el;
        }
        return null;
    }

    startButtonWatcher() {
        this.layoutQueued = false;
        this.fallbackTimer = null;
        this.observer = new MutationObserver(() => this.queueLayout());
        this.observer.observe(document.body, { childList: true, subtree: true });
        this.updateButtons();
    }

    queueLayout() {
        if (this.layoutQueued || !this.observer) return;
        this.layoutQueued = true;
        requestAnimationFrame(() => {
            this.layoutQueued = false;
            if (this.observer) this.updateButtons();
        });
    }

    setFloating(show) {
        if (!this.floatBtn || this.floatShown === show) return;
        this.floatShown = show;
        this.floatBtn.style.display = show ? "" : "none";
        if (this.panelOpen) this.positionPanel();
    }

    detachInline() {
        if (this.inlineBtn?.parentElement) {
            this.inlineBtn.remove();
            if (this.panelOpen) this.positionPanel();
        }
    }

    updateButtons() {
        if (!this.inlineBtn || !this.floatBtn) return;
        const mode = this.settings.buttonMode;

        if (mode === "hidden") {
            clearTimeout(this.fallbackTimer); this.fallbackTimer = null;
            this.detachInline();
            this.setFloating(false);
            return;
        }
        if (mode === "floating") {
            clearTimeout(this.fallbackTimer); this.fallbackTimer = null;
            this.detachInline();
            this.setFloating(true);
            return;
        }

        // auto: chat bar first, floating bell only if the chat bar can't be used
        const container = this.findButtonsContainer();
        if (container) {
            clearTimeout(this.fallbackTimer); this.fallbackTimer = null;
            if (this.inlineBtn.parentElement !== container) {
                container.prepend(this.inlineBtn); // leftmost = just left of the gift button
                if (this.panelOpen) this.positionPanel();
            }
            this.setFloating(false);
        } else {
            this.detachInline();
            // small grace period so channel switches don't flash the floating bell
            if (!this.floatShown && !this.fallbackTimer) {
                this.fallbackTimer = setTimeout(() => {
                    this.fallbackTimer = null;
                    if (this.settings.buttonMode === "auto" && !this.findButtonsContainer()) this.setFloating(true);
                }, 1500);
            }
        }
    }

    isOwnButton(target) {
        return !!(this.inlineBtn?.contains(target) || this.floatBtn?.contains(target));
    }

    anchorButton() {
        if (this.inlineBtn?.isConnected && this.inlineBtn.getClientRects().length) return this.inlineBtn;
        if (this.floatBtn && this.floatShown) return this.floatBtn;
        return null;
    }

    updateButtonTooltip() {
        const hk = this.fmt(this.settings.keybinds.toggle);
        if (this.inlineBtn) this.inlineBtn.title = `Mention log (${hk})`;
        if (this.floatBtn) this.floatBtn.title = `Mention log (${hk})\nDrag to move`;
    }

    clampButton() {
        if (!this.floatBtn || !this.settings.btnPos) return;
        const r = this.floatBtn.getBoundingClientRect();
        const left = Math.min(Math.max(0, r.left), window.innerWidth - 44);
        const top = Math.min(Math.max(0, r.top), window.innerHeight - 44);
        Object.assign(this.floatBtn.style, { left: left + "px", top: top + "px" });
    }

    resetButtonPosition() {
        this.settings.btnPos = null;
        this.saveSettings();
        if (this.floatBtn) Object.assign(this.floatBtn.style, { left: "", top: "", right: "", bottom: "" });
        this.positionPanel();
    }

    updateBadge() {
        const n = this.log.filter((e) => !e.read).length;
        const text = n > 99 ? "99+" : String(n);
        for (const btn of [this.inlineBtn, this.floatBtn]) {
            if (!btn) continue;
            const badge = btn.querySelector(".ml-badge");
            if (badge) {
                badge.textContent = text;
                badge.style.display = n ? "flex" : "none";
            }
            btn.classList.toggle("ml-has-unread", n > 0);
        }
    }

    /* ============================== panel ============================== */

    togglePanel() { this.panelOpen ? this.closePanel() : this.openPanel(); }

    openPanel() {
        if (this.panelOpen) return;
        this.panelOpen = true;
        this.tab = this.log.some((e) => !e.read) ? "unread" : "all";
        this.query = "";
        this.sel = 0;
        this.helpOpen = false;
        this.panel = this.h("div", { class: "ml-panel", role: "dialog", "aria-label": "Mention log" });
        document.body.append(this.panel);
        this.renderPanelShell();
        this.positionPanel();
        this.ui.search?.focus();
    }

    closePanel() {
        this.panelOpen = false;
        clearTimeout(this.clearTimer);
        this.panel?.remove();
        this.panel = null;
        this.ui = null;
    }

    positionPanel() {
        if (!this.panel) return;
        const w = 400, margin = 8;
        const anchor = this.anchorButton();
        const st = this.panel.style;

        if (anchor && anchor === this.inlineBtn) {
            // open upwards from the chat-bar bell, right edge aligned with it
            const r = anchor.getBoundingClientRect();
            const maxH = Math.max(220, Math.min(560, r.top - 20));
            const left = Math.min(Math.max(margin, r.right - w), window.innerWidth - w - margin);
            Object.assign(st, { left: left + "px", top: "auto", bottom: (window.innerHeight - r.top + 10) + "px", width: w + "px", maxHeight: maxH + "px" });
            return;
        }

        const hgt = Math.min(560, window.innerHeight - 40);
        let left, top;
        if (anchor) {
            const r = anchor.getBoundingClientRect();
            left = r.left + r.width / 2 < window.innerWidth / 2 ? r.right + 8 : r.left - w - 8;
            top = r.top + r.height / 2 < window.innerHeight / 2 ? r.top : r.bottom - hgt;
        } else {
            left = (window.innerWidth - w) / 2;
            top = (window.innerHeight - hgt) / 2;
        }
        left = Math.min(Math.max(margin, left), window.innerWidth - w - margin);
        top = Math.min(Math.max(margin, top), window.innerHeight - hgt - margin);
        Object.assign(st, { left: left + "px", top: top + "px", bottom: "auto", width: w + "px", maxHeight: hgt + "px" });
    }

    renderPanelShell() {
        if (!this.panel) return;
        const h = this.h.bind(this);
        const ui = {};

        ui.title = h("div", { class: "ml-title" }, "Mentions");

        ui.clearBtn = h("button", {
            class: "ml-danger", title: "Delete the whole log",
            onClick: () => {
                if (ui.clearBtn.dataset.armed) {
                    clearTimeout(this.clearTimer);
                    this.clearAll();
                    ui.clearBtn.textContent = "Clear";
                    delete ui.clearBtn.dataset.armed;
                } else {
                    ui.clearBtn.dataset.armed = "1";
                    ui.clearBtn.textContent = "Sure?";
                    this.clearTimer = setTimeout(() => {
                        if (!ui.clearBtn) return;
                        ui.clearBtn.textContent = "Clear";
                        delete ui.clearBtn.dataset.armed;
                    }, 3000);
                }
            }
        }, "Clear");

        const header = h("div", { class: "ml-header" },
            ui.title,
            h("div", { class: "ml-actions" },
                h("button", { title: "Help & hotkeys", onClick: () => { this.helpOpen = !this.helpOpen; this.renderPanelShell(); } }, "?"),
                h("button", { title: this.fmt(this.settings.keybinds.next), onClick: () => this.jumpToNextUnread() }, "Next unread"),
                h("button", { title: this.fmt(this.settings.keybinds.markRead), onClick: () => this.markAllRead() }, "Mark read"),
                ui.clearBtn
            )
        );

        ui.tabAll = h("button", { class: "ml-tab", onClick: () => this.setTab("all") });
        ui.tabUnread = h("button", { class: "ml-tab", onClick: () => this.setTab("unread") });

        ui.search = h("input", {
            class: "ml-search", type: "text", placeholder: "Search author, server, channel or text…",
            "aria-label": "Search mentions"
        });
        ui.search.value = this.query;
        ui.search.addEventListener("input", () => { this.query = ui.search.value; this.sel = 0; this.renderList(); });

        const tools = h("div", { class: "ml-tools" }, ui.tabAll, ui.tabUnread, ui.search);
        ui.list = h("div", { class: "ml-list" });
        ui.footer = h("div", { class: "ml-footer" });

        this.ui = ui;
        this.panel.replaceChildren(header, tools, ui.list, ui.footer);

        this.panel.onkeydown = (e) => this.onPanelKey(e);
        this.renderList();
        this.renderFooter();
        if (!this.helpOpen) ui.search.focus();
    }

    setTab(tab) {
        this.tab = tab;
        this.sel = 0;
        this.renderList();
    }

    getVisible() {
        const q = (this.query || "").trim().toLowerCase();
        return this.log.filter((e) => {
            if (this.tab === "unread" && e.read) return false;
            if (!q) return true;
            return `${e.authorName} ${e.content} ${this.locationName(e)}`.toLowerCase().includes(q);
        });
    }

    onPanelKey(e) {
        if (this.helpOpen) return;
        const visible = this.visible || [];
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault(); e.stopPropagation();
            if (!visible.length) return;
            this.sel = (this.sel + (e.key === "ArrowDown" ? 1 : -1) + visible.length) % visible.length;
            this.applySelection(true);
        } else if (e.key === "Enter") {
            e.preventDefault(); e.stopPropagation();
            if (visible[this.sel]) this.jumpTo(visible[this.sel]);
        } else if (e.key === "Delete" && e.shiftKey) {
            e.preventDefault(); e.stopPropagation();
            if (visible[this.sel]) this.removeEntry(visible[this.sel].id);
        }
    }

    applySelection(scroll) {
        if (!this.ui) return;
        [...this.ui.list.querySelectorAll(".ml-item")].forEach((el, i) => {
            el.classList.toggle("ml-sel", i === this.sel);
            if (scroll && i === this.sel) el.scrollIntoView({ block: "nearest" });
        });
    }

    renderList() {
        if (!this.panel || !this.ui) return;
        const h = this.h.bind(this);
        const ui = this.ui;

        const unread = this.log.filter((e) => !e.read).length;
        ui.title.textContent = unread ? `Mentions · ${unread} unread` : "Mentions";
        ui.tabAll.textContent = `All (${this.log.length})`;
        ui.tabUnread.textContent = `Unread (${unread})`;
        ui.tabAll.classList.toggle("ml-tab-on", this.tab === "all");
        ui.tabUnread.classList.toggle("ml-tab-on", this.tab === "unread");

        if (this.helpOpen) {
            ui.list.replaceChildren(this.buildHelp());
            return;
        }

        const visible = (this.visible = this.getVisible());
        if (this.sel >= visible.length) this.sel = Math.max(0, visible.length - 1);

        if (!visible.length) {
            let msg;
            if (this.query) msg = "No mentions match your search.";
            else if (this.tab === "unread" && this.log.length) msg = "All caught up! No unread mentions.";
            else msg = `No mentions yet. They'll appear here as people ping you. Press ${this.fmt(this.settings.keybinds.toggle)} any time to open this log.`;
            ui.list.replaceChildren(h("div", { class: "ml-empty" }, msg));
            return;
        }

        const items = visible.map((e, i) => {
            const avatar = e.avatar && e.authorId
                ? h("img", { class: "ml-avatar", src: `https://cdn.discordapp.com/avatars/${e.authorId}/${e.avatar}.png?size=64`, alt: "" })
                : h("div", { class: "ml-avatar ml-avatar-fallback" }, (e.authorName || "?")[0].toUpperCase());
            const kindLabel = { user: "mention", reply: "reply", everyone: "@everyone", role: "role" }[e.kind] || "mention";

            return h("div", {
                class: "ml-item" + (e.read ? " ml-read" : "") + (i === this.sel ? " ml-sel" : ""),
                role: "button", tabindex: "-1", "data-id": e.id,
                onClick: () => this.jumpTo(e),
                onMouseenter: () => { this.sel = i; this.applySelection(false); }
            },
                avatar,
                h("div", { class: "ml-body" },
                    h("div", { class: "ml-meta" },
                        h("span", { class: "ml-author" }, e.authorName),
                        h("span", { class: `ml-kind ml-kind-${e.kind}` }, kindLabel),
                        h("span", { class: "ml-time", title: new Date(e.timestamp).toLocaleString() }, this.timeAgo(e.timestamp))
                    ),
                    h("div", { class: "ml-loc" }, this.locationName(e)),
                    h("div", { class: "ml-text" }, e.content || "…")
                ),
                h("div", { class: "ml-item-actions" },
                    h("button", { title: "Copy message link", onClick: (ev) => { ev.stopPropagation(); this.copyLink(e); } }, "🔗"),
                    h("button", { class: "ml-x", title: "Remove (Shift+Delete)", onClick: (ev) => { ev.stopPropagation(); this.removeEntry(e.id); } }, "✕")
                )
            );
        });
        ui.list.replaceChildren(...items);
    }

    buildHelp() {
        const h = this.h.bind(this);
        const kb = this.settings.keybinds;
        const row = (keys, text) => h("div", { class: "ml-help-row" },
            h("div", { class: "ml-help-keys" }, keys.map((k) => h("kbd", {}, k))),
            h("div", { class: "ml-help-text" }, text));

        return h("div", { class: "ml-help" },
            h("div", { class: "ml-help-title" }, "Global hotkeys"),
            ...Object.keys(kb).map((a) => row([this.fmt(kb[a])], ACTION_LABELS[a])),
            h("div", { class: "ml-help-title" }, "Inside the log"),
            row(["↑", "↓"], "Select a mention"),
            row(["Enter"], "Jump to the selected message"),
            row(["Shift+Delete"], "Remove the selected mention"),
            row(["Esc"], "Clear search, then close"),
            h("div", { class: "ml-help-title" }, "Tips"),
            h("div", { class: "ml-help-tip" }, "The bell sits in the chat bar next to the gift button (a draggable floating bell appears if it can't be placed there). Click an entry to jump to the exact message."),
            h("div", { class: "ml-help-tip" }, "Change hotkeys, where the bell appears, and what gets logged in Settings → Plugins → MentionLog."),
            h("div", { class: "ml-help-back" }, h("button", { onClick: () => { this.helpOpen = false; this.renderPanelShell(); } }, "← Back to mentions"))
        );
    }

    renderFooter() {
        if (!this.ui?.footer) return;
        const h = this.h.bind(this);
        const kb = this.settings.keybinds;
        this.ui.footer.replaceChildren(
            h("span", {}, h("kbd", {}, this.fmt(kb.toggle)), " toggle"),
            h("span", {}, h("kbd", {}, this.fmt(kb.next)), " next unread"),
            h("span", {}, h("kbd", {}, "↑↓"), h("kbd", {}, "Enter"), " navigate")
        );
    }

    refreshHints() {
        this.updateButtonTooltip();
        if (this.panelOpen) this.renderPanelShell();
    }

    /* ============================== settings panel ============================== */

    getSettingsPanel() {
        const h = this.h.bind(this);
        const root = h("div", { class: "ml-set" });

        const section = (title, ...rows) => h("div", { class: "ml-set-section" }, h("div", { class: "ml-set-title" }, title), ...rows);
        const row = (name, note, control) => h("div", { class: "ml-set-row" },
            h("div", { class: "ml-set-text" }, h("div", { class: "ml-set-name" }, name), note ? h("div", { class: "ml-set-note" }, note) : null),
            control);

        const toggle = (key, name, note, after) => {
            const input = h("input", { type: "checkbox", class: "ml-switch" });
            input.checked = !!this.settings[key];
            input.addEventListener("change", () => {
                this.settings[key] = input.checked;
                this.saveSettings();
                if (after) after();
            });
            return row(name, note, input);
        };

        const keybindRow = (action) => {
            const btn = h("button", { class: "ml-key-btn" });
            const refresh = () => { btn.textContent = this.fmt(this.settings.keybinds[action]); };
            refresh();

            btn.addEventListener("click", () => {
                if (this.recording) return;
                this.recording = true;
                btn.classList.add("ml-recording");
                btn.textContent = "Press new keys… (Esc to cancel)";

                const finish = () => {
                    this.recording = false;
                    btn.classList.remove("ml-recording");
                    document.removeEventListener("keydown", handler, true);
                    clearTimeout(timeout);
                    refresh();
                };
                const handler = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (MODIFIER_CODES.includes(e.code)) return;
                    if (e.key === "Escape") return finish();
                    if (!(e.ctrlKey || e.altKey || e.metaKey)) {
                        BdApi.UI.showToast("Include Ctrl, Alt or Win/⌘ so it doesn't clash with typing.", { type: "warning" });
                        return;
                    }
                    const nb = { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey, code: e.code };
                    const clash = Object.entries(this.settings.keybinds).find(([a, b]) => a !== action && this.sameBind(b, nb));
                    if (clash) {
                        BdApi.UI.showToast(`That's already used for "${ACTION_LABELS[clash[0]]}".`, { type: "error" });
                        return;
                    }
                    this.settings.keybinds[action] = nb;
                    this.saveSettings();
                    this.refreshHints();
                    finish();
                };
                const timeout = setTimeout(finish, 10000);
                document.addEventListener("keydown", handler, true);
            });

            const reset = h("button", {
                class: "ml-mini", title: "Reset to default",
                onClick: () => {
                    if (this.recording) return;
                    const def = DEFAULT_KEYBINDS[action];
                    const clash = Object.entries(this.settings.keybinds).find(([a, b]) => a !== action && this.sameBind(b, def));
                    if (clash) return BdApi.UI.showToast(`Default is in use by "${ACTION_LABELS[clash[0]]}". Change that one first.`, { type: "error" });
                    this.settings.keybinds[action] = Object.assign({}, def);
                    this.saveSettings();
                    this.refreshHints();
                    refresh();
                }
            }, "Reset");

            return row(ACTION_LABELS[action], null, h("div", { class: "ml-key-ctl" }, btn, reset));
        };

        const slider = h("input", { type: "range", min: "25", max: "500", step: "25", class: "ml-range" });
        slider.value = this.settings.maxEntries;
        const sliderLabel = h("span", { class: "ml-range-label" }, String(this.settings.maxEntries));
        slider.addEventListener("input", () => { sliderLabel.textContent = slider.value; });
        slider.addEventListener("change", () => {
            this.settings.maxEntries = Number(slider.value);
            if (this.log.length > this.settings.maxEntries) { this.log.length = this.settings.maxEntries; this.save(); this.updateBadge(); }
            this.saveSettings();
        });

        const modeSelect = h("select", { class: "ml-select" },
            h("option", { value: "auto" }, "Chat bar (floating if unavailable)"),
            h("option", { value: "floating" }, "Floating bell only"),
            h("option", { value: "hidden" }, "Hidden (hotkeys only)")
        );
        modeSelect.value = this.settings.buttonMode;
        modeSelect.addEventListener("change", () => {
            this.settings.buttonMode = modeSelect.value;
            this.saveSettings();
            this.updateButtons();
            this.positionPanel();
        });

        const btn = (label, fn, cls = "") => h("button", { class: "ml-set-btn " + cls, onClick: fn }, label);

        root.append(
            section("Hotkeys",
                h("div", { class: "ml-set-hint" }, "Click a hotkey, then press the new combination. It must include Ctrl, Alt or Win/⌘."),
                ...Object.keys(DEFAULT_KEYBINDS).map(keybindRow)
            ),
            section("What gets logged",
                toggle("logReplies", "Replies to your messages", "Logs replies that ping you."),
                toggle("logEveryone", "@everyone and @here"),
                toggle("logRoles", "Mentions of your roles"),
                toggle("ignoreMuted", "Ignore muted servers and channels", "Skips mentions from anything you've muted."),
                toggle("skipFocusedChannel", "Skip the channel you're looking at", "No point logging a ping you can already see.")
            ),
            section("Behavior",
                toggle("autoReadOnView", "Auto-mark as read when I open the channel", "Mentions in a channel become read as soon as you visit it."),
                toggle("showToast", "Show a notification toast for new mentions"),
                row("Button location", "The bell normally sits in the chat bar next to the gift button. In the default mode a floating bell appears only if the chat bar isn't available.", modeSelect),
                row("Maximum log size", "Oldest entries are dropped first.", h("div", { class: "ml-range-ctl" }, slider, sliderLabel))
            ),
            section("Maintenance",
                h("div", { class: "ml-set-buttons" },
                    btn("Show guide", () => this.showGuide(false)),
                    btn("Reset floating bell position", () => this.resetButtonPosition()),
                    btn("Mark all read", () => this.markAllRead()),
                    btn("Clear log", () => {
                        BdApi.UI.showConfirmationModal("Clear mention log?", "This permanently deletes all logged mentions.", {
                            danger: true, confirmText: "Clear", cancelText: "Cancel",
                            onConfirm: () => this.clearAll()
                        });
                    }, "ml-set-danger")
                )
            ),
            h("div", { class: "ml-set-foot" }, `MentionLog v${this.version}`)
        );
        return root;
    }

    /* ============================== styles ============================== */

    css() {
        return `
        .ml-btn{position:relative;display:flex;align-items:center;justify-content:center;cursor:pointer;
            color:var(--interactive-normal,#b5bac1);user-select:none;transition:color .1s, transform .1s;outline:none}
        .ml-btn:hover{color:var(--interactive-hover,#fff)}
        .ml-btn:focus-visible{box-shadow:0 0 0 2px #5865f2}
        .ml-btn.ml-has-unread{color:#f0b232}
        .ml-inline{flex:none;width:32px;height:32px;margin:0 2px;border-radius:4px}
        .ml-float{position:fixed;right:20px;bottom:90px;width:42px;height:42px;border-radius:50%;z-index:9998;
            background:var(--background-base-lower, var(--background-secondary, #2b2d31));
            box-shadow:0 2px 10px rgba(0,0,0,.45);touch-action:none}
        .ml-float:hover{transform:scale(1.07)}
        .ml-badge{position:absolute;top:-4px;right:-4px;min-width:18px;height:18px;padding:0 5px;border-radius:9px;
            background:#f23f43;color:#fff;font-size:11px;font-weight:700;display:none;align-items:center;justify-content:center;box-sizing:border-box}
        .ml-inline .ml-badge{top:0;right:-3px;min-width:15px;height:15px;padding:0 4px;font-size:10px;border-radius:8px}

        .ml-panel{position:fixed;z-index:9999;display:flex;flex-direction:column;overflow:hidden;border-radius:10px;
            background:var(--background-base-low, var(--background-secondary, #2b2d31));
            border:1px solid var(--border-subtle, rgba(255,255,255,.08));box-shadow:0 8px 24px rgba(0,0,0,.5);
            color:var(--text-normal,#dbdee1);font-size:14px}
        .ml-header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;
            border-bottom:1px solid var(--border-subtle, rgba(255,255,255,.08))}
        .ml-title{font-weight:700;color:var(--header-primary,#fff);white-space:nowrap}
        .ml-actions{display:flex;gap:6px}
        .ml-actions button,.ml-help-back button{background:var(--background-modifier-hover, rgba(255,255,255,.06));color:inherit;border:0;
            border-radius:4px;padding:4px 8px;font-size:12px;cursor:pointer;white-space:nowrap}
        .ml-actions button:hover,.ml-help-back button:hover{background:var(--background-modifier-selected, rgba(255,255,255,.12))}
        .ml-actions .ml-danger:hover{background:#f23f43;color:#fff}

        .ml-tools{display:flex;align-items:center;gap:6px;padding:8px 10px 4px}
        .ml-tab{background:none;border:0;color:var(--text-muted,#949ba4);font-size:12px;font-weight:600;padding:4px 8px;border-radius:4px;cursor:pointer;white-space:nowrap}
        .ml-tab:hover{background:var(--background-modifier-hover, rgba(255,255,255,.06))}
        .ml-tab-on{color:var(--header-primary,#fff);background:var(--background-modifier-selected, rgba(255,255,255,.1))}
        .ml-search{flex:1;min-width:0;background:var(--input-background, rgba(0,0,0,.25));color:inherit;border:0;border-radius:4px;padding:6px 8px;font-size:12px;outline:none}

        .ml-list{overflow-y:auto;padding:4px;min-height:80px}
        .ml-empty{padding:28px 16px;text-align:center;color:var(--text-muted,#949ba4);line-height:1.4}
        .ml-item{position:relative;display:flex;gap:10px;padding:8px 52px 8px 10px;border-radius:6px;cursor:pointer;border-left:3px solid #f0b232}
        .ml-item.ml-sel{background:var(--background-modifier-hover, rgba(255,255,255,.07))}
        .ml-item.ml-read{border-left-color:transparent;opacity:.6}
        .ml-avatar{width:36px;height:36px;border-radius:50%;flex:none;object-fit:cover}
        .ml-avatar-fallback{display:flex;align-items:center;justify-content:center;background:#5865f2;color:#fff;font-weight:700}
        .ml-body{min-width:0;flex:1}
        .ml-meta{display:flex;align-items:center;gap:6px}
        .ml-author{font-weight:600;color:var(--header-primary,#fff);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .ml-kind{font-size:10px;text-transform:uppercase;padding:1px 5px;border-radius:3px;background:#5865f2;color:#fff;flex:none}
        .ml-kind-reply{background:#3ba55d}
        .ml-kind-everyone{background:#f0b232;color:#000}
        .ml-kind-role{background:#9b59b6}
        .ml-time{margin-left:auto;font-size:11px;color:var(--text-muted,#949ba4);flex:none}
        .ml-loc{font-size:11px;color:var(--text-muted,#949ba4);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .ml-text{margin-top:2px;word-break:break-word;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
        .ml-item-actions{position:absolute;top:6px;right:6px;display:flex;gap:2px;opacity:0}
        .ml-item:hover .ml-item-actions,.ml-item.ml-sel .ml-item-actions{opacity:1}
        .ml-item-actions button{background:none;border:0;color:var(--text-muted,#949ba4);cursor:pointer;font-size:12px;padding:2px 5px;border-radius:3px}
        .ml-item-actions button:hover{color:#fff;background:var(--background-modifier-selected, rgba(255,255,255,.15))}
        .ml-item-actions .ml-x:hover{background:#f23f43}

        .ml-footer{display:flex;flex-wrap:wrap;gap:4px 12px;padding:7px 12px;font-size:11px;color:var(--text-muted,#949ba4);
            border-top:1px solid var(--border-subtle, rgba(255,255,255,.08))}
        .ml-panel kbd,.ml-set kbd{display:inline-block;background:var(--background-modifier-selected, rgba(255,255,255,.1));color:var(--text-normal,#dbdee1);
            border-radius:3px;padding:1px 5px;font-family:inherit;font-size:11px;margin-right:2px}

        .ml-help{padding:8px 10px 10px}
        .ml-help-title{font-size:11px;text-transform:uppercase;font-weight:700;color:var(--text-muted,#949ba4);margin:10px 0 6px}
        .ml-help-row{display:flex;align-items:center;gap:10px;padding:3px 0}
        .ml-help-keys{min-width:130px}
        .ml-help-tip{font-size:12px;color:var(--text-muted,#949ba4);margin-bottom:5px;line-height:1.4}
        .ml-help-back{margin-top:12px}

        /* settings panel */
        .ml-set{color:var(--text-normal,#dbdee1)}
        .ml-set-section{margin-bottom:22px}
        .ml-set-title{font-size:12px;font-weight:700;text-transform:uppercase;color:var(--header-secondary,#b5bac1);margin-bottom:10px}
        .ml-set-hint{font-size:12px;color:var(--text-muted,#949ba4);margin-bottom:8px}
        .ml-set-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:8px 0;border-bottom:1px solid var(--border-subtle, rgba(255,255,255,.06))}
        .ml-set-name{font-weight:500;color:var(--header-primary,#fff)}
        .ml-set-note{font-size:12px;color:var(--text-muted,#949ba4);margin-top:2px}
        .ml-switch{appearance:none;-webkit-appearance:none;flex:none;width:40px;height:24px;border-radius:12px;background:#80848e;position:relative;cursor:pointer;transition:background .15s;outline:none}
        .ml-switch::after{content:"";position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#fff;transition:left .15s}
        .ml-switch:checked{background:#23a559}
        .ml-switch:checked::after{left:19px}
        .ml-key-ctl{display:flex;gap:6px;align-items:center;flex:none}
        .ml-key-btn{min-width:130px;background:var(--background-modifier-selected, rgba(255,255,255,.1));color:var(--header-primary,#fff);border:1px solid transparent;border-radius:4px;padding:6px 10px;font-size:13px;cursor:pointer}
        .ml-key-btn:hover{background:var(--background-modifier-active, rgba(255,255,255,.15))}
        .ml-key-btn.ml-recording{border-color:#5865f2;color:#a5b0ff}
        .ml-mini{background:none;border:0;color:var(--text-muted,#949ba4);font-size:12px;cursor:pointer;text-decoration:underline}
        .ml-range-ctl{display:flex;align-items:center;gap:10px;flex:none}
        .ml-range{width:150px}
        .ml-range-label{min-width:28px;text-align:right}
        .ml-set-buttons{display:flex;flex-wrap:wrap;gap:8px}
        .ml-set-btn{background:#5865f2;color:#fff;border:0;border-radius:4px;padding:7px 14px;font-size:13px;cursor:pointer}
        .ml-set-btn:hover{background:#4752c4}
        .ml-set-danger{background:#da373c}
        .ml-set-danger:hover{background:#a12828}
        .ml-select{flex:none;max-width:230px;background:var(--input-background, rgba(0,0,0,.25));color:var(--header-primary,#fff);
            border:1px solid var(--border-subtle, rgba(255,255,255,.1));border-radius:4px;padding:6px 8px;font-size:13px;outline:none;cursor:pointer}
        .ml-set-foot{font-size:11px;color:var(--text-muted,#949ba4);text-align:right}
        `;
    }
};
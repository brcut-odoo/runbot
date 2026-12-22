/** @odoo-module **/
/* Vista desktop for the Odoo 20.1 web client.
 * Every window is a component subtree with its own action/menu/dialog plugins, bus and router.
 * Escape hatches: /odoo?vista=0 (this tab), Start > Classic Odoo (this browser). */
import {
    Component, computed, EventBus, markRaw, onMounted, onWillDestroy, onWillUnmount, Plugin, providePlugins,
    proxy, signal, t, useConfig, useEffect, usePlugin, useProps, useScope, xml,
} from "@odoo/owl";
import { router } from "@web/core/browser/router";
import { TitlePlugin } from "@web/core/browser/title_plugin";
import { DialogPlugin } from "@web/core/dialog/dialog_plugin";
import { Dropdown } from "@web/core/dropdown/dropdown";
import { DropdownItem } from "@web/core/dropdown/dropdown_item";
import { GlobalBusPlugin } from "@web/core/global_bus_plugin";
import { OverlayPlugin } from "@web/core/overlay/overlay_plugin";
import { PopoverPlugin } from "@web/core/popover/popover_plugin";
import { registry } from "@web/core/registry";
import { UIPlugin } from "@web/core/ui/ui_plugin";
import { user } from "@web/core/user";
import { patch } from "@web/core/utils/patch";
import { useSubEnv } from "@web/owl2/utils";
import { ActionContainer } from "@web/webclient/actions/action_container";
import { ActionPlugin, clearUncommittedChanges } from "@web/webclient/actions/action_plugin";
import { computeAppsAndMenuItems } from "@web/webclient/menus/menu_helpers";
import { MenuPlugin } from "@web/webclient/menus/menu_plugin";

const CLASSIC = "vista_classic";
const SAVED = "vista_windows";
const BAR = 40;
const param = new URLSearchParams(location.search).get("vista");
if (param === "0") {
    sessionStorage.setItem(CLASSIC, "1");
} else if (param === "1") {
    sessionStorage.removeItem(CLASSIC);
    localStorage.removeItem(CLASSIC);
}
const enabled =
    /^\/(odoo|web)(\/|$)/.test(location.pathname) &&
    window.innerWidth >= 768 &&
    !sessionStorage.getItem(CLASSIC) &&
    !localStorage.getItem(CLASSIC);

// ---------------------------------------------------------------- window manager
const wm = proxy({ windows: [], focusedId: null, snap: "", flip: false, flipShift: 0 });
const runtimes = new Map(); // window id -> non reactive runtime
const windowActions = new WeakSet();
let root = null; // plugins of the desktop itself
let resolveDesktop;
const desktopReady = new Promise((r) => (resolveDesktop = r));
let seq = 0;
let topZ = 10;
let booted = false;

const area = () => ({ w: window.innerWidth, h: window.innerHeight - BAR });
const find = (id) => wm.windows.find((w) => w.id === id);
const plain = (o) => JSON.parse(JSON.stringify(o ?? {}));
const hasAction = (s) => Boolean(s && (s.action || s.model || s.actionStack?.length));
const relayout = () => setTimeout(() => window.dispatchEvent(new Event("resize")), 220);

let saveTimer;
function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        const list = wm.windows
            .filter((w) => w.visible && !w.closing && hasAction(runtimes.get(w.id)?.router.current))
            .sort((a, b) => a.z - b.z)
            .map((w) => ({
                x: w.x, y: w.y, w: w.w, h: w.h, max: w.max, min: w.min, title: w.title,
                state: runtimes.get(w.id).router.current,
            }));
        sessionStorage.setItem(SAVED, JSON.stringify(list));
    }, 150);
}

function showUrl(state, method = "replaceState") {
    router[method](plain(state), { replace: true, sync: true });
}

function makeRouter(id) {
    let state = {};
    const push = (values, options = {}) => {
        state = plain(options.replace ? values : { ...state, ...values });
        if (options.reload) {
            router.pushState(plain(state), { replace: true, reload: true });
        } else if (wm.focusedId === id) {
            showUrl(state, "pushState");
        }
        save();
    };
    return markRaw({
        get current() {
            return state;
        },
        load: (s) => (state = plain(s)),
        pushState: push,
        replaceState: push,
        cancelPushes() {},
        addLockedKey: (k) => router.addLockedKey(k),
        hideKeyFromUrl: (k) => router.hideKeyFromUrl(k),
        stateToUrl: (s) => router.stateToUrl(s),
        urlToState: (u) => router.urlToState(u),
        skipLoad: false,
    });
}

// Events that belong to one window only; everything else is shared by the whole desktop.
const LOCAL = /^(ACTION_MANAGER:|WEBCLIENT:LOAD|MENUS:|HOME-MENU:)/;
function makeBus() {
    const bus = new EventBus();
    bus.local = EventBus.prototype.trigger.bind(bus);
    bus.trigger = (name, payload) =>
        LOCAL.test(name) || name === "CLEAR-UNCOMMITTED-CHANGES"
            ? bus.local(name, payload)
            : root.bus.trigger(name, payload);
    return bus;
}

function focusWindow(id) {
    const win = find(id);
    const previous = runtimes.get(wm.focusedId);
    if (previous?.el) {
        root.ui.deactivateElement(previous.el);
    }
    if (!win) {
        wm.focusedId = null;
        root.title.setParts({ action: null });
        showUrl({});
        return;
    }
    const rt = runtimes.get(id);
    win.min = false;
    if (win.z !== topZ) {
        win.z = ++topZ;
    }
    wm.focusedId = id;
    if (rt.el) {
        // hotkeys only reach the UI active element: keep background windows quiet
        root.ui.activateElement(rt.el);
    }
    root.title.setParts({ action: win.title });
    if (hasAction(rt.router.current)) {
        showUrl(rt.router.current);
    }
    save();
}

function focusTop() {
    const next = wm.windows
        .filter((w) => !w.min && !w.closing && w.visible)
        .sort((a, b) => b.z - a.z)[0];
    focusWindow(next?.id);
}

function minimize(id) {
    find(id).min = true;
    if (wm.focusedId === id) {
        focusTop();
    }
    save();
}

function toggleMax(id) {
    const win = find(id);
    win.max = !win.max;
    focusWindow(id);
    relayout();
}

function destroy(id) {
    const win = find(id);
    if (!win || win.closing) {
        return;
    }
    win.closing = true;
    if (wm.focusedId === id) {
        focusTop();
    }
    setTimeout(() => {
        wm.windows.splice(wm.windows.findIndex((w) => w.id === id), 1);
        runtimes.delete(id);
        save();
    }, 160);
}

async function closeWindow(id) {
    const rt = runtimes.get(id);
    if (rt && (await clearUncommittedChanges(rt.bus))) {
        destroy(id);
    }
}

/** Drops windows that were created for an action which displayed nothing. */
function reap(id) {
    const rt = runtimes.get(id);
    if (rt && !rt.rendered && !rt.busy && !rt.dialog?.hasOpenDialogs) {
        destroy(id);
    }
}

async function openWindow(run, init = {}) {
    await desktopReady;
    const id = ++seq;
    const { w, h } = area();
    const width = Math.min(Math.max(Math.round(w * 0.76), 720), w);
    const height = Math.min(Math.max(Math.round(h * 0.82), 420), h);
    const step = ((id - 1) % 7) * 30;
    const rt = { id, bus: makeBus(), router: makeRouter(id), rendered: false, busy: true };
    rt.ready = new Promise((r) => (rt.resolve = r));
    runtimes.set(id, rt);
    wm.windows.push({
        id,
        title: init.title || "Loading…",
        icon: init.icon || null,
        x: init.x ?? Math.min(110 + step, Math.max(w - width, 0)),
        y: init.y ?? Math.min(16 + step, Math.max(h - height, 0)),
        w: init.w ?? width,
        h: init.h ?? height,
        max: init.max || false,
        min: false,
        z: ++topZ,
        visible: false,
        closing: false,
    });
    const onUpdate = ({ detail }) => {
        if (detail?.Component && !rt.rendered) {
            rt.rendered = true;
            find(id).visible = true;
            focusWindow(id);
        }
    };
    rt.bus.addEventListener("ACTION_MANAGER:UPDATE", onUpdate);
    rt.bus.addEventListener("ACTION_MANAGER:UI-UPDATED", () => syncMenu(rt));
    rt.bus.addEventListener("WEBCLIENT:LOAD_DEFAULT_APP", () => destroy(id));
    await rt.ready;
    try {
        return await run(rt);
    } finally {
        rt.busy = false;
        reap(id);
    }
}

/** Finds the app an action belongs to, when it was not opened from a menu. */
function syncMenu(rt) {
    const action = rt.action.currentController?.action;
    if (!action || rt.menu.getCurrentApp()) {
        return;
    }
    const menu = rt.menu
        .getAll()
        .find((m) => m.appID && (action.id ? m.actionID === action.id : m.actionPath === action.tag));
    if (menu) {
        rt.menu.setCurrentMenu(menu);
    }
}

const openMenu = (menuId, init) => openWindow((rt) => rt.menu.selectMenu(rt.menu.getMenu(menuId)), init);
const openState = (state, init) =>
    openWindow((rt) => {
        rt.router.load(state);
        return rt.action.loadState(state).then(() => rt.id);
    }, init);

function restoreSession() {
    let saved = [];
    try {
        saved = JSON.parse(sessionStorage.getItem(SAVED) || "[]").slice(-8);
    } catch {
        // corrupted storage: start with an empty desktop
    }
    const { w, h } = area();
    const url = hasAction(router.current) ? plain(router.current) : null;
    const urlPath = url && router.stateToUrl(url);
    let urlFound = false;
    const jobs = saved.map(({ state, min, ...geo }) => {
        const current = url && !urlFound && router.stateToUrl(state) === urlPath;
        urlFound ||= current;
        geo.x = Math.min(Math.max(geo.x, 0), w - 120);
        geo.y = Math.min(Math.max(geo.y, 0), h - 60);
        return openState(state, geo).then((id) => ({ id, min, current }));
    });
    if (url && !urlFound) {
        jobs.push(openState(url).then((id) => ({ id, current: true })));
    }
    if (!jobs.length) {
        return false;
    }
    Promise.allSettled(jobs).then((results) => {
        const done = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
        for (const { id, min } of done) {
            if (min && find(id)) {
                find(id).min = true;
            }
        }
        const current = done.find((d) => d.current && find(d.id));
        current ? focusWindow(current.id) : focusTop();
        for (const r of results) {
            if (r.status === "rejected") {
                Promise.reject(r.reason);
            }
        }
    });
    return true;
}

function arrange(mode) {
    const wins = wm.windows.filter((w) => !w.min && w.visible).sort((a, b) => a.z - b.z);
    const { w, h } = area();
    wins.forEach((win, i) => {
        win.max = false;
        if (mode === "cascade") {
            Object.assign(win, { x: 30 + i * 34, y: 14 + i * 34, w: Math.round(w * 0.68), h: Math.round(h * 0.74) });
        } else if (mode === "stacked") {
            const each = Math.floor(h / wins.length);
            Object.assign(win, { x: 0, y: i * each, w, h: each });
        } else {
            const each = Math.floor(w / wins.length);
            Object.assign(win, { x: i * each, y: 0, w: each, h });
        }
    });
    save();
    relayout();
}

let shownBefore = [];
function toggleDesktop(forceShow = false) {
    const open = wm.windows.filter((w) => !w.min && w.visible);
    if (open.length) {
        shownBefore = open.sort((a, b) => a.z - b.z).map((w) => w.id);
        open.forEach((w) => (w.min = true));
        focusWindow(null);
    } else if (!forceShow) {
        shownBefore.filter(find).forEach(focusWindow);
    }
    save();
}

// ---------------------------------------------------------------- web client integration
if (enabled) {
    document.documentElement.classList.add("o_vista");
    const actions = registry.category("actions");
    const isFunctionAction = (request) => {
        const tag = typeof request === "string" ? request : request?.type === "ir.actions.client" && request.tag;
        const value = tag && actions.contains(tag) && actions.get(tag);
        return Boolean(value) && !(value.prototype instanceof Component);
    };

    patch(ActionPlugin.prototype, {
        get currentController() {
            if (windowActions.has(this)) {
                return super.currentController;
            }
            return runtimes.get(wm.focusedId)?.action?.currentController || null;
        },
        doAction(request, options = {}) {
            if (windowActions.has(this)) {
                if (options.newWindow) {
                    const { newWindow, ...rest } = options;
                    return openWindow((rt) => rt.action.doAction(request, rest));
                }
                return super.doAction(request, options);
            }
            if (request === "menu") {
                toggleDesktop(true);
                return Promise.resolve();
            }
            if (isFunctionAction(request) || request?.type === "ir.actions.act_window_close") {
                return super.doAction(request, options);
            }
            // the desktop has no view of its own: give the action a window
            return openWindow((rt) => rt.action.doAction(request, options));
        },
        doActionButton(params, options) {
            if (windowActions.has(this)) {
                return super.doActionButton(params, options);
            }
            return openWindow((rt) => rt.action.doActionButton(params, options));
        },
        async switchView(viewType, props, options = {}) {
            if (options.newWindow && windowActions.has(this)) {
                const action = await this.currentAction;
                return openWindow((rt) => rt.action.doAction(action, { viewType, props }));
            }
            return super.switchView(viewType, props, options);
        },
        restore(jsId) {
            return windowActions.has(this) ? super.restore(jsId) : Promise.resolve();
        },
        async loadState(state) {
            if (windowActions.has(this)) {
                return super.loadState(state);
            }
            await desktopReady;
            if (!booted) {
                booted = true;
                return restoreSession();
            }
            const target = plain(state || router.current);
            if (!hasAction(target)) {
                toggleDesktop(true);
                return true;
            }
            // browser Back/Forward: go to the window that already shows this page
            const url = router.stateToUrl(target);
            const open = [...runtimes.values()].find(
                (r) => hasAction(r.router.current) && router.stateToUrl(r.router.current) === url
            );
            if (open) {
                focusWindow(open.id);
                return true;
            }
            const rt = runtimes.get(wm.focusedId);
            if (rt) {
                rt.router.load(target);
                return rt.action.loadState(target);
            }
            openState(target);
            return true;
        },
    });
} else {
    registry.category("user_menuitems").add("vista_on", () => ({
        type: "item",
        id: "vista_on",
        description: "Vista desktop",
        callback: () => {
            sessionStorage.removeItem(CLASSIC);
            localStorage.removeItem(CLASSIC);
            location.assign("/odoo");
        },
        sequence: 60,
    }));
}

// ---------------------------------------------------------------- per-window plugins
class WindowTitlePlugin extends Plugin {
    static id = TitlePlugin.id;
    #win = useConfig("win");
    #parts = {};
    prefix = signal("");
    title = computed(() => this.#win.title);
    get current() {
        return this.#win.title;
    }
    getParts() {
        return { ...this.#parts };
    }
    setCounters() {}
    setParts(parts) {
        Object.assign(this.#parts, parts);
        const title = Object.values(this.#parts).filter(Boolean).join(" - ");
        if (title && title !== this.#win.title) {
            this.#win.title = title;
            if (wm.focusedId === this.#win.id) {
                root.title.setParts({ action: title });
            }
            save();
        }
    }
}

/** Renders dialogs, popovers and menus in the shared overlay, but with the plugins of the window. */
class WindowOverlayPlugin extends Plugin {
    static id = OverlayPlugin.id;
    #windowScope = useConfig("windowScope");
    #win = useConfig("win");
    overlays = root.overlay.overlays;
    add(component, props, options = {}) {
        const { onRemove } = options;
        return root.overlay.add(component, props, {
            ...options,
            scope: options.scope || this.#windowScope,
            onRemove: async (params) => {
                await onRemove?.(params);
                setTimeout(reap, 4000, this.#win.id);
            },
        });
    }
}

const BREAKPOINTS = [992, 1200, 1400];
/** Same UI plugin, but the layout size follows the window instead of the screen. */
class WindowUIPlugin extends Plugin {
    static id = UIPlugin.id;
    constructor() {
        super();
        const width = useConfig("width");
        const ui = Object.create(root.ui);
        ui.size = computed(() => Math.min(root.ui.size(), 2 + BREAKPOINTS.filter((b) => width() >= b).length));
        for (const name of ["block", "unblock", "activateElement", "deactivateElement", "getActiveElementOf"]) {
            ui[name] = root.ui[name].bind(root.ui);
        }
        ui.setup = () => {};
        return markRaw(ui);
    }
}

// ---------------------------------------------------------------- components
class AppIcon extends Component {
    static template = xml`
        <img t-if="this.props.app?.webIconData" class="v_icon" t-att-src="this.props.app.webIconData" alt="" draggable="false"/>
        <span t-elif="this.props.app?.webIcon" class="v_icon v_icon_font" t-attf-style="background:{{this.props.app.webIcon.backgroundColor}};color:{{this.props.app.webIcon.color}}">
            <i class="oi" t-att-data-icon="this.props.app.webIcon.icon"/>
        </span>
        <span t-else="" class="v_icon v_icon_blank"/>`;
    props = useProps({ app: t.any().optional() });
}

class MenuBar extends Component {
    static components = { Dropdown, DropdownItem };
    static template = xml`
        <nav class="v_menubar" t-if="this.app">
            <button class="v_mi v_mi_app" t-on-click="(ev) => this.go(this.app, ev)" t-out="this.app.name"/>
            <t t-foreach="this.sections" t-as="section" t-key="section.id">
                <button t-if="!section.childrenTree.length" class="v_mi" t-on-click="(ev) => this.go(section, ev)" t-out="section.name"/>
                <Dropdown t-else="" menuClass="'v_menu'">
                    <button class="v_mi" t-out="section.name"/>
                    <t t-set-slot="content">
                        <t t-foreach="this.flatten(section)" t-as="item" t-key="item.id">
                            <div t-if="item.childrenTree.length" class="dropdown-header" t-out="item.name"/>
                            <DropdownItem t-else="" onSelected="(ev) => this.go(item, ev)"><t t-out="item.name"/></DropdownItem>
                        </t>
                    </t>
                </Dropdown>
            </t>
        </nav>`;
    menus = usePlugin(MenuPlugin);
    get app() {
        return this.menus.getCurrentApp();
    }
    get sections() {
        return this.menus.getMenuAsTree(this.app.id).childrenTree;
    }
    flatten(menu) {
        return menu.childrenTree.flatMap((m) => [m, ...this.flatten(m)]);
    }
    go(menu, ev) {
        return ev?.ctrlKey || ev?.metaKey ? openMenu(menu.id) : this.menus.selectMenu(menu);
    }
}

class VistaWindow extends Component {
    static components = { ActionContainer, AppIcon, MenuBar };
    static template = xml`
        <div class="v_window" t-ref="this.el" role="dialog" t-att-aria-label="this.win.title"
            t-att-class="{ v_active: this.focused, v_max: this.win.max, v_min: this.win.min, v_closing: this.win.closing, v_pending: !this.win.visible, v_moving: this.state.moving }"
            t-att-style="this.style" t-on-pointerdown.capture="this.onPointerDown">
            <div class="v_title" t-on-pointerdown="this.startMove" t-on-dblclick="this.onTitleDblClick">
                <AppIcon app="this.win.icon"/>
                <span class="v_title_text" t-out="this.win.title"/>
                <span class="v_controls">
                    <button class="v_btn_min" title="Minimize" aria-label="Minimize" t-on-click="() => this.min()"/>
                    <button class="v_btn_max" t-att-title="this.win.max ? 'Restore' : 'Maximize'" aria-label="Maximize" t-on-click="() => this.max()"/>
                    <button class="v_btn_close" title="Close" aria-label="Close" t-on-click="() => this.close()"/>
                </span>
            </div>
            <div class="v_client">
                <MenuBar/>
                <ActionContainer/>
            </div>
            <t t-if="!this.win.max">
                <i t-foreach="this.edges" t-as="edge" t-key="edge" t-attf-class="v_edge v_edge_{{edge}}" t-on-pointerdown="(ev) => this.startResize(ev, edge)"/>
            </t>
        </div>`;
    props = useProps({ win: t.any(), apps: t.any() });
    el = signal.ref();
    edges = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];

    setup() {
        const win = (this.win = this.props.win);
        const rt = runtimes.get(win.id);
        const width = signal(win.w);
        this.state = proxy({ moving: false });
        providePlugins(
            [
                GlobalBusPlugin, WindowTitlePlugin, WindowUIPlugin, WindowOverlayPlugin,
                DialogPlugin, PopoverPlugin, ActionPlugin, MenuPlugin,
            ],
            { bus: rt.bus, router: rt.router, win, width, windowScope: useScope() }
        );
        rt.action = usePlugin(ActionPlugin);
        rt.menu = usePlugin(MenuPlugin);
        rt.dialog = usePlugin(DialogPlugin);
        windowActions.add(rt.action);
        const ui = usePlugin(UIPlugin);
        const uiService = Object.create(root.env.services.ui, { size: { get: () => ui.size() } });
        const services = Object.create(root.env.services);
        Object.assign(services, {
            action: rt.action,
            menu: rt.menu,
            dialog: rt.dialog,
            title: usePlugin(TitlePlugin),
            overlay: usePlugin(OverlayPlugin),
            popover: usePlugin(PopoverPlugin),
            ui: uiService,
        });
        useSubEnv({ bus: rt.bus, services });
        useEffect(() => {
            const app = rt.menu.getCurrentApp();
            const icon = app && this.props.apps.find((a) => a.id === app.id);
            if (icon) {
                win.icon = icon;
            }
        });
        const observer = new ResizeObserver(([entry]) => {
            const size = ui.size();
            width.set(entry.contentRect.width);
            if (size !== ui.size()) {
                root.ui.bus.trigger("resize");
            }
        });
        onMounted(() => {
            rt.el = this.el();
            observer.observe(rt.el);
            rt.resolve();
        });
        onWillUnmount(() => {
            observer.disconnect();
            root.ui.deactivateElement(rt.el);
        });
    }

    get focused() {
        return wm.focusedId === this.win.id;
    }
    get style() {
        const w = this.win;
        if (wm.flip && !w.min) {
            const order = wm.windows.filter((o) => !o.min && o.visible).sort((a, b) => b.z - a.z);
            const n = order.length;
            const i = (((order.findIndex((o) => o.id === w.id) + wm.flipShift) % n) + n) % n;
            return `left:22%;top:16%;width:62%;height:68%;z-index:${900 - i};transform:translate3d(${-i * 90 + 90}px,${-i * 46 + 50}px,${-i * 240}px) rotateY(24deg)`;
        }
        const box = w.max ? "left:0;top:0;width:100%;height:100%" : `left:${w.x}px;top:${w.y}px;width:${w.w}px;height:${w.h}px`;
        return `${box};z-index:${w.z}`;
    }
    min() {
        minimize(this.win.id);
    }
    max() {
        toggleMax(this.win.id);
    }
    close() {
        return closeWindow(this.win.id);
    }
    onPointerDown(ev) {
        if (wm.flip) {
            ev.preventDefault();
            ev.stopPropagation();
            wm.flip = false;
            focusWindow(this.win.id);
        } else if (!this.focused && !ev.target.closest(".v_controls")) {
            focusWindow(this.win.id);
        }
    }
    onTitleDblClick(ev) {
        if (!ev.target.closest(".v_controls")) {
            this.max();
        }
    }
    track(ev, onMove, onEnd) {
        const target = ev.currentTarget;
        target.setPointerCapture(ev.pointerId);
        this.state.moving = true;
        const stop = (e) => {
            target.removeEventListener("pointermove", onMove);
            target.removeEventListener("pointerup", stop);
            target.removeEventListener("pointercancel", stop);
            this.state.moving = false;
            onEnd?.(e);
            save();
            relayout();
        };
        target.addEventListener("pointermove", onMove);
        target.addEventListener("pointerup", stop);
        target.addEventListener("pointercancel", stop);
    }
    startMove(ev) {
        if (ev.button || ev.target.closest(".v_controls")) {
            return;
        }
        const win = this.win;
        const start = { x: ev.clientX, y: ev.clientY, wx: win.x, wy: win.y };
        let moved = false;
        this.track(
            ev,
            (e) => {
                const dx = e.clientX - start.x;
                const dy = e.clientY - start.y;
                if (!moved && Math.hypot(dx, dy) < 5) {
                    return;
                }
                moved = true;
                if (win.max) {
                    win.max = false;
                    start.wx = start.x - win.w * (start.x / area().w);
                    start.wy = 0;
                }
                win.x = Math.min(Math.max(start.wx + dx, 100 - win.w), area().w - 100);
                win.y = Math.min(Math.max(start.wy + dy, 0), area().h - 30);
                wm.snap = e.clientY <= 2 ? "max" : e.clientX <= 2 ? "left" : e.clientX >= area().w - 3 ? "right" : "";
            },
            () => {
                const { w, h } = area();
                if (wm.snap === "max") {
                    win.max = true;
                } else if (wm.snap) {
                    const half = Math.floor(w / 2);
                    Object.assign(win, { x: wm.snap === "left" ? 0 : w - half, y: 0, w: half, h });
                }
                wm.snap = "";
            }
        );
    }
    startResize(ev, edge) {
        if (ev.button) {
            return;
        }
        ev.preventDefault();
        const win = this.win;
        const s = { px: ev.clientX, py: ev.clientY, x: win.x, y: win.y, w: win.w, h: win.h };
        this.track(ev, (e) => {
            const dx = e.clientX - s.px;
            const dy = e.clientY - s.py;
            if (edge.includes("e")) {
                win.w = Math.max(s.w + dx, 420);
            }
            if (edge.includes("s")) {
                win.h = Math.max(s.h + dy, 240);
            }
            if (edge.includes("w")) {
                win.w = Math.max(s.w - dx, 420);
                win.x = s.x + s.w - win.w;
            }
            if (edge.includes("n")) {
                win.h = Math.min(Math.max(s.h - dy, 240), s.y + s.h);
                win.y = s.y + s.h - win.h;
            }
        });
    }
}

class VistaDesktop extends Component {
    static components = { AppIcon, VistaWindow };
    static template = xml`
        <div class="v_desktop" t-ref="this.el" t-att-class="{ v_flip: this.wm.flip }" t-on-pointerdown="this.onPointerDown" t-on-wheel="this.onWheel">
            <div class="v_wallpaper" t-on-contextmenu.prevent="(ev) => this.openMenu(ev, this.desktopMenu)"/>
            <div class="v_icons">
                <button t-foreach="this.apps" t-as="app" t-key="app.id" class="v_shortcut" t-att-data-menu-xmlid="app.xmlid"
                    t-on-dblclick="() => this.launch(app)" t-on-keydown="(ev) => ev.key === 'Enter' and this.launch(app)">
                    <AppIcon app="app"/><span t-out="app.label"/>
                </button>
            </div>
            <div class="v_gadgets">
                <svg class="v_clock" viewBox="-50 -50 100 100" role="img" t-att-aria-label="this.time">
                    <circle r="48" class="v_clock_rim"/><circle r="42" class="v_clock_face"/>
                    <line t-foreach="this.ticks" t-as="tick" t-key="tick" y1="-39" t-att-y2="tick % 90 ? -36 : -32" t-attf-transform="rotate({{tick}})"/>
                    <line class="v_hand_h" y1="5" y2="-22" t-attf-transform="rotate({{this.hands.h}})"/>
                    <line class="v_hand_m" y1="6" y2="-33" t-attf-transform="rotate({{this.hands.m}})"/>
                    <line class="v_hand_s" y1="9" y2="-36" t-attf-transform="rotate({{this.hands.s}})"/>
                    <circle r="2.5"/>
                </svg>
                <div class="v_calendar"><span t-out="this.date.weekday"/><b t-out="this.date.day"/><span t-out="this.date.month"/></div>
            </div>
            <div class="v_stage">
                <VistaWindow t-foreach="this.wm.windows" t-as="win" t-key="win.id" win="win" apps="this.apps"/>
                <div t-if="this.wm.snap" t-attf-class="v_snap v_snap_{{this.wm.snap}}"/>
            </div>
            <div t-if="this.state.start" class="v_start" t-on-keydown="this.onStartKeydown">
                <div class="v_start_left">
                    <div class="v_start_list">
                        <button t-foreach="this.results" t-as="item" t-key="item.id" class="v_start_item" t-att-class="{ v_selected: item_index === this.state.index }"
                            t-on-click="() => this.launch(item)">
                            <AppIcon app="this.iconOf(item)"/>
                            <span><t t-out="item.label"/><small t-if="item.parents" t-out="item.parents"/></span>
                        </button>
                        <p t-if="!this.results.length">No items match your search.</p>
                    </div>
                    <input class="v_start_search" t-ref="this.search" placeholder="Start Search" aria-label="Start Search" autocomplete="off" t-on-input="this.onSearch"/>
                </div>
                <div class="v_start_right">
                    <img class="v_avatar" t-att-src="this.avatar" alt=""/>
                    <b t-out="this.userName"/>
                    <button t-foreach="this.userItems" t-as="item" t-key="item.id" t-on-click="() => this.runUserItem(item)" t-out="item.description"/>
                    <button class="v_classic" t-on-click="() => this.goClassic()">Classic Odoo</button>
                </div>
            </div>
            <div class="v_taskbar" t-on-contextmenu.prevent="(ev) => this.openMenu(ev, this.desktopMenu)">
                <button class="v_orb" title="Start" aria-label="Start" t-on-click="this.toggleStart"><i/><i/><i/><i/></button>
                <button class="v_quick v_quick_desktop" title="Show desktop" aria-label="Show desktop" t-on-click="() => this.toggleDesktop()"/>
                <button class="v_quick v_quick_flip" title="Switch between windows" aria-label="Switch between windows" t-on-click="() => this.toggleFlip()"/>
                <div class="v_tasks">
                    <t t-foreach="this.wm.windows" t-as="win" t-key="win.id">
                        <button t-if="win.visible" class="v_task" t-att-class="{ v_active: this.wm.focusedId === win.id }"
                            t-on-click="() => this.onTask(win)" t-on-auxclick="(ev) => ev.button === 1 and this.close(win)"
                            t-on-pointerenter="(ev) => this.showThumb(ev, win)" t-on-pointerleave="() => this.hideThumb()"
                            t-on-contextmenu.prevent.stop="(ev) => this.openMenu(ev, this.windowMenu(win))">
                            <AppIcon app="win.icon"/><span t-out="win.title"/>
                        </button>
                    </t>
                </div>
                <time class="v_time" t-att-title="this.date.full" t-out="this.time"/>
            </div>
            <div class="v_thumb" t-ref="this.thumb"/>
            <div t-if="this.state.menu" class="v_context" t-att-style="this.state.menu.style">
                <t t-foreach="this.state.menu.items" t-as="item" t-key="item_index">
                    <hr t-if="!item.label"/>
                    <button t-else="" t-att-disabled="item.disabled" t-on-click="() => this.runMenu(item)" t-out="item.label"/>
                </t>
            </div>
        </div>`;

    el = signal.ref();
    search = signal.ref();
    thumb = signal.ref();
    menus = usePlugin(MenuPlugin);
    scope = useScope();
    ticks = Array.from({ length: 12 }, (_, i) => i * 30);

    setup() {
        const dark = document.querySelector('link[href*="assets_web_dark"]');
        document.documentElement.classList.toggle("v_dark", Boolean(dark));
        const bus = usePlugin(GlobalBusPlugin).bus;
        root = {
            env: this.env,
            bus,
            ui: usePlugin(UIPlugin),
            overlay: usePlugin(OverlayPlugin),
            title: usePlugin(TitlePlugin),
        };
        // desktop-wide events (logout, company switch, notifications…) also reach every window
        const trigger = EventBus.prototype.trigger.bind(bus);
        bus.trigger = (name, payload) => {
            trigger(name, payload);
            if (!LOCAL.test(name)) {
                for (const rt of runtimes.values()) {
                    rt.bus.local(name, payload);
                }
            }
        };
        this.wm = wm;
        this.toggleDesktop = toggleDesktop;
        this.state = proxy({ start: false, query: "", index: 0, menu: null, now: Date.now() });
        this.userName = user.name;
        this.avatar = `/web/image/res.users/${user.userId}/avatar_128`;
        this.userItems = registry
            .category("user_menuitems")
            .getAll()
            .map((item) => item(this.env))
            .filter((item) => item.type === "item" && !item.hide)
            .sort((a, b) => (a.sequence ?? 100) - (b.sequence ?? 100));
        this.desktopMenu = [
            { label: "Cascade Windows", run: () => arrange("cascade") },
            { label: "Show Windows Stacked", run: () => arrange("stacked") },
            { label: "Show Windows Side by Side", run: () => arrange("side") },
            { label: "Show the Desktop", run: () => toggleDesktop() },
            {},
            { label: "Classic Odoo", run: () => this.goClassic() },
        ];
        const timer = setInterval(() => (this.state.now = Date.now()), 1000);
        const onKeydown = (ev) => {
            if (ev.key === "Escape" && (this.state.start || this.state.menu || wm.flip)) {
                this.state.start = false;
                this.state.menu = null;
                wm.flip = false;
                ev.stopPropagation();
            }
        };
        const onAway = (ev) => {
            if (!ev.target.closest(".v_start, .v_orb")) {
                this.state.start = false;
            }
            if (!ev.target.closest(".v_context")) {
                this.state.menu = null;
            }
        };
        window.addEventListener("keydown", onKeydown, true);
        window.addEventListener("pointerdown", onAway, true);
        const tray = new ResizeObserver(([entry]) =>
            document.documentElement.style.setProperty("--v-tray", `${Math.ceil(entry.contentRect.width)}px`)
        );
        onMounted(() => {
            const systray = document.querySelector(".o_navbar .o_menu_systray");
            if (systray) {
                tray.observe(systray);
            }
            resolveDesktop();
        });
        onWillDestroy(() => {
            clearInterval(timer);
            tray.disconnect();
            window.removeEventListener("keydown", onKeydown, true);
            window.removeEventListener("pointerdown", onAway, true);
        });
    }

    menuData = computed(() => computeAppsAndMenuItems(this.menus.getMenuAsTree("root")));
    get apps() {
        return this.menuData().apps;
    }
    get results() {
        const query = this.state.query.trim().toLowerCase();
        if (!query) {
            return this.apps;
        }
        const { apps, menuItems } = this.menuData();
        const match = (i) => `${i.parents} ${i.label}`.toLowerCase().includes(query);
        return [...apps.filter(match), ...menuItems.filter(match)].slice(0, 30);
    }
    get time() {
        return new Date(this.state.now).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    }
    get hands() {
        const d = new Date(this.state.now);
        return { h: (d.getHours() % 12) * 30 + d.getMinutes() / 2, m: d.getMinutes() * 6, s: d.getSeconds() * 6 };
    }
    get date() {
        const d = new Date(this.state.now);
        const format = (options) => d.toLocaleDateString([], options);
        return {
            weekday: format({ weekday: "long" }),
            day: d.getDate(),
            month: format({ month: "long", year: "numeric" }),
            full: format({ dateStyle: "full" }),
        };
    }
    iconOf(item) {
        return this.apps.find((a) => a.id === item.appID);
    }
    launch(item) {
        this.state.start = false;
        return openMenu(item.id, { title: item.label, icon: this.iconOf(item) });
    }
    toggleStart() {
        Object.assign(this.state, { start: !this.state.start, query: "", index: 0 });
        setTimeout(() => this.search()?.focus(), 30);
    }
    onSearch(ev) {
        Object.assign(this.state, { query: ev.target.value, index: 0 });
    }
    onStartKeydown(ev) {
        const last = this.results.length - 1;
        if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
            ev.preventDefault();
            this.state.index = Math.min(Math.max(this.state.index + (ev.key === "ArrowDown" ? 1 : -1), 0), last);
        } else if (ev.key === "Enter" && ev.target === this.search() && this.results[this.state.index]) {
            this.launch(this.results[this.state.index]);
        }
    }
    runUserItem(item) {
        this.state.start = false;
        item.callback();
    }
    goClassic() {
        localStorage.setItem(CLASSIC, "1");
        location.reload();
    }
    close(win) {
        return closeWindow(win.id);
    }
    onTask(win) {
        this.hideThumb();
        wm.focusedId === win.id && !win.min ? minimize(win.id) : focusWindow(win.id);
    }
    windowMenu(win) {
        return [
            { label: "Restore", disabled: !win.max && !win.min, run: () => ((win.max = win.min ? win.max : false), focusWindow(win.id), relayout()) },
            { label: "Minimize", disabled: win.min, run: () => minimize(win.id) },
            { label: "Maximize", disabled: win.max, run: () => toggleMax(win.id) },
            {},
            { label: "Close", run: () => closeWindow(win.id) },
        ];
    }
    openMenu(ev, items) {
        this.hideThumb();
        const x = Math.min(ev.clientX, window.innerWidth - 230);
        const y = ev.clientY;
        const vertical = y > window.innerHeight / 2 ? `bottom:${window.innerHeight - y}px` : `top:${y}px`;
        this.state.menu = { items, style: `left:${x}px;${vertical}` };
    }
    runMenu(item) {
        this.state.menu = null;
        item.run();
    }
    toggleFlip() {
        wm.flipShift = 0;
        wm.flip = !wm.flip && wm.windows.some((w) => !w.min && w.visible);
    }
    onWheel(ev) {
        if (wm.flip) {
            wm.flipShift += ev.deltaY > 0 ? -1 : 1;
        }
    }
    onPointerDown(ev) {
        if (wm.flip && !ev.target.closest(".v_window, .v_taskbar")) {
            wm.flip = false;
        }
    }
    showThumb(ev, win) {
        const button = ev.currentTarget;
        clearTimeout(this.thumbTimer);
        this.thumbTimer = setTimeout(() => {
            const source = runtimes.get(win.id)?.el;
            const box = this.thumb();
            if (!source || !box) {
                return;
            }
            const copy = source.cloneNode(true);
            copy.querySelectorAll("iframe, video, script").forEach((n) => n.remove());
            copy.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
            const scale = Math.min(210 / source.offsetWidth, 150 / source.offsetHeight);
            copy.className = "v_window v_active";
            copy.inert = true;
            copy.style.cssText = `left:8px;top:8px;width:${source.offsetWidth}px;height:${source.offsetHeight}px;transform:scale(${scale});transform-origin:0 0`;
            box.replaceChildren(copy);
            const width = source.offsetWidth * scale + 16;
            const rect = button.getBoundingClientRect();
            const left = Math.min(Math.max(rect.left + rect.width / 2 - width / 2, 4), window.innerWidth - width - 4);
            box.style.cssText = `display:block;left:${left}px;width:${width}px;height:${source.offsetHeight * scale + 16}px`;
        }, 350);
    }
    hideThumb() {
        clearTimeout(this.thumbTimer);
        this.thumb()?.replaceChildren();
        this.thumb()?.removeAttribute("style");
    }
}

if (enabled) {
    registry.category("main_components").add("VistaDesktop", { Component: VistaDesktop }, { sequence: 1 });
}

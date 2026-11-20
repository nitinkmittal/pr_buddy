// The PR Buddy window's tabs: the dashboard first, then one tab per GitHub PR (reused when that PR is opened again).
// The window's own page is the tab strip in the title bar; each tab's page is a WebContentsView below it.
const { Menu, WebContentsView, clipboard, ipcMain, session } = require("electron");
const path = require("node:path");
const { buildTabTitle, getGithubPageKey, parseUrl } = require("./urls");

const STRIP_PX = 40;
// Own cookie jar, so you sign in to GitHub once here; separate from the dashboard's session.
const PARTITION = "persist:github";
// Copy buttons and full-screen video; nothing else (no notifications, camera, location…).
const ALLOWED_PERMISSIONS = new Set(["clipboard-sanitized-write", "fullscreen"]);
const DASHBOARD = "dashboard";

function createBrowserTabs({ getHosts, openExternal, getPanelHeight, raisePanel }) {
  let host = null;
  let strip = null;
  let dashboardView = null;
  let activeId = DASHBOARD;
  let nextId = 1;
  let sessionReady = false;
  let dashboardBadge = "";
  // id -> { view, title, loading }
  const pages = new Map();

  const getActivePage = () => pages.get(activeId) || null;

  function configureSession() {
    if (sessionReady) return;
    sessionReady = true;
    const ses = session.fromPartition(PARTITION);
    ses.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
    ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission));
    // GitHub sees a plain Chrome of the same version, not "Electron/… pr-buddy-desk/…".
    ses.setUserAgent(`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`);
  }

  function sendState() {
    if (!strip || strip.isDestroyed()) return;
    const history = getActivePage()?.view.webContents.navigationHistory;
    strip.webContents.send("tabs:state", {
      active: activeId,
      tabs: [{ id: DASHBOARD, title: "Dashboard", kind: "dashboard", badge: dashboardBadge },
        ...[...pages].map(([id, page]) => ({ id, title: page.title, kind: "github", loading: page.loading }))],
      canBack: Boolean(history?.canGoBack()), canForward: Boolean(history?.canGoForward()),
    });
    if (host && !host.isDestroyed()) host.setTitle(activeId === DASHBOARD ? "PR Buddy" : `${getActivePage()?.title} · PR Buddy`);
  }

  function layout() {
    if (!host || host.isDestroyed()) return;
    const { width, height } = host.getContentBounds();
    // The dashboard pads itself for the panel; GitHub pages stop above it.
    dashboardView.setBounds({ x: 0, y: STRIP_PX, width, height: height - STRIP_PX });
    const pageHeight = Math.max(0, height - STRIP_PX - getPanelHeight());
    for (const [id, page] of pages) {
      page.view.setVisible(id === activeId);
      page.view.setBounds({ x: 0, y: STRIP_PX, width, height: pageHeight });
    }
    dashboardView.setVisible(activeId === DASHBOARD);
  }

  function select(id) {
    if (id !== DASHBOARD && !pages.has(id)) return;
    activeId = id;
    layout();
    (id === DASHBOARD ? dashboardView : pages.get(id).view).webContents.focus();
    sendState();
  }

  function close(id) {
    const page = pages.get(id);
    if (!page) return;
    const order = [...pages.keys()];
    host.contentView.removeChildView(page.view);
    page.view.webContents.close();
    pages.delete(id);
    if (activeId === id) {
      // Like a browser: the tab to the right, else the one to the left, else the dashboard.
      const index = order.indexOf(id);
      select(order[index + 1] ?? order[index - 1] ?? DASHBOARD);
    } else {
      sendState();
    }
  }

  function showContextMenu(contents, params) {
    const items = [];
    if (params.linkURL) {
      items.push(
        { label: "Open Link in New Tab", click: () => openPage(params.linkURL, { newTab: true }) || openExternal(params.linkURL) },
        { label: "Open Link in Browser", click: () => openExternal(params.linkURL) },
        { label: "Copy Link", click: () => clipboard.writeText(params.linkURL) },
        { type: "separator" },
      );
    }
    for (const word of params.dictionarySuggestions || []) items.push({ label: word, click: () => contents.replaceMisspelling(word) });
    if (params.dictionarySuggestions?.length) items.push({ type: "separator" });
    if (params.isEditable) items.push({ role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }, { type: "separator" });
    else if (params.selectionText) items.push({ role: "copy" }, { type: "separator" });
    const history = contents.navigationHistory;
    items.push(
      { label: "Back", enabled: history.canGoBack(), click: () => history.goBack() },
      { label: "Forward", enabled: history.canGoForward(), click: () => history.goForward() },
      { label: "Reload", click: () => contents.reload() },
      { label: "Open Page in Browser", click: () => openExternal(contents.getURL()) },
    );
    Menu.buildFromTemplate(items).popup({ window: host });
  }

  function createPage(url) {
    configureSession();
    const id = `gh${nextId++}`;
    // No preload: GitHub's pages get no access to PR Buddy or the Mac.
    const view = new WebContentsView({
      webPreferences: { partition: PARTITION, contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: true },
    });
    const page = { view, title: "Loading…", loading: true };
    pages.set(id, page);
    const contents = view.webContents;
    // Links meant for a new window: GitHub pages become tabs, everything else goes to your browser.
    contents.setWindowOpenHandler(({ url: target }) => {
      if (!openPage(target)) openExternal(target);
      return { action: "deny" };
    });
    // Following links in place may leave GitHub (e.g. a company's single sign-on), but only over https.
    contents.on("will-navigate", (event, target) => {
      if (parseUrl(target)?.protocol === "https:") return;
      event.preventDefault();
      openExternal(target);
    });
    contents.on("page-title-updated", (_event, title) => { page.title = buildTabTitle(title); sendState(); });
    contents.on("did-start-loading", () => { page.loading = true; sendState(); });
    contents.on("did-stop-loading", () => { page.loading = false; sendState(); });
    contents.on("did-navigate-in-page", sendState);
    contents.on("context-menu", (_event, params) => showContextMenu(contents, params));
    host.contentView.addChildView(view);
    raisePanel();
    contents.loadURL(url);
    return id;
  }

  // Shows a GitHub page in a tab; false if it isn't one (the caller then uses the browser).
  function openPage(url, { newTab = false } = {}) {
    if (!host || host.isDestroyed()) return false;
    const key = getGithubPageKey(url, getHosts());
    if (!key) return false;
    const found = !newTab && [...pages].find(([, page]) => getGithubPageKey(page.view.webContents.getURL(), getHosts()) === key);
    if (found) {
      const [id, page] = found;
      // Same PR: keep the tab where it is unless a specific page (files, a comment…) was asked for.
      const specific = url.toLowerCase().replace(/\/+$/, "") !== key;
      if (specific && url !== page.view.webContents.getURL()) page.view.webContents.loadURL(url);
      select(id);
      return true;
    }
    select(createPage(url));
    return true;
  }

  function navigate(action) {
    const contents = getActivePage()?.view.webContents;
    if (!contents) {
      if (action === "reload") dashboardView?.webContents.reload();
      return;
    }
    const history = contents.navigationHistory;
    if (action === "back" && history.canGoBack()) history.goBack();
    if (action === "forward" && history.canGoForward()) history.goForward();
    if (action === "reload") contents.reload();
    if (action === "browser") openExternal(contents.getURL());
  }

  // ⌃Tab / ⌃⇧Tab, and ⌘1…⌘9 (⌘9 = last, like browsers).
  function cycle(step) {
    const ids = [DASHBOARD, ...pages.keys()];
    select(ids[(ids.indexOf(activeId) + step + ids.length) % ids.length]);
  }

  function selectIndex(index) {
    const ids = [DASHBOARD, ...pages.keys()];
    select(index >= 8 ? ids[ids.length - 1] : ids[index]);
  }

  // Takes over the window: its own page becomes the strip (window created with tabs/preload.js), the dashboard the first tab.
  function attach(win, view) {
    host = win;
    strip = win;
    dashboardView = view;
    activeId = DASHBOARD;
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", event => event.preventDefault());
    win.webContents.on("did-finish-load", sendState);
    win.webContents.loadFile(path.join(__dirname, "tabs", "index.html"));
    win.contentView.addChildView(view);
    // Tab badge: the dashboard's title is "(7) PR Buddy" when 7 PRs need you.
    view.webContents.on("page-title-updated", (_event, title) => {
      dashboardBadge = String(title).match(/^\((\d+)\)/)?.[1] || "";
      sendState();
    });
    for (const event of ["resize", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen"]) win.on(event, layout);
    win.on("enter-full-screen", () => strip.webContents.send("tabs:fullscreen", true));
    win.on("leave-full-screen", () => strip.webContents.send("tabs:fullscreen", false));
    // Views' renderers outlive the window unless closed explicitly.
    win.on("closed", () => {
      for (const page of pages.values()) page.view.webContents.close();
      pages.clear();
      view.webContents.close();
      host = null;
      strip = null;
      dashboardView = null;
    });
    layout();
  }

  ipcMain.on("tabs", (event, message) => {
    if (!strip || event.sender !== strip.webContents) return;
    const id = String(message?.id ?? "");
    switch (message?.type) {
      case "select": return select(id);
      case "close": return close(id);
      case "navigate": return navigate(String(message.action));
      default: return undefined;
    }
  });

  return {
    attach, layout, openPage, select, cycle, selectIndex, navigate,
    showDashboard: () => select(DASHBOARD),
    // ⌘W: closes a GitHub tab; false on the dashboard (the window closes instead).
    closeActive: () => (activeId === DASHBOARD ? false : (close(activeId), true)),
    focusActive: () => (getActivePage()?.view || dashboardView)?.webContents.focus(),
    isActivePage: contents => (getActivePage()?.view || dashboardView)?.webContents === contents,
  };
}

module.exports = { createBrowserTabs, STRIP_PX };

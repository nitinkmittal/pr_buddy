// GitHub pages inside PR Buddy: native macOS tabs in one window, one tab per PR, reused when that PR is opened again.
const { BrowserWindow, session } = require("electron");
const { getGithubPageKey, parseUrl } = require("./urls");

// Own cookie jar, so you sign in to GitHub once here; separate from the dashboard's session.
const PARTITION = "persist:github";
const TABBING_ID = "pr-buddy-github";
// Copy buttons and full-screen video; nothing else (no notifications, camera, location…).
const ALLOWED_PERMISSIONS = new Set(["clipboard-sanitized-write", "fullscreen"]);
const WINDOW_SIZE = { width: 1280, height: 900 };

function createGithubWindows({ getHosts, openExternal }) {
  const windows = new Set();
  let ready = false;

  function configureSession() {
    if (ready) return;
    ready = true;
    const ses = session.fromPartition(PARTITION);
    ses.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
    ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission));
    // GitHub sees a plain Chrome of the same version, not "Electron/… pr-buddy-desk/…".
    ses.setUserAgent(`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`);
  }

  function findWindow(key) {
    return [...windows].find(w => getGithubPageKey(w.webContents.getURL(), getHosts()) === key);
  }

  function createWindow(url) {
    configureSession();
    const tabHost = BrowserWindow.getFocusedWindow();
    const anchor = windows.has(tabHost) ? tabHost : [...windows].find(w => w.isVisible() && !w.isMinimized());
    const win = new BrowserWindow({
      ...WINDOW_SIZE, minWidth: 600, minHeight: 400, show: false, tabbingIdentifier: TABBING_ID, title: "GitHub",
      // No preload: GitHub's pages get no access to PR Buddy or the Mac.
      webPreferences: { partition: PARTITION, contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: true },
    });
    windows.add(win);
    win.on("closed", () => windows.delete(win));
    if (anchor) anchor.addTabbedWindow(win);
    // The tab bar's + button: a new tab on GitHub's home page.
    win.on("new-window-for-tab", () => openPage(`https://${parseUrl(win.webContents.getURL())?.host || "github.com"}/`, { newTab: true }));
    const contents = win.webContents;
    // Links meant for a new window: GitHub pages become tabs here, everything else goes to your browser.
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
    win.once("ready-to-show", () => win.show());
    contents.loadURL(url);
    return win;
  }

  // Shows a GitHub page in-app; false if it isn't one (the caller then uses the browser).
  function openPage(url, { newTab = false } = {}) {
    const key = getGithubPageKey(url, getHosts());
    if (!key) return false;
    const existing = !newTab && findWindow(key);
    if (existing) {
      // Same PR: keep the tab where it is unless a specific page (files, a comment…) was asked for.
      const specific = url.toLowerCase().replace(/\/+$/, "") !== key;
      if (specific && url !== existing.webContents.getURL()) existing.webContents.loadURL(url);
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return true;
    }
    createWindow(url);
    return true;
  }

  function getFocused() {
    const win = BrowserWindow.getFocusedWindow();
    return windows.has(win) ? win : null;
  }

  return { openPage, getFocused, isGithubWindow: win => windows.has(win) };
}

module.exports = { createGithubWindows };

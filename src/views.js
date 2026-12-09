// The dashboard (an editor tab) and the bot in the sidebar: the same page in two layouts, talking to the extension by messages.
const vscode = require("vscode");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const SIDEBAR_VIEW = "prBuddy.bot";
const DASHBOARD_VIEW = "prBuddy.dashboard";

function buildHtml(webview, mediaDir, { layout, tab, theme }) {
  const nonce = crypto.randomBytes(16).toString("base64");
  const media = webview.asWebviewUri(vscode.Uri.file(mediaDir)).toString();
  const csp = [
    "default-src 'none'",
    `img-src ${webview.cspSource} https: data:`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `font-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
  ].join("; ");
  return fs.readFileSync(path.join(mediaDir, "index.html"), "utf8")
    .replaceAll("{{csp}}", csp)
    .replaceAll("{{nonce}}", nonce)
    .replaceAll("{{media}}", media)
    .replaceAll("{{layout}}", layout)
    .replaceAll("{{tab}}", tab || "")
    // Set before first paint, so a picked theme doesn't flash VS Code's colours first.
    .replaceAll("{{theme_attr}}", theme && theme !== "system" ? ` data-theme="${theme}"` : "");
}

// handleMessage(message, reply) answers the pages; postAll pushes state to every open page.
function createViews({ context, handleMessage, getTheme }) {
  const mediaDir = path.join(context.extensionPath, "media");
  const webviews = new Set();
  let panel = null;
  let sidebar = null;
  let badge = null;

  function bindWebview(webview, layout, tab) {
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.file(mediaDir)] };
    webview.html = buildHtml(webview, mediaDir, { layout, tab, theme: getTheme() });
    webviews.add(webview);
    return webview.onDidReceiveMessage(message => {
      if (!message || typeof message.type !== "string") return;
      const reply = result => webview.postMessage({ type: "reply", id: message.id, result });
      Promise.resolve(handleMessage(message, { layout })).then(reply, err => reply({ error: String(err?.message || err) }));
    });
  }

  // Wires a dashboard tab to this extension: a new one, or one VS Code kept open across an extension restart.
  function adoptPanel(next, tab) {
    panel = next;
    panel.iconPath = vscode.Uri.file(path.join(mediaDir, "icon.png"));
    const webview = panel.webview;
    const listener = bindWebview(webview, "dashboard", tab);
    panel.onDidDispose(() => {
      webviews.delete(webview);
      listener.dispose();
      if (panel === next) panel = null;
    });
  }

  function openDashboard(tab) {
    if (panel) {
      if (tab) panel.webview.postMessage({ type: "tab", tab });
      panel.reveal();
      return;
    }
    adoptPanel(vscode.window.createWebviewPanel(DASHBOARD_VIEW, "PR Buddy", vscode.ViewColumn.Active, { retainContextWhenHidden: true }), tab);
  }

  const provider = {
    resolveWebviewView(view) {
      sidebar = view;
      const listener = bindWebview(view.webview, "sidebar");
      if (badge) view.badge = badge;
      view.onDidDispose(() => {
        webviews.delete(view.webview);
        listener.dispose();
        sidebar = null;
      });
    },
  };

  function postAll(message) {
    for (const webview of webviews) webview.postMessage(message);
  }

  // The number on PR Buddy's icon in the activity bar.
  function setBadge(value, tooltip) {
    badge = value ? { value, tooltip } : undefined;
    if (sidebar) sidebar.badge = badge;
  }

  context.subscriptions.push(vscode.window.registerWebviewViewProvider(SIDEBAR_VIEW, provider, { webviewOptions: { retainContextWhenHidden: true } }));
  // Without this, a dashboard left open across a reload or extension restart stays on screen but nothing answers it.
  context.subscriptions.push(vscode.window.registerWebviewPanelSerializer(DASHBOARD_VIEW, {
    deserializeWebviewPanel: async restored => {
      if (panel) restored.dispose();
      else adoptPanel(restored);
    },
  }));
  return { openDashboard, postAll, setBadge };
}

module.exports = { createViews };

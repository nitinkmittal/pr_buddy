// The dashboard window's only links to the desk app: the floating bot, sound previews and Claude reviews.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("prBuddyDashboard", {
  showBot: () => ipcRenderer.send("dashboard", { type: "show-bot" }),
  previewSound: sound => ipcRenderer.send("dashboard", { type: "preview-sound", sound: String(sound) }),
  startClaudeReview: (url, fresh = false) => ipcRenderer.invoke("claude-review", String(url), { fresh: fresh === true }),
  listReviewSessions: () => ipcRenderer.invoke("claude-review-sessions"),
  toggleReviewPanel: () => ipcRenderer.send("review-panel"),
  showReview: url => ipcRenderer.send("review-panel-show", String(url)),
  onReviewPanel: callback => ipcRenderer.on("review-panel", (_event, status) => callback(status)),
});

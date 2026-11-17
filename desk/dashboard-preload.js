// The dashboard window's only links to the desk app: the floating bot, sound previews and Claude reviews.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("prBuddyDashboard", {
  showBot: () => ipcRenderer.send("dashboard", { type: "show-bot" }),
  previewSound: sound => ipcRenderer.send("dashboard", { type: "preview-sound", sound: String(sound) }),
  startClaudeReview: url => ipcRenderer.invoke("claude-review", String(url)),
});

// The dashboard window's only links to the desk app: swapping back to the floating bot, and previewing a sound.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("prBuddyDashboard", {
  showBot: () => ipcRenderer.send("dashboard", { type: "show-bot" }),
  previewSound: sound => ipcRenderer.send("dashboard", { type: "preview-sound", sound: String(sound) }),
});

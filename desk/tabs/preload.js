// The tab strip's only link to the desk app: tab state in, clicks out.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("prBuddyTabs", {
  onState: callback => ipcRenderer.on("tabs:state", (_event, state) => callback(state)),
  onFullscreen: callback => ipcRenderer.on("tabs:fullscreen", (_event, on) => callback(Boolean(on))),
  send: (type, id) => ipcRenderer.send("tabs", { type, id: String(id) }),
  navigate: action => ipcRenderer.send("tabs", { type: "navigate", action: String(action) }),
});

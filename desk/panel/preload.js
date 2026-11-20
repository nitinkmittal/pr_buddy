// The review panel's only link to the desk app: terminal output in, keystrokes and tab actions out.
const { contextBridge, ipcRenderer } = require("electron");

const listen = channel => callback => ipcRenderer.on(channel, (_event, ...args) => callback(...args));

contextBridge.exposeInMainWorld("prBuddyPanel", {
  onSession: listen("panel:session"),
  onData: listen("panel:data"),
  onExit: listen("panel:exit"),
  onSelect: listen("panel:select"),
  onClosed: listen("panel:closed"),
  onMode: listen("panel:mode"),
  ready: () => ipcRenderer.send("panel", { type: "ready" }),
  input: (id, data) => ipcRenderer.send("panel", { type: "input", id, data: String(data) }),
  resize: (id, cols, rows) => ipcRenderer.send("panel", { type: "resize", id, cols, rows }),
  close: id => ipcRenderer.send("panel", { type: "close", id }),
  hide: () => ipcRenderer.send("panel", { type: "hide" }),
  open: () => ipcRenderer.send("panel", { type: "open" }),
  expand: () => ipcRenderer.send("panel", { type: "expand" }),
  newTerminal: () => ipcRenderer.send("panel", { type: "new-terminal" }),
  dragStart: screenY => ipcRenderer.send("panel", { type: "drag-start", screenY }),
  drag: screenY => ipcRenderer.send("panel", { type: "drag", screenY }),
});

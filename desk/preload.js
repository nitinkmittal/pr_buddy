// Bridge between the page and the desk app (the page runs in an isolated world, so pass callbacks).
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("prBuddyNative", {
  postMessage: message => ipcRenderer.send("buddy", message),
  onCommand: callback => {
    ipcRenderer.on("buddy-side", (_event, side) => callback({ type: "side", side }));
    ipcRenderer.on("buddy-level", (_event, level) => callback({ type: "level", level }));
  },
});

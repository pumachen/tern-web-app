const { contextBridge, ipcRenderer } = require("electron");

// Only expose configuration IPC to the local setup page; remote pages get zero extra globals.
if (window.location.protocol === "file:") {
  contextBridge.exposeInMainWorld("ternShell", {
    getState: () => ipcRenderer.invoke("tern:get-state"),
    connect: (url, options) => ipcRenderer.invoke("tern:connect", { url, options }),
    removeRecent: (url) => ipcRenderer.invoke("tern:remove-recent", url),
    clearSession: () => ipcRenderer.invoke("tern:clear-session"),
    relaunch: () => ipcRenderer.invoke("tern:relaunch"),
  });
}

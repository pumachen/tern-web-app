const { contextBridge, ipcRenderer } = require("electron");

// Only expose configuration & auth IPC to local file:// pages; remote pages get zero extra globals.
if (window.location.protocol === "file:") {
  contextBridge.exposeInMainWorld("ternShell", {
    getState: () => ipcRenderer.invoke("tern:get-state"),
    connect: (url, options) => ipcRenderer.invoke("tern:connect", { url, options }),
    removeRecent: (url) => ipcRenderer.invoke("tern:remove-recent", url),
    clearSession: () => ipcRenderer.invoke("tern:clear-session"),
    relaunch: () => ipcRenderer.invoke("tern:relaunch"),
    getAuthState: () => ipcRenderer.invoke("tern:auth-get-state"),
    reopenAuthBrowser: () => ipcRenderer.invoke("tern:auth-reopen"),
    retryBrowserAuth: () => ipcRenderer.invoke("tern:auth-retry"),
    fallbackInAppAuth: () => ipcRenderer.invoke("tern:auth-fallback-inapp"),
    cancelAuthToSetup: () => ipcRenderer.invoke("tern:auth-cancel"),
    onAuthUpdate: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("tern:auth-update", listener);
      return () => ipcRenderer.removeListener("tern:auth-update", listener);
    },
  });
}

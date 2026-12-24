const path = require("path");
const { app, BrowserWindow, Menu, ipcMain, net, screen, session, shell } = require("electron");
const { loadConfig, saveConfig, normalizeUrl, recordUrl } = require("./config");
const {
  decodeJwtPayload,
  isCloudflareAccessLoginUrl,
  isFedrampAuthDomain,
  extractAccessInfoFromLoginUrl,
  discoverAccessApp,
  buildTransferRequestUrl,
  createTransferKeyPair,
  pollTransferToken,
} = require("./cloudflare-access");

const DEFAULT_AUTH_SUFFIXES = [
  ".cloudflareaccess.com",
  ".google.com",
  ".github.com",
  ".microsoftonline.com",
  ".live.com",
  ".apple.com",
  ".okta.com",
  ".auth0.com",
  ".onelogin.com",
  ".duosecurity.com",
];

// Read saved config early so Chromium flags can be set before app.whenReady().
let appConfig = loadConfig(app.getPath("userData"));
if (appConfig.unsafeWebGPU) {
  app.commandLine.appendSwitch("enable-unsafe-webgpu");
}

// Strip Electron/app tokens from User-Agent so Google OAuth and strict IdPs accept login.
app.userAgentFallback = app.userAgentFallback
  .replace(/Electron\/[^\s]+\s?/g, "")
  .replace(/tern-web-app\/[^\s]+\s?/g, "")
  .replace(/Tern\/[^\s]+\s?/g, "")
  .replace(/\s{2,}/g, " ")
  .trim();

let mainWindow = null;
let lastLoadError = null;
let saveBoundsTimer = null;
let activeAuthSession = null;
let authSessionSeq = 0;
let bypassExternalAuthUntil = 0;
let justInjectedAuthAt = 0;
let silentExchangeAllowance = 0;

function parseCliArgs(argv) {
  let forceSetup = false;
  let cliUrl = "";
  for (const arg of argv) {
    if (arg === "--setup") {
      forceSetup = true;
    } else if (arg.startsWith("--url=")) {
      cliUrl = arg.slice("--url=".length);
    }
  }
  return { forceSetup, cliUrl };
}

function getConfiguredOrigin() {
  if (!appConfig.url) return "";
  try {
    return new URL(appConfig.url).origin;
  } catch {
    return "";
  }
}

function getConfiguredHost() {
  if (!appConfig.url) return "";
  try {
    return new URL(appConfig.url).host.toLowerCase();
  } catch {
    return "";
  }
}

function isAuthOrAppHost(host) {
  const normalizedHost = String(host || "").toLowerCase();
  if (!normalizedHost) return false;

  const appHost = getConfiguredHost();
  if (appHost && normalizedHost === appHost) return true;

  for (const suffix of DEFAULT_AUTH_SUFFIXES) {
    const bare = suffix.slice(1);
    if (normalizedHost === bare || normalizedHost.endsWith(suffix)) {
      return true;
    }
  }

  for (const entry of appConfig.extraAuthHosts || []) {
    const clean = String(entry || "").trim().toLowerCase();
    if (!clean) continue;
    if (normalizedHost === clean || normalizedHost.endsWith(`.${clean}`)) {
      return true;
    }
  }

  return false;
}

function resolveWindowBounds() {
  const saved = appConfig.windowBounds || {};
  const width = Math.max(640, Number(saved.width) || 1400);
  const height = Math.max(480, Number(saved.height) || 900);
  const bounds = { width, height };

  if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    const matchingDisplay = screen.getDisplayMatching({
      x: saved.x,
      y: saved.y,
      width,
      height,
    });
    const workArea = matchingDisplay.workArea;
    const intersects =
      saved.x + 80 > workArea.x &&
      saved.x < workArea.x + workArea.width - 80 &&
      saved.y + 80 > workArea.y &&
      saved.y < workArea.y + workArea.height - 80;
    if (intersects) {
      bounds.x = saved.x;
      bounds.y = saved.y;
    }
  }

  return { bounds, isMaximized: Boolean(saved.isMaximized) };
}

function scheduleSaveBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  clearTimeout(saveBoundsTimer);
  saveBoundsTimer = setTimeout(() => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const isMaximized = mainWindow.isMaximized();
    const rect = isMaximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    appConfig = {
      ...appConfig,
      windowBounds: {
        width: rect.width,
        height: rect.height,
        x: rect.x,
        y: rect.y,
        isMaximized,
      },
    };
    try {
      saveConfig(app.getPath("userData"), appConfig);
    } catch {
      // Ignore transient disk write failures on window move/resize.
    }
  }, 250);
}

function cancelActiveAuthSession() {
  if (activeAuthSession) {
    activeAuthSession.abortController.abort();
    activeAuthSession = null;
  }
}

function getAuthUiState() {
  if (!activeAuthSession) {
    return {
      targetUrl: appConfig.url || "",
      error: null,
    };
  }
  return {
    targetUrl: activeAuthSession.targetUrl,
    error: activeAuthSession.error,
  };
}

function pushAuthUiUpdate() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("tern:auth-update", getAuthUiState());
}

async function injectCloudflareCookies(targetUrl, authDomain, appToken, orgToken) {
  const nowSec = Math.floor(Date.now() / 1000);
  const appOrigin = new URL(targetUrl).origin;
  const appClaims = decodeJwtPayload(appToken);
  const appExp = Number(appClaims?.exp) > nowSec ? Number(appClaims.exp) : nowSec + 86400;

  await session.defaultSession.cookies.set({
    url: appOrigin,
    name: "CF_Authorization",
    value: appToken,
    path: "/",
    secure: appOrigin.startsWith("https://"),
    httpOnly: true,
    sameSite: "lax",
    expirationDate: appExp,
  });

  if (orgToken && authDomain) {
    const orgOrigin = `https://${authDomain}`;
    const orgClaims = decodeJwtPayload(orgToken);
    const orgExp = Number(orgClaims?.exp) > nowSec ? Number(orgClaims.exp) : nowSec + 86400;
    await session.defaultSession.cookies.set({
      url: orgOrigin,
      name: "CF_Authorization",
      value: orgToken,
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
      expirationDate: orgExp,
    });
  }
}

function fallbackToInAppAuth() {
  cancelActiveAuthSession();
  bypassExternalAuthUntil = Date.now() + 5 * 60 * 1000;
  if (appConfig.url) {
    loadTernUrl(appConfig.url);
  } else {
    loadSetupPage();
  }
}

async function startCloudflareBrowserLogin(loginUrlHint = "") {
  if (!appConfig.url || !mainWindow || mainWindow.isDestroyed()) return;

  cancelActiveAuthSession();
  const sessionId = ++authSessionSeq;
  const abortController = new AbortController();

  activeAuthSession = {
    id: sessionId,
    targetUrl: appConfig.url,
    loginUrlHint,
    cliUrl: "",
    authDomain: "",
    error: null,
    abortController,
  };

  mainWindow.loadFile(path.join(__dirname, "auth.html"));

  try {
    let accessInfo = extractAccessInfoFromLoginUrl(loginUrlHint);
    if (!accessInfo || !accessInfo.appAUD) {
      accessInfo = await discoverAccessApp(appConfig.url, net.fetch);
    }

    if (!activeAuthSession || activeAuthSession.id !== sessionId) return;

    if (!accessInfo || !accessInfo.appAUD) {
      fallbackToInAppAuth();
      return;
    }

    const { secretKey, publicKeyB64Url } = createTransferKeyPair();
    const cliUrl = buildTransferRequestUrl(appConfig.url, accessInfo.appAUD, publicKeyB64Url);

    activeAuthSession.cliUrl = cliUrl;
    activeAuthSession.authDomain = accessInfo.authDomain || "";
    pushAuthUiUpdate();

    await shell.openExternal(cliUrl);

    const { appToken, orgToken } = await pollTransferToken({
      publicKeyB64Url,
      secretKey,
      isFedramp: isFedrampAuthDomain(accessInfo.authDomain),
      fetchImpl: net.fetch,
      signal: abortController.signal,
    });

    if (!activeAuthSession || activeAuthSession.id !== sessionId) return;

    await injectCloudflareCookies(appConfig.url, accessInfo.authDomain, appToken, orgToken);

    activeAuthSession = null;
    justInjectedAuthAt = Date.now();
    silentExchangeAllowance = 1;
    bypassExternalAuthUntil = 0;

    loadTernUrl(appConfig.url);
    if (process.platform === "darwin") {
      app.focus({ steal: true });
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  } catch (err) {
    if (!activeAuthSession || activeAuthSession.id !== sessionId) return;
    if (abortController.signal.aborted) return;
    activeAuthSession.error = err?.message || String(err);
    pushAuthUiUpdate();
  }
}

function shouldInterceptCloudflareAccessLogin(targetUrl) {
  if (!appConfig.url) return false;
  if (!isCloudflareAccessLoginUrl(targetUrl)) return false;
  if (Date.now() < bypassExternalAuthUntil) return false;
  if (Date.now() - justInjectedAuthAt < 15000 && silentExchangeAllowance > 0) {
    silentExchangeAllowance -= 1;
    return false;
  }
  return true;
}

function loadSetupPage(errorInfo = null) {
  cancelActiveAuthSession();
  lastLoadError = errorInfo;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.loadFile(path.join(__dirname, "setup.html"));
}

function loadTernUrl(url) {
  lastLoadError = null;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.loadURL(url);
}

async function clearAuthSessionAndReload() {
  cancelActiveAuthSession();
  bypassExternalAuthUntil = 0;
  justInjectedAuthAt = 0;
  silentExchangeAllowance = 0;
  await session.defaultSession.clearStorageData({
    storages: ["cookies", "localstorage", "cachestorage", "serviceworkers"],
  });
  await session.defaultSession.clearCache();
  if (appConfig.url) {
    loadTernUrl(appConfig.url);
  } else {
    loadSetupPage();
  }
}

function reloadCurrentOrConfigured() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const currentUrl = mainWindow.webContents.getURL();
  if (currentUrl.startsWith("file://") && appConfig.url) {
    loadTernUrl(appConfig.url);
  } else {
    mainWindow.webContents.reload();
  }
}

function configureMenu() {
  if (process.platform === "darwin") {
    // Keep only non-conflicting management commands + standard clipboard roles so
    // macOS Cmd+C/V works in Cloudflare Access login & inputs, while Cmd+W/T/N/R/K/F
    // and all Ctrl+* shortcuts pass straight through to Tern.
    const template = [
      {
        label: app.name,
        submenu: [
          { role: "about" },
          { type: "separator" },
          {
            label: "Switch Server URL...",
            accelerator: "Command+Alt+Shift+,",
            click: () => loadSetupPage(),
          },
          {
            label: "Sign In via Browser (Cloudflare Access)",
            accelerator: "Command+Alt+Shift+L",
            click: () => {
              startCloudflareBrowserLogin().catch(() => {});
            },
          },
          {
            label: "Reload Page",
            accelerator: "Command+Alt+Shift+R",
            click: () => reloadCurrentOrConfigured(),
          },
          {
            label: "Clear Auth Cookies & Reload",
            accelerator: "Command+Alt+Shift+K",
            click: () => {
              clearAuthSessionAndReload().catch(() => {});
            },
          },
          {
            label: "Toggle Full Screen",
            accelerator: "Command+Alt+Shift+F",
            click: () => {
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.setFullScreen(!mainWindow.isFullScreen());
              }
            },
          },
          {
            label: "Toggle DevTools",
            accelerator: "Command+Alt+Shift+I",
            click: () => {
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.toggleDevTools();
              }
            },
          },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: "Edit",
        submenu: [
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  } else {
    // On Windows/Linux, remove the application menu completely so Ctrl+W/T/N/R/Tab/F/P/S,
    // F5, F11, etc. are never hijacked by Electron/Chromium.
    Menu.setApplicationMenu(null);
  }
}

function attachManagementHotkeys(win) {
  // macOS already binds these via the application menu; binding them here too would fire twice.
  if (process.platform === "darwin") return;

  // On Windows/Linux (where application menu is null), listen only for obscure
  // Ctrl+Alt+Shift chords so normal terminal & Vim shortcuts never collide.
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    if (!input.control || !input.alt || !input.shift) return;

    if (input.code === "Comma") {
      event.preventDefault();
      loadSetupPage();
    } else if (input.code === "KeyL") {
      event.preventDefault();
      startCloudflareBrowserLogin().catch(() => {});
    } else if (input.code === "KeyR") {
      event.preventDefault();
      reloadCurrentOrConfigured();
    } else if (input.code === "KeyI") {
      event.preventDefault();
      win.webContents.toggleDevTools();
    } else if (input.code === "KeyK") {
      event.preventDefault();
      clearAuthSessionAndReload().catch(() => {});
    } else if (input.code === "KeyF") {
      event.preventDefault();
      win.setFullScreen(!win.isFullScreen());
    }
  });
}

function configureSessionPermissions() {
  const allowedPermissions = new Set([
    "clipboard-read",
    "clipboard-sanitized-write",
    "fullscreen",
    "notifications",
  ]);

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const appOrigin = getConfiguredOrigin();
    let requestOrigin = "";
    try {
      requestOrigin = new URL(webContents.getURL()).origin;
    } catch {
      requestOrigin = "";
    }
    callback(Boolean(appOrigin && requestOrigin === appOrigin && allowedPermissions.has(permission)));
  });

  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    const appOrigin = getConfiguredOrigin();
    return Boolean(appOrigin && requestingOrigin === appOrigin && allowedPermissions.has(permission));
  });
}

function assertLocalIpcSender(event) {
  const senderUrl = event.senderFrame?.url || "";
  if (!senderUrl.startsWith("file://")) {
    throw new Error("Unauthorized IPC caller.");
  }
}

function registerIpcHandlers() {
  ipcMain.handle("tern:get-state", (event) => {
    assertLocalIpcSender(event);
    return {
      config: appConfig,
      platform: process.platform,
      version: app.getVersion(),
      error: lastLoadError,
    };
  });

  ipcMain.handle("tern:connect", (event, payload) => {
    assertLocalIpcSender(event);
    const normalized = normalizeUrl(payload?.url);
    const nextUnsafeWebGPU = Boolean(payload?.options?.unsafeWebGPU);
    const gpuFlagChanged = nextUnsafeWebGPU !== Boolean(appConfig.unsafeWebGPU);

    appConfig = {
      ...recordUrl(appConfig, normalized),
      unsafeWebGPU: nextUnsafeWebGPU,
    };
    saveConfig(app.getPath("userData"), appConfig);

    if (gpuFlagChanged) {
      app.relaunch();
      app.exit(0);
      return { ok: true, relaunching: true };
    }

    loadTernUrl(normalized);
    return { ok: true, url: normalized };
  });

  ipcMain.handle("tern:remove-recent", (event, urlToRemove) => {
    assertLocalIpcSender(event);
    appConfig = {
      ...appConfig,
      recentUrls: appConfig.recentUrls.filter((item) => item !== urlToRemove),
    };
    saveConfig(app.getPath("userData"), appConfig);
    return { ok: true, recentUrls: appConfig.recentUrls };
  });

  ipcMain.handle("tern:clear-session", async (event) => {
    assertLocalIpcSender(event);
    await session.defaultSession.clearStorageData({
      storages: ["cookies", "localstorage", "cachestorage", "serviceworkers"],
    });
    await session.defaultSession.clearCache();
    return { ok: true };
  });

  ipcMain.handle("tern:relaunch", (event) => {
    assertLocalIpcSender(event);
    app.relaunch();
    app.exit(0);
    return { ok: true };
  });

  ipcMain.handle("tern:auth-get-state", (event) => {
    assertLocalIpcSender(event);
    return getAuthUiState();
  });

  ipcMain.handle("tern:auth-reopen", (event) => {
    assertLocalIpcSender(event);
    if (activeAuthSession?.cliUrl) {
      shell.openExternal(activeAuthSession.cliUrl).catch(() => {});
    }
    return { ok: true };
  });

  ipcMain.handle("tern:auth-retry", (event) => {
    assertLocalIpcSender(event);
    const hint = activeAuthSession?.loginUrlHint || "";
    startCloudflareBrowserLogin(hint).catch(() => {});
    return { ok: true };
  });

  ipcMain.handle("tern:auth-fallback-inapp", (event) => {
    assertLocalIpcSender(event);
    fallbackToInAppAuth();
    return { ok: true };
  });

  ipcMain.handle("tern:auth-cancel", (event) => {
    assertLocalIpcSender(event);
    loadSetupPage();
    return { ok: true };
  });
}

function createMainWindow(initialTarget) {
  const { bounds, isMaximized } = resolveWindowBounds();

  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: 640,
    minHeight: 480,
    title: "Tern",
    icon: process.platform !== "darwin" ? path.join(__dirname, "..", "build", "icon.png") : undefined,
    backgroundColor: "#141418",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  if (isMaximized) {
    mainWindow.maximize();
  }

  attachManagementHotkeys(mainWindow);

  // Intercept Cloudflare Access login redirects so Google / Passkey SSO runs in the
  // user's real system browser and transfers CF_Authorization back via NaCl E2EE.
  mainWindow.webContents.on("will-redirect", (event, url, _isInPlace, isMainFrame) => {
    if (!isMainFrame) return;
    if (shouldInterceptCloudflareAccessLogin(url)) {
      event.preventDefault();
      startCloudflareBrowserLogin(url).catch(() => {});
    }
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (shouldInterceptCloudflareAccessLogin(url)) {
      event.preventDefault();
      startCloudflareBrowserLogin(url).catch(() => {});
    }
  });

  // Open auth popups inside Electron so Cloudflare Access / IdP login persists cookies,
  // while external links clicked inside the terminal open in the system browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if ((parsed.protocol === "https:" || parsed.protocol === "http:") && isAuthOrAppHost(parsed.host)) {
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            width: 520,
            height: 700,
            autoHideMenuBar: true,
            backgroundColor: "#141418",
            webPreferences: {
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
            },
          },
        };
      }
      if (parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "mailto:") {
        shell.openExternal(url).catch(() => {});
      }
    } catch {
      // Ignore malformed URLs.
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // Ignore ERR_ABORTED (-3), which occurs normally during Cloudflare Access redirects.
    if (!isMainFrame || errorCode === -3) return;
    if (validatedURL && validatedURL.startsWith("file://")) return;

    loadSetupPage({
      url: validatedURL || appConfig.url,
      code: errorCode,
      message: errorDescription || "Failed to connect to server",
    });
  });

  mainWindow.on("resize", scheduleSaveBounds);
  mainWindow.on("move", scheduleSaveBounds);
  mainWindow.on("maximize", scheduleSaveBounds);
  mainWindow.on("unmaximize", scheduleSaveBounds);
  mainWindow.on("closed", () => {
    cancelActiveAuthSession();
    mainWindow = null;
  });

  if (initialTarget) {
    loadTernUrl(initialTarget);
  } else {
    loadSetupPage();
  }

  if (process.env.TERN_SMOKE_TEST === "1") {
    mainWindow.webContents.once("did-finish-load", async () => {
      try {
        const result = await mainWindow.webContents.executeJavaScript(`
          (async () => {
            const state = await window.ternShell.getState();
            return {
              title: document.title,
              hasShellApi: typeof window.ternShell?.connect === "function",
              hasWebGPU: typeof navigator.gpu !== "undefined",
              platform: state.platform,
              version: state.version,
              userAgent: navigator.userAgent,
            };
          })()
        `);
        console.log("SMOKE_TEST_OK", JSON.stringify(result));
        app.exit(0);
      } catch (err) {
        console.error("SMOKE_TEST_FAIL", err);
        app.exit(1);
      }
    });
  }
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    configureMenu();
    configureSessionPermissions();
    registerIpcHandlers();

    const { forceSetup, cliUrl } = parseCliArgs(process.argv.slice(1));
    const envUrl = process.env.TERN_URL || "";

    let initialUrl = "";
    if (!forceSetup) {
      const override = cliUrl || envUrl;
      if (override) {
        try {
          initialUrl = normalizeUrl(override);
          appConfig = recordUrl(appConfig, initialUrl);
          saveConfig(app.getPath("userData"), appConfig);
        } catch {
          initialUrl = "";
        }
      } else if (appConfig.url) {
        initialUrl = appConfig.url;
      }
    }

    createMainWindow(initialUrl);

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow(appConfig.url || "");
      }
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });
}

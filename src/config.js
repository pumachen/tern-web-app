const fs = require("fs");
const path = require("path");

const DEFAULT_CONFIG = {
  url: "",
  recentUrls: [],
  unsafeWebGPU: false,
  extraAuthHosts: [],
  windowBounds: {
    width: 1400,
    height: 900,
    isMaximized: false,
  },
};

function getConfigPath(userDataDir) {
  return path.join(userDataDir, "config.json");
}

function normalizeUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) {
    throw new Error("Please enter a Tern Web URL.");
  }

  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(candidate)) {
    const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(candidate);
    candidate = `${isLocal ? "http" : "https"}://${candidate}`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("Invalid URL format. Example: https://tern.example.com");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported.");
  }

  return parsed.toString();
}

function loadConfig(userDataDir) {
  const filePath = getConfigPath(userDataDir);
  try {
    const text = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(text);
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      recentUrls: Array.isArray(parsed.recentUrls) ? parsed.recentUrls : [],
      extraAuthHosts: Array.isArray(parsed.extraAuthHosts) ? parsed.extraAuthHosts : [],
      windowBounds: {
        ...DEFAULT_CONFIG.windowBounds,
        ...(parsed.windowBounds || {}),
      },
    };
  } catch {
    return {
      ...DEFAULT_CONFIG,
      recentUrls: [],
      extraAuthHosts: [],
      windowBounds: { ...DEFAULT_CONFIG.windowBounds },
    };
  }
}

function saveConfig(userDataDir, config) {
  const filePath = getConfigPath(userDataDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

function recordUrl(config, rawUrl) {
  const normalized = normalizeUrl(rawUrl);
  const recent = [normalized, ...config.recentUrls.filter((item) => item !== normalized)].slice(0, 8);
  return {
    ...config,
    url: normalized,
    recentUrls: recent,
  };
}

module.exports = {
  DEFAULT_CONFIG,
  normalizeUrl,
  loadConfig,
  saveConfig,
  recordUrl,
};

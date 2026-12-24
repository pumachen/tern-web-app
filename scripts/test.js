const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { normalizeUrl, loadConfig, saveConfig, recordUrl } = require("../src/config");

// URL normalization & validation
assert.strictEqual(normalizeUrl("tern.example.com"), "https://tern.example.com/");
assert.strictEqual(normalizeUrl("https://tern.example.com/path?a=1"), "https://tern.example.com/path?a=1");
assert.strictEqual(normalizeUrl("127.0.0.1:8377"), "http://127.0.0.1:8377/");
assert.strictEqual(normalizeUrl("localhost:8377"), "http://localhost:8377/");
assert.throws(() => normalizeUrl("javascript:alert(1)"));
assert.throws(() => normalizeUrl("file:///etc/passwd"));
assert.throws(() => normalizeUrl(""));

// Config persistence & recent list deduplication
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tern-web-app-test-"));
try {
  let cfg = loadConfig(tmpDir);
  assert.strictEqual(cfg.url, "");
  assert.deepStrictEqual(cfg.recentUrls, []);

  cfg = recordUrl(cfg, "tern.example.com");
  cfg = recordUrl(cfg, "https://other.example.com");
  cfg = recordUrl(cfg, "https://tern.example.com/");
  saveConfig(tmpDir, cfg);

  const reloaded = loadConfig(tmpDir);
  assert.strictEqual(reloaded.url, "https://tern.example.com/");
  assert.deepStrictEqual(reloaded.recentUrls, [
    "https://tern.example.com/",
    "https://other.example.com/",
  ]);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// Build icon assets must exist
for (const iconFile of ["icon.png", "icon.icns", "icon.ico"]) {
  const fullPath = path.join(__dirname, "..", "build", iconFile);
  assert.ok(fs.existsSync(fullPath), `Missing build asset: ${iconFile}`);
  assert.ok(fs.statSync(fullPath).size > 100, `Empty build asset: ${iconFile}`);
}

console.log("All tests passed.");

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const nacl = require("tweetnacl");
const { normalizeUrl, loadConfig, saveConfig, recordUrl } = require("../src/config");
const {
  encodeBase64UrlPadded,
  decodeJwtPayload,
  isCloudflareAccessLoginUrl,
  extractAccessInfoFromLoginUrl,
  buildTransferRequestUrl,
  createTransferKeyPair,
  decryptTransferPayload,
} = require("../src/cloudflare-access");

// 1. URL normalization & validation
assert.strictEqual(normalizeUrl("tern.example.com"), "https://tern.example.com/");
assert.strictEqual(normalizeUrl("https://tern.example.com/path?a=1"), "https://tern.example.com/path?a=1");
assert.strictEqual(normalizeUrl("127.0.0.1:8377"), "http://127.0.0.1:8377/");
assert.strictEqual(normalizeUrl("localhost:8377"), "http://localhost:8377/");
assert.throws(() => normalizeUrl("javascript:alert(1)"));
assert.throws(() => normalizeUrl("file:///etc/passwd"));
assert.throws(() => normalizeUrl(""));

// 2. Config persistence & recent list deduplication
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

// 3. Cloudflare Access login URL detection & metadata extraction
const sampleLoginUrl =
  "https://myteam.cloudflareaccess.com/cdn-cgi/access/login/tern.example.com?kid=aud-123456&redirect_url=%2F";
assert.strictEqual(isCloudflareAccessLoginUrl(sampleLoginUrl), true);
assert.strictEqual(isCloudflareAccessLoginUrl("https://tern.example.com/"), false);
assert.strictEqual(isCloudflareAccessLoginUrl("https://accounts.google.com/signin"), false);

const extracted = extractAccessInfoFromLoginUrl(sampleLoginUrl);
assert.deepStrictEqual(extracted, {
  authDomain: "myteam.cloudflareaccess.com",
  appAUD: "aud-123456",
});

// 4. Cloudflare Access CLI transfer URL & NaCl Box E2EE decryption round-trip
const clientKeys = createTransferKeyPair();
assert.strictEqual(clientKeys.publicKeyB64Url.length, 44);
assert.strictEqual(clientKeys.publicKeyB64Url.endsWith("="), true);

const transferUrl = buildTransferRequestUrl(
  "https://tern.example.com/some/path",
  "aud-123456",
  clientKeys.publicKeyB64Url
);
const parsedTransfer = new URL(transferUrl);
assert.strictEqual(parsedTransfer.origin, "https://tern.example.com");
assert.strictEqual(parsedTransfer.pathname, "/cdn-cgi/access/cli");
assert.strictEqual(parsedTransfer.searchParams.get("aud"), "aud-123456");
assert.strictEqual(parsedTransfer.searchParams.get("token"), clientKeys.publicKeyB64Url);
assert.strictEqual(parsedTransfer.searchParams.get("edge_token_transfer"), "true");
assert.strictEqual(parsedTransfer.searchParams.get("send_org_token"), "true");
assert.strictEqual(parsedTransfer.searchParams.get("close_interstitial"), "true");

const serverKeys = nacl.box.keyPair();
const nonce = nacl.randomBytes(nacl.box.nonceLength);
const payloadJson = JSON.stringify({
  app_token: "eyJhbGciOiJSUzI1NiJ9.eyJleHAiOjE5OTk5OTk5OTl9.sig",
  org_token: "eyJhbGciOiJSUzI1NiJ9.eyJleHAiOjE5OTk5OTk5OTl9.orgsig",
});
const sealed = nacl.box(
  new Uint8Array(Buffer.from(payloadJson, "utf8")),
  nonce,
  clientKeys.publicKey,
  serverKeys.secretKey
);
const wireBytes = Buffer.concat([Buffer.from(nonce), Buffer.from(sealed)]);
const decrypted = decryptTransferPayload(
  wireBytes.toString("base64"),
  encodeBase64UrlPadded(serverKeys.publicKey),
  clientKeys.secretKey
);
assert.strictEqual(decrypted.appToken, "eyJhbGciOiJSUzI1NiJ9.eyJleHAiOjE5OTk5OTk5OTl9.sig");
assert.strictEqual(decrypted.orgToken, "eyJhbGciOiJSUzI1NiJ9.eyJleHAiOjE5OTk5OTk5OTl9.orgsig");
assert.deepStrictEqual(decodeJwtPayload(decrypted.appToken), { exp: 1999999999 });

// 5. Build icon assets must exist
for (const iconFile of ["icon.png", "icon.icns", "icon.ico"]) {
  const fullPath = path.join(__dirname, "..", "build", iconFile);
  assert.ok(fs.existsSync(fullPath), `Missing build asset: ${iconFile}`);
  assert.ok(fs.statSync(fullPath).size > 100, `Empty build asset: ${iconFile}`);
}

console.log("All tests passed.");

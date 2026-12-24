const nacl = require("tweetnacl");

const TRANSFER_STORE_URL = "https://login.cloudflareaccess.org/";
const FED_TRANSFER_STORE_URL = "https://login.fed.cloudflareaccess.org/";

function encodeBase64UrlPadded(bytes) {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function decodeBase64Url(str) {
  const base64 = String(str || "")
    .trim()
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  return new Uint8Array(Buffer.from(padded, "base64"));
}

function decodeJwtPayload(jwt) {
  const parts = String(jwt || "").split(".");
  if (parts.length < 2) return null;
  try {
    const json = Buffer.from(decodeBase64Url(parts[1])).toString("utf8");
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function isCloudflareAccessLoginUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    if (!parsed.pathname.startsWith("/cdn-cgi/access/login")) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    const isAccessHost =
      host.endsWith(".cloudflareaccess.com") || host.endsWith(".fed.cloudflareaccess.com");
    return isAccessHost || parsed.searchParams.has("kid") || parsed.searchParams.has("aud");
  } catch {
    return false;
  }
}

function isFedrampAuthDomain(authDomain) {
  return String(authDomain || "")
    .toLowerCase()
    .endsWith(".fed.cloudflareaccess.com");
}

function extractAccessInfoFromLoginUrl(loginUrlStr) {
  try {
    const parsed = new URL(loginUrlStr);
    if (!isCloudflareAccessLoginUrl(loginUrlStr)) return null;
    const appAUD = parsed.searchParams.get("kid") || parsed.searchParams.get("aud") || "";
    return {
      authDomain: parsed.hostname.toLowerCase(),
      appAUD,
    };
  } catch {
    return null;
  }
}

async function discoverAccessApp(targetUrl, fetchImpl = fetch) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetchImpl(targetUrl, {
      method: "HEAD",
      redirect: "manual",
      headers: {
        "cf-access-metadata-request": "true",
        "User-Agent": "tern-web-app",
      },
      signal: controller.signal,
    });

    const rawMetadataJwt = resp.headers.get("cf-access-metadata");
    if (rawMetadataJwt) {
      const claims = decodeJwtPayload(rawMetadataJwt);
      if (claims && claims.aud) {
        let authDomain = "";
        if (claims.auth_domain) {
          try {
            authDomain = new URL(
              claims.auth_domain.includes("://") ? claims.auth_domain : `https://${claims.auth_domain}`
            ).hostname.toLowerCase();
          } catch {
            authDomain = String(claims.auth_domain).toLowerCase();
          }
        }
        return {
          authDomain,
          appAUD: String(claims.aud),
          appHostname: String(claims.app_hostname || claims.hostname || new URL(targetUrl).hostname),
        };
      }
    }

    const location = resp.headers.get("location");
    if (location) {
      const fromRedirect = extractAccessInfoFromLoginUrl(location);
      if (fromRedirect && fromRedirect.appAUD) {
        return {
          ...fromRedirect,
          appHostname: new URL(targetUrl).hostname,
        };
      }
    }

    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function buildTransferRequestUrl(targetUrl, appAUD, publicKeyB64Url) {
  const origin = new URL(targetUrl).origin;

  const redirectUrl = new URL(origin);
  redirectUrl.pathname = "";
  redirectUrl.searchParams.set("token", publicKeyB64Url);
  redirectUrl.searchParams.set("aud", appAUD);

  const cliUrl = new URL(origin);
  cliUrl.pathname = "/cdn-cgi/access/cli";
  cliUrl.searchParams.set("token", publicKeyB64Url);
  cliUrl.searchParams.set("aud", appAUD);
  cliUrl.searchParams.set("redirect_url", redirectUrl.toString());
  cliUrl.searchParams.set("send_org_token", "true");
  cliUrl.searchParams.set("edge_token_transfer", "true");
  cliUrl.searchParams.set("close_interstitial", "true");

  return cliUrl.toString();
}

function createTransferKeyPair() {
  const keyPair = nacl.box.keyPair();
  return {
    publicKey: keyPair.publicKey,
    secretKey: keyPair.secretKey,
    publicKeyB64Url: encodeBase64UrlPadded(keyPair.publicKey),
  };
}

function decryptTransferPayload(base64Ciphertext, servicePublicKeyB64Url, secretKey) {
  const raw = new Uint8Array(Buffer.from(String(base64Ciphertext || "").trim(), "base64"));
  if (raw.length <= nacl.box.nonceLength) {
    throw new Error("Transfer payload is too short to contain a nonce.");
  }
  const nonce = raw.subarray(0, nacl.box.nonceLength);
  const ciphertext = raw.subarray(nacl.box.nonceLength);
  const serverPublicKey = decodeBase64Url(servicePublicKeyB64Url);
  if (serverPublicKey.length !== nacl.box.publicKeyLength) {
    throw new Error("Invalid service-public-key length from Cloudflare transfer service.");
  }

  const decrypted = nacl.box.open(ciphertext, nonce, serverPublicKey, secretKey);
  if (!decrypted) {
    throw new Error("Failed to decrypt Cloudflare Access token payload.");
  }

  const text = Buffer.from(decrypted).toString("utf8").trim();
  try {
    const parsed = JSON.parse(text);
    const appToken = parsed.app_token || parsed.token || "";
    const orgToken = parsed.org_token || "";
    if (!appToken) {
      throw new Error("Transfer response did not contain app_token.");
    }
    return { appToken, orgToken };
  } catch (err) {
    if (text.split(".").length === 3) {
      return { appToken: text, orgToken: "" };
    }
    throw err;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Login cancelled."));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new Error("Login cancelled."));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function pollTransferToken({
  publicKeyB64Url,
  secretKey,
  isFedramp = false,
  fetchImpl = fetch,
  signal,
  maxAttempts = 20,
  pollTimeoutMs = 60000,
}) {
  const storeBase = isFedramp ? FED_TRANSFER_STORE_URL : TRANSFER_STORE_URL;
  const transferUrl = `${storeBase}transfer/${publicKeyB64Url}`;
  let consecutiveNetworkErrors = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw new Error("Login cancelled.");
    }

    const reqController = new AbortController();
    const timer = setTimeout(() => reqController.abort(), pollTimeoutMs);
    const onParentAbort = () => reqController.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });

    try {
      const resp = await fetchImpl(transferUrl, {
        method: "GET",
        headers: {
          "User-Agent": "tern-web-app",
        },
        signal: reqController.signal,
      });

      consecutiveNetworkErrors = 0;

      if (resp.status === 200) {
        const body = await resp.text();
        const servicePublicKey = resp.headers.get("service-public-key") || "";
        if (body.trim()) {
          return decryptTransferPayload(body, servicePublicKey, secretKey);
        }
      } else if (resp.status >= 500) {
        const errBody = await resp.text().catch(() => "");
        if (resp.status !== 502 && resp.status !== 503 && resp.status !== 504) {
          throw new Error(`Cloudflare transfer service error (${resp.status}): ${errBody}`);
        }
      }
    } catch (err) {
      if (signal?.aborted) {
        throw new Error("Login cancelled.");
      }
      // Timeout from our per-poll AbortController is normal for long-polling; retry cleanly.
      const isTimeout = err && (err.name === "AbortError" || /aborted/i.test(String(err.message)));
      if (!isTimeout) {
        consecutiveNetworkErrors += 1;
        if (consecutiveNetworkErrors >= 5) {
          throw new Error(`Network error waiting for Cloudflare login: ${err.message || err}`);
        }
        await sleep(1500, signal);
        continue;
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }

    await sleep(500, signal);
  }

  throw new Error("Timed out waiting for Cloudflare Access login in your browser.");
}

module.exports = {
  encodeBase64UrlPadded,
  decodeBase64Url,
  decodeJwtPayload,
  isCloudflareAccessLoginUrl,
  isFedrampAuthDomain,
  extractAccessInfoFromLoginUrl,
  discoverAccessApp,
  buildTransferRequestUrl,
  createTransferKeyPair,
  decryptTransferPayload,
  pollTransferToken,
};

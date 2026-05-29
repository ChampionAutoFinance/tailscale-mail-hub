import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT_DIR = path.resolve(new URL("..", import.meta.url).pathname);

export function loadDotenv(rootDir = ROOT_DIR) {
  const envPath = path.join(rootDir, ".env");
  if (!fs.existsSync(envPath)) return;

  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) continue;
    process.env[key] = rawValue.replace(/^['"]|['"]$/g, "");
  }
}

export function isTailscaleIPv4(value) {
  const parts = String(value || "").split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function findTailscaleIPv4() {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal && isTailscaleIPv4(entry.address)) {
        return entry.address;
      }
    }
  }
  return "";
}

export function boolEnv(name, fallback = false) {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

export function appConfig() {
  loadDotenv();
  const detectedHost = findTailscaleIPv4();
  const host = process.env.HOST?.trim() || detectedHost;
  const port = Number(process.env.PORT || 8787);
  const useTls = Boolean(process.env.TLS_CERT_PATH && process.env.TLS_KEY_PATH);
  const fallbackBaseUrl = host ? `${useTls ? "https" : "http"}://${host}:${port}` : "";

  return {
    rootDir: ROOT_DIR,
    dataDir: path.join(ROOT_DIR, "data"),
    host,
    port,
    baseUrl: (process.env.BASE_URL || fallbackBaseUrl).replace(/\/+$/, ""),
    allowNonTailscaleBind: boolEnv("ALLOW_NON_TAILSCALE_BIND", false),
    cookieSecure: boolEnv("COOKIE_SECURE", useTls),
    googleDeviceClientId: process.env.GOOGLE_DEVICE_CLIENT_ID?.trim() || "",
    googleDeviceClientSecret: process.env.GOOGLE_DEVICE_CLIENT_SECRET?.trim() || "",
    googleClientId: process.env.GOOGLE_CLIENT_ID?.trim() || "",
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET?.trim() || "",
    googleRedirectUri: process.env.GOOGLE_REDIRECT_URI?.trim() || "",
    syncMaxResults: Math.max(5, Math.min(100, Number(process.env.SYNC_MAX_RESULTS || 40))),
    tlsCertPath: process.env.TLS_CERT_PATH?.trim() || "",
    tlsKeyPath: process.env.TLS_KEY_PATH?.trim() || "",
  };
}

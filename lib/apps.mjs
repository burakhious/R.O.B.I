// lib/apps.mjs - Harici uygulamalar için API anahtarı yönetimi
//
// Kendi yazılımlarınız ROBI'ye OpenAI uyumlu /v1/chat/completions uç noktasından bağlanır.
// Her uygulamanın kendi anahtarı ve kendi araç izinleri vardır.
//
// .env biçimi (uygulamalar ";" ile ayrılır):
//   ROBI_APPS=uygulama_adi|robi_xxx...|arac1,arac2;diger_app|robi_yyy...|
//
//   - Araç listesi boşsa uygulama yalnızca sohbet eder, hiçbir araç çalıştıramaz.
//   - "*" tüm araçlara izin verir (önerilmez).
//
// Yeni anahtar üretmek için:  node scripts/new-app-key.mjs <uygulama_adi>
import crypto from "node:crypto";

const KEY_PREFIX = "robi_";
const MIN_KEY_LENGTH = 32;

const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = parseInt(process.env.ROBI_APP_RATE_LIMIT || "30", 10); // dakikada istek

const MAX_FAILED = 10;
const FAILED_LOCKOUT_MS = 15 * 60 * 1000;

const rateBuckets = new Map(); // app name -> { windowStart, count }
const failedByIp = new Map(); // ip -> { count, lockedUntil }

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest();
}

let cachedRaw = null;
let cachedApps = [];

function loadApps() {
  const raw = process.env.ROBI_APPS || "";
  if (raw === cachedRaw) return cachedApps;
  cachedRaw = raw;
  cachedApps = [];

  for (const entry of raw.split(";")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const [name, key, toolList = ""] = trimmed.split("|").map(s => s.trim());
    if (!name || !/^[a-zA-Z0-9_\-]{1,40}$/.test(name)) {
      console.warn(`[ROBI_APPS]: Geçersiz uygulama adı atlandı.`);
      continue;
    }
    if (!key || !key.startsWith(KEY_PREFIX) || key.length < MIN_KEY_LENGTH) {
      console.warn(`[ROBI_APPS]: '${name}' için anahtar geçersiz (robi_ ile başlamalı, en az ${MIN_KEY_LENGTH} karakter). Atlandı.`);
      continue;
    }
    const tools = toolList === "*"
      ? null
      : new Set(toolList.split(",").map(t => t.trim()).filter(Boolean));
    cachedApps.push({ name, keyHash: sha256(key), tools });
  }
  return cachedApps;
}

export function listConfiguredApps() {
  return loadApps().map(a => ({ name: a.name, tools: a.tools ? [...a.tools] : "*" }));
}

function extractBearer(req) {
  const header = req.headers["authorization"] || "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

/**
 * Uygulama anahtarını doğrular.
 * Dönüş: { ok: true, app } | { ok: false, status, error }
 */
export function authenticateApp(req, ip) {
  const now = Date.now();
  const failed = failedByIp.get(ip);
  if (failed?.lockedUntil && now < failed.lockedUntil) {
    return { ok: false, status: 429, error: "Çok fazla hatalı anahtar denemesi. Daha sonra tekrar deneyin." };
  }

  const key = extractBearer(req);
  const keyHash = sha256(key || "");
  // Hash karşılaştırması sabit uzunlukta olduğundan zamanlama sızıntısı yoktur.
  const app = key ? loadApps().find(a => crypto.timingSafeEqual(a.keyHash, keyHash)) : null;

  if (!app) {
    const count = (failed?.count || 0) + 1;
    failedByIp.set(ip, {
      count,
      lockedUntil: count >= MAX_FAILED ? now + FAILED_LOCKOUT_MS : null
    });
    return { ok: false, status: 401, error: "Geçersiz veya eksik API anahtarı." };
  }

  failedByIp.delete(ip);

  const bucket = rateBuckets.get(app.name);
  if (!bucket || now - bucket.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateBuckets.set(app.name, { windowStart: now, count: 1 });
  } else if (bucket.count >= RATE_LIMIT_MAX) {
    return { ok: false, status: 429, error: "İstek limiti aşıldı. Bir dakika sonra tekrar deneyin." };
  } else {
    bucket.count++;
  }

  return { ok: true, app };
}

export function generateAppKey() {
  return KEY_PREFIX + crypto.randomBytes(24).toString("base64url");
}

require("dotenv").config();

const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const SETTINGS_FILE = path.join(__dirname, "settings.json");

app.disable("x-powered-by");
app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.join(__dirname, "public")));

const DEFAULTS = {
  goldBadla: 0,
  silverBadla: 0,
  making18: 0,
  making20: 0,
  making22: 0,
  making24: 0,
  silverMaking: 0,
  gstPercent: 3,
  silverRtgsAdd: 0,
  goldImportDutyPercent: 0,
  silverImportDutyPercent: 0,
  goldLandedCostPer10g: 0,
  silverLandedCostPerKg: 0
};

const SETTING_KEYS = Object.keys(DEFAULTS);
const CACHE_MS = 310000;
let marketCache = null;
let cacheAt = 0;
let marketRequest = null;

function readSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    const clean = { ...DEFAULTS };
    for (const key of SETTING_KEYS) {
      const n = Number(saved[key]);
      if (Number.isFinite(n) && n >= 0 && n <= 1000000) clean[key] = n;
    }
    return clean;
  } catch {
    return { ...DEFAULTS };
  }
}

function writeSettings(settings) {
  const tempFile = SETTINGS_FILE + ".tmp";
  fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2), "utf8");
  fs.renameSync(tempFile, SETTINGS_FILE);
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function auth(req, res, next) {
  const expected = process.env.ADMIN_PASSWORD || "";
  const supplied = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");

  if (expected.length < 12) {
    return res.status(503).json({
      error: "Render Environment में कम से कम 12 अक्षर का ADMIN_PASSWORD सेट करें।"
    });
  }

  if (!safeEqual(supplied, expected)) {
    return res.status(401).json({ error: "गलत Admin Password" });
  }
  next();
}

async function fetchJson(url) {
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "AMIT-JEWELLERS-Live-Rates/2.0"
    },
    signal: AbortSignal.timeout(12000)
  });

  if (!response.ok) throw new Error("Market provider HTTP " + response.status);
  return response.json();
}

// International INR spot reference. This is NOT MCX futures data.
async function getMarketData() {
  if (marketCache && Date.now() - cacheAt < CACHE_MS) return marketCache;
  if (marketRequest) return marketRequest;

  marketRequest = (async () => {
    // Free/keyless Goldprice.dev reference is delayed by 15 minutes.
    // Gold /v1/carat returns INR per gram; silver /v1/convert returns INR per kg.
    const [gold, silver] = await Promise.all([
      fetchJson("https://api.goldprice.dev/v1/carat?currency=INR"),
      fetchJson("https://api.goldprice.dev/v1/convert?from=XAG&to=INR&amount=1&unit=kg")
    ]);

    const goldPerGram = Number(gold?.price_gram_24k);
    const silverPerKg = Number(silver?.result);
    const goldTime = gold?.timestamp;
    const silverTime = silver?.timestamp;

    if (
      !Number.isFinite(goldPerGram) || goldPerGram <= 0 ||
      !Number.isFinite(silverPerKg) || silverPerKg <= 0 ||
      !goldTime || !silverTime ||
      !Number.isFinite(Date.parse(goldTime)) ||
      !Number.isFinite(Date.parse(silverTime))
    ) {
      throw new Error("Goldprice.dev से प्राप्त Spot डेटा अधूरा या अमान्य है।");
    }

    const result = {
      available: true,
      isMCX: false,
      delayedMinutes: Math.max(Number(gold?.delayed_minutes || 0), Number(silver?.delayed_minutes || 0)),
      source: "Goldprice.dev INR Spot Reference",
      timestamp: new Date(Math.min(Date.parse(goldTime), Date.parse(silverTime))).toISOString(),
      goldPer10g: Math.round(goldPerGram * 10 * 100) / 100,
      silverPerKg: Math.round(silverPerKg * 100) / 100,
      attribution: {
        provider: "Goldprice.dev",
        url: "https://goldprice.dev/"
      }
    };

    marketCache = result;
    cacheAt = Date.now();
    return result;
  })();

  try {
    return await marketRequest;
  } finally {
    marketRequest = null;
  }
}

app.get("/health", (req, res) => {
  res.json({ ok: true, service: "AMIT JEWELLERS Live Rates", time: new Date().toISOString() });
});

app.get("/api/health", (req, res) => {
  res.json({ ok: true, service: "AMIT JEWELLERS Live Rates", time: new Date().toISOString() });
});

app.get("/api/mcx-market-data", (req, res) => {
  res.status(503).json({
    available: false,
    isMCX: true,
    message: "असली MCX Futures डेटा फीड अभी कनेक्ट नहीं है। Spot भाव को MCX LTP नहीं बताया जाएगा।"
  });
});

app.get("/api/market-data", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    res.json(await getMarketData());
  } catch (error) {
    res.status(503).json({
      available: false,
      isMCX: false,
      error: error.message || "Spot डेटा उपलब्ध नहीं है।"
    });
  }
});

app.get("/api/public-settings", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(readSettings());
});

app.get("/api/india-estimate", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const [market, settings] = await Promise.all([
      getMarketData(),
      Promise.resolve(readSettings())
    ]);

    const gold = market.goldPer10g *
      (1 + settings.goldImportDutyPercent / 100) +
      settings.goldLandedCostPer10g;

    const silver = market.silverPerKg *
      (1 + settings.silverImportDutyPercent / 100) +
      settings.silverLandedCostPerKg;

    res.json({
      available: true,
      isMCX: false,
      label: "अनुमानित भारत Spot Reference",
      goldPer10g: Math.round(gold * 100) / 100,
      silverPerKg: Math.round(silver * 100) / 100,
      source: market.source,
      timestamp: market.timestamp,
      assumptions: {
        goldImportDutyPercent: settings.goldImportDutyPercent,
        silverImportDutyPercent: settings.silverImportDutyPercent,
        goldLandedCostPer10g: settings.goldLandedCostPer10g,
        silverLandedCostPerKg: settings.silverLandedCostPerKg
      }
    });
  } catch (error) {
    res.status(503).json({ available: false, isMCX: false, error: error.message });
  }
});

app.get("/api/settings", auth, (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(readSettings());
});

app.put("/api/settings", auth, (req, res) => {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    return res.status(400).json({ error: "Settings का JSON object भेजें।" });
  }

  const next = readSettings();

  for (const [key, value] of Object.entries(req.body)) {
    if (!SETTING_KEYS.includes(key)) {
      return res.status(400).json({ error: "अज्ञात setting: " + key });
    }

    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 1000000) {
      return res.status(400).json({ error: "गलत numeric value: " + key });
    }
    if (key.endsWith("Percent") && n > 100) {
      return res.status(400).json({ error: key + " 0 से 100 के बीच होना चाहिए।" });
    }
    next[key] = n;
  }

  try {
    writeSettings(next);
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, settings: next });
  } catch (error) {
    res.status(500).json({ error: "Settings सेव नहीं हो सकीं।" });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("AMIT JEWELLERS Live Rates listening on port " + PORT);
});

import express from "express";
import pino from "pino";
import QRCode from "qrcode";
import {
  default as makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";

const PORT = Number(
  process.env.WA_WORKER_PORT || process.env.SERVER_PORT || process.env.PORT || 9481
);
const API_KEY = (process.env.WA_WORKER_API_KEY || "0WRHRPtftAHPAFAjxOv4LSkEbRAS81PgbZBIrAZDZD").trim();
const AUTH_DIR = process.env.WA_AUTH_DIR || "./auth_info";
const CHECK_DELAY_MS = Math.max(150, Number(process.env.WA_CHECK_DELAY_MS || 450));
const MAX_BATCH_SIZE = Math.max(1, Number(process.env.WA_MAX_BATCH_SIZE || 20));

const app = express();
app.use(express.json({ limit: "1mb" }));

const logger = pino({ level: "silent" });

let sock = null;
let startingPromise = null;
let latestQrRaw = "";
let latestQrDataUrl = "";
let latestPairingCode = "";
let pairedPhone = "";
let connectionState = "disconnected"; // disconnected | connecting | connected

function checkAuth(req, res, next) {
  if (!API_KEY) return next();
  const expected = `Bearer ${API_KEY}`;
  if ((req.headers.authorization || "").trim() !== expected) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  return next();
}

function digitsOnly(val = "") {
  return String(val).replace(/\D/g, "");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startSocket() {
  if (startingPromise) return startingPromise;

  startingPromise = (async () => {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    connectionState = "connecting";
    const client = makeWASocket({
      version,
      auth: state,
      logger,
      printQRInTerminal: false,
      browser: ["WSChecker", "Chrome", "1.0.0"],
    });
    sock = client;

    client.ev.on("creds.update", saveCreds);

    client.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        latestQrRaw = qr;
        try {
          latestQrDataUrl = await QRCode.toDataURL(qr);
        } catch {
          latestQrDataUrl = "";
        }
      }

      if (connection === "open") {
        connectionState = "connected";
        latestQrRaw = "";
        latestQrDataUrl = "";
        latestPairingCode = "";
        const jid = client?.user?.id || "";
        pairedPhone = jid.split(":")[0].split("@")[0] || pairedPhone;
      } else if (connection === "close") {
        connectionState = "disconnected";
        const code = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = code !== DisconnectReason.loggedOut;
        if (shouldReconnect) {
          setTimeout(() => {
            startSocket().catch(() => {});
          }, 4000);
        }
      }
    });
  })().finally(() => {
    startingPromise = null;
  });

  return startingPromise;
}

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "wa-baileys-worker",
    status: connectionState,
    port: PORT,
  });
});

app.get("/status", checkAuth, (_req, res) => {
  res.json({
    connected: connectionState === "connected",
    status: connectionState,
    phone: pairedPhone ? `+${pairedPhone}` : "",
    pairing_code: latestPairingCode,
  });
});

app.post("/pair-code", checkAuth, async (req, res) => {
  try {
    const phone = digitsOnly(req.body?.phone || "");
    if (phone.length < 7) {
      return res.status(400).json({ ok: false, error: "Invalid phone number" });
    }
    if (!sock) {
      await startSocket();
    }
    pairedPhone = phone;
    const code = await sock.requestPairingCode(phone);
    latestPairingCode = code;
    return res.json({
      ok: true,
      data: {
        phone: `+${phone}`,
        pairing_code: code,
        code,
        status: "pending_pairing",
      },
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err?.message || "Failed to request pairing code",
    });
  }
});

app.get("/qr", checkAuth, (_req, res) => {
  return res.json({
    ok: Boolean(latestQrRaw || latestQrDataUrl),
    data: {
      qr: latestQrRaw || "",
      qr_data_url: latestQrDataUrl || "",
      status: connectionState === "connected" ? "connected" : "pending_qr",
    },
  });
});

app.post("/check", checkAuth, async (req, res) => {
  try {
    if (!sock || connectionState !== "connected") {
      return res.status(503).json({
        ok: false,
        error: "WhatsApp worker not connected",
        results: {},
      });
    }

    const rawList = [];
    if (req.body?.phone) rawList.push(req.body.phone);
    if (Array.isArray(req.body?.numbers)) rawList.push(...req.body.numbers);

    const targets = [...new Set(rawList.map(digitsOnly).filter((d) => d.length >= 6))].slice(
      0,
      MAX_BATCH_SIZE
    );
    if (!targets.length) {
      return res.json({ status: "empty", results: {} });
    }

    const results = {};
    for (let i = 0; i < targets.length; i += 1) {
      const num = targets[i];
      try {
        const [info] = await sock.onWhatsApp(`${num}@s.whatsapp.net`);
        results[num] = info?.exists ? "fresh" : "bad";
      } catch {
        results[num] = "unlinked";
      }
      if (i < targets.length - 1) {
        await sleep(CHECK_DELAY_MS);
      }
    }

    const first = targets[0];
    const firstStatus = results[first];
    return res.json({
      phone: first,
      exists: firstStatus === "fresh" ? true : firstStatus === "bad" ? false : null,
      is_on_whatsapp: firstStatus === "fresh" ? true : firstStatus === "bad" ? false : null,
      status: firstStatus,
      results,
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err?.message || "Check failed",
      results: {},
    });
  }
});

startSocket()
  .then(() => {
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`WA Baileys worker listening on :${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Failed to start worker:", err);
    process.exit(1);
  });

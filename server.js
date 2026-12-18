require("dotenv").config();
const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

const ENDPOINT =
  process.env.BOSMI_ENDPOINT ||
  "https://pay.bosmi.org/api/apps/initiate/v1/stkpush";

const PHONE_FORMAT = (process.env.BOSMI_PHONE_FORMAT || "local").toLowerCase();

function log(level, message, meta = {}) {
  const entry = {
    time: new Date().toISOString(),
    level,
    message,
    ...meta,
  };
  const line = JSON.stringify(entry);
  if (level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}

function formatPhone(phone) {
  const digits = phone.replace(/\D/g, "");
  if (PHONE_FORMAT === "intl") {
    if (digits.startsWith("254")) return digits;
    if (/^0[17]\d{8}$/.test(digits)) return `254${digits.slice(1)}`;
  }
  return digits;
}

function summarizeResponse(parsed) {
  if (typeof parsed === "string") {
    return parsed.replace(/\s+/g, " ").trim().slice(0, 220);
  }
  return parsed;
}

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.use((req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    log("info", "HTTP request", {
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: Date.now() - start,
    });
  });
  next();
});

app.get("/health", (_req, res) => {
  res.json({ status: "ok", endpoint: ENDPOINT, timestamp: new Date().toISOString() });
});

async function sendStkPush(rawPhone, amount) {
  const apiKey = process.env.BOSMI_API_KEY;
  const username = process.env.BOSMI_USERNAME;
  const email = process.env.BOSMI_EMAIL;

  if (!apiKey || !username || !email) {
    throw new Error(
      "Missing required environment variables: BOSMI_API_KEY, BOSMI_USERNAME, or BOSMI_EMAIL."
    );
  }

  const phone = formatPhone(rawPhone);
  const payload = {
    api_key: apiKey,
    username,
    email,
    phone,
    amount,
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = rawText;
    }

    const summary = summarizeResponse(parsed);

    if (!response.ok) {
      log("error", "Bosmi STK API returned non-OK status", {
        endpoint: ENDPOINT,
        phone,
        amount,
        httpStatus: response.status,
        response: summary,
      });
      return {
        phone,
        ok: false,
        httpStatus: response.status,
        response: summary,
      };
    }

    log("info", "Bosmi STK push accepted", {
      endpoint: ENDPOINT,
      phone,
      amount,
      httpStatus: response.status,
      response: summary,
    });

    return {
      phone,
      ok: true,
      httpStatus: response.status,
      response: summary,
    };
  } catch (err) {
    const errorMessage =
      err.name === "AbortError"
        ? "Request timed out after 15 seconds"
        : err.message;

    log("error", "Bosmi STK push request failed", {
      endpoint: ENDPOINT,
      phone,
      amount,
      error: errorMessage,
      stack: err.stack,
    });

    return {
      phone,
      ok: false,
      httpStatus: null,
      error: errorMessage,
    };
  } finally {
    clearTimeout(timeout);
  }
}

app.post("/api/stk-push", async (req, res) => {
  try {
    const rawPhones = String(req.body.phones || "");
    const amount = Number.parseInt(req.body.amount, 10);

    if (!Number.isInteger(amount) || amount <= 0) {
      log("error", "Validation failed: invalid amount", {
        rawAmount: req.body.amount,
      });
      return res.status(400).json({ error: "Amount must be a positive integer." });
    }

    const phones = rawPhones
      .split(/[\s,;]+/)
      .map((p) => p.trim())
      .filter(Boolean);

    if (phones.length === 0) {
      log("error", "Validation failed: no phone numbers provided");
      return res.status(400).json({ error: "Enter at least one phone number." });
    }

    const results = [];
    for (const phone of phones) {
      if (!/^(0[17]\d{8}|254[17]\d{8})$/.test(phone)) {
        log("error", "Validation failed: invalid phone format", { phone });
        results.push({
          phone,
          ok: false,
          httpStatus: null,
          error: "Invalid format. Use 07XXXXXXXX, 01XXXXXXXX, or 2547/2541XXXXXXXX.",
        });
        continue;
      }

      const result = await sendStkPush(phone, amount);
      results.push(result);

      if (phones.length > 1) {
        await new Promise((r) => setTimeout(r, 800));
      }
    }

    return res.json({ count: results.length, results });
  } catch (err) {
    log("error", "Unhandled error in /api/stk-push", {
      error: err.message,
      stack: err.stack,
    });
    return res.status(500).json({ error: err.message });
  }
});

app.use((err, _req, res, _next) => {
  log("error", "Express error handler caught error", {
    error: err.message,
    stack: err.stack,
  });
  res.status(500).json({ error: "Internal server error" });
});

const server = app.listen(PORT, () => {
  log("info", `Server listening on port ${PORT}`, {
    endpoint: ENDPOINT,
    phoneFormat: PHONE_FORMAT,
  });
});

function shutdown(signal) {
  log("info", `Received ${signal}, shutting down gracefully`);
  server.close(() => {
    process.exit(0);
  });
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

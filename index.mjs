#!/usr/bin/env node
// Small local dashboard for SmartESS / DessMonitor solar inverters.
//
// 1. Copy .env.example to .env and put your login in it.
// 2. Run:  node index.mjs
// 3. Open: http://localhost:8080
//
//   --demo   run with made-up readings, no login needed
//   --dump   print the raw readings in the terminal and exit
//   --dump-history   the same for today's history
//
// Needs Node 18+ and nothing else. Read-only: it never changes inverter settings.
// Session, readings and history are kept in the browser, so the server is stateless.
// The protocol was worked out from github.com/andreas-glaser/ha-dessmonitor (MIT).

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------- your settings
// These come from the environment, or from a file called .env next to this script.
function loadEnvFile(file) {
  // NAME=value lines, taken literally (no quotes), the way docker --env-file reads them.
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const equals = line.indexOf("=");
    if (equals === -1) continue;
    const name = line.slice(0, equals);
    const value = line.slice(equals + 1);
    if (!name.startsWith("#")) {
      const key = name.trim();
      if (!Object.prototype.hasOwnProperty.call(process.env, key)) process.env[key] = value;
    }
  }
}

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
loadEnvFile(path.join(SCRIPT_DIR, ".env"));
const USERNAME = process.env.SOLAR_USERNAME || "";
const PASSWORD = process.env.SOLAR_PASSWORD || "";

const HOST = process.env.SOLAR_HOST || "127.0.0.1"; // "0.0.0.0" lets phones and other devices on your Wi-Fi open it
const PORT = 8080;
const REFRESH_SECONDS = 60; // the dongle usually uploads only every 1-5 minutes
// -----------------------------------------------------------------------------

const API_URL = "https://api.dessmonitor.com/public/";
const COMPANY_KEY = "bnrl_frRFjEz8Mkn"; // shared app identifier, the same for everyone

class ApiError extends Error {
  constructor(message) {
    super(message);
    this.name = "ApiError";
  }
}

function pyTruthy(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return Boolean(value);
}

function pyOr(...values) {
  for (const value of values) if (pyTruthy(value)) return value;
  return values[values.length - 1];
}

function number(value) {
  // A finite float, or null for text, blanks and missing values.
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    if (value.trim() === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  return null;
}

function need(obj, key) {
  if (obj === null || obj === undefined || !(key in Object(obj))) {
    throw new TypeError("missing " + key);
  }
  return obj[key];
}

function historyTable(titles, rows, date) {
  // Turn DessMonitor's rows into minutes of the day plus one column per numeric reading.
  const names = titles.map(t => String((t && t.title) || "").trim());
  const lower = names.map(n => n.toLowerCase());
  const stampAt = lower.includes("timestamp") ? lower.indexOf("timestamp") : 1;
  const byMinute = new Map();
  for (const row of rows) {
    const stamp = row.length > stampAt ? String(row[stampAt]) : "";
    if (stamp.slice(0, 10) === date) {
      const hh = stamp.slice(11, 13);
      const mm = stamp.slice(14, 16);
      if (!/^\d\d$/.test(hh) || !/^\d\d$/.test(mm)) {
        throw new RangeError("bad timestamp");
      }
      byMinute.set(Number(hh) * 60 + Number(mm), row);
    }
  }
  const minutes = Array.from(byMinute.keys()).sort((a, b) => a - b);
  const columns = [];
  names.forEach((name, i) => {
    if (i === stampAt || !name) return;
    const values = minutes.map(m => {
      const row = byMinute.get(m);
      return i < row.length ? number(row[i]) : null;
    });
    if (values.some(v => v !== null)) {
      columns.push({ title: name, unit: (titles[i] && titles[i].unit) || "", values });
    }
  });
  return { minutes, columns };
}

function sha1(text) {
  return crypto.createHash("sha1").update(text).digest("hex");
}

function quotePlus(value) {
  // Same safe set and space handling as Python's urllib.parse.quote_plus.
  const bytes = new TextEncoder().encode(String(value));
  let out = "";
  for (const b of bytes) {
    if (
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) ||
      b === 0x5f || b === 0x2e || b === 0x2d || b === 0x7e
    ) {
      out += String.fromCharCode(b);
    } else if (b === 0x20) {
      out += "+";
    } else {
      out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
    }
  }
  return out;
}

class Mutex {
  constructor() {
    this.tail = Promise.resolve();
  }
  run(fn) {
    const result = this.tail.then(fn);
    this.tail = result.then(() => {}, () => {});
    return result;
  }
}

class UpstreamTransport {
  constructor() {
    this.lock = new Mutex();
    this.agents = new Map();
  }

  _agent(protocol) {
    let agent = this.agents.get(protocol);
    if (!agent) {
      const mod = protocol === "https:" ? https : http;
      agent = new mod.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
      this.agents.set(protocol, agent);
    }
    return agent;
  }

  async get(urlString) {
    return this.lock.run(async () => {
      let retried = false;
      while (true) {
        try {
          return await this._requestWithConnect(urlString);
        } catch (err) {
          if (err && err._phase === "connect") throw err;
          if (retried) throw err;
          retried = true;
        }
      }
    });
  }

  async _requestWithConnect(urlString) {
    let lastError;
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        return await this._requestOnce(urlString);
      } catch (err) {
        lastError = err;
        if (err && err._phase === "connect" && attempt < 7) continue;
        throw err;
      }
    }
    throw lastError;
  }

  _requestOnce(urlString) {
    return new Promise((resolve, reject) => {
      const url = new URL(urlString);
      const secure = url.protocol === "https:";
      const mod = secure ? https : http;
      const agent = this._agent(url.protocol);

      let settled = false;
      let phase = "connect";
      let socket = null;
      let connectTimer = null;
      let timeoutHandler = null;
      let readyHandler = null;
      let req;

      const cleanup = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        if (socket) {
          if (timeoutHandler) socket.removeListener("timeout", timeoutHandler);
          if (readyHandler) socket.removeListener(readyHandler.event, readyHandler.handler);
        }
        timeoutHandler = null;
        readyHandler = null;
      };

      const fail = (err, failPhase) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err && !err._phase) err._phase = failPhase || phase;
        if (socket) {
          try {
            socket.setTimeout(0);
            socket.destroy();
          } catch {}
        }
        reject(err);
      };

      try {
        req = mod.request(url, {
          method: "GET",
          agent,
          headers: { Connection: "keep-alive" },
        });
      } catch (err) {
        err._phase = "connect";
        reject(err);
        return;
      }

      req.on("socket", sock => {
        socket = sock;
        timeoutHandler = () => {
          const err = Object.assign(new Error("response timeout"), { code: "ETIMEDOUT" });
          fail(err, "request");
          try { req.destroy(err); } catch {}
        };
        socket.on("timeout", timeoutHandler);

        const markReady = () => {
          if (settled) return;
          if (connectTimer) {
            clearTimeout(connectTimer);
            connectTimer = null;
          }
          phase = "request";
          try { socket.setTimeout(15000); } catch {}
        };

        if (req.reusedSocket || (!secure && !sock.connecting)) {
          markReady();
        } else {
          phase = "connect";
          connectTimer = setTimeout(() => {
            const err = Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" });
            fail(err, "connect");
            try { req.destroy(err); } catch {}
          }, 3000);
          readyHandler = { event: secure ? "secureConnect" : "connect", handler: markReady };
          sock.once(readyHandler.event, readyHandler.handler);
        }
      });

      req.on("response", res => {
        const chunks = [];
        phase = "response";
        res.on("data", chunk => chunks.push(chunk));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          cleanup();
          if (socket) {
            try { socket.setTimeout(0); } catch {}
          }
          resolve({ status: res.statusCode, body: Buffer.concat(chunks) });
        });
        res.on("error", err => fail(err, "response"));
        res.on("aborted", () => fail(Object.assign(new Error("response aborted"), { code: "ECONNRESET" }), "response"));
      });

      req.on("error", err => fail(err, phase));
      req.end();
    });
  }
}

const transport = new UpstreamTransport();

class DessMonitor {
  constructor(username, password, session) {
    this.username = username;
    this.password = password;
    const s = session || {};
    this.token = typeof s.token === "string" && s.token ? s.token : null;
    this.secret = typeof s.secret === "string" && s.secret ? s.secret : null;
    this.expires = Number.isFinite(Number(s.expires)) ? Number(s.expires) : 0;
    this.devices = Array.isArray(s.devices) ? s.devices : [];
    this.dirty = false;
  }

  exportSession() {
    return { token: this.token, secret: this.secret, expires: this.expires, devices: this.devices };
  }

  async _send(action, params, key, token = null) {
    // The signature covers the exact encoded text that is sent.
    let query = "&action=" + action;
    for (const [name, value] of Object.entries(params)) {
      query += "&" + name + "=" + quotePlus(String(value));
    }
    const salt = String(Date.now());
    let url = API_URL + "?sign=" + sha1(salt + key + query) + "&salt=" + salt;
    if (token) url += "&token=" + token;
    let data;
    try {
      const { status, body } = await transport.get(url + query);
      if (status !== 200) throw new ApiError("DessMonitor answered HTTP " + status);
      data = JSON.parse(body.toString("utf8"));
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError("Could not reach DessMonitor (" + (err.code || err.name || "Error") + ")");
    }
    if (data.err) throw new ApiError(data.desc || ("API error " + data.err));
    return pyOr(data.dat, {});
  }

  async login() {
    const dat = await this._send("authSource", {
      usr: this.username,
      "company-key": COMPANY_KEY,
      source: "1",
      _app_client_: "web",
      _app_id_: "local-monitor",
      _app_version_: "1.0",
    }, sha1(this.password));
    if (!pyTruthy(dat) || typeof dat !== "object" || Array.isArray(dat)) {
      throw new TypeError("unexpected login reply");
    }
    if (!("secret" in dat) || !("token" in dat)) throw new TypeError("missing secret or token");
    this.secret = String(dat.secret);
    this.token = String(dat.token);
    const expireValue = "expire" in dat ? dat.expire : 3600;
    const expire = Number(expireValue);
    if (!Number.isFinite(expire)) throw new TypeError("bad expire value");
    this.expires = Date.now() / 1000 + Math.trunc(expire) - 300;
    this.dirty = true;
  }

  async _call(action, params) {
    let fresh = false;
    if (!this.token || !this.secret || Date.now() / 1000 > this.expires) {
      await this.login();
      fresh = true;
    }
    try {
      return await this._send(action, params, this.secret + this.token, this.token);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      if (fresh || !/ERR_NO_AUTH|ERR_SIGN/.test(err.message)) throw err;
    }
    await this.login(); // the server dropped our token early
    return await this._send(action, params, this.secret + this.token, this.token);
  }

  async call(action, params = {}) {
    return this._call(action, params);
  }

  async find_devices() {
    const found = [];
    const plantData = await this.call("queryPlants", { pagesize: 50 });
    for (const plant of pyOr(plantData.plant, [])) {
      const pid = need(plant, "pid");
      const collectors = await this.call("webQueryCollectorsEs", { pid, page: 0, pagesize: 50 });
      for (const collector of pyOr(collectors.collector, [])) {
        const pn = need(collector, "pn");
        const deviceData = await this.call("queryCollectorDevices", { pn });
        for (const dev of pyOr(deviceData.dev, [])) {
          const sn = need(dev, "sn");
          const devcode = need(dev, "devcode");
          const devaddr = need(dev, "devaddr");
          found.push({
            pn, sn, devcode, devaddr,
            name: dev.devalias || dev.alias || collector.alias || sn,
          });
        }
      }
    }
    return found;
  }

  async get_devices() {
    if (!this.devices.length) {
      this.devices = await this.find_devices();
      this.dirty = true;
    }
    return this.devices;
  }

  async read_history(date) {
    const result = [];
    for (const d of await this.get_devices()) {
      const entry = { name: d.name, minutes: [], columns: [] };
      try {
        const [titles, rows] = await this._day_rows(d, date);
        Object.assign(entry, historyTable(titles, rows, date));
      } catch (err) {
        if (err instanceof ApiError) {
          if (!err.message.includes("NO_RECORD")) entry.error = err.message; // that one just means an empty day
        } else {
          throw err;
        }
      }
      result.push(entry);
    }
    return result;
  }

  async _day_rows(d, date) {
    let titles = [];
    let rows = [];
    for (let page = 0; page < 20; page++) {
      const dat = await this.call("queryDeviceDataOneDayPaging", {
        pn: d.pn, devcode: d.devcode, devaddr: d.devaddr, sn: d.sn,
        date, page, pagesize: 200, i18n: "en",
      });
      if (!dat || typeof dat !== "object" || Array.isArray(dat)) {
        throw new TypeError("unexpected history reply");
      }
      titles = titles.length ? titles : pyOr(dat.title, []);
      const got = pyOr(dat.row, []);
      for (const r of got) {
        rows.push((r && (r.field || r.filed)) || []); // "filed": server typo
      }
      const total = Number(dat.total || 0);
      if (!Number.isFinite(total)) throw new TypeError("bad total");
      if (!got.length || rows.length >= Math.trunc(total)) break;
    }
    return [titles, rows];
  }

  async read_all() {
    const result = [];
    for (const d of await this.get_devices()) {
      const entry = { name: d.name, readings: [], updated: null };
      try {
        const rows = await this.call("queryDeviceLastData", {
          pn: d.pn, devcode: d.devcode, devaddr: d.devaddr, sn: d.sn, i18n: "en",
        });
        const readings = [];
        if (Array.isArray(rows)) {
          for (const r of rows) {
            if (r && typeof r === "object" && !Array.isArray(r) && r.title) {
              readings.push({
                title: r.title,
                val: r.val == null ? "" : String(r.val),
                unit: r.unit || "",
              });
            }
          }
        }
        entry.readings = readings;
        entry.updated = Math.floor(Date.now() / 1000);
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        entry.error = err.message;
      }
      result.push(entry);
    }
    return result;
  }
}

function pyRound(value, digits = 0) {
  const factor = 10 ** digits;
  const scaled = value * factor;
  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  const rounded = diff > 0.5 ? floor + 1 : diff < 0.5 ? floor : (floor % 2 === 0 ? floor : floor + 1);
  return digits === 0 ? rounded : rounded / factor;
}

function localDateIso(d = new Date()) {
  const two = n => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate());
}

class Demo {
  async read_all() {
    const rows = [
      ["Working State", "Invert Mode", ""], ["PV1 Input Voltage", "315.5", "V"],
      ["PV1 Input Power", "787", "W"], ["PV total Power", "787", "W"],
      ["Battery Voltage", "53.4", "V"], ["Battery Capacity", "72", "%"],
      ["Battery Charging Current", "0", "A"], ["Battery Discharge Current", "1", "A"],
      ["AC Input Voltage", "237.1", "V"], ["Output Voltage", "230.2", "V"],
      ["Output Active Power", "781", "W"], ["AC Output Load", "14", "%"],
    ];
    return [{
      name: "Demo inverter",
      readings: rows.map(r => ({ title: r[0], val: r[1], unit: r[2] })),
    }];
  }

  async read_history(date) {
    const now = new Date();
    const today = localDateIso(now);
    const end = date < today ? 1440 : date === today ? now.getHours() * 60 + now.getMinutes() + 1 : 0;
    const cloud = 0.6 + parseInt(sha1(date).slice(0, 2), 16) / 640; // each day differs, but stays the same
    const titles = [{ title: "Timestamp" }].concat([
      ["PV total Power", "W"], ["Output Active Power", "W"],
      ["Battery Capacity", "%"], ["AC Input Voltage", "V"],
    ].map(([title, unit]) => ({ title, unit })));
    const rows = [];
    let soc = 55.0;
    for (let m = 0; m < end; m += 5) {
      const sun = m > 390 && m < 1110 ? Math.max(0, Math.sin((m - 390) / 720 * Math.PI)) : 0;
      const pv = 3200 * cloud * sun * (0.9 + 0.1 * Math.sin(m / 17));
      const load = 420 + 160 * Math.sin(m / 31) + (m > 1080 && m < 1290 ? 900 : 0);
      soc = Math.min(100, Math.max(15, soc + (pv - load) / 12 / 100));
      const hh = String(Math.floor(m / 60)).padStart(2, "0");
      const mm = String(m % 60).padStart(2, "0");
      rows.push([
        date + " " + hh + ":" + mm + ":00",
        pyRound(pv), pyRound(load), pyRound(soc),
        pyRound(234 + 4 * Math.sin(m / 90), 1),
      ]);
    }
    return [Object.assign(historyTable(titles, rows, date), { name: "Demo inverter" })];
  }
}

const PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Solar</title>
<link rel="icon" type="image/png" href="/apple-touch-icon.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Solar">
<style>
:root{color-scheme:light dark;--bg:#f4f5f2;--card:#fff;--ink:#1d241f;--dim:#5f6b62;--line:#dfe3dc;--s1:#257de0;--s2:#f47230;--s3:#00b894;--s4:#6a4ce2}
@media(prefers-color-scheme:dark){:root{--bg:#141815;--card:#1e2420;--ink:#ecf0ea;--dim:#9aa69c;--line:#303832;--s1:#338ced;--s2:#e76624;--s3:#00a888;--s4:#9887ef}}
*{box-sizing:border-box}
body{margin:0 auto;max-width:720px;padding:20px 16px 48px;background:var(--bg);color:var(--ink);font:16px/1.45 system-ui,sans-serif}
h1{font-size:20px;margin:24px 0 2px}.dim{color:var(--dim);font-size:14px}
.scene{display:block;width:100%;max-height:520px;margin:14px 0}
.scene text{fill:var(--dim);font-size:13px;font-weight:500;font-variant-numeric:tabular-nums}.scene .val{fill:var(--ink);font-size:18px;font-weight:600}
.night,.dark .lit{display:none}.dark .night{display:inline}.dark .shade{fill:#77759a}
.wire{stroke:#14b57c}.wire.grid{stroke:url(#gridEnd)}.wire.off{stroke:#5a5f8c}.wire.off .pulse{display:none}
.pulse{stroke:#4dffbf;animation:pulse 3.6s linear infinite}@keyframes pulse{from{stroke-dashoffset:100}to{stroke-dashoffset:0}}@media(prefers-reduced-motion:reduce){.pulse{display:none}}
.tile{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px}
.err{background:#b3261e;color:#fff;border-radius:10px;padding:12px;margin-top:12px}
table{width:100%;border-collapse:collapse}td{padding:9px 0;border-top:1px solid var(--line)}
td:last-child{text-align:right;font-variant-numeric:tabular-nums}summary{cursor:pointer;padding:8px 0}
.days{display:flex;gap:8px;margin:12px 0}.days>*{font:inherit;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:6px 12px;min-height:40px}
.days button{cursor:pointer}.days button:disabled{opacity:.4;cursor:default}.days input{min-width:0}
.chart{position:relative;margin:10px 0}.chart svg{display:block;width:100%;touch-action:pan-y}
.chart text{fill:var(--dim);font-size:12px;font-variant-numeric:tabular-nums}
.head{display:flex;flex-wrap:wrap;gap:2px 14px;margin-bottom:6px}.head>b{margin-right:auto}.head span b{color:var(--ink)}
@media(max-width:480px){.head>b{width:100%}}
.key{display:inline-block;width:14px;height:3px;border-radius:2px;margin-right:6px;vertical-align:middle}
.tip{position:absolute;top:44px;pointer-events:none;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:6px 10px;font-size:14px;white-space:nowrap;box-shadow:0 2px 8px #0003}
.scroll{overflow:auto;max-height:360px}.scroll td,.scroll th{text-align:right;padding:6px 8px;font-variant-numeric:tabular-nums}.scroll th{position:sticky;top:0;background:var(--bg);font-weight:600}
.scroll td:first-child,.scroll th:first-child{text-align:left}#charts.busy{opacity:.5}.loading{display:flex;align-items:center;gap:8px;margin:12px 0}.spinner{width:14px;height:14px;border:2px solid var(--line);border-top-color:var(--dim);border-radius:50%;animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.spinner{animation:none}}[hidden]{display:none!important}
</style></head><body><div id="status" class="dim">Loading\u2026</div><main id="main"></main>
<section id="history" hidden><h1>History</h1>
<div class="days"><button id="prev" aria-label="Previous day">&lsaquo;</button><input id="day" type="date" aria-label="Day"><button id="next" aria-label="Next day">&rsaquo;</button><button id="today">Today</button></div>
<div id="history-loading" class="loading dim" hidden><span class="spinner" aria-hidden="true"></span>Loading history\u2026</div>
<div id="charts"></div></section>
<!-- The home view. scene() below fills in the readings; every line meets at the battery. -->
<template id="scene"><svg class="scene" role="img" viewBox="-16 84 436 452">
<defs>
<linearGradient id="wallL" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#30335f"/><stop offset="1" stop-color="#1d1f40"/></linearGradient>
<linearGradient id="wallF" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2b2e58"/><stop offset="1" stop-color="#1b1d3b"/></linearGradient>
<linearGradient id="roofF" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#1c1e3e"/><stop offset="1" stop-color="#2b2e58"/></linearGradient>
<linearGradient id="pane" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#10122b"/><stop offset="1" stop-color="#34407f"/></linearGradient>
<linearGradient id="dimWall" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0f1026"/><stop offset="1" stop-color="#1d1f40"/></linearGradient>
<linearGradient id="dimFloor" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#1a1c3a"/><stop offset="1" stop-color="#272a52"/></linearGradient>
<linearGradient id="warmWall" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#35293a"/><stop offset="1" stop-color="#8a6850"/></linearGradient>
<linearGradient id="warmSide" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5a4444"/><stop offset="1" stop-color="#332a42"/></linearGradient>
<radialGradient id="warmFloor" gradientUnits="userSpaceOnUse" cx="160" cy="345" r="115"><stop offset="0" stop-color="#f6d3a0"/><stop offset=".5" stop-color="#cc9c70"/><stop offset="1" stop-color="#6d4f4b"/></radialGradient>
<radialGradient id="glow" gradientUnits="userSpaceOnUse" cx="111" cy="286" r="100"><stop offset="0" stop-color="#ffe2ae" stop-opacity=".8"/><stop offset=".35" stop-color="#ffcf8f" stop-opacity=".28"/><stop offset="1" stop-color="#ffcf8f" stop-opacity="0"/></radialGradient>
<linearGradient id="pv" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#252a6b"/><stop offset=".6" stop-color="#4338a0"/><stop offset="1" stop-color="#2b7fa3"/></linearGradient>
<linearGradient id="gridEnd" gradientUnits="userSpaceOnUse" x1="222" y1="417" x2="306" y2="464"><stop offset="0" stop-color="#14b57c"/><stop offset="1" stop-color="#14b57c" stop-opacity=".25"/></linearGradient>
<linearGradient id="mirror" gradientUnits="userSpaceOnUse" x1="0" y1="-84" x2="0" y2="62"><stop offset="0" stop-color="#fff" stop-opacity=".42"/><stop offset=".5" stop-color="#fff" stop-opacity=".15"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
<mask id="mirrorMask" maskUnits="userSpaceOnUse" x="-10" y="-90" width="320" height="200"><rect x="-10" y="-90" width="320" height="200" fill="url(#mirror)"/></mask>
<filter id="blur2" color-interpolation-filters="sRGB" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="2"/></filter>
<filter id="glowSoft" color-interpolation-filters="sRGB" x="-20%" y="-30%" width="140%" height="160%"><feGaussianBlur stdDeviation="9 14"/></filter>
<filter id="soft" color-interpolation-filters="sRGB" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="3"/></filter>
<clipPath id="up"><path d="M84 366L352.6 301.8L352.6 205.8L84 270Z" fill="#000"/><path d="M84 366L-6 315L-6 219L84 270Z" fill="#000"/><path d="M84 270L352.6 205.8L262.6 154.8L-6 219Z" fill="#000"/></clipPath>
<clipPath id="down"><path d="M84 450L352.6 385.8L352.6 301.8L84 366Z" fill="#000"/><path d="M84 450L-6 399L-6 315L84 366Z" fill="#000"/></clipPath>
<linearGradient id="sheen" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#aab0ff" stop-opacity=".2"/><stop offset=".55" stop-color="#8087d8" stop-opacity=".05"/><stop offset="1" stop-color="#8087d8" stop-opacity=".12"/></linearGradient><clipPath id="litroom"><path d="M84 366L273.5 320.7L273.5 224.7L84 270Z" fill="#000"/><path d="M84 366L33 337.1L33 241.1L84 270Z" fill="#000"/><path d="M84 270L273.5 224.7L222.5 195.8L33 241.1Z" fill="#000"/></clipPath>
</defs>
<g filter="url(#soft)">
<g transform="matrix(-.6 -.34 0 .5 84 492)"><g mask="url(#mirrorMask)"><rect x="0" y="-84" width="150" height="188" fill="#2d3060"/><rect x="44" y="-58" width="40" height="38" fill="#1a1c3a"/></g></g>
<g transform="matrix(.92 -.22 0 .5 84 492)"><g mask="url(#mirrorMask)"><rect x="0" y="-84" width="292" height="188" fill="#262950"/><rect x="0" y="-84" width="292" height="84" fill="#191b38"/><g filter="url(#glowSoft)" class="lit"><rect x="4" y="0" width="198" height="90" fill="#e0a868"/></g><rect class="wire-glow" x="140.5" y="-84" width="3" height="84" fill="#14b57c"/></g></g>
</g>
<path d="M84 450L-6 399L-6 219L84 270Z" fill="#191b38"/><path d="M84 450L352.6 385.8L352.6 205.8L84 270Z" fill="#191b38"/><path d="M84 270L352.6 205.8L262.6 154.8L-6 219Z" fill="#191b38"/>
<g clip-path="url(#up)"><path d="M-6 315L262.6 250.8L262.6 154.8L-6 219Z" fill="url(#dimWall)"/><path d="M352.6 301.8L262.6 250.8L262.6 154.8L352.6 205.8Z" fill="#15172f"/><path d="M36 338.8L304.6 274.6L262.6 250.8L-6 315Z" fill="url(#dimFloor)"/><path d="M222.5 291.8L301.6 272.9L301.6 176.9L222.5 195.8Z" fill="url(#dimWall)" opacity=".93"/><path d="M352.6 301.8L301.6 272.9L301.6 176.9L352.6 205.8Z" fill="#1b1d3c" opacity=".8"/><path d="M273.5 320.7L352.6 301.8L301.6 272.9L222.5 291.8Z" fill="url(#dimFloor)"/><path d="M344.2 265L328.6 256.2L328.6 212.2L344.2 221Z" fill="url(#pane)" stroke="#565c9a" stroke-width=".8"/><path d="M336.4 260.6L336.4 216.6M349 219.7L322.6 204.8" stroke="#565c9a" stroke-width="1"/><path d="M347.8 277L346.3 276.2L346.3 218.2L347.8 219Z" fill="#5b6099" opacity=".8"/><path d="M346.3 276.2L344.7 275.3L344.7 217.3L346.3 218.2Z" fill="#7a80bf" opacity=".8"/><path d="M344.7 275.3L343.2 274.4L343.2 216.4L344.7 217.3Z" fill="#5b6099" opacity=".8"/><path d="M330.4 267.2L328.9 266.3L328.9 208.3L330.4 209.2Z" fill="#7a80bf" opacity=".8"/><path d="M328.9 266.3L327.3 265.4L327.3 207.4L328.9 208.3Z" fill="#5b6099" opacity=".8"/><path d="M327.3 265.4L325.8 264.5L325.8 206.5L327.3 207.4Z" fill="#7a80bf" opacity=".8"/><path d="M325.8 264.5L324.2 263.6L324.2 205.6L325.8 206.5Z" fill="#5b6099" opacity=".8"/><path d="M284.7 302.5L327 292.4L311.4 283.6L269.1 293.7Z" fill="#05061a" opacity="0.35" filter="url(#blur2)"/><path d="M287.5 279L276.7 272.8L276.7 270.8L287.5 277Z" fill="#2a2c50" stroke="#2a2c50" stroke-width=".8" stroke-linejoin="round"/><path d="M287.5 279L318.8 271.5L318.8 269.5L287.5 277Z" fill="#343760" stroke="#343760" stroke-width=".8" stroke-linejoin="round"/><path d="M287.5 277L318.8 269.5L308 263.4L276.7 270.8Z" fill="#4d5184" stroke="#4d5184" stroke-width=".8" stroke-linejoin="round"/><path d="M315.1 292.4L313.3 291.3L313.3 271.3L315.1 272.4Z" fill="#20223f" stroke="#20223f" stroke-width=".8" stroke-linejoin="round"/><path d="M315.1 292.4L317.9 291.7L317.9 271.7L315.1 272.4Z" fill="#282a4c" stroke="#282a4c" stroke-width=".8" stroke-linejoin="round"/><path d="M315.1 272.4L317.9 271.7L316.1 270.7L313.3 271.3Z" fill="#383b66" stroke="#383b66" stroke-width=".8" stroke-linejoin="round"/><path d="M287.5 299L285.7 297.9L285.7 277.9L287.5 279Z" fill="#20223f" stroke="#20223f" stroke-width=".8" stroke-linejoin="round"/><path d="M287.5 299L290.3 298.3L290.3 278.3L287.5 279Z" fill="#282a4c" stroke="#282a4c" stroke-width=".8" stroke-linejoin="round"/><path d="M287.5 279L290.3 278.3L288.5 277.3L285.7 277.9Z" fill="#383b66" stroke="#383b66" stroke-width=".8" stroke-linejoin="round"/><path d="M33 337.1L222.5 291.8L222.5 195.8L33 241.1Z" fill="url(#warmWall)" opacity=".93"/><path d="M273.5 320.7L222.5 291.8L222.5 195.8L273.5 224.7Z" fill="url(#warmSide)" opacity=".8"/><path d="M84 366L273.5 320.7L222.5 291.8L33 337.1Z" fill="url(#warmFloor)"/><path d="M103.8 356.4L195.8 334.4L168.2 318.8L76.2 340.8Z" fill="#ffe2b8" opacity=".28"/><path d="M185 315.7L234.7 303.9L215.5 293L165.8 304.9Z" fill="#05061a" opacity="0.35" filter="url(#blur2)"/><path d="M173.4 306.9L169.8 304.9L169.8 277.9L173.4 279.9Z" fill="#a87d58" stroke="#a87d58" stroke-width=".8" stroke-linejoin="round"/><path d="M173.4 306.9L217.5 296.4L217.5 269.4L173.4 279.9Z" fill="#cda071" stroke="#cda071" stroke-width=".8" stroke-linejoin="round"/><path d="M173.4 279.9L217.5 269.4L213.9 267.3L169.8 277.9Z" fill="#f2d3a6" stroke="#f2d3a6" stroke-width=".8" stroke-linejoin="round"/><path d="M224.9 304.3L212.9 297.5L212.9 279.5L224.9 286.3Z" fill="#a87d58" stroke="#a87d58" stroke-width=".8" stroke-linejoin="round"/><path d="M224.9 304.3L229.5 303.2L229.5 285.2L224.9 286.3Z" fill="#cda071" stroke="#cda071" stroke-width=".8" stroke-linejoin="round"/><path d="M224.9 286.3L229.5 285.2L217.5 278.4L212.9 279.5Z" fill="#f2d3a6" stroke="#f2d3a6" stroke-width=".8" stroke-linejoin="round"/><path d="M189.4 312.3L178 305.8L178 296.8L189.4 303.3Z" fill="#a87d58" stroke="#a87d58" stroke-width=".8" stroke-linejoin="round"/><path d="M189.4 312.3L224.3 303.9L224.3 294.9L189.4 303.3Z" fill="#cda071" stroke="#cda071" stroke-width=".8" stroke-linejoin="round"/><path d="M189.4 303.3L224.3 294.9L212.9 288.5L178 296.8Z" fill="#f2d3a6" stroke="#f2d3a6" stroke-width=".8" stroke-linejoin="round"/><path d="M208 299.3L196 292.5L196 288.5L208 295.3Z" fill="#b98c64" stroke="#b98c64" stroke-width=".8" stroke-linejoin="round"/><path d="M208 299.3L224.4 295.4L224.4 291.4L208 295.3Z" fill="#e0b585" stroke="#e0b585" stroke-width=".8" stroke-linejoin="round"/><path d="M208 295.3L224.4 291.4L212.4 284.6L196 288.5Z" fill="#ffe6c0" stroke="#ffe6c0" stroke-width=".8" stroke-linejoin="round"/><path d="M190.5 303.5L178.5 296.7L178.5 292.7L190.5 299.5Z" fill="#b98c64" stroke="#b98c64" stroke-width=".8" stroke-linejoin="round"/><path d="M190.5 303.5L206.9 299.6L206.9 295.6L190.5 299.5Z" fill="#e0b585" stroke="#e0b585" stroke-width=".8" stroke-linejoin="round"/><path d="M190.5 299.5L206.9 295.6L194.9 288.8L178.5 292.7Z" fill="#ffe6c0" stroke="#ffe6c0" stroke-width=".8" stroke-linejoin="round"/><path d="M185.4 313.7L173.4 306.9L173.4 288.9L185.4 295.7Z" fill="#a87d58" stroke="#a87d58" stroke-width=".8" stroke-linejoin="round"/><path d="M185.4 313.7L190 312.6L190 294.6L185.4 295.7Z" fill="#cda071" stroke="#cda071" stroke-width=".8" stroke-linejoin="round"/><path d="M185.4 295.7L190 294.6L178 287.8L173.4 288.9Z" fill="#f2d3a6" stroke="#f2d3a6" stroke-width=".8" stroke-linejoin="round"/><path d="M126.3 346.2L163.1 337.4L148.7 329.3L111.9 338.1Z" fill="#05061a" opacity="0.3" filter="url(#blur2)"/><path d="M146.5 331.7L145.3 331L145.3 325L146.5 325.7Z" fill="#a87d58" stroke="#a87d58" stroke-width=".8" stroke-linejoin="round"/><path d="M146.5 331.7L148.3 331.3L148.3 325.3L146.5 325.7Z" fill="#cda071" stroke="#cda071" stroke-width=".8" stroke-linejoin="round"/><path d="M146.5 325.7L148.3 325.3L147.1 324.6L145.3 325Z" fill="#f2d3a6" stroke="#f2d3a6" stroke-width=".8" stroke-linejoin="round"/><path d="M117 338.8L115.8 338.1L115.8 332.1L117 332.8Z" fill="#a87d58" stroke="#a87d58" stroke-width=".8" stroke-linejoin="round"/><path d="M117 338.8L118.9 338.3L118.9 332.3L117 332.8Z" fill="#cda071" stroke="#cda071" stroke-width=".8" stroke-linejoin="round"/><path d="M117 332.8L118.9 332.3L117.7 331.6L115.8 332.1Z" fill="#f2d3a6" stroke="#f2d3a6" stroke-width=".8" stroke-linejoin="round"/><path d="M156.1 337.2L154.9 336.5L154.9 330.5L156.1 331.2Z" fill="#a87d58" stroke="#a87d58" stroke-width=".8" stroke-linejoin="round"/><path d="M156.1 337.2L157.9 336.7L157.9 330.7L156.1 331.2Z" fill="#cda071" stroke="#cda071" stroke-width=".8" stroke-linejoin="round"/><path d="M156.1 331.2L157.9 330.7L156.7 330L154.9 330.5Z" fill="#f2d3a6" stroke="#f2d3a6" stroke-width=".8" stroke-linejoin="round"/><path d="M126.6 344.2L125.4 343.5L125.4 337.5L126.6 338.2Z" fill="#a87d58" stroke="#a87d58" stroke-width=".8" stroke-linejoin="round"/><path d="M126.6 344.2L128.5 343.8L128.5 337.8L126.6 338.2Z" fill="#cda071" stroke="#cda071" stroke-width=".8" stroke-linejoin="round"/><path d="M126.6 338.2L128.5 337.8L127.3 337.1L125.4 337.5Z" fill="#f2d3a6" stroke="#f2d3a6" stroke-width=".8" stroke-linejoin="round"/><path d="M126.6 338.2L115.8 332.1L115.8 329.1L126.6 335.2Z" fill="#b98c64" stroke="#b98c64" stroke-width=".8" stroke-linejoin="round"/><path d="M126.6 338.2L157.9 330.7L157.9 327.7L126.6 335.2Z" fill="#e0b585" stroke="#e0b585" stroke-width=".8" stroke-linejoin="round"/><path d="M126.6 335.2L157.9 327.7L147.1 321.6L115.8 329.1Z" fill="#ffe6c0" stroke="#ffe6c0" stroke-width=".8" stroke-linejoin="round"/><rect class="lit" x="0" y="180" width="390" height="220" fill="url(#glow)"/><g class="night"><rect x="-10" y="130" width="290" height="330" fill="#14152f" opacity=".72" clip-path="url(#litroom)"/></g></g>
<g clip-path="url(#down)"><path d="M-6 399L262.6 334.8L262.6 250.8L-6 315Z" fill="url(#dimWall)"/><path d="M352.6 385.8L262.6 334.8L262.6 250.8L352.6 301.8Z" fill="#15172f"/><path d="M36 422.8L304.6 358.6L262.6 334.8L-6 399Z" fill="url(#dimFloor)"/><path d="M166.6 391.6L304.6 358.6L304.6 274.6L166.6 307.6Z" fill="url(#dimWall)" opacity=".93"/><path d="M352.6 385.8L304.6 358.6L304.6 274.6L352.6 301.8Z" fill="#1b1d3c" opacity=".8"/><path d="M214.6 418.8L352.6 385.8L304.6 358.6L166.6 391.6Z" fill="url(#dimFloor)"/><path d="M334.8 335.4L320.4 327.2L320.4 317.2L334.8 325.4Z" fill="#2a2c50" stroke="#2a2c50" stroke-width=".8" stroke-linejoin="round"/><path d="M334.8 335.4L339.4 334.3L339.4 324.3L334.8 325.4Z" fill="#343760" stroke="#343760" stroke-width=".8" stroke-linejoin="round"/><path d="M334.8 325.4L339.4 324.3L325 316.1L320.4 317.2Z" fill="#4d5184" stroke="#4d5184" stroke-width=".8" stroke-linejoin="round"/><path d="M333.6 333.7L321.6 326.9L321.6 324.9L333.6 331.7Z" fill="#6fb4ff" opacity=".7"/><path d="M248 392.4L305 378.8L285.8 367.9L228.8 381.5Z" fill="#05061a" opacity="0.35" filter="url(#blur2)"/><path d="M236.3 383.6L232.7 381.6L232.7 354.6L236.3 356.6Z" fill="#20223f" stroke="#20223f" stroke-width=".8" stroke-linejoin="round"/><path d="M236.3 383.6L287.8 371.3L287.8 344.3L236.3 356.6Z" fill="#282a4c" stroke="#282a4c" stroke-width=".8" stroke-linejoin="round"/><path d="M236.3 356.6L287.8 344.3L284.2 342.2L232.7 354.6Z" fill="#383b66" stroke="#383b66" stroke-width=".8" stroke-linejoin="round"/><path d="M295.2 379.2L283.2 372.4L283.2 354.4L295.2 361.2Z" fill="#20223f" stroke="#20223f" stroke-width=".8" stroke-linejoin="round"/><path d="M295.2 379.2L299.8 378.1L299.8 360.1L295.2 361.2Z" fill="#282a4c" stroke="#282a4c" stroke-width=".8" stroke-linejoin="round"/><path d="M295.2 361.2L299.8 360.1L287.8 353.3L283.2 354.4Z" fill="#383b66" stroke="#383b66" stroke-width=".8" stroke-linejoin="round"/><path d="M252.3 389L240.9 382.5L240.9 373.5L252.3 380Z" fill="#20223f" stroke="#20223f" stroke-width=".8" stroke-linejoin="round"/><path d="M252.3 389L294.6 378.8L294.6 369.8L252.3 380Z" fill="#282a4c" stroke="#282a4c" stroke-width=".8" stroke-linejoin="round"/><path d="M252.3 380L294.6 369.8L283.2 363.4L240.9 373.5Z" fill="#383b66" stroke="#383b66" stroke-width=".8" stroke-linejoin="round"/><path d="M274.6 375.1L262.6 368.3L262.6 364.3L274.6 371.1Z" fill="#2a2c50" stroke="#2a2c50" stroke-width=".8" stroke-linejoin="round"/><path d="M274.6 375.1L294.7 370.3L294.7 366.3L274.6 371.1Z" fill="#343760" stroke="#343760" stroke-width=".8" stroke-linejoin="round"/><path d="M274.6 371.1L294.7 366.3L282.7 359.5L262.6 364.3Z" fill="#4d5184" stroke="#4d5184" stroke-width=".8" stroke-linejoin="round"/><path d="M253.5 380.2L241.5 373.4L241.5 369.4L253.5 376.2Z" fill="#2a2c50" stroke="#2a2c50" stroke-width=".8" stroke-linejoin="round"/><path d="M253.5 380.2L273.5 375.4L273.5 371.4L253.5 376.2Z" fill="#343760" stroke="#343760" stroke-width=".8" stroke-linejoin="round"/><path d="M253.5 376.2L273.5 371.4L261.5 364.6L241.5 369.4Z" fill="#4d5184" stroke="#4d5184" stroke-width=".8" stroke-linejoin="round"/><path d="M248.3 390.4L236.3 383.6L236.3 365.6L248.3 372.4Z" fill="#20223f" stroke="#20223f" stroke-width=".8" stroke-linejoin="round"/><path d="M248.3 390.4L252.9 389.3L252.9 371.3L248.3 372.4Z" fill="#282a4c" stroke="#282a4c" stroke-width=".8" stroke-linejoin="round"/><path d="M248.3 372.4L252.9 371.3L240.9 364.5L236.3 365.6Z" fill="#383b66" stroke="#383b66" stroke-width=".8" stroke-linejoin="round"/><path d="M272.1 400.2L307.1 391.8L295.1 385L260.1 393.4Z" fill="#05061a" opacity="0.3" filter="url(#blur2)"/><path d="M272.5 393.2L264.1 388.4L264.1 385.4L272.5 390.2Z" fill="#20223f" stroke="#20223f" stroke-width=".8" stroke-linejoin="round"/><path d="M272.5 393.2L301.9 386.1L301.9 383.1L272.5 390.2Z" fill="#282a4c" stroke="#282a4c" stroke-width=".8" stroke-linejoin="round"/><path d="M272.5 390.2L301.9 383.1L293.5 378.4L264.1 385.4Z" fill="#383b66" stroke="#383b66" stroke-width=".8" stroke-linejoin="round"/><path d="M274.4 396.3L269.6 393.5L269.6 388.5L274.4 391.3Z" fill="#1a1c36" stroke="#1a1c36" stroke-width=".8" stroke-linejoin="round"/><path d="M274.4 396.3L296.4 391L296.4 386L274.4 391.3Z" fill="#202240" stroke="#202240" stroke-width=".8" stroke-linejoin="round"/><path d="M274.4 391.3L296.4 386L291.6 383.3L269.6 388.5Z" fill="#2b2e54" stroke="#2b2e54" stroke-width=".8" stroke-linejoin="round"/><path d="M36 422.8L166.6 391.6L166.6 307.6L36 338.8Z" fill="url(#dimWall)" opacity=".93"/><path d="M214.6 418.8L166.6 391.6L166.6 307.6L214.6 334.8Z" fill="#1b1d3c" opacity=".8"/><path d="M84 450L214.6 418.8L166.6 391.6L36 422.8Z" fill="url(#dimFloor)"/><path d="M95.1 422.2L84.9 416.4L84.9 356.4L95.1 362.2Z" fill="#1a1c36" stroke="#1a1c36" stroke-width=".8" stroke-linejoin="round"/><path d="M95.1 422.2L113.5 417.8L113.5 357.8L95.1 362.2Z" fill="#202240" stroke="#202240" stroke-width=".8" stroke-linejoin="round"/><path d="M95.1 362.2L113.5 357.8L103.3 352L84.9 356.4Z" fill="#2b2e54" stroke="#2b2e54" stroke-width=".8" stroke-linejoin="round"/><path d="M104.3 418L104.3 362" stroke="#14152f" stroke-width=".8"/><path d="M138.5 428.3L199.2 413.7L172.8 398.8L112.1 413.3Z" fill="#05061a" opacity="0.35" filter="url(#blur2)"/><path d="M191.3 413.7L168.5 400.8L168.5 366.8L191.3 379.7Z" fill="#20223f" stroke="#20223f" stroke-width=".8" stroke-linejoin="round"/><path d="M191.3 413.7L195 412.8L195 378.8L191.3 379.7Z" fill="#282a4c" stroke="#282a4c" stroke-width=".8" stroke-linejoin="round"/><path d="M191.3 379.7L195 378.8L172.2 365.9L168.5 366.8Z" fill="#383b66" stroke="#383b66" stroke-width=".8" stroke-linejoin="round"/><path d="M138.3 423.9L116.7 411.7L116.7 403.7L138.3 415.9Z" fill="#1a1c36" stroke="#1a1c36" stroke-width=".8" stroke-linejoin="round"/><path d="M138.3 423.9L190.7 411.4L190.7 403.4L138.3 415.9Z" fill="#202240" stroke="#202240" stroke-width=".8" stroke-linejoin="round"/><path d="M138.3 415.9L190.7 403.4L169.1 391.1L116.7 403.7Z" fill="#2b2e54" stroke="#2b2e54" stroke-width=".8" stroke-linejoin="round"/><path d="M138.3 415.9L116.7 403.7L116.7 396.7L138.3 408.9Z" fill="#2a2c50" stroke="#2a2c50" stroke-width=".8" stroke-linejoin="round"/><path d="M138.3 415.9L190.7 403.4L190.7 396.4L138.3 408.9Z" fill="#343760" stroke="#343760" stroke-width=".8" stroke-linejoin="round"/><path d="M138.3 408.9L190.7 396.4L169.1 384.1L116.7 396.7Z" fill="#4d5184" stroke="#4d5184" stroke-width=".8" stroke-linejoin="round"/><path d="M174.5 398.3L166.7 393.9L166.7 388.9L174.5 393.3Z" fill="#35385f" stroke="#35385f" stroke-width=".8" stroke-linejoin="round"/><path d="M174.5 398.3L185.6 395.7L185.6 390.7L174.5 393.3Z" fill="#434777" stroke="#434777" stroke-width=".8" stroke-linejoin="round"/><path d="M174.5 393.3L185.6 390.7L177.8 386.2L166.7 388.9Z" fill="#666b9f" stroke="#666b9f" stroke-width=".8" stroke-linejoin="round"/><path d="M164.9 392.9L157.1 388.4L157.1 383.4L164.9 387.9Z" fill="#35385f" stroke="#35385f" stroke-width=".8" stroke-linejoin="round"/><path d="M164.9 392.9L176 390.2L176 385.2L164.9 387.9Z" fill="#434777" stroke="#434777" stroke-width=".8" stroke-linejoin="round"/><path d="M164.9 387.9L176 385.2L168.2 380.8L157.1 383.4Z" fill="#666b9f" stroke="#666b9f" stroke-width=".8" stroke-linejoin="round"/><path d="M138.6 416.1L116.4 403.5L116.4 395.5L138.6 408.1Z" fill="#262848" stroke="#262848" stroke-width=".8" stroke-linejoin="round"/><path d="M138.6 416.1L168.1 409.1L168.1 401.1L138.6 408.1Z" fill="#2f3259" stroke="#2f3259" stroke-width=".8" stroke-linejoin="round"/><path d="M138.6 408.1L168.1 401.1L145.9 388.5L116.4 395.5Z" fill="#40446f" stroke="#40446f" stroke-width=".8" stroke-linejoin="round"/></g>
<path d="M84 450L-6 399L-6 219L84 270Z" fill="url(#wallL)" opacity=".5"/><path d="M84 450L-6 399L-6 219L84 270Z" fill="url(#sheen)"/><path d="M56.4 320.4L31.2 306.1L31.2 262.1L56.4 276.4Z" fill="url(#pane)" fill-opacity=".45" stroke="#7d84c8" stroke-opacity=".6" stroke-width=".8"/><path d="M43.8 313.2L43.8 269.2" stroke="#7d84c8" stroke-opacity=".6" stroke-width=".8"/><path d="M56.4 410.4L31.2 396.1L31.2 356.1L56.4 370.4Z" fill="url(#pane)" fill-opacity=".45" stroke="#7d84c8" stroke-opacity=".6" stroke-width=".8"/><path d="M43.8 403.2L43.8 363.2" stroke="#7d84c8" stroke-opacity=".6" stroke-width=".8"/><path d="M84 270L352.6 205.8L262.6 154.8L-6 219Z" fill="url(#roofF)" opacity=".62"/><path d="M84 450L352.6 385.8L352.6 205.8L84 270Z" fill="url(#sheen)" opacity=".55"/><path d="M-6 219L84 270L352.6 205.8L262.6 154.8L-6 219M273.5 224.7L222.5 195.8M33 241.1L301.6 176.9" stroke="#7d84c8" stroke-opacity=".55" stroke-width=".8" fill="none"/>
<g class="lit" fill="none" stroke-linejoin="round"><path d="M84 270L33 241.1L222.5 195.8L273.5 224.7" stroke="#ffd98a" stroke-width="4" opacity=".3" filter="url(#blur2)"/><path d="M84 270L33 241.1L222.5 195.8L273.5 224.7" stroke="#ffe7ae" stroke-width="1" opacity=".85"/></g>
<path d="M159.2 238.5L321.1 199.8L311.5 194.3L149.6 233Z" fill="#0a0b20" opacity=".55" filter="url(#blur2)"/><path d="M155.7 233.5L155.7 229.5L119.7 185.1L119.7 213.1Z" fill="#12132b"/><path d="M155.7 229.5L204.7 217.8L168.7 173.4L119.7 185.1Z" fill="url(#pv)" stroke="#8d96ee" stroke-width=".9"/><path d="M208.4 216.9L257.4 205.2L221.4 160.8L172.4 172.5Z" fill="url(#pv)" stroke="#8d96ee" stroke-width=".9"/><path d="M261.2 204.3L310.2 192.6L274.2 148.2L225.2 159.9Z" fill="url(#pv)" stroke="#8d96ee" stroke-width=".9"/><path d="M172 225.6L136 181.2M143.7 214.7L192.7 203M188.4 221.7L152.4 177.3M131.7 199.9L180.7 188.2M224.7 213L188.7 168.6M196.4 202.1L245.4 190.4M241.1 209.1L205.1 164.7M184.4 187.3L233.4 175.6M277.5 200.4L241.5 156M249.2 189.5L298.2 177.8M293.9 196.5L257.9 152.1M237.2 174.7L286.2 163" stroke="#a3abff" stroke-opacity=".3" stroke-width=".7" fill="none"/>
<path d="M-6 219L-6 399L84 450M84 366L-6 315M273.5 320.7L352.6 301.8L352.6 205.8L273.5 224.7L273.5 320.7M84 450L214.6 418.8L214.6 334.8L84 366L84 450M214.6 418.8L352.6 385.8L352.6 301.8L214.6 334.8L214.6 418.8" stroke="#7d84c8" stroke-opacity=".55" stroke-width=".8" fill="none"/>
<g class="lit" fill="none" stroke-linejoin="round"><path d="M84 366L273.5 320.7L273.5 224.7L84 270Z" stroke="#ffd98a" stroke-width="4" opacity=".4" filter="url(#blur2)"/><path d="M84 366L273.5 320.7L273.5 224.7L84 270Z" stroke="#ffe7ae" stroke-width="1.2"/></g>
<g fill="none" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round">
<g class="wire grid"><path d="M312.5 474.3L214.6 418.8V334.8L166.9 306.8L163.3 307.7"/><path class="pulse" pathLength="100" stroke-dasharray="14 86" d="M312.5 474.3L214.6 418.8V334.8L166.9 306.8L163.3 307.7"/></g>
<g class="wire home"><path d="M139.3 313.4L111.5 320.1V289"/><path class="pulse" pathLength="100" stroke-dasharray="22 78" d="M139.3 313.4L111.5 320.1V289"/></g>
<g class="wire solar"><path d="M249.5 211L273.5 224.7V284.7L225.8 257.7L163.3 272.6"/><path class="pulse" pathLength="100" stroke-dasharray="20 80" d="M249.5 211L273.5 224.7V284.7L225.8 257.7L163.3 272.6"/></g>
</g>
<path class="shade" d="M100.5 289.5C100.5 279 104 274 111.5 274S122.5 279 122.5 289.5Q111.5 292.5 100.5 289.5Z" fill="#fff1d2"/>
<path d="M142.6 316.2L136 312.5L136 266.5L142.6 270.2Z" fill="#c4a78a"/><path d="M142.6 270.2L166.6 264.5L160 260.7L136 266.5Z" fill="#fffaf0"/><path d="M142.6 316.2L166.6 310.5L166.6 264.5L142.6 270.2Z" fill="#fbf0df"/>
<g transform="matrix(.92 -.22 0 -1 39.6 340.84)"><rect x="115.5" y="4" width="3" height="38" rx="1.5" fill="#dcc9b2"/><rect x="115.5" y="4" width="3" height="0" rx="1.5" fill="#12b57a" class="charge"/></g>
<path d="M111.5 94V270M290.5 94V184M161.5 318V528M312.5 478V528" stroke="#8b918c" fill="none"/>
<g class="home-label"><text class="val" x="118" y="109"></text><text x="118" y="126">HOME</text><text class="note" x="118" y="142"></text></g>
<g class="solar-label"><text class="val" x="297" y="109"></text><text x="297" y="126">SOLAR</text><text class="note" x="297" y="142"></text></g>
<g class="battery-label"><text class="val" x="168" y="489"></text><text x="168" y="506">BATTERY</text><text class="note" x="168" y="522"></text></g>
<g class="grid-label"><text class="val" x="319" y="489"></text><text x="319" y="506">GRID</text><text class="note" x="319" y="522"></text></g>
</svg></template>
<script>
// First matching title wins. Edit these if your inverter uses other names.
const TILES=[
 ["Solar",[/^(pv total|total pv) (charging )?power$/i,/^pv1? (input|charging) power$/i,/^pv1? power$/i]],
 ["Battery SOC",[/^(bat(tery)? ?)?soc$/i,/^battery (capacity|percentage)$/i]],
 ["Home load",[/^(total |ac )?output active power$/i,/^total active power of the load$/i,/^load active( power)?$/i]],
 ["Grid",[/^(ac input|grid|mains) voltage$/i]]];
// The battery power is worked out from these. ChargeCurr is
// signed: above zero is discharging, below is charging. It also idles at up to -1.2 A.
const BATTERY={volts:[/^battery voltage$/i,/^batvolt$/i],signed:[/^chargecurr$/i],charge:[/^battery charging current$/i],discharge:[/^battery discharg(e|ing) current$/i]};
const MODE=/^((working|operating) (state|mode)|current state of machine)$/i;
const MODE_TEXT={"contravariant operation":"Inverter operation"}; // clumsy vendor translations
const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=text;return e};
const show=r=>r&&r.val!==""?(r.val+" "+r.unit).trim():"\u2013";
const find=(rows,pats)=>{for(const p of pats){const r=rows.find(r=>p.test(r.title.trim()));if(r)return r}};
const num=r=>r&&r.val!==""&&isFinite(r.val)?+r.val:null;
const GRID={amps:[/^grid current$/i],kwh:[/^power consumption from the mains on the day of the load$/i]};
function today(rows,pats){ // "0.2 kWh today", or nothing if the inverter has no such counter
 // The counters still hold yesterday's total until they reset, up to half an hour after midnight.
 const kwh=pats&&find(rows,pats),stamp=rows.find(r=>/^timestamp$/i.test(r.title));
 return num(kwh)===null||(stamp&&/ 00:[0-2]/.test(stamp.val))?"":show(kwh)+" today";
}
const watts=r=>{const v=num(r);return v===null?null:/^kw$/i.test(r.unit)?v*1000:v};
const power=w=>Math.abs(w)>=999.5?(w/1000).toFixed(1)+" kW":Math.round(w)+" W";
function battery(rows){ // what the battery is doing: watts, above zero is discharging, or null if unknown
 const v=num(find(rows,BATTERY.volts)),c=num(find(rows,BATTERY.charge)),d=num(find(rows,BATTERY.discharge)),both=num(find(rows,BATTERY.signed));
 if(v===null||(both===null&&c===null&&d===null))return null;
 return Math.round(v*(both===null?(d||0)-(c||0):both<0&&both>-1.5?0:both));
}
function scene(rows){ // the apartment, with the readings on it
 const at=label=>find(rows,TILES.find(t=>t[0]===label)[1]),g=byId("scene").content.firstElementChild.cloneNode(true);
 const pv=watts(at("Solar")),load=watts(at("Home load")),soc=at("Battery SOC"),flow=battery(rows),cell=find(rows,BATTERY.volts);
 const volts=at("Grid"),amps=num(find(rows,GRID.amps)),mains=num(volts)===null||amps===null?null:num(volts)*amps;
 const said=[],label=(name,value,...notes)=>{
  notes=notes.filter(Boolean);const box=g.querySelector("."+name+"-label");
  box.querySelector(".val").textContent=value;
  box.querySelectorAll(".note").forEach((n,i)=>{n.textContent=notes[i]||""});
  said.push(name+" "+[value,...notes].join(", "))};
 const reading=(w,r)=>w===null?show(r):power(w);
 label("solar",reading(pv,at("Solar")),today(rows,DAY_TOTAL.Solar));
 label("home",reading(load,at("Home load")),today(rows,DAY_TOTAL["Home load"]));
 label("battery",[flow?power(Math.abs(flow)):"",show(soc).replace(" %","%")].filter(Boolean).join(" \u00b7 "),
  [flow===null?"":flow<0?"Charging":flow>0?"Discharging":"Idle",cell?show(cell).replace(" ",""):""].filter(Boolean).join(", "));
 if(mains===null)label("grid",show(volts));else label("grid",power(mains),today(rows,GRID.kwh));
 const wire=(name,w)=>g.querySelector(".wire."+name).classList.toggle("off",!(w>=1));
 wire("solar",pv);wire("home",load);wire("grid",mains);
 if(!(mains>=1))g.querySelector(".wire-glow").remove();
 g.classList.toggle("dark",!(load>=1)); // lights out when nothing is drawing power
 g.querySelector(".charge").setAttribute("height",38*Math.min(100,Math.max(0,num(soc)||0))/100);
 // Redrawn every few seconds, so start the pulses where the last drawing left them.
 for(const p of g.querySelectorAll(".pulse"))p.style.animationDelay=-(performance.now()%3600)+"ms";
 g.setAttribute("aria-label","Power now: "+said.join("; "));
 return g;
}
// Session, readings and history live in the browser, so the server keeps no state.
const REFRESH_MS=60000,HISTORY_MAX=60;
const SESSION_KEY="solar_session_v1",DATA_KEY="solar_data_v1";
const HISTORY_PREFIX="solar_history_v1:",HISTORY_INDEX="solar_history_index_v1";
let sessionMem=null,dataMem=null,historyMem={};
function readSession(){
 try{const raw=localStorage.getItem(SESSION_KEY);if(raw)return JSON.parse(raw)}catch(e){}
 return sessionMem;
}
function saveSession(s){
 if(!s)return;
 sessionMem=s;
 try{localStorage.setItem(SESSION_KEY,JSON.stringify(s))}catch(e){}
}
function apiHeaders(){
 const h={},s=readSession();
 if(s)try{
  const bytes=new TextEncoder().encode(JSON.stringify(s));
  let bin="";for(const b of bytes)bin+=String.fromCharCode(b);
  h["X-Solar-Session"]=btoa(bin);
 }catch(e){}
 return h;
}
function apiFetch(url){return fetch(url,{headers:apiHeaders()})}
function takeSession(data){
 if(data&&data.session){saveSession(data.session);delete data.session}
 return data;
}
function readDataCache(){
 try{const raw=localStorage.getItem(DATA_KEY);if(raw){const v=JSON.parse(raw);if(v&&v.state&&typeof v.fetchedAt==="number")return v}}catch(e){}
 return dataMem;
}
function writeDataCache(v){
 dataMem=v;
 try{localStorage.setItem(DATA_KEY,JSON.stringify(v))}catch(e){}
}
function mergeData(fresh,prev){
 const devices=(fresh.devices||[]).map((d,i)=>{
  if(d.error&&(!d.readings||!d.readings.length)){
   const old=(prev&&prev.devices)||[];
   const p=old[i]||old.find(o=>o&&o.name===d.name);
   if(p&&p.readings&&p.readings.length)return Object.assign({},p,{name:d.name,error:d.error});
  }
  return d;
 });
 if(fresh.error&&(!fresh.devices||!fresh.devices.length)&&prev&&prev.devices)
  return {devices:prev.devices,updated:prev.updated,error:fresh.error};
 return {devices,updated:fresh.updated,error:fresh.error||null};
}
function historyKeys(){
 try{const raw=localStorage.getItem(HISTORY_INDEX);if(raw){const a=JSON.parse(raw);if(Array.isArray(a))return a.filter(k=>typeof k==="string")}}catch(e){}
 return Object.keys(historyMem);
}
function readHistoryCache(day){
 try{const raw=localStorage.getItem(HISTORY_PREFIX+day);if(raw){const v=JSON.parse(raw);if(v&&v.state)return v}}catch(e){}
 return historyMem[day]||null;
}
function writeHistoryCache(day,value){
 historyMem[day]=value;
 const text=JSON.stringify(value);
 let keys=historyKeys().filter(k=>k!==day);keys.push(day);
 while(keys.length>HISTORY_MAX){
  const old=keys.shift();delete historyMem[old];
  try{localStorage.removeItem(HISTORY_PREFIX+old)}catch(e){}
 }
 while(true){
  try{localStorage.setItem(HISTORY_PREFIX+day,text);break}
  catch(e){
   const old=keys.find(k=>k!==day);
   if(!old)return;
   keys=keys.filter(k=>k!==old);delete historyMem[old];
   try{localStorage.removeItem(HISTORY_PREFIX+old)}catch(e2){}
  }
 }
 try{localStorage.setItem(HISTORY_INDEX,JSON.stringify(keys))}catch(e){}
}
function mergeHistory(fresh,prev,day){
 if(fresh.error)return {date:day,devices:(prev&&prev.devices)||[],error:fresh.error};
 const before=(prev&&prev.devices)||[];
 const devices=(fresh.devices||[]).map((d,i)=>{
  if(d.error&&before[i]&&before[i].minutes&&before[i].minutes.length)
   return Object.assign({},before[i],{error:d.error});
  return d;
 });
 return {date:day,devices,error:null};
}
const yesterdayIso=()=>{const d=new Date();d.setDate(d.getDate()-1);return iso(d)};
const opened={}; // which "All readings" lists are open, by device position
function renderData(s){
 const status=document.getElementById("status"),main=document.getElementById("main");
 main.replaceChildren();
 status.textContent=s.updated?"Checked "+new Date(s.updated*1000).toLocaleTimeString():"No data yet";
 if(s.error)main.append(el("div","err",s.error));
 if(!s.devices.length&&!s.error)main.append(el("p","","No inverters found on this account."));
 s.devices.forEach((d,i)=>{
  main.append(el("h1","",d.name));
  if(d.error){main.append(el("div","err",d.error));
   if(!d.readings.length)return;
   main.append(el("p","dim","Showing the last readings, from "+new Date(d.updated*1000).toLocaleString()))}
  const mode=find(d.readings,[MODE]);if(mode)main.append(el("div","dim",MODE_TEXT[mode.val]||mode.val));
  const det=el("details"),table=el("table");det.open=opened[i]||false;
  det.ontoggle=()=>{opened[i]=det.open};
  for(const r of d.readings){const tr=el("tr");tr.append(el("td","",r.title),el("td","",show(r)));table.append(tr)}
  det.append(el("summary","","All readings"),table);main.append(scene(d.readings),det)});
 if(s.devices.length&&byId("history").hidden){byId("history").hidden=false;loadHistory()}
}
let dataLoading=false;
async function load(){
 if(dataLoading)return;
 dataLoading=true;
 try{
  let cache=readDataCache();
  if(!cache||Date.now()-cache.fetchedAt>=REFRESH_MS){
   try{
    const r=await apiFetch("/api/data");if(!r.ok)throw 0;
    const fresh=takeSession(await r.json());
    const state=mergeData(fresh,cache&&cache.state);
    cache={state,fetchedAt:Date.now()};
    writeDataCache(cache);
   }catch(e){
    if(cache)renderData(cache.state);
    document.getElementById("status").textContent="Lost contact with the local app. Is it still running?";
    return;
   }
  }
  renderData(cache.state);
 }finally{dataLoading=false}
}
// ---- history. Names here are the TILES above; each inner list is one chart.
const CHARTS=[["Power",["Home load","Solar","Grid import"]],["Battery SOC",["Battery SOC"]],["Grid",["Grid"]]];
const COLOR={"Home load":"--s1",Solar:"--s2","Battery SOC":"--s4",Grid:"--s3","Grid import":"--s3"};
// The inverter's own counters for the day, shown on the home view and as totals on the Power chart.
const DAY_TOTAL={Solar:[/^pv power generation on the day$/i],"Home load":[/^load power consumption on the day$/i],"Grid import":GRID.kwh};
const byId=id=>document.getElementById(id);
const two=n=>String(n).padStart(2,"0"),iso=d=>d.getFullYear()+"-"+two(d.getMonth()+1)+"-"+two(d.getDate());
const clock=m=>two(Math.floor(m/60))+":"+two(m%60);
const val=(v,u)=>v==null?"\u2013":(v.toLocaleString(undefined,{maximumFractionDigits:1})+" "+u).trim();
let picked=null,shown=null,shownText="",asked=0; // picked: null follows today
function svg(tag,attrs,text){const e=document.createElementNS("http://www.w3.org/2000/svg",tag);
 for(const k in attrs)e.setAttribute(k,attrs[k]);if(text!=null)e.textContent=text;return e}
function series(label,dev){
 if(label==="Grid import"){
  const a=find(dev.columns,GRID.amps),v=find(dev.columns,TILES.find(t=>t[0]==="Grid")[1]);
  return a&&v?{label,unit:"W",color:"var("+COLOR[label]+")",values:a.values.map((x,i)=>x==null||v.values[i]==null?null:Math.round(x*v.values[i]))}:null;
 }
 const c=find(dev.columns,TILES.find(t=>t[0]===label)[1]);if(!c)return null;
 const kilo=/^kw$/i.test(c.unit);
 return{label,unit:kilo?"W":c.unit,color:"var("+COLOR[label]+")",values:kilo?c.values.map(v=>v==null?v:v*1000):c.values};
}
// The day's energy for one line. The counters reset some minutes after midnight, so until
// then they still hold yesterday's total; the area under the line stands in, marked as "\u2248".
function dayTotal(s,dev){
 const c=DAY_TOTAL[s.label]&&s.unit==="W"?find(dev.columns,DAY_TOTAL[s.label]):null,mins=dev.minutes;
 if(!DAY_TOTAL[s.label]||s.unit!=="W")return null;
 if(c&&/^k?wh$/i.test(c.unit)){
  const at=mins.map((m,i)=>[m,c.values[i]]).filter(a=>a[1]!=null),last=at[at.length-1][1];
  const reset=at.some((a,i)=>i&&a[1]<at[i-1][1]);
  if(reset||at[0][1]===0||at[0][0]>=60)return(/^wh$/i.test(c.unit)?last/1000:last).toFixed(1)+" kWh";
 }
 let wh=0,prev=null;
 mins.forEach((m,i)=>{const v=s.values[i];if(v==null){prev=null;return}
  if(prev&&m-prev[0]<=20)wh+=(v+prev[1])/2*(m-prev[0])/60;prev=[m,v]});
 return"\u2248 "+(wh/1000).toFixed(1)+" kWh";
}
function scale(list){
 const unit=list[0].unit,all=list.flatMap(s=>s.values).filter(v=>v!=null);
 if(unit==="%")return{lo:0,hi:100,step:25};
 let lo=Math.min(...all),hi=Math.max(...all);
 if(unit==="V"){if(hi-lo<20){const mid=(hi+lo)/2;lo=mid-10;hi=mid+10}}else lo=Math.min(0,lo);
 if(hi<=lo)hi=lo+1;
 const raw=(hi-lo)/4,p=10**Math.floor(Math.log10(raw)),step=p*[1,2,5,10].find(k=>k*p>=raw*.999);
 return{lo:Math.floor(lo/step)*step,hi:Math.ceil(hi/step)*step,step};
}
function chart(title,list,mins,W){
 const H=190,L=46,R=12,T=10,B=24,{lo,hi,step}=scale(list),unit=list[0].unit;
 const x=m=>L+m/1440*(W-L-R),y=v=>T+(hi-v)/(hi-lo)*(H-T-B);
 const box=el("div","tile chart"),head=el("div","head");head.append(el("b","",title+" ("+unit+")"));
 const key=s=>{const k=el("span","key");k.style.background=s.color;return k};
 if(list.length>1||list[0].total)for(const s of list){const g=el("span","dim");g.append(key(s),s.label);if(s.total)g.append(" ",el("b","",s.total));head.append(g)}
 const g=svg("svg",{viewBox:"0 0 "+W+" "+H,height:H,tabindex:0,role:"img","aria-label":title+" over the day. Use the arrow keys to read values, or open the table below."});
 for(let i=0;i<=Math.round((hi-lo)/step);i++){const v=lo+i*step;
  g.append(svg("line",{x1:L,x2:W-R,y1:y(v),y2:y(v),stroke:"var(--line)"}),
   svg("text",{x:L-8,y:y(v)+4,"text-anchor":"end"},hi>=10000?v/1000+"K":+v.toFixed(2)))}
 for(let m=0;m<=1440;m+=360)g.append(svg("text",{x:x(m),y:H-6,"text-anchor":m===0?"start":m===1440?"end":"middle"},clock(m)));
 for(const s of list){let path="",last=null;
  mins.forEach((m,i)=>{const v=s.values[i];if(v==null){last=null;return}
   path+=last!==null&&m-last<=20?"L"+x(m)+" "+y(v):"M"+x(m)+" "+y(v)+"h0";last=m}); // gaps stay gaps
  g.append(svg("path",{d:path,fill:"none",stroke:s.color,"stroke-width":2,"stroke-linecap":"round","stroke-linejoin":"round"}))}
 const hair=svg("line",{y1:T,y2:H-B,stroke:"var(--dim)"}),dots=list.map(s=>svg("circle",{r:4,fill:s.color,stroke:"var(--card)","stroke-width":2}));
 const mark=svg("g",{visibility:"hidden"});mark.append(hair,...dots);g.append(mark);
 const tip=el("div","tip");tip.hidden=true;let at=mins.length-1;
 const hide=()=>{tip.hidden=true;mark.setAttribute("visibility","hidden")};
 const point=i=>{at=i;const px=x(mins[i]);hair.setAttribute("x1",px);hair.setAttribute("x2",px);
  tip.replaceChildren(el("div","dim",clock(mins[i])));
  list.forEach((s,k)=>{const v=s.values[i];dots[k].setAttribute("visibility",v==null?"hidden":"inherit");
   if(v!=null){dots[k].setAttribute("cx",px);dots[k].setAttribute("cy",y(v))}
   const row=el("div");row.append(key(s),el("b","",val(v,s.unit)),el("span","dim"," "+s.label));tip.append(row)});
  mark.setAttribute("visibility","visible");tip.hidden=false;
  const left=px+15+12;tip.style.left=(left+tip.offsetWidth>box.clientWidth-4?Math.max(4,px+15-12-tip.offsetWidth):left)+"px"};
 g.onpointermove=g.onpointerdown=e=>{const r=g.getBoundingClientRect(),m=((e.clientX-r.left)*W/r.width-L)/(W-L-R)*1440;
  let best=0;mins.forEach((v,i)=>{if(Math.abs(v-m)<Math.abs(mins[best]-m))best=i});point(best)};
 g.onpointerleave=g.onblur=hide;g.onfocus=()=>{if(g.matches(":focus-visible"))point(at)};
 g.onkeydown=e=>{const go={ArrowLeft:-1,ArrowRight:1}[e.key];if(go){e.preventDefault();point(Math.min(mins.length-1,Math.max(0,at+go)))}else if(e.key==="Escape")hide()};
 box.append(head,g,tip);return box;
}
function drawHistory(){
 const out=byId("charts"),W=Math.max(240,byId("history").clientWidth-30);out.replaceChildren();if(!shown)return;
 if(shown.error)out.append(el("div","err",shown.error));
 shown.devices.forEach((d,i)=>{
  if(shown.devices.length>1)out.append(el("h1","",d.name));
  if(d.error)out.append(el("div","err",d.error));
  if(!d.minutes.length){if(!d.error)out.append(el("p","dim","No readings were recorded on this day."));return}
  const table=[];
  for(const[title,labels]of CHARTS){
   const list=labels.map(l=>series(l,d)).filter(Boolean);table.push(...list);
   for(const s of list)s.total=dayTotal(s,d);
   // One axis per chart: a series in another unit gets a chart of its own.
   for(const u of new Set(list.map(s=>s.unit)))out.append(chart(title,list.filter(s=>s.unit===u),d.minutes,W))}
  if(!table.length){out.append(el("p","dim","There are readings for this day, but none of their names match the patterns in TILES. Run with --dump-history to see the names."));return}
  const det=el("details"),wrap=el("div","scroll"),t=el("table"),h=el("tr");h.append(el("th","","Time"));
  for(const s of table)h.append(el("th","",s.label+" ("+s.unit+")"));t.append(h);
  d.minutes.forEach((m,k)=>{const tr=el("tr");tr.append(el("td","",clock(m)));for(const s of table)tr.append(el("td","",val(s.values[k],"")));t.append(tr)});
  det.open=opened["h"+i]||false;det.ontoggle=()=>{opened["h"+i]=det.open};
  wrap.append(t);det.append(el("summary","","History as a table"),wrap);out.append(det)});
}
const showHistoryLoading=on=>{byId("history-loading").hidden=!on};
async function loadHistory(){
 const today=iso(new Date()),day=picked||today,mine=++asked;
 byId("day").value=day;byId("day").max=today;byId("next").disabled=byId("today").disabled=day>=today;
 const moved=!shown||shown.date!==day;
 let data,entry=readHistoryCache(day);
 if(entry&&Date.now()<entry.expires){
  data=entry.state;
 }else{
  if(moved)byId("charts").className="busy";
  showHistoryLoading(true);
  try{
   const r=await apiFetch("/api/history?date="+day);if(!r.ok)throw 0;
   const fresh=takeSession(await r.json());
   if(mine!==asked)return;
   const state=mergeHistory(fresh,entry&&entry.state,day);
   const failed=Boolean(state.error)||state.devices.some(d=>d.error);
   const expires=Date.now()+(failed||day>=yesterdayIso()?REFRESH_MS:3600000);
   writeHistoryCache(day,{expires,state});
   data=state;
  }catch(e){
   if(mine!==asked)return;
   if(!moved&&shown)data=shown;
   else if(entry&&entry.state)data=Object.assign({},entry.state,{date:day,devices:entry.state.devices||[],error:"Could not load the history for this day."});
   else data={date:day,devices:[],error:"Could not load the history for this day."};
   byId("charts").className="";
   showHistoryLoading(false);
   const text=JSON.stringify(data);if(text!==shownText){shown=data;shownText=text;drawHistory()}
   return;
  }
 }
 if(mine!==asked)return; // another day was picked meanwhile
 byId("charts").className="";
 showHistoryLoading(false);
 const text=JSON.stringify(data);if(text!==shownText){shown=data;shownText=text;drawHistory()}
}
function goTo(day){picked=day>=iso(new Date())?null:day;loadHistory()}
function step(n){const[y,m,d]=byId("day").value.split("-");goTo(iso(new Date(+y,m-1,+d+n)))}
byId("prev").onclick=()=>step(-1);byId("next").onclick=()=>step(1);byId("today").onclick=()=>goTo("9999");
byId("day").onchange=e=>{if(e.target.value)goTo(e.target.value);else loadHistory()};
let wide=innerWidth;addEventListener("resize",()=>{if(innerWidth!==wide){wide=innerWidth;drawHistory()}});
load();setInterval(load,15000);
setInterval(()=>{if(!picked&&!byId("history").hidden)loadHistory()},60000);
</script></body></html>`;
const ICON = Buffer.from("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", "base64");
const PAGE_BODY = Buffer.from(PAGE, "utf8");

function parseSession(headerValue) {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw) return null;
  let obj;
  try {
    obj = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  const devices = Array.isArray(obj.devices)
    ? obj.devices.map(cleanDevice).filter(Boolean)
    : [];
  return {
    token: typeof obj.token === "string" && obj.token ? obj.token : null,
    secret: typeof obj.secret === "string" && obj.secret ? obj.secret : null,
    expires: Number.isFinite(Number(obj.expires)) ? Number(obj.expires) : 0,
    devices,
  };
}

function cleanDevice(d) {
  if (!d || typeof d !== "object") return null;
  for (const key of ["pn", "sn", "devcode", "devaddr"]) {
    if (d[key] === undefined || d[key] === null || typeof d[key] === "object") return null;
  }
  if (d.name === undefined || d.name === null) return null;
  return { pn: d.pn, sn: d.sn, devcode: d.devcode, devaddr: d.devaddr, name: String(d.name) };
}

function parseDate(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text || "");
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  dt.setUTCFullYear(y);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return m[1] + "-" + m[2] + "-" + m[3];
}

function attachSession(payload, client) {
  if (client && client.dirty) payload.session = client.exportSession();
  return payload;
}

function unexpectedReply(err) {
  return "Unexpected reply from DessMonitor (" + (err && err.message ? err.message : String(err)) + ")";
}

function isUnexpected(err) {
  return err instanceof TypeError || err instanceof RangeError || err instanceof SyntaxError;
}

async function handleApiData(req, res, demo) {
  const session = parseSession(req.headers["x-solar-session"]);
  const client = demo ? new Demo() : new DessMonitor(USERNAME, PASSWORD, session);
  let payload;
  try {
    const devices = await client.read_all();
    payload = { devices, updated: Math.floor(Date.now() / 1000), error: null };
  } catch (err) {
    if (err instanceof ApiError) payload = { devices: [], updated: null, error: err.message };
    else if (isUnexpected(err)) payload = { devices: [], updated: null, error: unexpectedReply(err) };
    else throw err;
  }
  attachSession(payload, client);
  sendJson(res, payload);
}

async function handleApiHistory(req, res, demo, date) {
  const session = parseSession(req.headers["x-solar-session"]);
  const client = demo ? new Demo() : new DessMonitor(USERNAME, PASSWORD, session);
  let payload;
  try {
    const devices = await client.read_history(date);
    payload = { date, devices, error: null };
  } catch (err) {
    if (err instanceof ApiError) payload = { date, devices: [], error: err.message };
    else if (isUnexpected(err)) payload = { date, devices: [], error: unexpectedReply(err) };
    else throw err;
  }
  attachSession(payload, client);
  sendJson(res, payload);
}

function sendJson(res, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendError(res, status, message) {
  const body = Buffer.from(message + "\n", "utf8");
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function handleRequest(req, res, demo) {
  if (req.method !== "GET") {
    return sendError(res, 405, "Method not allowed");
  }
  let url;
  try {
    url = new URL(req.url, "http://localhost");
  } catch {
    return sendError(res, 400, "Bad request");
  }
  if (url.pathname === "/") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": PAGE_BODY.length,
      "Cache-Control": "no-store",
    });
    res.end(PAGE_BODY);
  } else if (url.pathname === "/apple-touch-icon.png") {
    res.writeHead(200, {
      "Content-Type": "image/png",
      "Content-Length": ICON.length,
      "Cache-Control": "no-store",
    });
    res.end(ICON);
  } else if (url.pathname === "/api/data") {
    await handleApiData(req, res, demo);
  } else if (url.pathname === "/api/history") {
    const date = parseDate(url.searchParams.get("date"));
    if (!date) return sendError(res, 400, "Use ?date=YYYY-MM-DD");
    await handleApiHistory(req, res, demo, date);
  } else {
    sendError(res, 404, "Not found");
  }
}

function makeHandler(demo) {
  return (req, res) => {
    handleRequest(req, res, demo).catch(err => {
      if (!res.headersSent) sendError(res, 500, "Internal server error");
      else res.end();
    });
  };
}

export { makeHandler };

async function main() {
  const args = process.argv.slice(2);
  const demo = args.includes("--demo");
  if (!demo && !(USERNAME && PASSWORD)) {
    console.error("Set SOLAR_USERNAME and SOLAR_PASSWORD in .env first (or try --demo).");
    process.exit(1);
  }
  if (args.includes("--dump") || args.includes("--dump-history")) {
    const dumpHistory = args.includes("--dump-history");
    const source = demo ? new Demo() : new DessMonitor(USERNAME, PASSWORD, null);
    try {
      const data = dumpHistory
        ? await source.read_history(localDateIso())
        : await source.read_all();
      console.log(JSON.stringify(data, null, dumpHistory ? undefined : 2));
    } catch (err) {
      if (err instanceof ApiError) {
        console.error("Error: " + err.message);
        process.exit(1);
      }
      throw err;
    }
    return;
  }
  const server = http.createServer(makeHandler(demo));
  server.on("error", err => {
    const reason = err.code === "EADDRINUSE" ? "address already in use" : (err.message || String(err));
    console.error(
      "Could not start on " + HOST + " port " + PORT + ": " + reason + ".\n" +
      "Is the app already running? If not, change PORT in index.mjs."
    );
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    console.log("Solar monitor running at http://localhost:" + PORT + "  (Ctrl+C to stop)");
  });
  process.on("SIGINT", () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

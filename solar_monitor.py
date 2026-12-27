#!/usr/bin/env python3
"""Small local dashboard for SmartESS / DessMonitor solar inverters.

1. Copy .env.example to .env and put your login in it.
2. Run:  python3 solar_monitor.py
3. Open: http://localhost:8080

  --demo   run with made-up readings, no login needed
  --dump   print the raw readings in the terminal and exit
  --dump-history   the same for today's history

Needs Python 3.8+ and nothing else. Read-only: it never changes inverter settings.
The protocol was worked out from github.com/andreas-glaser/ha-dessmonitor (MIT).
"""
import base64
import datetime
import hashlib
import http.client
import json
import math
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote_plus, urlsplit

# ---------------------------------------------------------------- your settings
# These come from the environment, or from a file called .env next to this script.
def load_env_file(path):
    """NAME=value lines, taken literally (no quotes), the way docker --env-file reads them."""
    try:
        with open(path, encoding="utf-8") as lines:
            for line in lines:
                name, equals, value = line.rstrip("\r\n").partition("=")
                if equals and not name.startswith("#"):
                    os.environ.setdefault(name.strip(), value)
    except FileNotFoundError:
        pass


load_env_file(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env"))
USERNAME = os.environ.get("SOLAR_USERNAME", "")
PASSWORD = os.environ.get("SOLAR_PASSWORD", "")

HOST = os.environ.get("SOLAR_HOST", "127.0.0.1")  # "0.0.0.0" lets phones and other devices on your Wi-Fi open it
PORT = 8080
REFRESH_SECONDS = 60  # the dongle usually uploads only every 1-5 minutes
# -----------------------------------------------------------------------------

API_URL = "https://api.dessmonitor.com/public/"
COMPANY_KEY = "bnrl_frRFjEz8Mkn"  # shared app identifier, the same for everyone


class ApiError(Exception):
    pass


def number(value):
    """A finite float, or None for text, blanks and missing values."""
    try:
        value = float(value)
    except (TypeError, ValueError):
        return None
    return value if math.isfinite(value) else None


def history_table(titles, rows, date):
    """Turn DessMonitor's rows into minutes of the day plus one column per numeric reading."""
    names = [str(t.get("title") or "").strip() for t in titles]
    lower = [n.lower() for n in names]
    stamp_at = lower.index("timestamp") if "timestamp" in lower else 1
    by_minute = {}
    for row in rows:
        stamp = str(row[stamp_at]) if len(row) > stamp_at else ""
        if stamp[:10] == date:  # "2026-01-31 13:05:00", in the inverter's own time
            by_minute[int(stamp[11:13]) * 60 + int(stamp[14:16])] = row
    minutes = sorted(by_minute)
    columns = []
    for i, name in enumerate(names):
        if i == stamp_at or not name:
            continue
        values = [number(by_minute[m][i]) if i < len(by_minute[m]) else None for m in minutes]
        if any(v is not None for v in values):
            columns.append({"title": name, "unit": titles[i].get("unit") or "", "values": values})
    return {"minutes": minutes, "columns": columns}


def sha1(text):
    return hashlib.sha1(text.encode()).hexdigest()


class DessMonitor:
    def __init__(self, username, password):
        self.username, self.password = username, password
        self.token = self.secret = None
        self.expires = 0
        self.devices = None
        self.conn = None
        self.lock = threading.RLock()  # live readings and history share one login
        self.last_good = {}  # (pn, sn, devaddr) -> last entry read without an error

    def _send(self, action, params, key, token=None):
        # The signature covers the exact encoded text that is sent.
        query = "&action=" + action
        for name, value in params.items():
            query += "&%s=%s" % (name, quote_plus(str(value)))
        salt = str(int(time.time() * 1000))
        url = "%s?sign=%s&salt=%s" % (API_URL, sha1(salt + key + query), salt)
        if token:
            url += "&token=" + token
        try:
            status, body = self._fetch(url + query)
            if status != 200:
                raise ApiError("DessMonitor answered HTTP %s" % status)
            data = json.loads(body)
        except (OSError, ValueError, http.client.HTTPException) as err:
            raise ApiError("Could not reach DessMonitor (%s)" % type(err).__name__) from None
        if data.get("err"):
            raise ApiError(data.get("desc") or "API error %s" % data["err"])
        return data.get("dat") or {}

    def _fetch(self, url):
        """GET over one kept-open connection. Many new connections to DessMonitor never
        open, while good ones open in well under a second: give up early and try again."""
        parts = urlsplit(url)
        for last_try in (False, True):
            if not self.conn or not self.conn.sock:
                self._connect(parts)
            try:
                self.conn.request("GET", parts.path + "?" + parts.query)
                reply = self.conn.getresponse()
                return reply.status, reply.read()
            except (OSError, http.client.HTTPException):  # also an idle connection they closed
                self.conn.close()
                if last_try:
                    raise

    def _connect(self, parts):
        kind = http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
        for tries_left in range(7, -1, -1):
            self.conn = kind(parts.netloc, timeout=3)
            try:
                self.conn.connect()
                self.conn.sock.settimeout(15)  # opened, so now allow a slower answer
                return
            except OSError:
                self.conn.close()
                if not tries_left:
                    raise

    def login(self):
        self.token = None
        dat = self._send("authSource", {
            "usr": self.username, "company-key": COMPANY_KEY, "source": "1",
            "_app_client_": "web", "_app_id_": "local-monitor", "_app_version_": "1.0",
        }, sha1(self.password))
        self.secret, self.token = dat["secret"], dat["token"]
        self.expires = time.time() + int(dat.get("expire", 3600)) - 300

    def call(self, action, **params):
        with self.lock:
            return self._call(action, params)

    def _call(self, action, params):
        fresh = False
        if not self.token or time.time() > self.expires:
            self.login()
            fresh = True
        try:
            return self._send(action, params, self.secret + self.token, self.token)
        except ApiError as err:
            if fresh or not any(w in str(err) for w in ("ERR_NO_AUTH", "ERR_SIGN")):
                raise
        self.login()  # the server dropped our token early
        return self._send(action, params, self.secret + self.token, self.token)

    def find_devices(self):
        found = []
        for plant in self.call("queryPlants", pagesize=50).get("plant", []):
            collectors = self.call("webQueryCollectorsEs", pid=plant["pid"], page=0, pagesize=50)
            for collector in collectors.get("collector", []):
                pn = collector["pn"]
                for dev in self.call("queryCollectorDevices", pn=pn).get("dev", []):
                    found.append({
                        "pn": pn, "sn": dev["sn"], "devcode": dev["devcode"],
                        "devaddr": dev["devaddr"],
                        "name": dev.get("devalias") or dev.get("alias")
                        or collector.get("alias") or dev["sn"],
                    })
        return found

    def get_devices(self):
        with self.lock:
            if not self.devices:
                self.devices = self.find_devices()
            return self.devices

    def read_history(self, date):
        result = []
        for d in self.get_devices():
            entry = {"name": d["name"], "minutes": [], "columns": []}
            try:
                entry.update(history_table(*self._day_rows(d, date), date))
            except ApiError as err:
                if "NO_RECORD" not in str(err):  # that one just means an empty day
                    entry["error"] = str(err)
            result.append(entry)
        return result

    def _day_rows(self, d, date):
        titles, rows = [], []
        for page in range(20):
            dat = self.call("queryDeviceDataOneDayPaging", pn=d["pn"], devcode=d["devcode"],
                            devaddr=d["devaddr"], sn=d["sn"], date=date, page=page,
                            pagesize=200, i18n="en")
            titles = titles or dat.get("title") or []
            got = dat.get("row") or []
            rows += [r.get("field") or r.get("filed") or [] for r in got]  # "filed": server typo
            if not got or len(rows) >= int(dat.get("total") or 0):
                break
        return titles, rows

    def read_all(self):
        result = []
        for d in self.get_devices():
            key = (d["pn"], d["sn"], d["devaddr"])
            entry = {"name": d["name"], "readings": [], "updated": None}
            try:
                rows = self.call("queryDeviceLastData", pn=d["pn"], devcode=d["devcode"],
                                 devaddr=d["devaddr"], sn=d["sn"], i18n="en")
                entry["readings"] = [
                    {"title": r["title"], "val": "" if r.get("val") is None else str(r["val"]),
                     "unit": r.get("unit") or ""}
                    for r in rows if isinstance(r, dict) and r.get("title")]
                entry["updated"] = int(time.time())
                self.last_good[key] = entry
            except ApiError as err:
                # Keep showing the last known values, marked with their age.
                entry = dict(self.last_good.get(key, entry), error=str(err))
            result.append(entry)
        return result


class Demo:
    def read_all(self):
        rows = [("Working State", "Invert Mode", ""), ("PV1 Input Voltage", "315.5", "V"),
                ("PV1 Input Power", "787", "W"), ("PV total Power", "787", "W"),
                ("Battery Voltage", "53.4", "V"), ("Battery Capacity", "72", "%"),
                ("Battery Charging Current", "0", "A"), ("Battery Discharge Current", "1", "A"),
                ("AC Input Voltage", "237.1", "V"), ("Output Voltage", "230.2", "V"),
                ("Output Active Power", "781", "W"), ("AC Output Load", "14", "%")]
        return [{"name": "Demo inverter",
                 "readings": [dict(zip(("title", "val", "unit"), r)) for r in rows]}]

    def read_history(self, date):
        now = datetime.datetime.now()
        today = now.date().isoformat()
        end = 1440 if date < today else now.hour * 60 + now.minute + 1 if date == today else 0
        cloud = 0.6 + int(sha1(date)[:2], 16) / 640  # each day differs, but stays the same
        titles = [{"title": "Timestamp"}] + [{"title": t, "unit": u} for t, u in (
            ("PV total Power", "W"), ("Output Active Power", "W"),
            ("Battery Capacity", "%"), ("AC Input Voltage", "V"))]
        rows, soc = [], 55.0
        for m in range(0, end, 5):
            sun = max(0, math.sin((m - 390) / 720 * math.pi)) if 390 < m < 1110 else 0
            pv = 3200 * cloud * sun * (0.9 + 0.1 * math.sin(m / 17))
            load = 420 + 160 * math.sin(m / 31) + (900 if 1080 < m < 1290 else 0)
            soc = min(100, max(15, soc + (pv - load) / 12 / 100))
            rows.append(["%s %02d:%02d:00" % (date, m // 60, m % 60), round(pv), round(load),
                         round(soc), round(234 + 4 * math.sin(m / 90), 1)])
        return [dict(history_table(titles, rows, date), name="Demo inverter")]


class Cache:
    """One upstream refresh per interval, however many browsers are open."""

    def __init__(self, source):
        self.source, self.lock = source, threading.Lock()
        self.next_try = 0
        self.state = {"devices": [], "updated": None, "error": None}

    def get(self):
        with self.lock:
            if time.time() >= self.next_try:
                try:
                    self.state = {"devices": self.source.read_all(),
                                  "updated": int(time.time()), "error": None}
                except ApiError as err:
                    self.state = dict(self.state, error=str(err))
                except (KeyError, TypeError, AttributeError) as err:
                    self.state = dict(self.state, error="Unexpected reply from DessMonitor (%r)" % err)
                # Failures wait too, so a wrong password is not retried in a loop.
                self.next_try = time.time() + max(30, REFRESH_SECONDS)
            return self.state


class HistoryCache:
    """Keeps recently viewed days, so paging back and forth stays quick."""

    def __init__(self, source):
        self.source, self.lock, self.days = source, threading.Lock(), {}

    def get(self, date):
        with self.lock:
            expires, state = self.days.pop(date, (0, {"date": date, "devices": [], "error": None}))
            if time.time() >= expires:
                before = {i: d for i, d in enumerate(state["devices"])}
                try:
                    devices = self.source.read_history(date)
                    for i, d in enumerate(devices):  # an outage keeps what was already loaded
                        if d.get("error") and before.get(i, {}).get("minutes"):
                            devices[i] = dict(before[i], error=d["error"])
                    state = {"date": date, "devices": devices, "error": None}
                except ApiError as err:
                    state = dict(state, error=str(err))
                except (KeyError, TypeError, AttributeError, ValueError, IndexError) as err:
                    state = dict(state, error="Unexpected reply from DessMonitor (%r)" % err)
                failed = state["error"] or any(d.get("error") for d in state["devices"])
                # Finished days hardly change, but the dongle can upload late.
                # The extra day covers a server whose clock is in another time zone.
                recent = date >= (datetime.date.today() - datetime.timedelta(1)).isoformat()
                expires = time.time() + (max(30, REFRESH_SECONDS) if failed or recent else 3600)
            self.days[date] = (expires, state)
            while len(self.days) > 60:
                self.days.pop(next(iter(self.days)))
            return state


PAGE = """<!DOCTYPE html>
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
.tiles{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:14px 0}
.tile{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px}
.big{font-size:28px;font-weight:650;font-variant-numeric:tabular-nums}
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
.scroll td:first-child,.scroll th:first-child{text-align:left}#charts.busy{opacity:.5}[hidden]{display:none!important}
</style></head><body><div id="status" class="dim">Loading\u2026</div><main id="main"></main>
<section id="history" hidden><h1>History</h1>
<div class="days"><button id="prev" aria-label="Previous day">&lsaquo;</button><input id="day" type="date" aria-label="Day"><button id="next" aria-label="Next day">&rsaquo;</button><button id="today">Today</button></div>
<div id="charts"></div></section>
<script>
// First matching title wins. Edit these if your inverter uses other names.
const TILES=[
 ["Solar",[/^(pv total|total pv) (charging )?power$/i,/^pv1? (input|charging) power$/i,/^pv1? power$/i]],
 ["Battery SOC",[/^(bat(tery)? ?)?soc$/i,/^battery (capacity|percentage)$/i]],
 ["Home load",[/^(total |ac )?output active power$/i,/^total active power of the load$/i,/^load active( power)?$/i]],
 ["Grid",[/^(ac input|grid|mains) voltage$/i]]];
// The line under the battery SOC is worked out from these. ChargeCurr is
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
function grid(rows){ // import power, then the day's import and the voltage
 const volts=find(rows,TILES.find(t=>t[0]==="Grid")[1]),v=num(volts),a=num(find(rows,GRID.amps));
 if(v===null||a===null)return[show(volts)];
 return[Math.round(v*a).toLocaleString()+" W",[today(rows,GRID.kwh),show(volts).replace(" ","\u00a0")].filter(Boolean).join(", ")];
}
function battery(rows){ // the SOC, then what the battery is doing
 const soc=find(rows,TILES.find(t=>t[0]==="Battery SOC")[1]),volts=find(rows,BATTERY.volts);
 const v=num(volts),c=num(find(rows,BATTERY.charge)),d=num(find(rows,BATTERY.discharge)),both=num(find(rows,BATTERY.signed)),note=[];
 if(v!==null&&(both!==null||c!==null||d!==null)){
  const out=both===null?(d||0)-(c||0):both<0&&both>-1.5?0:both,w=Math.round(v*out);
  note.push(w?(w<0?"Charging":"Discharging")+" @ "+Math.abs(w).toLocaleString()+"W":"Idle")}
 if(v!==null)note.push(show(volts).replace(" ",""));
 return[show(soc).replace(" %","%"),note.join(", ")];
}
const opened={}; // which "All readings" lists are open, by device position
async function load(){
 const status=document.getElementById("status"),main=document.getElementById("main");
 try{
  const s=await(await fetch("/api/data")).json();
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
   const tiles=el("div","tiles");
   const tile=(label,value,note)=>{const t=el("div","tile");
    t.append(el("div","dim",label),el("div","big",value));if(note)t.append(el("div","dim",note));tiles.append(t)};
   for(const[label,pats]of TILES)if(label==="Battery SOC")tile("Battery",...battery(d.readings));
    else if(label==="Grid")tile("Grid",...grid(d.readings));
    else tile(label,show(find(d.readings,pats)),today(d.readings,DAY_TOTAL[label]));
   const det=el("details"),table=el("table");det.open=opened[i]||false;
   det.ontoggle=()=>{opened[i]=det.open};
   for(const r of d.readings){const tr=el("tr");tr.append(el("td","",r.title),el("td","",show(r)));table.append(tr)}
   det.append(el("summary","","All readings"),table);main.append(tiles,det)});
  if(s.devices.length&&byId("history").hidden){byId("history").hidden=false;loadHistory()}
 }catch(e){status.textContent="Lost contact with the local app. Is it still running?"}
}
// ---- history. Names here are the TILES above; each inner list is one chart.
const CHARTS=[["Power",["Home load","Solar","Grid import"]],["Battery SOC",["Battery SOC"]],["Grid",["Grid"]]];
const COLOR={"Home load":"--s1",Solar:"--s2","Battery SOC":"--s4",Grid:"--s3","Grid import":"--s3"};
// The inverter's own counters for the day, shown on the tiles and as totals on the Power chart.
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
async function loadHistory(){
 const today=iso(new Date()),day=picked||today,mine=++asked;
 byId("day").value=day;byId("day").max=today;byId("next").disabled=byId("today").disabled=day>=today;
 const moved=!shown||shown.date!==day;if(moved)byId("charts").className="busy";
 let data;
 try{const r=await fetch("/api/history?date="+day);if(!r.ok)throw 0;data=await r.json()}
 catch(e){data=moved?{date:day,devices:[],error:"Could not load the history for this day."}:shown}
 if(mine!==asked)return; // another day was picked meanwhile
 byId("charts").className="";
 const text=JSON.stringify(data);if(text!==shownText){shown=data;shownText=text;drawHistory()}
}
function goTo(day){picked=day>=iso(new Date())?null:day;loadHistory()}
function step(n){const[y,m,d]=byId("day").value.split("-");goTo(iso(new Date(+y,m-1,+d+n)))}
byId("prev").onclick=()=>step(-1);byId("next").onclick=()=>step(1);byId("today").onclick=()=>goTo("9999");
byId("day").onchange=e=>{if(e.target.value)goTo(e.target.value);else loadHistory()};
let wide=innerWidth;addEventListener("resize",()=>{if(innerWidth!==wide){wide=innerWidth;drawHistory()}});
load();setInterval(load,15000);
setInterval(()=>{if(!picked&&!byId("history").hidden)loadHistory()},60000);
</script></body></html>"""


# The Sunbox Labs sun, 180x180 PNG: browser tab icon and iOS home screen icon.
ICON = base64.b64decode("""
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
""")


def make_handler(cache, history):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            url = urlsplit(self.path)
            if url.path == "/":
                body, kind = PAGE.encode(), "text/html; charset=utf-8"
            elif url.path == "/apple-touch-icon.png":
                body, kind = ICON, "image/png"
            elif url.path == "/api/data":
                body, kind = json.dumps(cache.get()).encode(), "application/json"
            elif url.path == "/api/history":
                try:
                    text = parse_qs(url.query)["date"][0]
                    date = datetime.datetime.strptime(text, "%Y-%m-%d").date().isoformat()
                except (KeyError, ValueError):
                    return self.send_error(400, "Use ?date=YYYY-MM-DD")
                body, kind = json.dumps(history.get(date)).encode(), "application/json"
            else:
                return self.send_error(404)
            self.send_response(200)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass
    return Handler


def main():
    demo = "--demo" in sys.argv
    if not demo and not (USERNAME and PASSWORD):
        sys.exit("Set SOLAR_USERNAME and SOLAR_PASSWORD in .env first (or try --demo).")
    source = Demo() if demo else DessMonitor(USERNAME, PASSWORD)
    if "--dump" in sys.argv or "--dump-history" in sys.argv:
        try:
            data = (source.read_history(datetime.date.today().isoformat())
                    if "--dump-history" in sys.argv else source.read_all())
            print(json.dumps(data, indent=None if "--dump-history" in sys.argv else 2,
                             ensure_ascii=False))
        except ApiError as err:
            sys.exit("Error: %s" % err)
        return
    try:
        server = ThreadingHTTPServer((HOST, PORT), make_handler(Cache(source), HistoryCache(source)))
    except OSError as err:
        sys.exit("Could not start on %s port %s: %s.\nIs the app already running? "
                 "If not, change PORT in solar_monitor.py." % (HOST, PORT, err.strerror))
    print("Solar monitor running at http://localhost:%s  (Ctrl+C to stop)" % PORT)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

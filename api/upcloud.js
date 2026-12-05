/*
 * Admin Cloud Server UpCloud MineIDHost: POST /api/upcloud  (halaman /admin-upcloud)
 * Membuat & mengelola server di BEBERAPA akun UpCloud milik mitra (masing-masing API token sendiri).
 * Login & kunci enkripsi SAMA dengan /admin-vultr (VULTR_ADMIN_PASSWORD, VULTR_SECRET) -> tidak perlu env baru.
 * API token mitra & password root disimpan TERENKRIPSI (AES-256-GCM) di Upstash, tidak pernah dikirim ke browser.
 *
 * Auth UpCloud: token "ucat_..." (Bearer) atau subaccount "username:password" (Basic).
 * Harga UpCloud (GET /1.3/price) dalam SEN per jam; plan tetap ditagih maksimal 28 hari/bulan = 672 jam.
 */
"use strict";
const crypto = require("crypto");
const L = require("./vultr")._lib;
const { env, redis, encrypt, decrypt, clip, HOST_RE, send, readBody, safeEq, configError } = L;

const ACC_KEY = "mdh:upcloud:accounts";
const PW_KEY = "mdh:upcloud:pw";
const LOG_KEY = "mdh:upcloud:log";
const CAT_KEY = "mdh:upcloud:catalog:v2";
const TIERS = ["maxiops", "standard", "hdd"]; // hdd = Archive di API
const SESSION_HOURS = 12;
const UC = "https://api.upcloud.com/1.3";
const JAM_PER_BULAN = 672;
const r2 = (n) => Math.round(n * 100) / 100;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const CUR = { EUR: "€", USD: "$", GBP: "£", SGD: "S$" };

// ---------------------------------------------------------------- UpCloud API
function authHeader(cred) {
  const c = String(cred || "");
  if (!/^ucat_/i.test(c) && c.includes(":")) return "Basic " + Buffer.from(c).toString("base64");
  return "Bearer " + c;
}
async function uc(cred, method, path, body, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms || 15000);
  let r;
  try {
    r = await fetch(UC + path, {
      method,
      headers: { Authorization: authHeader(cred), Accept: "application/json", "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctl.signal
    });
  } catch (e) {
    throw new Error(e.name === "AbortError" ? "UpCloud tidak menjawab (timeout)." : "UpCloud tidak bisa dihubungi.");
  } finally { clearTimeout(t); }
  if (r.status === 204) return {};
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const er = (j && j.error) || {};
    const code = er.error_code || "";
    let msg = er.error_message || j.title || j.detail || ("HTTP " + r.status);
    if (r.status === 401) msg = "API token ditolak (salah, kedaluwarsa, atau dihapus). Kalau memakai subaccount, pastikan akses API sudah diaktifkan.";
    else if (r.status === 403 && /ip/i.test(msg + code)) msg = "IP server website ditolak. Saat membuat token, isi Allowed IP 0.0.0.0/0 dan ::/0.";
    else if (code === "INSUFFICIENT_CREDITS") msg = "Saldo akun UpCloud ini tidak cukup.";
    else if (code === "SERVER_STATE_ILLEGAL") msg = "Status server tidak cocok untuk aksi ini (misalnya server masih menyala/sedang proses). Tunggu sebentar lalu coba lagi.";
    else if (code === "TRIAL_PLAN" || /trial/i.test(msg)) msg = "Akun UpCloud masih trial: " + msg;
    const e = new Error(msg); e.status = r.status; e.code = code; throw e;
  }
  return j;
}

// ---------------------------------------------------------------- akun mitra
async function accounts() {
  const raw = (await redis(["HGETALL", ACC_KEY])) || [];
  const out = [];
  for (let i = 0; i < raw.length; i += 2) { try { out.push(decrypt(raw[i + 1])); } catch (e) { /* lewati */ } }
  return out.sort((a, b) => a.nama.localeCompare(b.nama));
}
async function account(id) {
  const raw = await redis(["HGET", ACC_KEY, String(id || "")]);
  return raw ? decrypt(raw) : null;
}
const safeAcc = (a) => ({ id: a.id, nama: a.nama, mitra: a.mitra || "", catatan: a.catatan || "", aktif: a.aktif !== false, keyAkhir: String(a.token).slice(-4), jenisKey: /^ucat_/i.test(a.token) ? "token" : "subaccount", dibuat: a.dibuat, tanggal: a.tanggal || "" });

// harga plan per zona (bulanan, mata uang akun)
function planPrice(cat, plan, zone) {
  const z = cat.harga[zone] || {};
  return z[plan] != null ? z[plan] : null;
}
// Biaya bulanan LENGKAP satu server = plan + storage yang ditagih + IPv4 yang ditagih.
//  - Starter/Premium: disk utama sebesar kuota plan sudah termasuk; kelebihan ukuran & disk tambahan ditagih; 1 IPv4 termasuk.
//  - Cloud Native: semua storage & semua IPv4 publik ditagih (IPv6 gratis).
function costOf(cat, s, det, ips) {
  const base = planPrice(cat, s.plan, s.zone);
  if (base == null) return { total: null, plan: null, storage: 0, ipv4: 0, disk: 0, lengkap: false };
  const p = cat.plans.find((x) => x.id === s.plan);
  const cn = (p && p.tipe === "cloudnative") || /^CLOUDNATIVE-/i.test(s.plan);
  const stPrice = cat.storage[s.zone] || {};
  const disks = det ? ((det.storage_devices && det.storage_devices.storage_device) || []).filter((x) => !x.type || x.type === "disk") : [];
  const boot = disks.find((x) => x.boot_disk === "1" || x.boot_disk === 1) || disks[0];
  let storage = 0, disk = 0, lengkap = !!det;
  disks.forEach((x) => {
    const size = Number(x.storage_size) || 0;
    disk += size;
    const tier = x.storage_tier || (p && p.tier) || "maxiops";
    const harga = stPrice[tier];
    const ditagih = cn ? size : x === boot ? Math.max(0, size - ((p && p.disk) || 0)) : size;
    if (ditagih > 0) { if (harga == null) lengkap = false; else storage += ditagih * harga; }
  });
  const v4 = (ips || []).filter((i) => i.server === s.uuid && i.access === "public" && i.family === "IPv4").length;
  const ipBayar = cn ? v4 : Math.max(0, v4 - 1);
  const ipv4 = ipBayar * ((cat.ipv4 || {})[s.zone] || 0);
  return { total: r2(base + storage + ipv4), plan: base, storage: r2(storage), ipv4: r2(ipv4), disk, lengkap };
}
async function serverDetails(a, servers) {
  const dets = await Promise.all(servers.map((s) => uc(a.token, "GET", "/server/" + encodeURIComponent(s.uuid), null, 10000).then((d) => d.server || null, () => null)));
  // kalau detail server tidak menyebut tier disk, ambil dari data storage-nya
  await Promise.all(dets.filter(Boolean).flatMap((d) => ((d.storage_devices && d.storage_devices.storage_device) || [])
    .filter((x) => (!x.type || x.type === "disk") && !x.storage_tier && x.storage)
    .map((x) => uc(a.token, "GET", "/storage/" + encodeURIComponent(x.storage), null, 8000).then((r) => { x.storage_tier = r.storage && r.storage.tier; }, () => {}))));
  return dets;
}
async function listIps(a) {
  return uc(a.token, "GET", "/ip_address").then((j) => (j.ip_addresses && j.ip_addresses.ip_address) || [], () => []);
}
async function listServers(a) {
  const j = await uc(a.token, "GET", "/server");
  return (j.servers && j.servers.server) || [];
}

// Saldo = credits akun UpCloud (sen -> satuan mata uang). Biaya/bulan = jumlah harga plan penuh semua server (672 jam).
async function accountInfo(a) {
  try {
    const [j, servers, cat, ips] = await Promise.all([uc(a.token, "GET", "/account"), listServers(a), catalog(false, a), listIps(a)]);
    const dets = await serverDetails(a, servers);
    const acc = j.account || {};
    let currency = "EUR";
    try { const d = await uc(a.token, "GET", "/account/details", null, 6000); currency = (d.account && d.account.currency) || currency; } catch (e) { /* tetap EUR */ }
    const saldo = r2((Number(acc.credits) || 0) / 100);
    const server = servers.map((s, i) => { const c = costOf(cat, s, dets[i], ips); return { label: s.title, plan: s.plan, zone: s.zone, biaya: c.total, rinci: c }; });
    const bulanan = r2(server.reduce((t, s) => t + (s.biaya || 0), 0));
    return {
      ok: true, username: acc.username || "", currency, simbol: CUR[currency] || currency + " ",
      kredit: saldo, bulanan, sisaSetelah: r2(saldo - bulanan), jumlahServer: servers.length,
      server, tanpaHarga: server.filter((s) => s.biaya == null).map((s) => s.plan)
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------------------------------------------------------------- katalog (zona, plan, harga, template OS) cache 6 jam
// 3 kelompok paket UpCloud: Starter (DEV-), Premium (Balanced / High CPU / High Memory), Cloud Native (storage terpisah)
function kategori(name) {
  const n = String(name).toUpperCase();
  if (n.startsWith("DEV-")) return { tipe: "starter", sub: "" };
  if (n.startsWith("CLOUDNATIVE-")) return { tipe: "cloudnative", sub: "" };
  if (n.startsWith("GPU-")) return { tipe: "gpu", sub: "" };
  if (n.startsWith("HICPU-")) return { tipe: "premium", sub: "hicpu" };
  if (n.startsWith("HIMEM-")) return { tipe: "premium", sub: "himem" };
  return { tipe: "premium", sub: "balanced" };
}
// biaya bulanan server Cloud Native = plan + storage (GB x harga tier) + 1 IPv4 publik
function cnCost(cat, zone, planId, size, tier) {
  const base = planPrice(cat, planId, zone);
  const st = (cat.storage[zone] || {})[tier];
  if (base == null || st == null) return null;
  return r2(base + size * st + ((cat.ipv4 || {})[zone] || 0));
}
async function catalog(force, viaAcc) {
  if (!force) {
    const c = await redis(["GET", CAT_KEY]);
    if (c) return JSON.parse(c);
  }
  const a = viaAcc || (await accounts()).find((x) => x.aktif !== false);
  if (!a) return { zones: [], plans: [], templates: [], harga: {}, waktu: 0 };
  const [z, p, t, pr] = await Promise.all([
    uc(a.token, "GET", "/zone"),
    uc(a.token, "GET", "/plan"),
    uc(a.token, "GET", "/storage/template"),
    uc(a.token, "GET", "/price")
  ]);
  const harga = {}, storage = {}, ipv4 = {};
  const bln = (o) => Number(o.price) * JAM_PER_BULAN / 100 / (Number(o.amount) || 1);
  ((pr.prices && pr.prices.zone) || []).forEach((zone) => {
    const m = {}, st = {};
    Object.keys(zone).forEach((k) => {
      if (k.startsWith("server_plan_") && zone[k] && zone[k].price != null) m[k.slice(12)] = r2(bln(zone[k]));
    });
    TIERS.forEach((t) => { const o = zone["storage_" + t]; if (o && o.price != null) st[t] = Math.round(bln(o) * 10000) / 10000; });
    harga[zone.name] = m; storage[zone.name] = st;
    if (zone.ipv4_address && zone.ipv4_address.price != null) ipv4[zone.name] = r2(bln(zone.ipv4_address));
  });
  const cat = {
    zones: ((z.zones && z.zones.zone) || []).filter((x) => x.public !== "no").map((x) => ({ id: x.id, nama: x.description || x.id })),
    plans: ((p.plans && p.plans.plan) || []).map((x) => ({
      id: x.name, tipe: kategori(x.name).tipe, sub: kategori(x.name).sub, vcpu: Number(x.core_number) || 0, ram: Number(x.memory_amount) || 0,
      disk: Number(x.storage_size) || 0, tier: x.storage_tier || "maxiops", bw: Number(x.public_traffic_out) || 0,
      gpu: x.gpu_amount ? x.gpu_amount + "× " + (x.gpu_model || "GPU") : ""
    })),
    templates: ((t.storages && t.storages.storage) || []).map((x) => ({ id: x.uuid, nama: x.title, jenis: x.template_type || "native" })),
    harga, storage, ipv4,
    waktu: Date.now()
  };
  await redis(["SET", CAT_KEY, JSON.stringify(cat), "EX", 21600]);
  return cat;
}

// ---------------------------------------------------------------- daftar server
async function serversOf(a, cat) {
  const [servers, ips] = await Promise.all([listServers(a), listIps(a)]);
  const dets = await serverDetails(a, servers);
  const byPlan = {};
  cat.plans.forEach((p) => { byPlan[p.id] = p; });
  return servers.map((s, idx) => {
    const c = costOf(cat, s, dets[idx], ips);
    const mine = ips.filter((i) => i.server === s.uuid && i.access === "public");
    const v4 = mine.find((i) => i.family === "IPv4" && i.floating !== "yes");
    const v6 = mine.find((i) => i.family === "IPv6");
    const p = byPlan[s.plan];
    return {
      id: s.uuid, akun: a.id, akunNama: a.nama, label: s.title, hostname: s.hostname, ip: v4 ? v4.address : "", ipv6: v6 ? v6.address : "",
      zone: s.zone, plan: s.plan, vcpu: Number(s.core_number) || (p && p.vcpu) || 0, ram: Number(s.memory_amount) || (p && p.ram) || 0, disk: c.disk || (p ? p.disk : 0),
      state: s.state, biaya: c.total, rinci: c, dibuat: s.created ? new Date(Number(s.created) * 1000).toISOString() : "",
      tag: ((s.tags && s.tags.tag) || []).join(", ")
    };
  });
}
async function waitState(a, id, want, maxMs) {
  const end = Date.now() + maxMs;
  for (;;) {
    const d = await uc(a.token, "GET", "/server/" + encodeURIComponent(id));
    const st = d.server && d.server.state;
    if (st === want) return d.server;
    if (Date.now() > end) { const e = new Error("Server belum berstatus " + want + " (sekarang " + st + "). Tunggu sebentar lalu coba lagi."); e.status = 409; throw e; }
    await sleep(2500);
  }
}
async function stopAndWait(a, id, maxMs) {
  const d = await uc(a.token, "GET", "/server/" + encodeURIComponent(id));
  const st = d.server && d.server.state;
  if (st === "stopped") return d.server;
  if (st === "started") await uc(a.token, "POST", "/server/" + encodeURIComponent(id) + "/stop", { stop_server: { stop_type: "soft", timeout: "30" } });
  return waitState(a, id, "stopped", maxMs);
}

// ---------------------------------------------------------------- login root dgn password untuk template cloud-init
// Template cloud-init UpCloud wajib SSH key. Kalau admin tidak memberi key, dibuat key sekali pakai (private key dibuang),
// lalu password root dipasang lewat user_data supaya bisa login root pakai password seperti di Vultr.
function throwawaySshKey() {
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const str = (b) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
  return "ssh-ed25519 " + Buffer.concat([str(Buffer.from("ssh-ed25519")), str(raw)]).toString("base64") + " mineidhost-sekali-pakai";
}
function genPassword() {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const b = crypto.randomBytes(20);
  let s = "";
  for (let i = 0; i < 20; i++) s += abc[b[i] % abc.length];
  return s;
}
function cloudConfig(pw) {
  return [
    "#cloud-config",
    "ssh_pwauth: true",
    "disable_root: false",
    "write_files:",
    "  - path: /etc/ssh/sshd_config.d/00-mineidhost.conf",
    "    content: |",
    "      PermitRootLogin yes",
    "      PasswordAuthentication yes",
    "runcmd:",
    "  - echo 'root:" + pw + "' | chpasswd",
    "  - sed -i 's/^#\\?PermitRootLogin.*/PermitRootLogin yes/; s/^#\\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config",
    "  - systemctl restart ssh || systemctl restart sshd || service ssh restart || true",
    ""
  ].join("\n");
}

// ---------------------------------------------------------------- log & sesi (cookie sendiri, kunci sama dengan Vultr)
async function log(oleh, aksi, detail) {
  try {
    await redis(["LPUSH", LOG_KEY, encrypt({ waktu: Date.now(), oleh, aksi, detail })]);
    await redis(["LTRIM", LOG_KEY, 0, 499]);
  } catch (e) { /* log tidak boleh menggagalkan aksi */ }
}
const sigKey = () => crypto.createHash("sha256").update("upcloud-sess:" + env("VULTR_SECRET")).digest();
function makeToken(user) {
  const payload = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + SESSION_HOURS * 3600e3 })).toString("base64url");
  return payload + "." + crypto.createHmac("sha256", sigKey()).update(payload).digest("base64url");
}
function readToken(req) {
  const m = /(?:^|;\s*)mdh_upcloud=([^;]+)/.exec(req.headers.cookie || "");
  if (!m) return null;
  const [payload, sig] = m[1].split(".");
  if (!payload || !sig) return null;
  const want = crypto.createHmac("sha256", sigKey()).update(payload).digest("base64url");
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  try { const p = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); return p.exp > Date.now() ? p : null; } catch (e) { return null; }
}
function setCookie(res, value, maxAge) {
  res.setHeader("Set-Cookie", `mdh_upcloud=${value}; Path=/api/upcloud; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`);
}
const enc = encodeURIComponent;

// ---------------------------------------------------------------- handler
module.exports = async (req, res) => {
  if (req.method !== "POST") return send(res, 404, { ok: false });
  const origin = req.headers.origin || "";
  if (origin && !/^https:\/\/(www\.)?mineidhost\.com$/.test(origin) && !/\.vercel\.app$/.test(origin)) return send(res, 403, { ok: false, error: "origin" });
  const cfgErr = configError();
  if (cfgErr) return send(res, 503, { ok: false, error: cfgErr });

  let b;
  try { b = await readBody(req); } catch (e) { return send(res, 400, { ok: false, error: "Data tidak valid" }); }

  try {
    if (b.action === "login") {
      const ip = String(req.headers["x-forwarded-for"] || "?").split(",")[0].trim();
      const rk = "mdh:upcloud:login:" + crypto.createHash("sha256").update(ip).digest("hex").slice(0, 16);
      const n = await redis(["INCR", rk]);
      if (n === 1) await redis(["EXPIRE", rk, 900]);
      if (n > 6) return send(res, 429, { ok: false, error: "Terlalu banyak percobaan. Coba lagi 15 menit lagi." });
      if (!safeEq(b.password, env("VULTR_ADMIN_PASSWORD"))) return send(res, 401, { ok: false, error: "Password salah." });
      await redis(["DEL", rk]);
      const user = clip(b.user, 20) || "admin";
      setCookie(res, makeToken(user), SESSION_HOURS * 3600);
      return send(res, 200, { ok: true, user });
    }
    if (b.action === "logout") { setCookie(res, "", 0); return send(res, 200, { ok: true }); }
    const s = readToken(req);
    if (!s) return send(res, 401, { ok: false, error: "Silakan login." });
    const oleh = s.u;
    const needAcc = async () => {
      const a = await account(b.akun);
      if (!a) { const e = new Error("Akun tidak ditemukan."); e.status = 404; throw e; }
      return a;
    };

    switch (b.action) {
      case "me": return send(res, 200, { ok: true, user: oleh });

      // ---------- akun mitra
      case "accounts": {
        const all = await accounts();
        const info = await Promise.all(all.map((a) => (a.aktif !== false ? accountInfo(a) : Promise.resolve({ ok: false, error: "nonaktif" }))));
        return send(res, 200, { ok: true, accounts: all.map((a, i) => Object.assign(safeAcc(a), { info: info[i] })) });
      }
      case "account_save": {
        const nama = clip(b.nama, 60);
        if (!nama) return send(res, 400, { ok: false, error: "Nama akun wajib diisi." });
        const old = b.id ? await account(b.id) : null;
        if (b.id && !old) return send(res, 404, { ok: false, error: "Akun tidak ditemukan." });
        const token = String(b.token || "").trim().slice(0, 300) || (old && old.token);
        if (!token || !(/^ucat_[A-Za-z0-9_-]{10,}$/.test(token) || /^[^:\s]{2,}:\S{4,}$/.test(token))) {
          return send(res, 400, { ok: false, error: "API token UpCloud tidak valid. Tempel token yang diawali ucat_ (atau username:password subaccount API)." });
        }
        const tanggal = /^\d{4}-\d{2}-\d{2}$/.test(String(b.tanggal || "")) ? String(b.tanggal) : (old && old.tanggal) || "";
        const a = Object.assign({}, old || { id: crypto.randomBytes(6).toString("hex"), dibuat: Date.now() }, {
          nama, mitra: clip(b.mitra, 80), catatan: clip(b.catatan, 300), aktif: b.aktif !== false, token, tanggal, diubah: Date.now(), diubahOleh: oleh
        });
        const info = await accountInfo(a); // pastikan token berfungsi sebelum disimpan
        if (!info.ok) return send(res, 400, { ok: false, error: "Tidak tersimpan: " + info.error });
        await redis(["HSET", ACC_KEY, a.id, encrypt(a)]);
        await log(oleh, old ? "ubah akun" : "tambah akun", nama + (info.username ? " (" + info.username + ")" : ""));
        return send(res, 200, { ok: true, account: Object.assign(safeAcc(a), { info }) });
      }
      case "account_delete": {
        const a = await account(b.id);
        if (!a) return send(res, 404, { ok: false, error: "Akun tidak ditemukan." });
        await redis(["HDEL", ACC_KEY, a.id]);
        await log(oleh, "hapus akun", a.nama + " (server di UpCloud tidak ikut terhapus)");
        return send(res, 200, { ok: true });
      }

      case "catalog": return send(res, 200, Object.assign({ ok: true }, await catalog(!!b.refresh)));

      // ---------- server
      case "instances": {
        const cat = await catalog();
        const all = (await accounts()).filter((a) => a.aktif !== false && (!b.akun || a.id === b.akun));
        const results = await Promise.all(all.map((a) => serversOf(a, cat).then((l) => ({ ok: true, l }), (e) => ({ ok: false, akun: a.nama, error: e.message }))));
        const list = [], errors = [];
        results.forEach((r) => (r.ok ? list.push(...r.l) : errors.push(r.akun + ": " + r.error)));
        const raw = (await redis(["HGETALL", PW_KEY])) || [];
        const pw = {};
        for (let i = 0; i < raw.length; i += 2) { try { pw[raw[i]] = decrypt(raw[i + 1]).password; } catch (e) { /* lewati */ } }
        list.forEach((v) => { v.password = pw[v.id] || ""; });
        list.sort((x, y) => String(y.dibuat).localeCompare(String(x.dibuat)) || String(x.label).localeCompare(String(y.label)));
        return send(res, 200, { ok: true, instances: list, errors });
      }

      case "create": {
        const cat = await catalog();
        const plan = cat.plans.find((p) => p.id === b.plan);
        if (!plan) return send(res, 400, { ok: false, error: "Plan tidak dikenal." });
        if (!cat.zones.find((z) => z.id === b.zone)) return send(res, 400, { ok: false, error: "Lokasi (zone) tidak dikenal." });
        const cn = plan.tipe === "cloudnative";
        let diskSize = plan.disk || 25, tier = plan.tier;
        if (cn) {
          diskSize = Math.round(Number(b.diskSize));
          tier = String(b.tier || "");
          if (!(diskSize >= 10 && diskSize <= 4096)) return send(res, 400, { ok: false, error: "Ukuran storage Cloud Native 10–4096 GB." });
          if (!TIERS.includes(tier)) return send(res, 400, { ok: false, error: "Pilih jenis storage." });
        }
        const harga = cn ? cnCost(cat, b.zone, plan.id, diskSize, tier) : planPrice(cat, plan.id, b.zone);
        if (harga == null) return send(res, 400, { ok: false, error: cn ? "Plan atau jenis storage ini tidak tersedia di lokasi itu." : "Plan ini tidak tersedia di lokasi itu." });
        const tpl = cat.templates.find((t) => t.id === b.template);
        if (!tpl) return send(res, 400, { ok: false, error: "Sistem operasi tidak dikenal." });
        const label = clip(b.label, 60) || "mineidhost-" + b.zone;
        const hostname = clip(b.hostname, 63).toLowerCase() || label.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 63) || "mineidhost";
        if (!HOST_RE.test(hostname)) return send(res, 400, { ok: false, error: "Hostname hanya boleh huruf, angka, dan tanda minus." });

        // pilih akun: manual, atau otomatis = akun aktif yang saldonya cukup (>= 1 bulan plan) dengan saldo terbesar
        let acc, info;
        if (b.akun && b.akun !== "auto") {
          acc = await needAcc();
          info = await accountInfo(acc);
          if (!info.ok) return send(res, 400, { ok: false, error: acc.nama + ": " + info.error });
          if (info.kredit < harga && !b.paksa) {
            return send(res, 400, { ok: false, perluKonfirmasi: true, error: `Saldo ${acc.nama} ${info.simbol}${info.kredit}, kurang dari biaya 1 bulan plan ini (${info.simbol}${harga}). Centang "tetap buat" kalau yakin.` });
          }
        } else {
          const all = (await accounts()).filter((a) => a.aktif !== false);
          const infos = await Promise.all(all.map(accountInfo));
          const ok = all.map((a, i) => ({ a, info: infos[i] })).filter((x) => x.info.ok && x.info.kredit >= harga).sort((x, y) => y.info.kredit - x.info.kredit);
          if (!ok.length) return send(res, 400, { ok: false, error: `Tidak ada akun mitra aktif dengan saldo minimal ${harga} (biaya 1 bulan plan ini).` });
          acc = ok[0].a; info = ok[0].info;
        }

        const ifaces = [
          { ip_addresses: { ip_address: [{ family: "IPv4" }] }, type: "public" },
          { ip_addresses: { ip_address: [{ family: "IPv4" }] }, type: "utility" }
        ];
        if (b.ipv6 !== false) ifaces.push({ ip_addresses: { ip_address: [{ family: "IPv6" }] }, type: "public" });
        const server = {
          zone: b.zone, title: label, hostname, plan: plan.id,
          storage_devices: { storage_device: [{ action: "clone", storage: tpl.id, title: label + " disk", size: diskSize, tier }] },
          networking: { interfaces: { interface: ifaces } },
          password_delivery: "none",
          // Auto backup (Simple Backup) default MATI; hanya aktif kalau admin memilihnya di form
          simple_backup: ["0430,dailies", "0430,weeklies", "0430,monthlies"].includes(String(b.backup)) ? String(b.backup) : "no",
          labels: { label: [{ key: "dibuat-oleh", value: "mineidhost" }] }
        };
        const userKey = String(b.sshPublic || "").trim();
        const validKey = /^(ssh-(rsa|ed25519)|ecdsa-sha2-)\S* \S+/.test(userKey) ? userKey : "";
        let password = "";
        const windows = /windows/i.test(tpl.nama);
        if (tpl.jenis === "cloud-init") {
          password = genPassword();
          server.metadata = "yes";
          server.login_user = { username: "root", ssh_keys: { ssh_key: [validKey || throwawaySshKey()] } };
          server.user_data = cloudConfig(password);
        } else {
          server.login_user = windows ? { create_password: "yes" } : { username: "root", create_password: "yes" };
          if (validKey && !windows) server.login_user.ssh_keys = { ssh_key: [validKey] };
        }
        const r = await uc(acc.token, "POST", "/server", { server }, 30000);
        const v = r.server || {};
        if (!password) password = v.password || "";
        if (password) await redis(["HSET", PW_KEY, v.uuid, encrypt({ password, akun: acc.id, waktu: Date.now(), user: windows ? "Administrator" : "root" })]);
        await log(oleh, "buat server", `${label} · ${plan.id}${cn ? " + " + diskSize + " GB " + tier : ""} · backup ${server.simple_backup === "no" ? "mati" : server.simple_backup.split(",")[1]} · ${b.zone} · ${tpl.nama} · akun ${acc.nama}`);
        return send(res, 200, {
          ok: true, akun: acc.nama, otomatis: !b.akun || b.akun === "auto", password, user: windows ? "Administrator" : "root", cloudInit: tpl.jenis === "cloud-init",
          instance: { id: v.uuid, label, zone: b.zone, plan: plan.id }
        });
      }

      case "power": {
        const a = await needAcc();
        const id = enc(String(b.id || ""));
        if (b.aksi === "start") await uc(a.token, "POST", "/server/" + id + "/start");
        else if (b.aksi === "stop") await uc(a.token, "POST", "/server/" + id + "/stop", { stop_server: { stop_type: "soft", timeout: "60" } });
        else if (b.aksi === "reboot") await uc(a.token, "POST", "/server/" + id + "/restart", { restart_server: { stop_type: "soft", timeout: "60", timeout_action: "destroy" } });
        else return send(res, 400, { ok: false, error: "Aksi tidak dikenal." });
        await log(oleh, b.aksi + " server", (b.label || b.id) + " · akun " + a.nama);
        return send(res, 200, { ok: true });
      }

      // ---------- upgrade: plan lebih besar di zona yang sama (disk tidak bisa mengecil, jadi hanya plan dengan disk >= sekarang)
      case "upgrades": {
        const a = await needAcc();
        const [cat, info, d] = await Promise.all([catalog(), accountInfo(a), uc(a.token, "GET", "/server/" + enc(String(b.id || "")))]);
        const sv = d.server || {};
        const disk = Math.max(0, ...(((sv.storage_devices && sv.storage_devices.storage_device) || []).map((x) => Number(x.storage_size) || 0)));
        const now = cat.plans.find((p) => p.id === sv.plan) || null;
        const nowCost = planPrice(cat, sv.plan, sv.zone) || 0;
        const cnNow = now ? now.tipe === "cloudnative" : false;
        const plans = cat.plans
          .filter((p) => p.id !== sv.plan && planPrice(cat, p.id, sv.zone) != null && p.tipe !== "gpu" &&
            (cnNow ? p.tipe === "cloudnative" : p.tipe !== "cloudnative" && p.disk >= disk) &&
            (!now || (p.vcpu >= now.vcpu && p.ram >= now.ram && (p.vcpu > now.vcpu || p.ram > now.ram || p.disk > now.disk))))
          .map((p) => Object.assign({}, p, { bulanan: planPrice(cat, p.id, sv.zone) }))
          .filter((p) => p.bulanan > nowCost)
          .sort((x, y) => x.bulanan - y.bulanan || x.ram - y.ram);
        return send(res, 200, { ok: true, sekarang: now && Object.assign({}, now, { bulanan: nowCost }), disk, state: sv.state, plans, kredit: info.ok ? info.kredit : null, simbol: info.ok ? info.simbol : "€" });
      }
      case "upgrade": {
        const a = await needAcc();
        const cat = await catalog();
        const id = String(b.id || "");
        const target = cat.plans.find((p) => p.id === b.plan);
        if (!target) return send(res, 400, { ok: false, error: "Pilih paket tujuan." });
        const d0 = await uc(a.token, "GET", "/server/" + enc(id));
        if (planPrice(cat, target.id, d0.server.zone) == null) return send(res, 400, { ok: false, error: "Paket itu tidak tersedia di lokasi server ini." });
        const wasOn = d0.server.state === "started";
        const sv = await stopAndWait(a, id, 40000);                        // UpCloud: ganti plan harus saat server mati
        await uc(a.token, "PUT", "/server/" + enc(id), { server: { plan: target.id } });
        let catatan = "";
        const disks = (sv.storage_devices && sv.storage_devices.storage_device) || [];
        const boot = disks.find((x) => x.boot_disk === "1" || x.boot_disk === 1) || disks[0];
        if (boot && target.tipe !== "cloudnative" && target.disk > Number(boot.storage_size)) {
          try {
            await uc(a.token, "PUT", "/storage/" + enc(boot.storage), { storage: { size: target.disk } });
            try { await uc(a.token, "POST", "/storage/" + enc(boot.storage) + "/resize"); }
            catch (e) { catatan = " Disk sudah " + target.disk + " GB, tapi partisi belum diperbesar otomatis (" + e.message + ")."; }
          } catch (e) { catatan = " Plan sudah naik, tapi disk gagal diperbesar: " + e.message; }
        }
        if (wasOn) { try { await uc(a.token, "POST", "/server/" + enc(id) + "/start"); } catch (e) { catatan += " Server belum menyala lagi, klik Start."; } }
        await log(oleh, "upgrade server", (b.label || id) + " · " + (sv.plan || "?") + " → " + target.id + " · akun " + a.nama);
        return send(res, 200, { ok: true, catatan: catatan.trim() });
      }

      case "delete": {
        const a = await needAcc();
        if (!b.label || String(b.konfirmasi || "") !== String(b.label)) return send(res, 400, { ok: false, error: "Ketik label server persis untuk konfirmasi hapus." });
        const id = String(b.id || "");
        const d = await uc(a.token, "GET", "/server/" + enc(id));
        if (d.server.state === "started") await uc(a.token, "POST", "/server/" + enc(id) + "/stop", { stop_server: { stop_type: "hard" } });
        if (d.server.state !== "stopped") await waitState(a, id, "stopped", 40000);
        await uc(a.token, "DELETE", "/server/" + enc(id) + "?storages=1&backups=delete");
        await redis(["HDEL", PW_KEY, id]);
        await log(oleh, "HAPUS server", b.label + " · " + (b.ip || "") + " · akun " + a.nama);
        return send(res, 200, { ok: true });
      }

      case "set_password": {
        const a = await needAcc();
        const pass = String(b.password || "").slice(0, 200);
        if (!pass) { await redis(["HDEL", PW_KEY, String(b.id)]); await log(oleh, "hapus password", String(b.label || b.id)); return send(res, 200, { ok: true }); }
        await redis(["HSET", PW_KEY, String(b.id), encrypt({ password: pass, akun: a.id, waktu: Date.now(), manual: true })]);
        await log(oleh, "ubah password", String(b.label || b.id));
        return send(res, 200, { ok: true });
      }

      case "log": {
        const raw = (await redis(["LRANGE", LOG_KEY, 0, 199])) || [];
        return send(res, 200, { ok: true, log: raw.map((x) => { try { return decrypt(x); } catch (e) { return null; } }).filter(Boolean) });
      }

      default: return send(res, 400, { ok: false, error: "action" });
    }
  } catch (e) {
    console.error("[upcloud]", e.message);
    return send(res, e.status && e.status < 500 ? 400 : 502, { ok: false, error: e.message || "Kesalahan server." });
  }
};
module.exports._test = { throwawaySshKey, cloudConfig, kategori, authHeader };

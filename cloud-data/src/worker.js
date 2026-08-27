// Kenan Metal - Homojen veri depolama worker'i (SMB paylasimindaki
// data.json'in yerini alan, Cloudflare D1 tabanli tek-satirlik uygulama
// durumu + tek-sahiplik (holder) mekanizmasi).
//
// Bu worker, Homojen'in AYRI olan guncelleme worker'indan (kenan-metal-
// homojen-updates, R2 tabanli, installer dagitir) BAGIMSIZDIR — bu worker
// sadece uygulama VERISINI (homojenizasyon takip verisi) saklar.
//
// Tum route'lar Authorization: Bearer <UPLOAD_TOKEN> ister. Homojen'de
// kullanici girisi/rol sistemi YOK — tek paylasilan token yeterli, cunku
// uygulamaya ayni anda tek bir PC'nin baglanmasi zaten "holder" mekanizmasi
// ile garanti ediliyor (sonradan acan onceki sahibi devre disi birakir).
//
// Route'lar:
//   GET  /api/state          -> {payload, version, updatedAt}
//   POST /api/state          -> {payload, expectedVersion, username, hostname}
//                                optimistic concurrency; version uyusmazsa 409
//   POST /api/holder/claim   -> {holderId, username, hostname} - kosulsuz devralir
//   POST /api/holder/check   -> {holderId} - hala sahip mi kontrolu

const encoder = new TextEncoder();

const MAX_APP_STATE_BACKUPS = 30;
const APP_STATE_BACKUP_MIN_INTERVAL_MS = 5 * 60 * 1000;
const MAX_APP_STATE_BYTES = 10 * 1024 * 1024;

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch (error) {
      console.error("unhandled_error", (error && error.stack) || String(error));
      return json({ error: "internal_error" }, 500);
    }
  },
};

async function handleRequest(request, env) {
  const url = new URL(request.url);

  if (url.pathname === "/api/state" && request.method === "GET") {
    return getAppState(request, env);
  }
  if (url.pathname === "/api/state" && request.method === "POST") {
    return saveAppState(request, env);
  }
  if (url.pathname === "/api/holder/claim" && request.method === "POST") {
    return claimHolder(request, env);
  }
  if (url.pathname === "/api/holder/check" && request.method === "POST") {
    return checkHolder(request, env);
  }
  return json({ error: "not_found" }, 404);
}

async function requireUploadAuth(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  return secureEqual(authorization, `Bearer ${env.UPLOAD_TOKEN || ""}`);
}

function makeStamp(date) {
  const pad = n => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

async function getAppState(request, env) {
  if (!(await requireUploadAuth(request, env))) return json({ error: "unauthorized" }, 401);
  const record = await env.DB.prepare(
    "SELECT payload, version, updated_at FROM app_state WHERE id = 1"
  ).first();
  if (!record) return json({ payload: null, version: 0, updatedAt: null });
  return json({ payload: JSON.parse(record.payload), version: record.version, updatedAt: record.updated_at });
}

async function saveAppState(request, env) {
  if (!(await requireUploadAuth(request, env))) return json({ error: "unauthorized" }, 401);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const { payload, expectedVersion, username, hostname } = body || {};
  if (payload === undefined || typeof expectedVersion !== "number") {
    return json({ error: "invalid_payload" }, 400);
  }
  const payloadText = JSON.stringify(payload);
  if (payloadText.length > MAX_APP_STATE_BYTES) {
    return json({ error: "payload_too_large" }, 413);
  }

  const nowIso = new Date().toISOString();
  const current = await env.DB.prepare("SELECT version FROM app_state WHERE id = 1").first();
  const currentVersion = current ? current.version : 0;
  if (currentVersion !== expectedVersion) {
    return json({ error: "version_conflict", currentVersion }, 409);
  }

  const nextVersion = currentVersion + 1;
  const updateResult = await env.DB.prepare(`
    INSERT INTO app_state (id, payload, version, updated_at, updated_by_username, updated_by_hostname)
    VALUES (1, ?1, 1, ?2, ?3, ?4)
    ON CONFLICT(id) DO UPDATE SET
      payload = excluded.payload,
      version = ?5,
      updated_at = excluded.updated_at,
      updated_by_username = excluded.updated_by_username,
      updated_by_hostname = excluded.updated_by_hostname
    WHERE app_state.version = ?6
  `).bind(payloadText, nowIso, username || null, hostname || null, nextVersion, currentVersion).run();

  if (!updateResult.meta || updateResult.meta.changes === 0) {
    return json({ error: "version_conflict", currentVersion }, 409);
  }

  await maybeCreateAppStateBackup(env, payloadText, nextVersion, username, hostname, nowIso);

  return json({ version: nextVersion, updatedAt: nowIso });
}

async function maybeCreateAppStateBackup(env, payloadText, version, username, hostname, nowIso) {
  const last = await env.DB.prepare(
    "SELECT created_at FROM app_state_backup ORDER BY id DESC LIMIT 1"
  ).first();
  if (last && last.created_at && (Date.parse(nowIso) - Date.parse(last.created_at)) < APP_STATE_BACKUP_MIN_INTERVAL_MS) {
    return;
  }
  const stamp = makeStamp(new Date(nowIso));
  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO app_state_backup (stamp, payload, version, created_at, created_by_username, created_by_hostname)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    `).bind(stamp, payloadText, version, nowIso, username || null, hostname || null),
    env.DB.prepare(`
      DELETE FROM app_state_backup WHERE id NOT IN (
        SELECT id FROM app_state_backup ORDER BY id DESC LIMIT ?1
      )
    `).bind(MAX_APP_STATE_BACKUPS),
  ]);
}

async function claimHolder(request, env) {
  if (!(await requireUploadAuth(request, env))) return json({ error: "unauthorized" }, 401);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const { holderId, username, hostname } = body || {};
  if (!holderId || typeof holderId !== "string") {
    return json({ error: "invalid_payload" }, 400);
  }

  const previous = await env.DB.prepare(
    "SELECT holder_id, username, hostname, started_at FROM instance_holder WHERE id = 1"
  ).first();

  const nowIso = new Date().toISOString();
  await env.DB.prepare(`
    UPDATE instance_holder
    SET holder_id = ?1, username = ?2, hostname = ?3, started_at = ?4, last_seen_at = ?4
    WHERE id = 1
  `).bind(holderId, username || null, hostname || null, nowIso).run();

  return json({
    ok: true,
    previousHolder: previous && previous.holder_id ? {
      username: previous.username,
      hostname: previous.hostname,
      startedAt: previous.started_at,
    } : null,
  });
}

async function checkHolder(request, env) {
  if (!(await requireUploadAuth(request, env))) return json({ error: "unauthorized" }, 401);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const { holderId } = body || {};
  if (!holderId || typeof holderId !== "string") {
    return json({ error: "invalid_payload" }, 400);
  }

  const record = await env.DB.prepare(
    "SELECT holder_id, username, hostname, started_at FROM instance_holder WHERE id = 1"
  ).first();

  const isHolder = !!record && record.holder_id === holderId;
  if (isHolder) {
    await env.DB.prepare(
      "UPDATE instance_holder SET last_seen_at = ?1 WHERE id = 1 AND holder_id = ?2"
    ).bind(new Date().toISOString(), holderId).run();
  }

  return json({
    isHolder,
    holder: record ? { username: record.username, hostname: record.hostname, startedAt: record.started_at } : null,
  });
}

async function secureEqual(left, right) {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(String(left))),
    crypto.subtle.digest("SHA-256", encoder.encode(String(right))),
  ]);
  const aa = new Uint8Array(a);
  const bb = new Uint8Array(b);
  let difference = 0;
  for (let index = 0; index < aa.length; index++) difference |= aa[index] ^ bb[index];
  return difference === 0;
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

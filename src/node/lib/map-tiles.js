"use strict";
// Podklad interaktivní mapy revíru (stejně ve WordPressu, includes/MapTiles.php): Mapy.com s API klíčem, jinak
// OpenStreetMap. Klíč zadá admin v portálu (Mapy revírů → Podklad mapy), proměnná MISTENKA_MAPY_API_KEY má
// přednost. Klíč není tajný – používá ho prohlížeč návštěvníků (dlaždice mapy); zneužití brání omezení na doménu
// v účtu developer.mapy.com. Uložený je v provozní databázi (meta mapy), testovací režim používá provozní.
const time = require("./time");
const { ApiError } = require("./validate");

const META_KEY = "mapy";
const KEY_RE = /^[A-Za-z0-9_.-]{10,200}$/;

function createMapTiles({ db, env = process.env }) {
  const stored = () => { try { return JSON.parse(db.prepare("SELECT value FROM meta WHERE key = ?").get(META_KEY)?.value || "null"); } catch { return null; } };
  const envKey = () => String(env.MISTENKA_MAPY_API_KEY || "").trim();
  const apiKey = () => envKey() || String(stored()?.apiKey || "");
  // Pro veřejnou konfiguraci (frontend).
  const tiles = () => (apiKey() ? { provider: "mapy", apiKey: apiKey() } : { provider: "osm" });
  function status() {
    const s = stored();
    return { provider: apiKey() ? "mapy" : "osm", source: envKey() ? "env" : s?.apiKey ? "portal" : null, apiKey: apiKey(), updatedAt: envKey() ? null : s?.updatedAt || null, updatedBy: envKey() ? null : s?.updatedBy || null };
  }
  // Uložení klíče; prázdný = smazat (zpět na OpenStreetMap).
  function set(actor, body = {}) {
    if (envKey()) throw new ApiError(409, "mapy_key_env", "Klíč Mapy.com je v konfiguraci serveru (MISTENKA_MAPY_API_KEY) – v portálu ho nejde změnit.");
    const value = String(body.apiKey ?? "").trim();
    if (value && !KEY_RE.test(value)) throw new ApiError(400, "invalid_mapy_key", "Klíč Mapy.com má 10–200 písmen, číslic, teček, pomlček a podtržítek – zkopírujte ho z developer.mapy.com.");
    const now = time.now().toISOString();
    const actorName = actor ? `${actor.first_name || ""} ${actor.last_name || ""}`.trim() || actor.email : "systém";
    if (value) db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(META_KEY, JSON.stringify({ apiKey: value, updatedAt: now, updatedBy: actorName }));
    else db.prepare("DELETE FROM meta WHERE key = ?").run(META_KEY);
    db.prepare("INSERT INTO audit_events (at, actor_user_id, action, target_type, target_id, detail) VALUES (?, ?, ?, 'settings', 'mapy', NULL)").run(now, actor?.id ?? null, value ? "mapy_key_changed" : "mapy_key_removed");
    return status();
  }
  return { tiles, status, set };
}

module.exports = { createMapTiles };

"use strict";
// Napojení hlášení chyb na GitHub (zakládání issues) – token a repozitář (stejně ve WordPressu, includes/GithubToken.php).
//
// Zdroj: proměnné prostředí MISTENKA_GITHUB_TOKEN / MISTENKA_GITHUB_REPO (mají přednost, v portálu je nejde změnit),
// jinak údaje zadané adminem v portálu (Hlášení chyb → Napojení na GitHub). Token je v provozní databázi jen
// zašifrovaný (meta github, klíč MISTENKA_SECRET_KEY / DATA_DIR/secret.key) a server ho nikdy nevrací.
// Testovací režim používá provozní nastavení (jde o nastavení instalace, ne o data).
const time = require("./time");
const { secretBox } = require("./mail-accounts");
const { ApiError } = require("./validate");

const TOKEN_RE = /^[A-Za-z0-9_]{20,255}$/;
const REPO_RE = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const META_KEY = "github";
// Výchozí repozitář hlášení (projekt Místenka); admin ho může přepsat, MISTENKA_GITHUB_REPO má přednost.
const DEFAULT_REPO = "sgtkingo/Mistenka";
const iso = (date) => date.toISOString();
// Přijme „vlastník/repozitář“ i celou adresu (https://github.com/vlastník/repozitář[.git]).
function normalizeRepo(value) {
  const v = String(value || "").trim().replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "").replace(/(\.git)?\/*$/i, "");
  return REPO_RE.test(v) ? v : "";
}

function createGithubToken({ db, dataDir, env = process.env, fetchImpl = (...args) => fetch(...args) }) {
  const box = secretBox(dataDir);
  const stored = () => { try { return JSON.parse(db.prepare("SELECT value FROM meta WHERE key = ?").get(META_KEY)?.value || "null"); } catch { return null; } };
  const envToken = () => String(env.MISTENKA_GITHUB_TOKEN || "");
  const envRepo = () => normalizeRepo(env.MISTENKA_GITHUB_REPO);

  function token() {
    if (envToken()) return envToken();
    const s = stored();
    try { return s?.enc ? box.decrypt(s.enc) : ""; } catch { return ""; } // jiný klíč (secret.key) – token je potřeba zadat znovu
  }
  const repo = () => envRepo() || normalizeRepo(stored()?.repo) || DEFAULT_REPO;
  function status() {
    const s = stored();
    const hasToken = Boolean(envToken() || (s?.enc && token()));
    return {
      configured: Boolean(hasToken && repo()), source: envToken() ? "env" : s?.enc ? "portal" : null, repo: repo(), repoFromEnv: Boolean(envRepo()), defaultRepo: DEFAULT_REPO,
      hasToken, unreadable: Boolean(!envToken() && s?.enc && !token()), updatedAt: s?.updatedAt || null, updatedBy: s?.updatedBy || null
    };
  }

  // Uložení: token + repozitář (bez nového tokenu jen změna repozitáře k uloženému tokenu); remove = smazání.
  function set(actor, body = {}) {
    if (envToken()) throw new ApiError(409, "github_token_env", "GitHub je nastavený v konfiguraci serveru (MISTENKA_GITHUB_TOKEN) – v portálu ho nejde změnit.");
    const now = iso(time.now());
    const actorName = actor ? `${actor.first_name || ""} ${actor.last_name || ""}`.trim() || actor.email : "systém";
    const auditEvent = (action) => db.prepare("INSERT INTO audit_events (at, actor_user_id, action, target_type, target_id, detail) VALUES (?, ?, ?, 'settings', 'github', ?)").run(now, actor?.id ?? null, action, JSON.stringify({ repo: repo() || null }));
    if (body.remove === true) {
      db.prepare("DELETE FROM meta WHERE key = ?").run(META_KEY);
      auditEvent("github_token_removed");
      return status();
    }
    const value = String(body.token ?? "").trim();
    const repoValue = String(body.repo ?? "").trim() === "" ? DEFAULT_REPO : normalizeRepo(body.repo);
    if (!repoValue) throw new ApiError(400, "invalid_github_repo", "Zadejte repozitář jako vlastník/repozitář (nebo adresu https://github.com/vlastník/repozitář).");
    if (value && !TOKEN_RE.test(value)) throw new ApiError(400, "invalid_github_token", "Token GitHubu má 20–255 písmen, číslic a podtržítek (začíná github_pat_ nebo ghp_).");
    const s = stored();
    if (!value && !(s?.enc && token())) throw new ApiError(400, "invalid_github_token", "Vložte token GitHubu.");
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .run(META_KEY, JSON.stringify({ enc: value ? box.encrypt(value) : s.enc, repo: repoValue, updatedAt: now, updatedBy: actorName }));
    auditEvent("github_token_changed");
    return status();
  }

  // Ověření: přístup k repozitáři a zapnuté issues (nic se nezakládá).
  async function verify() {
    const value = token();
    const name = repo();
    if (!value || !name) throw new ApiError(400, "github_not_configured", "GitHub není nastavený (token a repozitář).");
    let response;
    try {
      response = await fetchImpl(`https://api.github.com/repos/${name}`, { headers: { Authorization: `Bearer ${value}`, Accept: "application/vnd.github+json", "User-Agent": "mistenka" } });
    } catch {
      return { ok: false, message: "GitHub není dostupný – zkuste to později." };
    }
    if (response.status === 401) return { ok: false, message: "GitHub token odmítl – je neplatný nebo vypršel." };
    if (response.status === 403 || response.status === 404) return { ok: false, message: `Repozitář ${name} nenalezen, nebo k němu token nemá přístup.` };
    if (!response.ok) return { ok: false, message: `GitHub odpověděl chybou (HTTP ${response.status}).` };
    const data = await response.json().catch(() => ({}));
    if (data.has_issues === false) return { ok: false, message: `Repozitář ${data.full_name || name} má vypnuté issues.` };
    return { ok: true, message: `Token funguje – repozitář ${data.full_name || name}. Issue se ověří až při prvním založení (token potřebuje právo Issues: zápis).` };
  }

  return { token, repo, status, set, verify };
}

module.exports = { createGithubToken, normalizeRepo, DEFAULT_REPO };

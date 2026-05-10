// audit.js — port of scripts/probes/agent_card_audit.py to JS.
// Fetches the 5 discovery surfaces of a target service and scores them
// 0-100 on completeness/quality. Returns score + per-surface detail + todo list.

const FETCH_TIMEOUT_MS = 8000;

async function fetchWithTimeout(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      headers: {
        "user-agent": "agent-card-validator-mcp/1.0",
        accept: "application/json, text/yaml, text/html, */*",
      },
      signal: ctrl.signal,
    });
    const body = await r.text();
    return { code: r.status, body };
  } catch (e) {
    return { code: 0, body: null, error: String(e.message || e) };
  } finally {
    clearTimeout(t);
  }
}

function safeJSON(s) {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function scoreAgentCard(body) {
  if (!body) return { pts: 0, detail: { present: false } };
  const j = safeJSON(body);
  if (!j) return { pts: 0, detail: { present: true, parse_error: true } };
  const desc_len = (j.description || "").length;
  const skills = j.skills || [];
  const skill_descs = skills.map((s) => (s.description || "").length);
  const avg_skill_desc =
    skill_descs.length > 0
      ? Math.floor(skill_descs.reduce((a, b) => a + b, 0) / skill_descs.length)
      : 0;
  const examples = skills.reduce((a, s) => a + (s.examples || []).length, 0);
  const tags = skills.reduce((a, s) => a + (s.tags || []).length, 0);
  let pts = 0;
  if (desc_len >= 200) pts += 10;
  if (skills.length >= 2) pts += 5;
  if (avg_skill_desc >= 150) pts += 10;
  if (examples >= 4) pts += 5;
  if (tags >= 10) pts += 5;
  return {
    pts,
    detail: {
      present: true,
      desc_len,
      skills: skills.length,
      avg_skill_desc_len: avg_skill_desc,
      examples,
      tags,
    },
  };
}

function scoreAiPlugin(body) {
  if (!body) return { pts: 0, detail: { present: false } };
  const j = safeJSON(body);
  if (!j) return { pts: 0, detail: { present: true, parse_error: true } };
  const dh = (j.description_for_human || "").length;
  const dm = (j.description_for_model || "").length;
  let pts = 0;
  if (dh >= 80) pts += 5;
  if (dm >= 150) pts += 10;
  return {
    pts,
    detail: { present: true, description_for_human_len: dh, description_for_model_len: dm },
  };
}

function scoreOpenapi(body) {
  if (!body) return { pts: 0, detail: { present: false } };
  const paths_estimate = (body.match(/^\s\s\/[A-Za-z0-9_/{}\-]+:/gm) || []).length;
  const has_402 = body.includes("'402'") || body.includes('"402"') || /\n        402:/.test(body);
  const has_pricing = body.includes("x-pricing") || /\bprice:\s*\$?[\d.]/.test(body);
  let pts = 0;
  if (paths_estimate >= 2) pts += 5;
  if (has_402) pts += 5;
  if (has_pricing) pts += 5;
  return {
    pts,
    detail: {
      present: true,
      paths_estimate,
      has_402: !!has_402,
      has_pricing: !!has_pricing,
    },
  };
}

function buildTodo({ presence, ac, ap, oa }) {
  const todo = [];
  for (const [k, ok] of Object.entries(presence)) {
    if (!ok) todo.push(`missing surface: ${k}`);
  }
  if (ac.present && !ac.parse_error) {
    if ((ac.examples || 0) < 4)
      todo.push(`agent-card examples=${ac.examples || 0} (target ≥4)`);
    if ((ac.tags || 0) < 10)
      todo.push(`agent-card tags=${ac.tags || 0} (target ≥10)`);
    if ((ac.avg_skill_desc_len || 0) < 150)
      todo.push(`agent-card skill desc avg=${ac.avg_skill_desc_len || 0} (target ≥150)`);
    if ((ac.desc_len || 0) < 200)
      todo.push(`agent-card top-level description=${ac.desc_len || 0} (target ≥200)`);
  }
  if (ap.present && (ap.description_for_model_len || 0) < 150) {
    todo.push(
      `ai-plugin description_for_model=${ap.description_for_model_len || 0} (target ≥150)`
    );
  }
  if (oa.present) {
    if (!oa.has_402) todo.push("openapi missing 402 response docs");
    if (!oa.has_pricing) todo.push("openapi missing x-pricing / price field");
  }
  return todo;
}

export function normalizeBase(input) {
  if (!input) throw new Error("missing required field: base_url");
  let s = String(input).trim();
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  s = s.replace(/\/+$/, "");
  const u = new URL(s); // throws on invalid
  return `${u.protocol}//${u.host}`;
}

export async function auditService({ base_url } = {}) {
  const base = normalizeBase(base_url);
  const surfaces = {
    agent_card: `${base}/.well-known/agent-card.json`,
    ai_plugin: `${base}/.well-known/ai-plugin.json`,
    openapi: `${base}/openapi.yaml`,
    agent_discovery: `${base}/agent-discovery`,
    mcp: `${base}/mcp`,
  };
  const fetched = {};
  await Promise.all(
    Object.entries(surfaces).map(async ([k, u]) => {
      fetched[k] = await fetchWithTimeout(u);
    })
  );

  const presence = Object.fromEntries(
    Object.entries(fetched).map(([k, { code }]) => [k, code >= 200 && code < 300])
  );
  const presence_score = Object.values(presence).reduce((a, ok) => a + (ok ? 5 : 0), 0);

  const ac = scoreAgentCard(presence.agent_card ? fetched.agent_card.body : null);
  const ap = scoreAiPlugin(presence.ai_plugin ? fetched.ai_plugin.body : null);
  const oa = scoreOpenapi(presence.openapi ? fetched.openapi.body : null);
  const ad_pts = presence.agent_discovery ? 10 : 0;

  const score = presence_score + ac.pts + ap.pts + oa.pts + ad_pts;
  const todo = buildTodo({ presence, ac: ac.detail, ap: ap.detail, oa: oa.detail });

  return {
    base_url: base,
    score,
    presence,
    presence_score,
    sub_scores: {
      agent_card: ac.pts,
      ai_plugin: ap.pts,
      openapi: oa.pts,
      agent_discovery: ad_pts,
    },
    detail: {
      agent_card: ac.detail,
      ai_plugin: ap.detail,
      openapi: oa.detail,
    },
    todo,
    surfaces,
    audited_at: new Date().toISOString(),
  };
}

// Stricter JSON-schema validator for agent-card. Returns errors, not score.
export async function lintAgentCard({ base_url } = {}) {
  const base = normalizeBase(base_url);
  const url = `${base}/.well-known/agent-card.json`;
  const { code, body } = await fetchWithTimeout(url);
  const errors = [];
  if (code < 200 || code >= 300) {
    errors.push({ severity: "fatal", path: "$", message: `agent-card.json fetch failed (HTTP ${code})` });
    return { base_url: base, url, valid: false, errors, linted_at: new Date().toISOString() };
  }
  const j = safeJSON(body);
  if (!j) {
    errors.push({ severity: "fatal", path: "$", message: "agent-card.json is not valid JSON" });
    return { base_url: base, url, valid: false, errors, linted_at: new Date().toISOString() };
  }
  // Required top-level (per Google A2A AgentCard spec subset).
  for (const k of ["name", "description", "url", "version", "capabilities", "skills"]) {
    if (j[k] === undefined) errors.push({ severity: "error", path: `$.${k}`, message: `missing required field` });
  }
  if (typeof j.name !== "string" || j.name.length < 1)
    errors.push({ severity: "error", path: "$.name", message: "must be non-empty string" });
  if (typeof j.description === "string" && j.description.length < 80)
    errors.push({ severity: "warn", path: "$.description", message: `description=${j.description.length} (recommend ≥80)` });
  if (j.url !== undefined && typeof j.url !== "string")
    errors.push({ severity: "error", path: "$.url", message: "must be string URL" });
  if (j.skills !== undefined && !Array.isArray(j.skills))
    errors.push({ severity: "error", path: "$.skills", message: "must be array" });
  if (Array.isArray(j.skills)) {
    j.skills.forEach((s, i) => {
      const p = `$.skills[${i}]`;
      for (const k of ["id", "name", "description"]) {
        if (!s[k]) errors.push({ severity: "error", path: `${p}.${k}`, message: `missing required skill field` });
      }
      if (s.tags !== undefined && !Array.isArray(s.tags))
        errors.push({ severity: "error", path: `${p}.tags`, message: "must be array" });
      if (s.examples !== undefined && !Array.isArray(s.examples))
        errors.push({ severity: "error", path: `${p}.examples`, message: "must be array" });
      if (typeof s.description === "string" && s.description.length < 100)
        errors.push({ severity: "warn", path: `${p}.description`, message: `description=${s.description.length} (recommend ≥150)` });
    });
  }
  if (j.authentication !== undefined && typeof j.authentication !== "object")
    errors.push({ severity: "error", path: "$.authentication", message: "must be object" });
  const fatal = errors.filter((e) => e.severity === "fatal" || e.severity === "error").length;
  return {
    base_url: base,
    url,
    valid: fatal === 0,
    errors,
    summary: {
      total: errors.length,
      fatal: errors.filter((e) => e.severity === "fatal").length,
      error: errors.filter((e) => e.severity === "error").length,
      warn: errors.filter((e) => e.severity === "warn").length,
    },
    linted_at: new Date().toISOString(),
  };
}

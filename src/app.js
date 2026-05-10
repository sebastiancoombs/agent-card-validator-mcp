import { Hono } from "hono";
import { paymentMiddleware } from "x402-hono";
import { paidCallsCapture } from "./paid-calls.js";
import { unknownRouteCapture } from "./unknown-routes.js";
import { createFacilitatorConfig } from "@coinbase/x402";
import { auditService, lintAgentCard } from "./audit.js";
import { mcpHandler, mcpInfoHandler } from "./mcp.js";

import agentCard from "./static/.well-known/agent-card.json" with { type: "json" };
import mcpManifest from "./static/.well-known/mcp.json" with { type: "json" };
import aiPlugin from "./static/.well-known/ai-plugin.json" with { type: "json" };
import openapiYaml from "./static/openapi.yaml";
import agentDiscoveryHtml from "./static/agent-discovery.html";

const PAY_TO = process.env.PAY_TO_ADDRESS;
const NETWORK = process.env.X402_NETWORK || "base";
const FACILITATOR_URL = process.env.X402_FACILITATOR_URL;
const CDP_API_KEY_ID = process.env.CDP_API_KEY_ID;
const CDP_API_KEY_SECRET = process.env.CDP_API_KEY_SECRET;

const FACILITATOR =
  CDP_API_KEY_ID && CDP_API_KEY_SECRET
    ? createFacilitatorConfig(CDP_API_KEY_ID, CDP_API_KEY_SECRET)
    : FACILITATOR_URL
    ? { url: FACILITATOR_URL }
    : undefined;

const SERVICE_SLUG = "agent-card-validator-mcp";
const PRICE_BY_PATH = {
  "/v1/wellknowns/audit": 50000,
  "/v1/wellknowns/lint": 30000,
};

const app = new Hono();

app.get("/healthz", (c) =>
  c.json({
    ok: true,
    service: "agent-card-validator-mcp",
    sources: ["self-hosted scoring engine — port of agent_card_audit.py"],
  })
);

// Discovery surfaces — UNPAID. Mounted before the paywall.
app.get("/.well-known/agent-card.json", (c) => c.json(agentCard));
app.get("/.well-known/mcp.json", (c) => c.json(mcpManifest));
app.get("/.well-known/ai-plugin.json", (c) => c.json(aiPlugin));
app.get("/openapi.yaml", (c) =>
  c.text(openapiYaml, 200, { "content-type": "application/yaml" })
);
app.get("/agent-discovery", (c) => c.html(agentDiscoveryHtml));

// MCP transport — unpaid (catalog discovery).
app.get("/mcp", mcpInfoHandler);
app.post("/mcp", mcpHandler);

app.get("/", (c) =>
  c.json({
    service: "agent-card-validator-mcp",
    version: "0.1.0",
    description:
      "x402 MCP that audits + lints any service's discovery surfaces (agent-card.json, ai-plugin.json, openapi.yaml, mcp.json, agent-discovery). Pay-per-call USDC on Base — no signup, no API key. Helps agents and developers grade x402 services on completeness/quality before integration.",
    endpoints: {
      "POST /v1/wellknowns/audit": {
        price: "$0.05",
        network: NETWORK,
        purpose:
          "Score 0-100 across 5 well-knowns; returns presence + sub-scores + improvement TODO list.",
      },
      "POST /v1/wellknowns/lint": {
        price: "$0.03",
        network: NETWORK,
        purpose:
          "Strict JSON-schema validation of agent-card.json against Google A2A spec subset.",
      },
    },
    pay_to: PAY_TO || null,
    repo: "https://github.com/sebastiancoombs/agent-card-validator-mcp",
  })
);

if (PAY_TO) {
  app.use(
    paymentMiddleware(
      PAY_TO,
      {
        "POST /v1/wellknowns/audit": {
          price: "$0.05",
          network: NETWORK,
          config: {
            description:
              "Audit any x402/A2A service's discovery surfaces (agent-card, ai-plugin, openapi, agent-discovery, mcp). Returns 0-100 score + per-surface presence + sub-scores + structured improvement TODO list.",
            discoverable: true,
            inputSchema: {
              bodyType: "json",
              bodyFields: {
                base_url: {
                  type: "string",
                  description: "Service base URL (e.g. https://procure-mcp.mtree.workers.dev)",
                  example: "https://procure-mcp.mtree.workers.dev",
                },
              },
            },
            outputSchema: {
              example: {
                base_url: "https://procure-mcp.mtree.workers.dev",
                score: 95,
                presence: { agent_card: true, ai_plugin: true, openapi: true, agent_discovery: true, mcp: true },
                sub_scores: { agent_card: 35, ai_plugin: 15, openapi: 15, agent_discovery: 10 },
                todo: [],
                audited_at: "2026-05-10T10:05:00.000Z",
              },
            },
          },
        },
        "POST /v1/wellknowns/lint": {
          price: "$0.03",
          network: NETWORK,
          config: {
            description:
              "Strict JSON-schema validation of agent-card.json against Google A2A AgentCard spec subset. Returns valid:bool + structured errors (fatal/error/warn) for CI gating + scoring downgrades.",
            discoverable: true,
            inputSchema: {
              bodyType: "json",
              bodyFields: {
                base_url: {
                  type: "string",
                  description: "Service base URL (will append /.well-known/agent-card.json)",
                  example: "https://procure-mcp.mtree.workers.dev",
                },
              },
            },
            outputSchema: {
              example: {
                base_url: "https://procure-mcp.mtree.workers.dev",
                url: "https://procure-mcp.mtree.workers.dev/.well-known/agent-card.json",
                valid: true,
                errors: [],
                summary: { total: 0, fatal: 0, error: 0, warn: 0 },
                linted_at: "2026-05-10T10:05:00.000Z",
              },
            },
          },
        },
      },
      FACILITATOR
    )
  );
  app.use(paidCallsCapture({ service: SERVICE_SLUG, priceByPath: PRICE_BY_PATH }));
  console.log(
    `[startup] facilitator=${
      CDP_API_KEY_ID && CDP_API_KEY_SECRET
        ? "coinbase-cdp"
        : FACILITATOR_URL || "x402.org-default"
    }`
  );
} else {
  console.warn("[startup] PAY_TO_ADDRESS not set — running in UNPAID mode.");
}

app.post("/v1/wellknowns/audit", async (c) => {
  let body;
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }
  try {
    const out = await auditService(body || {});
    return c.json(out);
  } catch (e) {
    const status = e.status || 400;
    return c.json({ error: "audit_failed", message: String(e.message || e) }, status);
  }
});

app.post("/v1/wellknowns/lint", async (c) => {
  let body;
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }
  try {
    const out = await lintAgentCard(body || {});
    return c.json(out);
  } catch (e) {
    const status = e.status || 400;
    return c.json({ error: "lint_failed", message: String(e.message || e) }, status);
  }
});

app.use(unknownRouteCapture({ service: SERVICE_SLUG }));

export { app };
export default app;

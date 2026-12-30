# Payments Worker API Reference (Human + Agent Shared)

This specification documents the external settlement HTTP API v2 payloads, webhook signatures, and retry backoff schedules for backend engineers and partner integrators.

## Endpoints
- `POST /v2/settlements/batches` — Submit an idempotent settlement batch (`Idempotency-Key` header required, 24h replay window).
- `GET /v2/settlements/batches/:id` — Poll batch settlement state (`pending | settled | failed`).
- Webhook signature uses `HMAC-SHA256` over `${timestamp}.${rawBody}` with 5-minute replay tolerance.

# Ash API Contract Design Notes

The [endpoint inventory](endpoint-inventory.md) identifies the generated Ash contracts and the protocols
served by Phoenix controllers. This page describes the actions and their wire formats.

## Ash-Backed Endpoint Model

### Builder APIs

- Use the existing non-persisted Ash resource
  `Nixstasis.SchemaOptions.BuilderContract` for builder option and validation
  contracts. Preserve the action names and domain fields below.
- Use the existing read action `:list_schema_references` with no required
  arguments. Output items preserve the current `SchemaReference` fields:
  `schema_id`, `schema_version`, `product_name`, and `readable`.
- Use the existing read action `:options_for` with required arguments
  `schema_id` and `schema_version`, plus an optional `builder` argument that
  defaults to `alert`. The `builder` argument is the existing enum string
  `alert` or `report`. Successful output includes the
  `SchemaOptionsResponse` fields `schema_id`, `schema_version`, `builder`,
  `options`, and `load_time_ms`; each option preserves `key`, `label`,
  `value_type`, `order_index`, and `selectable`. Errors use JSON:API error documents.
- The action `:validate_builder_configuration` requires
  `builder`, `schema_id`, `schema_version`, and `selections`. Each selection
  preserves `slot_id` and `selected_key`. Output preserves `ValidationResponse`:
  `valid`, `issues`, and `cleared_slot_ids`; each issue preserves `issue_code`,
  `message`, `slot_id`, and `blocking`.

The generated routes use the report-view permission. Their action fields and schemas are published in
`packages/server/priv/static/openapi.yaml`.

| Surface                                                                              | Phoenix authorization boundary                                                | Success contract             | Error/status contract                                              |
|--------------------------------------------------------------------------------------|-------------------------------------------------------------------------------|------------------------------|--------------------------------------------------------------------|
| `GET /api/json/builder_contract/schema_references`                                   | `JsonApiPermissions` report-view policy; bearer security in generated OpenAPI | `200`, raw JSON array        | `403` JSON:API error when permission is denied                     |
| `GET /api/json/builder_contract/schemas/:schema_id/versions/:schema_version/options` | `JsonApiPermissions` report-view policy; bearer security in generated OpenAPI | `200`, raw options object    | `400` invalid query, `403` permission denied, `404` missing schema |
| `POST /api/json/builder_contract/builder_configurations/validate`                    | `JsonApiPermissions` report-view policy; bearer security in generated OpenAPI | `201`, raw validation object | `400` invalid JSON:API body, `403` permission denied               |

### Device Runtime APIs

Candidate endpoints:

- `GET /api/v1/devices`
- `POST /api/v1/devices/register`
- `POST /api/v1/devices/:device_id/heartbeat`
- `POST /api/v1/devices/:device_id/command_results`
- `GET /api/v1/devices/:device_id/command_payloads/:ref`

The device runtime is an Ash-backed implementation group, not a deferred
candidate. The contract is split into an Ash-generated surface and an unchanged
compatibility surface so the Go client does not need an unversioned migration.

#### Ash ownership and orchestration boundary

- `Nixstasis.Devices.Device` owns the persisted device resource and the existing
  `:read` and `:register` Ash actions. Registration remains a domain action rather
  than generic device creation because it validates the public schema, preserves
  the MAC identity/approval state, and issues a token only after an approved
  result.
- The generated runtime action boundary uses five explicit non-CRUD action names:
  `:list_runtime_devices`, `:register_runtime_device`, `:heartbeat`,
  `:acknowledge_command_results`, and `:fetch_command_payload`. The first two
  adapt `Device.read`/`Device.register` and `Devices` normalization; the latter
  three delegate to the existing orchestration contexts. Their Ash action inputs
  and outputs must be explicit in generated OpenAPI.
- `Nixstasis.Devices` owns registration normalization and token issuance,
  device lookup/authentication, list filter normalization, pending-command
  claiming/acknowledgement, and deferred-payload extraction.
- `Nixstasis.Monitoring` remains the heartbeat orchestrator. The heartbeat action
  delegates to it for last-seen updates, sanitized telemetry persistence,
  best-effort inventory persistence, offline-alert resolution, rule evaluation,
  and pending-command delivery. `Nixstasis.Scripts` and
  `Nixstasis.CommandAllowlists` retain command-result side effects.
- The web layer owns only transport adaptation: parsing the legacy body/query
  shape, selecting the compatibility status/error envelope, and delegating to
  the Ash/domain action. It must not reimplement authentication or workflow
  side effects in each controller.

#### Generated transport and security decision

The canonical generated target is an additive Ash JSON:API route family under
`/api/json/device_runtime/devices`. It is intentionally separate from the
operator CRUD family at `/api/json/devices`:

| Generated route                                                           | Ash/domain boundary                                                                                                 | Authentication                                                                             |
|---------------------------------------------------------------------------|---------------------------------------------------------------------------------------------------------------------|--------------------------------------------------------------------------------------------|
| `GET /api/json/device_runtime/devices`                                    | `:list_runtime_devices`, which adapts `Devices.list_devices/1` and returns normalized active-filter metadata.       | Operator bearer/device-view permission; this is not a device-runtime credential operation. |
| `POST /api/json/device_runtime/devices/register`                          | `:register_runtime_device`, which calls `Device.register` through public normalization and approved-token issuance. | No application device credential; deployment-edge protection remains separate.             |
| `POST /api/json/device_runtime/devices/{device_id}/heartbeat`             | `:heartbeat`, delegating to `Monitoring.heartbeat/2`.                                                               | `deviceBearer` HTTP bearer security.                                                       |
| `POST /api/json/device_runtime/devices/{device_id}/command_results`       | `:acknowledge_command_results`, with `Scripts` and `CommandAllowlists` ingestion.                                   | `deviceBearer` HTTP bearer security.                                                       |
| `GET /api/json/device_runtime/devices/{device_id}/command_payloads/{ref}` | `:fetch_command_payload`, backed by `Devices.get_command_payload/2`.                                                | `deviceBearer` HTTP bearer security.                                                       |

The generated family uses the Ash JSON:API media type and an explicit OpenAPI
schema for each action. POST action inputs are JSON:API `data` objects; the
compatibility wrappers continue to accept their current plain JSON objects. The
required generated inputs are `mac_address` plus `schema_definition` or legacy
`schema` for registration; `telemetry`, `connection_status`, and optional
`command_inventory` for heartbeat; and a required `results` array for command
acknowledgement. List filters are query inputs (`product`, `account_number`,
`approval_status`, `connectivity_status`, and `ipv4_address`); payload fetch uses
`device_id` and `ref` path inputs. These are generic Ash action routes, not generic
CRUD:
`list_runtime_devices` returns the logical `data` collection and normalized
`meta.active_filters`; `register_runtime_device` returns the logical registration
fields and optional token; `heartbeat` returns `data.commands` plus optional probe
and remote-access fields; `acknowledge_command_results` returns
`data.acknowledged_count`; and `fetch_command_payload` returns the raw payload
fields. Generated action routes explicitly set statuses `200`, `201`, `200`,
`202`, and `200` respectively, and use JSON:API error documents for auth,
validation, and not-found failures. The current `/api/v1` paths remain the
compatibility transport with their exact `application/json` body/status/error
behavior. Both surfaces call the same Ash/domain boundary; the Go client remains
on `/api/v1` until a separately reviewed client migration is approved.

`deviceBearer` is the route-level generated OpenAPI security scheme:
`type: http`, `scheme: bearer`, with the registration-issued device token carried only in `Authorization`. The existing `/api/json` pipeline
must dispatch these paths explicitly before its generic `JsonApiPermissions`
policy: `GET` list uses the existing operator bearer/device-view check,
`POST .../register` is an application-level public exception, and the three
runtime actions fetch the device and authenticate the bearer token. Query-string credentials are rejected. The permission
boundary sets the authenticated device with `Ash.PlugHelpers.set_actor/2` (and
context when needed) before forwarding to `AshJsonApiRouter`; the raw token is never
an action argument. It must preserve error precedence: unknown device `404`,
missing/invalid bearer token `401`, and unapproved device `403`. `security: []` in generated
OpenAPI documents the registration exception; it does not bypass the Plug. The
`/api/v1` controllers retain the same lookup and error precedence during the
transition.

**Implementation:** the explicit `device_runtime` dispatch in the existing JSON API
pipeline includes the public registration exception, operator list policy, device
lookup/bearer-token validation, `Ash.PlugHelpers.set_actor/2`, and HTTP/direct tests
for `404`/`401`/`403` precedence. The generated heartbeat orchestration action has a
200 response, heartbeat-rate-limit classification, and OpenAPI/runtime coverage.
The generated command-result acknowledgement and payload-fetch actions preserve
202/200 status and not-found/replay behavior while reusing the same branch for
command-result side effects.

Both generated and compatibility routes use the layered API limiter. Before
device authentication, requests are limited by trusted network origin plus a
finite route bucket and by a global flood ceiling; raw device IDs never allocate
pre-authentication keys. After successful device authentication, heartbeat is 30
requests per 60 seconds per device and other device runtime actions are 120
requests per 60 seconds, with separate keys per action. All five generated paths
have runtime tests and appear in the generated static artifact; the committed
`website/docs/reference/openapi/device-api.yaml` remains the compatibility reference
for `/api/v1` wrappers because its transport contract is distinct. Duplicate
hand-maintained sections are not removed when they document that compatibility
surface.

#### Current `/api/v1` compatibility contract

The following behavior is the baseline that every generated action and wrapper
must preserve at the domain/side-effect level. Every route below also passes the
pre-authentication origin-and-route limiter (default 1,000 requests per 60 seconds)
and global flood ceiling (default 50,000 requests per 60 seconds). Only successfully
authenticated device runtime actions consume the separate per-device quotas:

- **List — `GET /api/v1/devices`:** requires verified operator authentication
  and device-view permission (or the explicit local-development fallback), with
  the operator's device scope enforced before query filters. Missing authentication
  returns `401`; missing permission or malformed scope returns `403`. The route
  uses the pre-authentication origin-and-route limit and global flood ceiling,
  without a device quota. `Devices.list_devices/1` applies exact product,
  account, approval, connectivity, and `ipv4_address` filters. Connectivity is
  online when `last_seen_at` is within five minutes and offline when it is older
  or nil. Success is `200` with `{"data": [...], "meta": {"active_filters": ...}}`;
  filter values are normalized before being echoed. The route has no mutation
  side effects and returns `429` when either pre-authentication limit is exceeded.
- **Registration — `POST /api/v1/devices/register`:** the current `:api`
  pipeline has no device bearer-token requirement and uses only the
  pre-authentication origin-and-route limit and global flood ceiling, without a
  device quota.
  `schema_definition` is copied to `schema`; `schema` is the legacy alias; public
  registration requires a schema with `product`; and `ipv4_address` may be taken
  from either the direct field or `metadata.ip_address`. Registration is keyed by
  MAC and preserves operator-owned approval and remote-access settings. Following
  the enrollment security reconciliation, initial registration requires a
  client-prepared `registration_token` persisted before sending; only its hash is
  stored. Approved exchanges require that proof (or the current runtime token)
  and a distinct, pre-saved `replacement_token`. Verification, attribute updates,
  and hash rotation share a transaction. Identical committed retries return the
  replacement as `api_token` without mutation; superseded proofs cannot exchange
  again. Pending devices have no runtime API token. Success remains `201`.
  Invalid schema or required new credentials are `422`, invalid proof is `403`,
  and exceeding either pre-authentication limit is `429`.
- **Heartbeat — `POST /api/v1/devices/:device_id/heartbeat`:** the controller
  fetches the device before authenticating the `Authorization` bearer token;
  approved devices require a secure token match. After successful device
  authentication, the route is limited to 30 requests per 60 seconds per device,
  in addition to the pre-authentication limits. A successful `200` response
  contains `data.commands` and may contain the
  server-owned `command_inventory_probe` and the FRPS `remote_access_token`.
  Telemetry is sanitized so top-level and nested `command_inventory` do not enter
  the telemetry event; inventory is persisted separately and malformed inventory
  is best effort. The heartbeat updates last-seen state, resolves offline alerts,
  evaluates rules, and claims at most 50 queued pending commands in FIFO order.
  Failure classes are `404` device-not-found, `401` missing/invalid key, `403`
  unapproved device, `422` heartbeat failure, and `429` rate limit.
- **Command results — `POST /api/v1/devices/:device_id/command_results`:** the
  request requires a list under `results`; success is `202` with
  `data.acknowledged_count`. Scripts and command-policy consumers ingest results
  before matching pending commands are acknowledged. Unknown or non-matching
  command IDs are ignored. A repeated ID currently re-reads an already-acked
  pending command, merges the result again, and increments the acknowledgement
  count; this is the observed compatibility behavior, not an idempotency guarantee.
  Missing/invalid keys, unknown devices, and unapproved devices retain
  `401`/`404`/`403`; a non-list body is `400`. The current controller has no
  reachable `422` processing-error branch for a list input, so the generated action must not
  invent one or silently change replay behavior; any future hardening requires an
  explicit versioned contract decision. After successful device authentication,
  the route has a separate 120-requests-per-60-seconds per-device command-result
  quota. Exceeding that quota or either pre-authentication limit returns `429`.
- **Deferred payload — `GET /api/v1/devices/:device_id/command_payloads/:ref`:**
  lookup and bearer-token authentication use the same precedence. After
  successful device authentication, a separate command-payload quota allows 120
  requests per 60 seconds per device, in addition to the pre-authentication
  limits. Success is `200` with the raw `{content_type, name, data}` payload;
  missing device or payload is `404`, missing/invalid key is `401`, and an
  unapproved device is `403`. Fetching a payload has no command acknowledgement
  side effect; rate limiting returns `429`.

The required baseline is covered by the server controller/domain tests and the
Go transport tests before each conversion group. Source references are the five
routes in `packages/server/lib/nixstasis_web/router.ex`,
`DeviceController`, `HeartbeatController`, `DeviceCommandController`,
`Nixstasis.Devices`, `Nixstasis.Monitoring`,
`packages/client/internal/transport/client.go`, and the focused tests under
`packages/server/test/nixstasis_web/controllers/` plus
`packages/client/internal/transport/`.

### Report Result API

Current route:

- `GET /api/v1/reports/:id/results`

This route is deferred for Ash migration. Reports currently need LiveView preview
behavior, while a future export or external reporting consumer may justify an
Ash-backed action. Do not add `CustomReport.results` in this feature without an
approved external contract. Keep the current `{fields, rows}` shape,
not-found/result-unavailable behavior, bespoke OpenAPI, and a baseline controller
test visible for that future decision.

### Existing Ash JSON:API Resources

These route groups remain generated Ash resource APIs under `/api/json`:

- `devices`
- `pending_commands`
- `alerts`
- `alert_rules`
- `telemetry_events`
- `custom_reports`
- `system_settings`

The existing resource groups are not rewritten as part of the device migration,
but their inventory, authorization, generated/static OpenAPI, and route-test
evidence must remain reconciled. The six script persistence resources remain
Ash-owned for the LiveView workbench, but their generic JSON:API routes are
intentionally absent. The workbench calls the domain directly, and generic CRUD
would bypass validation, command dispatch, and audit boundaries. A future
external script contract requires audited domain-specific actions and a new
design decision.

## Retained Controller Rationale

### Caddy TLS Approval

`GET /api/v1/check_domain` remains controller-owned by default.

Rationale:

- It is an ingress ask workflow called by Caddy, not a resource CRUD contract.
- The response contract is intentionally simple and deployment-coupled.
- Keeping it in `TLSController` makes the runtime boundary visible in Caddy and
  deployment docs.

### Development Laptop TLS Diagnostics

`GET /_nixstasis/laptop/tls_observations` and
`DELETE /_nixstasis/laptop/tls_observations` remain controller-owned.

Rationale:

- They are development-harness diagnostics, not production product APIs.
- Moving them into generated product OpenAPI could imply unsupported production
  semantics.

### E2E API

All `/e2e` endpoints remain controller-owned for this feature.

Rationale:

- The E2E surface is a gated protocol workflow with enablement checks,
  protocol-version headers, idempotent run reuse, environment locks, seed
  execution, result ingestion, log retention, and typed errors.
- The current E2E tests and reporting model may need a separate design review;
  this feature records the existing contract but does not spend migration effort
  on generated OpenAPI for it.

## Response Schema Rules

- Generated OpenAPI may organize schemas differently from bespoke files, but
  runtime JSON, status codes, auth failures, and typed errors must remain
  compatible unless a versioned migration is documented.
- Converted endpoints must have tests for success, validation failure,
  authorization/authentication failure, and important edge cases before bespoke
  OpenAPI sections are removed.
- Generated `/api/json` authorization and `/api/v1` compatibility authorization
  are separate contract surfaces and must be documented/tested separately.
- Retained endpoints must keep route-specific rationale in reference docs.
- Deferred endpoints must keep their current contract and an explicit future
  decision boundary; deferral is not permission to remove existing docs/tests.

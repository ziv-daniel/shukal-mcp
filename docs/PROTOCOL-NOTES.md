# Protocol notes: MCP revision 2026-07-28

What this server implements, and why, taken from the official sources (read 2026-11-30). Section names are quoted so
they can be found again. Where a source and memory disagreed, the source was followed.

Sources:

- Specification, revision 2026-07-28: <https://modelcontextprotocol.io/specification/2026-07-28>
  - "Key Changes" (changelog): <https://modelcontextprotocol.io/specification/2026-07-28/changelog>
  - "Versioning and Compatibility": <https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning>
  - "Overview" of the base protocol (`_meta`, error codes, "Statelessness"): <https://modelcontextprotocol.io/specification/2026-07-28/basic/index>
  - "Streamable HTTP": <https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http>
  - "Discovery" (`server/discover`): <https://modelcontextprotocol.io/specification/2026-07-28/server/discover>
  - "Multi Round-Trip Requests": <https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr>
  - "Authorization": <https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization>
- SEP-2575 "Make MCP Stateless" (status Final): <https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/2575-stateless-mcp.md>
- Official TypeScript SDK v2 (implements 2026-07-28; `@modelcontextprotocol/server` 2.4.0, `@modelcontextprotocol/node`
  2.1.2, `@modelcontextprotocol/client` 2.4.0, released 2026-10-23): <https://github.com/modelcontextprotocol/typescript-sdk>,
  serving guide <https://ts.sdk.modelcontextprotocol.io/v2/serving/http>, releases
  <https://github.com/modelcontextprotocol/typescript-sdk/releases>. The v1 package `@modelcontextprotocol/sdk`
  (1.32.x) is the 2025-era line and is not used.

## What changed in 2026-07-28 (from "Key Changes")

1. No `initialize` / `notifications/initialized` handshake. "Every request now carries its protocol version and client
   capabilities in `_meta`" (`io.modelcontextprotocol/protocolVersion`, `io.modelcontextprotocol/clientCapabilities`;
   `io.modelcontextprotocol/clientInfo` SHOULD be sent). Mismatches return `UnsupportedProtocolVersionError`.
2. No protocol sessions and no `Mcp-Session-Id`. "Servers that need cross-call state use explicit, server-minted
   handles passed as ordinary tool arguments" (SEP-2567).
3. `server/discover` is new and servers MUST implement it.
4. The HTTP GET stream and `resources/subscribe` are replaced by `subscriptions/listen`.
5. `ping`, `logging/setLevel` and `notifications/roots/list_changed` are removed.
6. Tasks moved to an extension (`io.modelcontextprotocol/tasks`).
7. Multi Round-Trip Requests replace server-initiated requests (sampling, elicitation, roots): the server returns
   `resultType: "input_required"` with `inputRequests` and an opaque `requestState`; the client retries.
8. Every result carries `resultType` (`"complete"` or `"input_required"`).
9. SSE resumability (`Last-Event-ID`) is removed.
10. Minor: standard routing headers `Mcp-Method` and `Mcp-Name` (SEP-2243), `ttlMs`/`cacheScope` on cacheable
    results, error-code allocation (`-32020` HeaderMismatch, `-32021` MissingRequiredClientCapability, `-32022`
    UnsupportedProtocolVersion).
11. Deprecated: Roots, Sampling and Logging (SEP-2577), the 2024-11-05 HTTP+SSE transport, `includeContext` values
    `thisServer`/`allServers`, and Dynamic Client Registration (in favour of Client ID Metadata Documents).

## How this server applies it

| Spec section | Requirement | Implemented |
| --- | --- | --- |
| Overview, "Statelessness" | "all the information needed to process a request is contained in the request itself" | A fresh `McpServer` per HTTP request (`createMcpHandler` factory). Nothing is kept between requests: no session map, no cache, no token store. |
| Overview, "`_meta`" / per-request fields | `protocolVersion` and `clientCapabilities` required; missing → `-32602`, HTTP 400 | Enforced by the SDK's request classification; tested (`protocol.test.ts`). `serverInfo` is returned in each result's `_meta`. |
| Versioning, "Protocol Version Negotiation" | unsupported version → `-32022` with `data.supported` | SDK; tested. |
| Discovery | servers MUST implement `server/discover` | SDK answers it from the registered capabilities; our `instructions` carry the safety rules. Tested with the official client pinned to `2026-07-28`. |
| Streamable HTTP, "Sending Messages" | single endpoint, POST only, JSON or SSE response per request | `POST /mcp`. Responses are JSON (no mid-call notifications are sent), SSE is used by the SDK only if a handler emits one. |
| Streamable HTTP, "Standard Request Headers" / "Server Validation" | `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` required and must match the body; mismatch → 400 `-32020` | SDK validates. Our HTTP layer also *routes* on them, as the section intends for intermediaries: a `tools/call` whose `Mcp-Name` names a tool that needs a token gets HTTP 401 before the body is processed. Because the SDK rejects header/body mismatches, a request cannot name a public tool in the header and call another one in the body (tested). |
| Streamable HTTP, "Backward Compatibility" | GET/DELETE → 405; ignore `Mcp-Session-Id`; never mint one | SDK; tested. |
| Streamable HTTP, "Security & Endpoint" | validate `Origin` (403 when present and invalid); bind localhost when local | `ALLOWED_ORIGINS` allowlist (empty by default: any request carrying `Origin` is refused, since MCP clients are not browsers); default bind `127.0.0.1`; `Host` allowlist (`ALLOWED_HOSTS`, localhost names by default on loopback). |
| Streamable HTTP, `x-mcp-header` | optional for servers | Not used: no tool parameter needs routing. |
| Multi Round-Trip Requests | replaces elicitation/sampling pushes | Used for the irreversible actions: `delete_list`, `finish_shopping` and a bulk `remove_items` return `input_required` with one form elicitation and an HMAC-signed `requestState` bound to the list and items; only an accepted answer with that state acts. Clients without the `elicitation` capability are refused. The same signing protects product references (below). |
| Prompts and Resources | optional server features | The usage skills: one prompt and one `skill://<name>/SKILL.md` text resource each, read from `skills/` at start-up and served without a token (tested). The SDK advertises `listChanged`, but the set is fixed for a process and no such notification is sent. |
| Versioning, "Backward Compatibility with Initialization-Based Versions" | a server MAY also serve legacy clients | The SDK's default stateless legacy fallback is kept, so 2025-era clients also work, each request on a fresh instance. Tested with an unpinned client. |

### Cross-call state without sessions

The tickets require that the model only adds products it found. With no session there is nowhere to remember search
results, so the search, browse, recent and substitute tools return a `productRef` / `conceptRef` / `substituteRef`: the id plus an
HMAC-SHA-256 tag made with `PRODUCT_REF_SECRET`. `add_items` and `choose_substitute` accept only such references.
This follows the "Statelessness" rule ("State that needs to span multiple requests ... MUST be referenced by an
explicit identifier the client passes on each request") and the MRTR guidance that client-carried state "MUST" be
integrity protected when it influences business logic. A reference is not secret and grants nothing: Shukal still
authorises every call with the user's token.

## Authorization

What "Authorization" requires:

- Authorization is OPTIONAL. When supported over HTTP, servers act as an OAuth 2.1 resource server and "MUST implement
  OAuth 2.0 Protected Resource Metadata (RFC 9728)"; clients find the authorization server through it.
- `Authorization: Bearer <token>` on every HTTP request, never in the query string.
- "Invalid or expired tokens MUST receive an HTTP 401 response", with `WWW-Authenticate: Bearer resource_metadata=...`
  (scope SHOULD be included when scopes exist).
- Token handling: servers "MUST validate that access tokens were issued specifically for them as the intended audience"
  and "MUST NOT accept or transit any other tokens" (the token passthrough rule).

What is implemented, and where it falls short:

- `GET /.well-known/oauth-protected-resource/mcp` (and the root form) returns RFC 9728 metadata: `resource` (the
  `PUBLIC_URL`), `bearer_methods_supported: ["header"]`, `resource_name`, `resource_documentation`. There is **no
  `authorization_servers` entry**, because Shukal has no OAuth authorization server today. RFC 9728 makes that field
  optional, but a client that follows the MCP flow cannot obtain a token through it: the user pastes a Shukal personal
  access token into the client's connection settings instead.
- A malformed `Authorization` header gets 401 `error="invalid_token"`; a `tools/call` of a token tool without a token
  gets 401 with the `resource_metadata` challenge; a token Shukal rejects comes back as a tool error
  (`INVALID_TOKEN`), because Shukal is only asked inside the tool call, after the HTTP status is already decided.
- **Deviation: token passthrough.** The token is a Shukal personal access token whose audience is the Shukal API, and
  this server forwards it to that API. The spec forbids this for a general MCP server because the token was not issued
  for the MCP server. The deviation is acceptable only while this server is operated by Shukal as a thin front for the
  same API (same owner, same user, same permissions, the token never leaves the path client → this server → Shukal).
  The clean fix is the owner decision below: Shukal as an OAuth authorization server issuing tokens whose audience is
  this MCP server, with this server exchanging or validating them.

## Not implemented, on purpose

- **Elicitation for comparisons.** A comparison stays confirmed by a tool argument (`confirmQuotaUse`); the account's
  quota bounds it.
- `subscriptions/listen`, Tasks extension, logging (deprecated): not needed by the tools.
- `ttlMs`/`cacheScope` are whatever the SDK sends; no custom caching hints.
- OAuth authorization server, Client ID Metadata Documents, scopes: Shukal has none (see above).

# shukal-mcp

A remote [Model Context Protocol](https://modelcontextprotocol.io) server for [Shukal (שוק-קל)](https://shukal.co.il),
the Israeli grocery list and supermarket price comparison service. It lets an AI assistant search the Shukal catalogue,
manage the user's shopping lists, find substitutes for unavailable products and run price comparisons, with the
user's own Shukal access token.

- Protocol: MCP revision **2026-07-28** (stateless core, no `initialize` handshake, no sessions, `server/discover`,
  Streamable HTTP with routing headers). 2025-era clients are also served, statelessly.
- Built on the official TypeScript SDK v2 (`@modelcontextprotocol/server` 2.4.0, `@modelcontextprotocol/node` 2.1.2).
- Hosted over HTTP. There is no npm package and nothing to install on the user's machine.
- How each spec section is applied: [docs/PROTOCOL-NOTES.md](docs/PROTOCOL-NOTES.md). Usage guidance for assistants:
  [docs/SKILLS.md](docs/SKILLS.md).

## Connect from an MCP client

You need the server's address and a Shukal personal access token. The hosted address will be
`https://mcp.shukal.co.il/mcp` (a placeholder until it is announced as live; until then, run the server yourself as
below).

Clients that speak 2026-07-28 Streamable HTTP connect with the address and one header:

```
Authorization: Bearer <your Shukal access token>
```

Example for a client configured with JSON (the exact file and key names depend on the client):

```json
{
  "mcpServers": {
    "shukal": {
      "type": "http",
      "url": "https://mcp.shukal.co.il/mcp",
      "headers": { "Authorization": "Bearer ${SHUKAL_TOKEN}" }
    }
  }
}
```

Example for Claude Code:

```sh
claude mcp add --transport http shukal https://mcp.shukal.co.il/mcp --header "Authorization: Bearer $SHUKAL_TOKEN"
```

Keep the token in an environment variable or the client's secret store, never in a file under version control, and
never paste it into a chat. Without a token only `search_products` works (guest catalogue search).

## Authentication: token passthrough

The caller sends their Shukal personal access token as a bearer token. The server checks only its shape, passes it to
the Shukal API on each call of that one request, and keeps nothing: no session, no cache, no log line, no error text
contains it (tested). A call that needs a token and has none gets `401` with
`WWW-Authenticate: Bearer resource_metadata="..."` pointing at the RFC 9728 protected resource metadata.

This is token passthrough. The MCP authorization specification discourages it: an MCP server should accept only
tokens issued for itself and must not forward a client's token to another resource, because a third-party resource
would then trust a token it never meant to accept, and audit trails and limits would blur. It is acceptable here
because the token is not a third party's: Shukal issues it, Shukal is the only resource it is sent to, the same
operator runs both, and Shukal still verifies the token, its scope and its limits on every call. This server adds no
power the token does not already have. No OAuth authorization server is built; a client that tries OAuth discovery
after a `401` finds the protected resource metadata but no authorization server, so configure the header instead.

## Create a personal access token in Shukal

1. Sign in at <https://shukal.co.il> with an account whose email address is verified.
2. Open the account screen and choose **חיבור MCP** (MCP connection).
3. Choose **יצירת מפתח גישה** (create access token) and copy it. It is shown once, starts with `spat_`, and is valid
   for one year. An account has one active token; creating a new one revokes the old one.
4. To stop access, choose **ביטול המפתח** (revoke) on the same screen, or create a new token. Resetting the password
   also revokes it.

What a token can do is decided by Shukal, not by this server: lists, catalogue search, substitutes, comparisons within
the user's quota, and reading the saved area and chains. It cannot change account details, sharing, subscriptions or
delete the account.

## Tools

| Tool | What it does | Token | Confirmation |
| --- | --- | --- | --- |
| `search_products` | Catalogue search (Hebrew, brand, barcode). Returns a `productRef` per active product. | optional | |
| `list_lists` | The user's lists with item counts and whether each can be compared. | yes | |
| `get_list` | One list with its items. | yes | |
| `create_list` | New empty list (`LIST_LIMIT` when the user owns the maximum). | yes | |
| `rename_list` | Rename a list. | yes | |
| `add_items` | Add products by `productRef` only; an existing line's quantity grows. | yes | |
| `set_item_quantity` | Change the quantity of a line. | yes | |
| `remove_items` | Remove lines. | yes | `confirmBulkRemoval: true` when removing more than 5 lines or more than half the list |
| `find_substitutes` | Products a store sells in place of a list product it lacks (from a comparison). | yes | |
| `choose_substitute` | Save the substitute the user chose (by `substituteRef`). | yes | |
| `cancel_substitute` | Undo a saved substitute. | yes | |
| `get_quota` | Comparisons left this hour and today. | yes | |
| `compare_prices` | Price the list at the stores of the user's area. Uses one comparison from the quota. | yes | `confirmQuotaUse: true` |
| `delete_list` | Permanently delete a list the user owns. | yes | `confirmListName`: the exact list name, typed by the user |

Rules the server enforces, not only describes:

- **Quota.** `compare_prices` refuses to run unless `confirmQuotaUse` is `true` (schema-enforced). The model is told to
  call `get_quota`, tell the user what remains and get an explicit yes first. A comparison is never retried
  automatically.
- **Deletion.** `delete_list` checks that the user owns the list and that `confirmListName` matches its name exactly,
  and only then sends Shukal's confirmation header (`X-Kaniti-Confirm-Delete: <list id>`).
- **Bulk removal.** Over Shukal's threshold, `remove_items` refuses without `confirmBulkRemoval: true`, and sends the
  confirmation header only when it is `true`.
- **No invented products.** `add_items` and `choose_substitute` accept only references minted by `search_products` and
  `find_substitutes` (HMAC-signed; see [docs/PROTOCOL-NOTES.md](docs/PROTOCOL-NOTES.md)).
- **No silent substitution.** A substitute is saved only by `choose_substitute` with a reference for that exact original
  product; comparison results show which lines a saved substitute priced.
- **Conflicts.** Item changes are sent as line-level before/after changes; if the list changed elsewhere, the server
  re-reads it and applies the user's change once more, never overwriting other changes blindly.

## Privacy

- What leaves the user's MCP client: the tool calls the assistant makes (search terms, list names, product ids,
  quantities, notes, list ids) and the access token in the `Authorization` header.
- Where it goes: to this server, which forwards each call to the Shukal API (`SHUKAL_API_BASE_URL`, default
  `https://shukal.co.il`) with the same token, and returns Shukal's answer, trimmed, to the client.
- What this server keeps: nothing. No sessions, no database, no files, no request or token logging (it logs one line at
  start-up). The token lives in memory for the duration of one HTTP request.
- The operator of the server terminates TLS and could observe traffic on that infrastructure; use a deployment you
  trust. Shukal's own privacy policy covers what Shukal stores.

## Run it locally

Node.js 26 (LTS) or later.

```sh
npm ci
npm run build
PORT=3000 npm start          # http://127.0.0.1:3000/mcp
```

Or with Docker (non-root, works with a read-only filesystem, health check on `/health`):

```sh
docker build -t shukal-mcp .
docker run --rm --read-only -p 127.0.0.1:3000:3000 \
  -e PRODUCT_REF_SECRET="$(openssl rand -hex 32)" -e ALLOWED_HOSTS=localhost shukal-mcp
```

Settings (environment variables):

| Variable | Default | Meaning |
| --- | --- | --- |
| `SHUKAL_API_BASE_URL` | `https://shukal.co.il` | Shukal API address, fixed at start-up and never taken from a request. https only, except `localhost` or a one-label container name on a private network (`http://web:3000`). |
| `PUBLIC_URL` | derived from the request | The public address of the MCP endpoint, e.g. `https://mcp.shukal.co.il/mcp`. Set it behind a proxy; it is the `resource` in the protected resource metadata. |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | Bind address (`0.0.0.0` in the Docker image). |
| `ALLOWED_HOSTS` | localhost names on loopback | Comma list of accepted `Host` values (DNS-rebinding protection). Set it when exposed. |
| `ALLOWED_ORIGINS` | none | Comma list of browser origins allowed to call; any other request with an `Origin` header gets 403. |
| `PRODUCT_REF_SECRET` | random per process | Key (32+ characters) that signs product references. Set it when running more than one instance or across restarts. |
| `SHUKAL_API_TIMEOUT_MS` / `SHUKAL_COMPARE_TIMEOUT_MS` | `15000` / `60000` | Timeouts for Shukal calls. Reads are retried at most twice on network errors, 502 and 504; writes and comparisons never. |
| `RATE_LIMIT_PER_TOKEN` / `RATE_LIMIT_PER_ADDRESS` | `60` / `120` | MCP requests per minute per access token and per client address; over it: `429` with `Retry-After`. Counted in memory per process; a token is counted under its SHA-256. |
| `TRUSTED_PROXY_ADDRESS` | none | The address of the one reverse proxy (a Cloudflare tunnel connector) whose `CF-Connecting-IP` and `CF-IPCountry` headers are believed. From it, the caller's address is used for the address limit and both headers are passed on to Shukal; from any other peer they are ignored. |

Other limits: request bodies over 256 KiB get `413`; a request must arrive within 30 s (headers within 10 s). On
`SIGTERM` the server stops taking connections, lets requests in flight finish for up to 10 s, then exits.

Endpoints: `POST /mcp` (MCP), `GET /.well-known/oauth-protected-resource/mcp` (RFC 9728 metadata), `GET /health`.

Development: `npm run lint`, `npm run typecheck`, `npm test` (the Shukal API is mocked; no network, no real token).

## Known limits

- Shukal accepts requests only from Israeli networks (`403 ISRAEL_ONLY` otherwise). Behind a trusted proxy that passes
  on the caller's address and country, that is the caller's network: an MCP client that runs in a cloud outside Israel
  is refused. A self-hosted server without such a proxy is judged by its own egress address.
- Comparison quotas and rate limits are Shukal's. Behind a trusted proxy they count the caller's address; otherwise
  every user of one server shares the server's address.

## Licence

MIT, see [LICENSE](LICENSE). Runtime dependencies are MIT (`zod`, `hono`, `@hono/node-server`) or Apache-2.0
(`@modelcontextprotocol/*`).

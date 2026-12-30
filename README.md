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
  [Skills](#skills).

## Connect from an MCP client

You need the server's address and a Shukal personal access token. The hosted address is
`https://shukal.co.il/mcp`.
Its protected resource metadata is at `https://shukal.co.il/.well-known/oauth-protected-resource/mcp`.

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
      "url": "https://shukal.co.il/mcp",
      "headers": { "Authorization": "Bearer ${SHUKAL_TOKEN}" }
    }
  }
}
```

Example for Claude Code:

```sh
claude mcp add --transport http shukal https://shukal.co.il/mcp --header "Authorization: Bearer $SHUKAL_TOKEN"
```

Keep the token in an environment variable or the client's secret store, never in a file under version control, and
never paste it into a chat. Without a token only `search_products` (guest catalogue search, and only on a server you
run yourself: the hosted server needs the token for every Shukal call) and `get_usage_guide` work. When
`AUTHORIZATION_SERVER_URL` is set, a request without a token gets `401` so the client can sign in with OAuth instead
(see below).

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
power the token does not already have.

### OAuth sign-in (off by default)

Shukal is also an OAuth 2.1 authorization server for AI assistants (issuer `https://shukal.co.il`). It issues access
tokens that start with `soat_`, with the scopes `shukal:read` and `shukal:write`. This server accepts them like a
personal access token and still only passes them through: Shukal verifies each one on every call.

Set `AUTHORIZATION_SERVER_URL` only once Shukal's consent screen is live. Then:

- the protected resource metadata names it in `authorization_servers`, with `scopes_supported`;
- every request without a token gets `401` with
  `WWW-Authenticate: Bearer resource_metadata="...", scope="shukal:read shukal:write"`, so the client starts the
  OAuth flow (the per-address limit still counts it first);
- before serving a request with a `soat_` token, this server makes one `GET /v1/entitlements` call to Shukal with it.
  If Shukal answers `401`, the request gets the same challenge with `error="invalid_token"`, so the client refreshes
  the token; any other answer serves the request. Personal access tokens (`spat_`) are never pre-checked.

The user chooses what an assistant may do, permission by permission. A tool that needs one they did not give answers
`INSUFFICIENT_SCOPE` as a tool error that names it, and the model is told to say so and where to allow it. This is on
purpose not an HTTP 403 at `/mcp`: some clients open a new approval window for each one, which would ask the user again
about something they just turned off. With OAuth on, `get_usage_guide` and every other request need sign-in
first; the pre-check waits at most 3 s and then serves the request. Unset, nothing above happens and a client that tries OAuth discovery finds no
authorization server, so configure the header instead.

## Create a personal access token in Shukal

1. Sign in at <https://shukal.co.il> with an account whose email address is verified.
2. Open the account screen and choose **חיבור MCP** (MCP connection).
3. Choose **יצירת מפתח גישה** (create access token) and copy it. It is shown once, starts with `spat_`, and is valid
   for one year. An account has one active token; creating a new one revokes the old one.
4. To stop access, choose **ביטול המפתח** (revoke) on the same screen, or create a new token. Resetting the password
   also revokes it.

What a token can do is decided by Shukal, not by this server: lists, catalogue search, substitutes, comparisons within
the user's quota, sharing a list the user owns, and reading the saved area and chains. It cannot remove people from a
list, change account details or subscriptions, or delete the account.

## Events

For clients that support [MCP Events](https://modelcontextprotocol.io/extensions/events/overview) (`io.modelcontextprotocol/events`,
protocol 2026-07-28), by `events/poll`:

- `list.changed`: another person changed a shared list. `listId` and counts of items `added`, `removed` and `bought`.
- `list.shared`: somebody shared a list with the user. `listId`.

Names, items and notes are never in an event: they are text other people wrote. The user's own edits are not told, and
access to the list is checked at every poll. This server keeps no subscription and no event; Shukal keeps them for 7
days. Push streams are off, and webhooks (the only way ChatGPT takes events today) are not offered yet. Other clients
get the same through the `list_shared_changes` tool.

The Events part of the SDK is experimental, so `@modelcontextprotocol/server` is pinned to one version.

## Tools

| Tool | What it does | Token | Confirmation |
| --- | --- | --- | --- |
| `get_usage_guide` | The usage skills: without arguments their list (name, description, version, `skill://` uri), with `name` one skill's Markdown. Calls nothing. | no | |
| `search_products` | Catalogue search (Hebrew, brand, barcode). Returns a `productRef` per active product. | optional | |
| `browse_department` | One page of a department's products, with a `productRef` each and a cursor for the next page. | yes | |
| `list_recent_items` | Products and all-brands items the user used recently. No prices. | yes | |
| `list_price_checks` | The price checks the user made in the Shukal app in the last 90 days: product, time, cheapest price then and its store. | yes | |
| `list_household_phrases` | What the household calls its products: the words either person wrote, and the product picked for each. An AI assistant only, with the history permission; a connection approved before 2026-12-28 is told to approve again. | yes | |
| `search_all_brands` | Search for a kind of product of any brand. Returns a `conceptRef` and its size ranges. | yes | |
| `get_shopping_settings` | The city and radius of the saved area, the chosen chains and the marked clubs. Never the address. | yes | |
| `list_lists` | The user's lists with item counts and whether each can be compared. | yes | |
| `get_list` | One list with its items. | yes | |
| `create_list` | New empty list (`LIST_LIMIT` when the user owns the maximum). | yes | |
| `duplicate_list` | Copy a list into a new one, every item back to buy (`LIST_LIMIT` applies). | yes | |
| `rename_list` | Rename a list. | yes | |
| `share_list` | Share a list the user owns: by email (it appears in that person's lists, no approval) or, without an address, by a link that does not expire. A new link ends the previous one. | yes | |
| `list_shared_changes` | What other people did on the user's shared lists in the last 7 days: counts of items added, removed and bought, and lists shared with the user. Takes a cursor. | yes | |
| `add_items` | Add products by `productRef` only; an existing line's quantity grows; a given note is saved only when the line has none and never replaces one. | yes | |
| `add_all_brands_item` | Add an item of any brand by `conceptRef`, with a size and a number of packs. | yes | |
| `set_item_quantity` | Change the quantity of a line. | yes | |
| `set_item_note` | Replace or clear the note of a line. | yes | |
| `mark_items` | Mark lines as bought, missing, or back to buy. | yes | |
| `remove_items` | Remove lines. | yes | The person, in the client, when removing more than one line in a call, or the last line |
| `finish_shopping` | End a trip: bought and removed lines leave the list, missing ones stay. | yes | The person, in the client, every time |
| `find_substitutes` | Products a store sells in place of a list product it lacks (from a comparison), similar ones or by a typed search. | yes | |
| `choose_substitute` | Save the substitute the user chose (by `substituteRef`). | yes | |
| `cancel_substitute` | Undo a saved substitute. | yes | |
| `get_quota` | Comparisons left this hour and today. | yes | |
| `check_product_price` | The price of one product at the cheapest branch of each chain in the user's area, cheapest first; with `chain`, at the branches of one chain. Uses no comparison; up to 60 an hour. | yes | |
| `create_basket_link` | A link that opens a basket of up to 15 products (a `productRef` or a barcode each), where the person compares it in their city. Saves nothing, compares nothing, gives no price. | yes | |
| `get_list_recommendation` | The store Shukal last recommended for the main list, if one holds for the list as it is. | yes | |
| `find_store_on_the_way` | Price the list at stores on the way between two towns, with the detour. Uses one comparison from the quota. | yes | `confirmQuotaUse: true` |
| `find_nearest_store` | The closest store outside the area with a price for one item of a list. Uses no comparison. | yes | |
| `set_shopping_mode` | Compare a list in stores or online from now on. | yes | |
| `compare_prices` | Price the list at the stores of the user's area: the cheapest store of each chain (with `chain`, the branches of one), and the cheapest way at two or three stores (`split`). Uses one comparison from the quota. | yes | `confirmQuotaUse: true` |
| `delete_list` | Permanently delete a list the user owns. | yes | The person, in the client, every time |
| `invite_person` | Invite one person of the household to the user's account, by email or with a link. OAuth connections only. | yes | The person, in the client, every time |

**A link to the answer on Shukal.** With `AUTHORIZATION_SERVER_URL` set, an answer carries `viewOnShukal`: the public page
of a product that has one, else the signed-in screen of the list (or lists, area, people, account) it is about. A list opens
only for people on it, after they sign in. A comparison is not kept by Shukal, so its link opens the list. The address
holds the list's id, the tool's name (`utm_campaign`) and the host of the connected assistant (`utm_source`; `mcp` when it is not known), never a token, a name or content. No link: an answer that
already is one for another person, an error, and an answer with no page of its own.

**One related feature.** An answer names one other tool that fits it, `relatedFeature: {id, tool, feature}`, as a fact and
not a request (`src/related.ts`). Behind Shukal's own proxy, the calls to its API carry the tool's name
(`X-Shukal-Tool`), once the feature the connection's last answer named (`X-Shukal-Suggestion`), and once the id of the
feature a call follows (`X-Shukal-Followed`), however many other calls came between, so that Shukal can count which
suggestions are used. They are remembered in this process for 30 minutes, under a hash of the token.

Rules the server enforces, not only describes:

- **Quota.** `compare_prices` refuses to run unless `confirmQuotaUse` is `true` (schema-enforced). The model is told to
  call `get_quota`, tell the user what remains and get an explicit yes first. A comparison is never retried
  automatically.
- **Deletion, invitations, bulk removal and finishing a trip are confirmed by the person, not the model.** `delete_list` (after checking that the user
  owns the list), `invite_person`, `finish_shopping` and `remove_items` of more than one line, or of the last line, return an MCP elicitation (`input_required`, protocol
  2026-07-28) that the client shows to the person. Only an accepted answer, with the server's signed state for that
  exact list, list revision and set of items, given within 5 minutes, makes the change (with Shukal's confirmation header, `X-Kaniti-Confirm-Delete: <list id>`, for a deletion or removal). For a deletion or an invitation by an OAuth connection, the answer's one-time id goes to Shukal as `X-Shukal-Approval` with the forwarding secret, and Shukal accepts it once. A declined
  answer changes nothing. A client without the `elicitation` capability is refused (`CONFIRMATION_UNAVAILABLE`), and
  the person does it in the Shukal app.
- **No invented products.** `add_items`, `add_all_brands_item` and `choose_substitute` accept only references minted by this
  server's search, browse, recent and substitute tools (HMAC-signed; see [docs/PROTOCOL-NOTES.md](docs/PROTOCOL-NOTES.md)).
- **No silent substitution.** A substitute is saved only by `choose_substitute` with a reference for that exact original
  product; comparison results show which lines a saved substitute priced.
- **The address is the user's choice.** `get_shopping_settings` returns the street and house number only when Shukal sends
  them, which it does only for a connection whose user ticked them. Every other tool returns the city only, and no tool
  returns coordinates or the saved label.
- **Conflicts.** Item changes are sent as line-level before/after changes; if the list changed elsewhere, the server
  re-reads it and applies the user's change once more, never overwriting other changes blindly.

## Anonymous prices: `/mcp/public` (off by default)

A second endpoint answers price questions without an account. It is a separate server with four read-only tools and
nothing else: no list, account or write tool, prompt or resource exists there.

| Tool | What it returns |
| --- | --- |
| `find_product_prices` | Up to three packaged products matching a name or barcode, each with the price its page leads with (deals open to everyone included), every chain's lowest and highest shelf price and, with an optional `city`, each chain's price there. |
| `get_city_basket_prices` | What one fixed basket of basic groceries costs at the branches of a city, cheapest first. |
| `get_fresh_prices` | The price per kilogram of a fresh fruit, vegetable, meat, chicken or fish item at each chain. |
| `create_basket_link` | A link that opens a ready basket of up to 15 products (a barcode, or the `url` of a product from the tools above), where the person compares it in their city. No price. |
| `get_usage_guide` | How to use the three tools above. Calls nothing. |

- Every price carries its chain and the time it was checked; a price without either is left out.
- The `url` of an answer carries the same tags as `viewOnShukal`, with `utm_source=mcp`.
- An answer with a price opens with `Source: שוק-קל, checked <day in Israel>, <page>`, also as `source` in its data (the same
  for `check_product_price` and `compare_prices` on `/mcp`). `onThePage` holds up to three facts counted on that page which
  the answer does not hold; it is left out when there are none. These lines state facts and ask nothing of the assistant.
- The deals of `check_product_price` and `compare_prices` on `/mcp` (`deal`, `dealWithMore`, `deals`) are Shukal's own, worked out
  once with the prices; this server only passes them on (`src/line-deals.ts`).
- An `Authorization` header is ignored: never read, never answered with a challenge, never passed on. Neither are
  cookies.
- With each price question go to Shukal the name the assistant gives itself (its User-Agent and, on protocol
  2026-07-28, which sends it with every call, its MCP client name; 120 characters at most) and the two-letter country that Shukal's own proxy named. Shukal keeps a name of a fixed list and the
  country, never the question or the caller's address.
- It has its own limits, per client address and for all callers together, apart from those of `/mcp`.
- It needs both `PUBLIC_MCP_ENABLED=true` and `SHUKAL_FORWARD_SECRET`: Shukal answers these calls only with that
  secret, so a self-hosted server cannot offer it. Otherwise the path answers `404`.

## Skills

Four Markdown skills teach an assistant how to use the tools:

| Skill | Covers |
| --- | --- |
| [`shukal-gather-and-search`](skills/shukal-gather-and-search/SKILL.md) | What to ask, catalogue search, limits |
| [`shukal-build-and-update-lists`](skills/shukal-build-and-update-lists/SKILL.md) | Lists, items and substitutes |
| [`shukal-compare-prices`](skills/shukal-compare-prices/SKILL.md) | Price comparison, with the quota stated and a yes first |
| [`shukal-delete-list`](skills/shukal-delete-list/SKILL.md) | Deleting one named list |

A client gets them from the server, without a token, three ways: the `get_usage_guide` tool (for clients that only
call tools; the server instructions tell the model to call it before building lists or comparing), MCP prompts of the
same names (`prompts/list`, `prompts/get`), or resources `skill://<name>/SKILL.md` (`resources/list`,
`resources/read`). A client that reads skill folders can copy
`skills/` instead. The server reads the same files, so there is one text.

## Integrators

- **Untrusted text reaches the model.** Product names come from retailers' price files; list names, notes and items on
  a shared list can be written by another account. Any of it can carry instructions aimed at the model. The server
  marks nothing as trusted, and the irreversible actions (deleting a list, finishing a trip, removing more than one item in a call or the last one)
  need the person's own answer to an elicitation, never the model's. An answer is bound to the list's revision and
  expires after 5 minutes, so it cannot be replayed.
- **Keep per-call approval on state-changing tools.** Auto-approve at most the read-only ones (`readOnlyHint: true`):
  `search_products`, `list_lists`, `get_list`, `find_substitutes`, `get_quota`, `check_product_price`, `create_basket_link`,
  `browse_department`, `list_recent_items`, `list_price_checks`, `list_household_phrases`, `search_all_brands`, `get_shopping_settings`, `get_list_recommendation`,
  `list_shared_changes`, `get_usage_guide`. Every
  other tool changes something:

  | Tool | What it can change |
  | --- | --- |
  | `create_list` / `duplicate_list` | Adds a list (counts toward the account's list limit) |
  | `rename_list` | A list's name |
  | `share_list` | Who can see and edit a list; a new link ends the previous one. Shukal emails the address given |
  | `add_items` / `add_all_brands_item` | Adds lines or raises quantities |
  | `set_item_quantity` / `set_item_note` | One line's quantity or note |
  | `mark_items` | Whether lines are bought, missing or still to buy |
  | `finish_shopping` | Takes bought and removed lines off the list (only after the person's elicitation answer) |
  | `remove_items` | Removes lines (more than one per call, or the last one, only after the person's elicitation answer) |
  | `choose_substitute` / `cancel_substitute` | The saved substitute for one product |
  | `compare_prices` | Nothing on a list; uses one comparison from the account's quota |
  | `delete_list` | Deletes a whole list (only after the person's elicitation answer) |
  | `invite_person` | Who may join the user's account. Shukal emails the address given (only after the person's elicitation answer) |

- **Sharing is not confirmed by the server.** `share_list` gives another person access to a list at once. Text on a
  shared list could try to have the model share it, so keep per-call approval on this tool. The person can end the
  access in the Shukal app.
- Tool annotations are set honestly: reads are `readOnlyHint: true`; `rename_list`, `share_list`, `set_item_quantity`,
  `set_item_note`, `mark_items`, `remove_items`, `finish_shopping`, `invite_person` and `delete_list` are `destructiveHint: true`.
- **Single-line removals are not confirmed by the server, except of the last line.** Removing one line per call is ordinary editing; a model
  that loops over single removals is bounded only by the client's per-call approval, so keep it on `remove_items`.
- **The token can do more than these tools.** A Shukal token is not limited to what this server exposes: a client that
  calls the Shukal API directly with it can, for example, finish a shopping trip without any confirmation.
- A Shukal token has no read-only scope today: whoever holds it can use every tool above and those API routes. A
  read-only scope is a planned follow-up.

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
| `SHUKAL_API_BASE_URL` | `https://shukal.co.il` | Shukal API address, fixed at start-up and never taken from a request. https only, except `localhost` or a one-label container name on a private network (for example `http://api:8080`). |
| `PUBLIC_URL` | derived from the request | The public address of the MCP endpoint, e.g. `https://shukal.co.il/mcp`. Set it behind a proxy; it is the `resource` in the protected resource metadata. |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | Bind address (`0.0.0.0` in the Docker image). |
| `ALLOWED_HOSTS` | localhost names on loopback | Comma list of accepted `Host` values (DNS-rebinding protection). Set it when exposed. |
| `ALLOWED_ORIGINS` | none | Comma list of browser origins allowed to call; any other request with an `Origin` header gets 403. |
| `PRODUCT_REF_SECRET` | random per process | Key (32+ characters) that signs product references. Set it when running more than one instance or across restarts. |
| `SHUKAL_API_TIMEOUT_MS` / `SHUKAL_COMPARE_TIMEOUT_MS` | `15000` / `60000` | Timeouts for Shukal calls. Reads are retried at most twice on network errors, 502 and 504; writes and comparisons never. |
| `RATE_LIMIT_PER_TOKEN` / `RATE_LIMIT_PER_ADDRESS` | `60` / `120` | MCP requests per minute per access token and per client address; over it: `429` with `Retry-After`. Counted in memory per process; a token is counted under its SHA-256. |
| `PUBLIC_MCP_ENABLED` | `false` | Serves the [anonymous price endpoint](#anonymous-prices-mcppublic-off-by-default), `/mcp/public`. Also needs `SHUKAL_FORWARD_SECRET`; otherwise the path is a `404`. |
| `RATE_LIMIT_PUBLIC_PER_ADDRESS` / `RATE_LIMIT_PUBLIC_TOTAL` | `30` / `120` | Requests per minute to `/mcp/public`, per client address and for all addresses together; over either: `429` with `Retry-After`. |
| `AUTHORIZATION_SERVER_URL` | none (off) | The OAuth authorization server, an origin only, e.g. `https://shukal.co.il` (https; http only for localhost). Set it only when Shukal's consent screen is live; see [OAuth sign-in](#oauth-sign-in-off-by-default). |
| `SHUKAL_FORWARD_SECRET` | none | A secret (32+ characters) shared with the operator's front proxy and the Shukal API, for this one purpose. A request carrying it in `X-Shukal-Forward-Secret` may name the caller in `X-Shukal-Client-IP` (one valid IP address, otherwise ignored); that address is used for the address limit and, on token calls only, passed on to Shukal with the secret. An anonymous price call carries the secret alone. Without it, address headers are ignored and nothing is forwarded. |

Other limits: request bodies over 256 KiB get `413`; a request must arrive within 30 s (headers within 10 s). On
`SIGTERM` the server stops taking connections, lets requests in flight finish for up to 10 s, then exits.

Endpoints: `POST /mcp` (MCP), `POST /mcp/public` (anonymous prices, off by default), `GET /.well-known/oauth-protected-resource/mcp` (RFC 9728 metadata), `GET /health`.

Development: `npm run lint`, `npm run typecheck`, `npm test` (the Shukal API is mocked; no network, no real token).

## Known limits

- Shukal's website accepts requests only from Israeli networks. On the hosted server, calls made with a valid access
  token are accepted from any country (owner decision 2026-12-01). A self-hosted server without the forwarding contract
  is judged by its own egress address (`403 ISRAEL_ONLY` outside Israel).
- Comparison quotas and rate limits are Shukal's. On the hosted server they count the caller's address; otherwise
  every user of one server shares the server's address.

## Licence

MIT, see [LICENSE](LICENSE). Runtime dependencies are MIT (`zod`, `hono`, `@hono/node-server`) or Apache-2.0
(`@modelcontextprotocol/*`).

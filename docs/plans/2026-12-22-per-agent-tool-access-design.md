# Per-agent tool access — design

Status: design snapshot, 2026-12-22. **Not scheduled**: whether to implement
is undecided. Nothing here is built.

## Why

One DBHub instance on the HTTP transport applies one policy to every caller.
`--auth-token` answers "does this request hold a secret", not "who is this".
Any accepted token reaches every source and every tool.

Users have asked for more than that three times:

- bytebase/dbhub#146 (March 2026): one instance serving several users, each
  with their own permissions.
- bytebase/dbhub#66 (March–April 2026): DBHub on GKE with one read-only
  database user, where only certain people may use it.
- bytebase/dbhub#146 (June 2026): OAuth, for org-managed Claude Desktop
  connectors. Not addressed here; see "Not in this design".

Today the answer is one deployment per audience, each with its own URL, config
and token. That works but multiplies deployments, and nothing ties a token to
a caller: the request trace and the database cannot say which caller ran a
statement.

pgconsole already solves this for its MCP endpoint with named agents and
grants in TOML. This design ports the smallest part of that model that fits
DBHub.

## Decisions already made

- **DBHub's permission model stays as it is.** A tool is granted per source,
  with `readonly` and `max_rows` on the tool. No statement-class permissions
  (`read`, `write`, `ddl`) as in pgconsole.
- **Different access to the same database means defining the source twice.**
  The rule of one `execute_sql` entry per source stays. No duplicate tool
  entries selected by caller.
- **Access is granted on the tool entry**, with `members` on `[[tools]]`, not
  on the source. See "Alternative considered".
- **No OAuth in this step.** Callers are identified by static bearer tokens.

## User journey

### The operator

Maya runs one DBHub for her team on an internal host. Analysts should read
production with a row cap; the on-call rotation may write.

1. She generates one token per caller (`openssl rand -hex 32`) and puts them
   in the environment.
2. She names the callers and says which tools each may use:

   ```toml
   [[agents]]
   id = "analyst"
   token = "${DBHUB_ANALYST_TOKEN}"

   [[agents]]
   id = "oncall"
   token = "${DBHUB_ONCALL_TOKEN}"

   # The same database, defined twice.
   [[sources]]
   id = "prod_ro"
   dsn = "${PROD_RO_DSN}"          # a read-only database login

   [[sources]]
   id = "prod_rw"
   dsn = "${PROD_RW_DSN}"

   [[tools]]
   name = "execute_sql"
   source = "prod_ro"
   readonly = true
   max_rows = 1000
   members = ["agent:analyst", "agent:oncall"]

   [[tools]]
   name = "search_objects"
   source = "prod_ro"
   members = ["agent:analyst", "agent:oncall"]

   [[tools]]
   name = "execute_sql"
   source = "prod_rw"
   members = ["agent:oncall"]
   ```

3. She starts DBHub with `--transport http`. The startup log lists each agent
   id and the tools it reaches. Tokens are never printed.
4. She hands each person the URL and their token.

### The caller

An analyst adds the server to their MCP client with the analyst token.

1. `tools/list` returns `execute_sql_prod_ro` and `search_objects_prod_ro`
   only. `prod_rw` is not mentioned anywhere: not in the list, not in
   descriptions.
2. A call to `execute_sql_prod_rw` fails as an unknown tool, exactly as a
   misspelled name would.
3. A request with no token, or an unknown one, gets `401`.

An on-call engineer with the on-call token sees all three tools.

### Afterwards

- Someone leaves: Maya removes or rotates that agent's token. The TOML hot
  reload applies it without a restart.
- A statement misbehaves: the request trace shows which agent sent it.

## Design

### Configuration

**`[[agents]]`** — a named caller of the HTTP endpoint.

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | yes | Unique. Letters, digits, `_`, `-`. |
| `token` | yes | Bearer token. `${ENV_VAR}` interpolation as elsewhere. |
| `description` | no | Shown in the startup log and the workbench. |

**`members` on `[[tools]]`** — the agents that may use that tool entry, as
`"agent:<id>"`. It applies to built-in and custom tools alike. The prefix is
redundant today; it leaves room for `user:` and `group:` members if tokens
are later issued by an identity provider.

A grant is per tool entry, so one source can give different callers different
tools: a support bot gets a custom `lookup_order` tool on `prod` while
analysts get `execute_sql`. What a single source cannot do is give two
callers the same tool with different settings; that is the
define-the-source-twice case above.

### Who sees what

| Request carries | Reaches |
| --- | --- |
| an agent's token | every tool entry that lists the agent |
| a `--auth-token` token | every tool, as today, and the workbench API |
| no token, or an unknown one | `401` when any token is configured |

- **Default deny for agents.** An agent reaches only tool entries that name
  it. A tool without `members` is reachable by `--auth-token` tokens only,
  so a tool the operator forgot to grant is closed, not open. An agent listed
  nowhere gets an empty tool list.
- **Default tools follow the same rule.** A source with no `[[tools]]` entry
  gets `execute_sql` and `search_objects` by default. Those carry no
  `members`, so agents cannot reach them; granting them means writing the
  entries out.
- **`--auth-token` becomes the operator credential.** Its behaviour does not
  change: full access. Existing deployments with no `[[agents]]` are
  untouched.
- **Defining an agent turns auth on**, the same way configuring
  `--auth-token` does. With agents and no `--auth-token`, there is no
  full-access token.
- **The workbench and `/api/*` stay operator-only.** They list every source
  and every caller's requests. An agent token gets `403` there.
- **`/healthz` stays exempt.**
- **stdio is unchanged.** One local process, one user: every tool is
  registered and `[[agents]]`/`members` are ignored, with one startup note
  saying so.

### Enforcement

One mechanism covers both listing and calling: the server built for a request
registers only the caller's tools.

1. The auth middleware resolves the token to a principal: `operator`, or an
   agent id. Comparison stays constant-time against every configured token.
2. The principal is passed to the MCP handler as `authInfo`. The SDK's server
   factory receives it in its request context (`McpRequestContext`), which
   exists for factories that vary by principal.
3. `registerTools` takes the principal and skips tool entries it may not use.

So an out-of-scope tool does not exist for that request. There is no second
check to keep in step with the list, and no per-tool error path to get wrong.
The same factory serves both protocol eras, so both get the same filtering.

`tools/list` cache hints are already `private` scope, so a shared cache must
not serve one agent's list to another. To verify: that clients key the cached
list by credential.

### Validation at load

The loader rejects, with the file path and the offending id:

- duplicate agent ids;
- two agents with the same token, or an agent token equal to an
  `--auth-token` value (the principal would be ambiguous);
- an empty token, including one whose `${ENV_VAR}` is unset;
- a `members` entry that is not `agent:<id>` or names an unknown agent;
- `members = []` (ambiguous between "nobody" and "forgot"; omit the field
  for operator-only);
- `members` on a config with no `[[agents]]`.

### Attribution

- The request trace records the agent id next to the client name.
- The startup log and `/api/sources` show each tool's members.
- The statement tag is unchanged in this step. Adding `agent='<id>'` to it
  would give the database a verified caller, unlike the self-reported
  `client`. It is a small follow-up, kept separate because it changes
  statement text again.

### Hot reload

Agents and members reload with the TOML file. Requests are stateless, so a
removed token fails on its next request. Changing only `members` must not
reconnect any source.

## What could break

- **Nothing for existing configs.** No `[[agents]]`, no change.
- **Two pools to one database** when a source is defined twice. Operators
  should size `pool_max_connections` with that in mind.
- **Tokens in the config.** They can be written inline. Docs and the example
  file use `${ENV_VAR}`; the loader's password redaction must cover `token`.
- **A false sense of isolation.** Enforcement is in DBHub. Two sources on the
  same database login differ only by DBHub's `readonly` check. The docs
  should recommend a separate database login per source, so the database
  enforces the limit too.

## Not in this design

- **OAuth / identity-provider tokens.** Static tokens do not expire and are
  revoked by editing a file. Org-managed Claude Desktop connectors still need
  OAuth. The principal resolved in step 1 above is the seam: a later token
  validator would produce the same principal, and nothing after it changes.
- **Users, groups and delegated agents** (pgconsole's `on_behalf_of`). DBHub
  has no user directory for them to refer to.
- **Several entries of the same tool on one source**, selected by caller.
- **Authenticated parameters** (binding a custom tool parameter to the
  caller). It needs this design first and is worth its own.

## Alternative considered: `members` on the source

Granting the source, with every tool on it following, was drafted first. It
is fail-safe by construction and needs one line per source. It was dropped
because it is coarser: callers of one source cannot get different tools, so
each distinct tool set needs its own source definition, connection pool and
tool names. Default deny on tool entries gives the same safety (an ungranted
tool is closed) without that cost. The price is repetition: `members` is
written on every tool entry.

## Open questions

1. **Section name.** `[[agents]]` matches pgconsole. `[[clients]]` or
   `[[callers]]` would avoid suggesting the caller must be an AI agent.
2. **Should an agent see the existence of sources it has no tool on?** This
   design says no. The `source_id` in tool output only ever names a source
   the caller used.
3. **Workbench for agents.** Operator-only is the simple answer. A filtered
   view per agent is possible later.
4. **Repetition.** If writing `members` on every tool entry proves tedious,
   a source-level default that tool entries override could be added later.
5. **Token format.** A prefix such as `dbhub_` would help secret scanners and
   make a leaked token recognisable. Not required by this design.

## Testing

- Loader: each validation rule above, and `${ENV_VAR}` interpolation of
  `token`.
- Auth: token to principal, including the operator token, unknown tokens and
  constant-time comparison across all tokens.
- HTTP, both protocol eras (`json-rpc-integration.test.ts`): `tools/list` per
  principal; a call to an out-of-scope tool fails as unknown; `/api/*` returns
  `403` for an agent token; `/healthz` is open.
- Hot reload: a removed token stops working; a `members` change does not
  reconnect any source.
- Default deny: a tool without `members`, and a source's default tools, are
  absent for an agent and present for the operator token.
- stdio: every tool registered with agents configured.
- Request trace: agent id recorded.

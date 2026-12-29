# Bind the authenticated principal to custom SQL tool parameters

**Implemented as designed, 2026-12-28 · [Issue #710](https://github.com/bytebase/dbhub/issues/710)**

A custom tool can ask DBHub to supply a SQL parameter from the authenticated
caller. `from = "principal.id"` uses the existing DBHub ID.
`from = "principal.claims.employee_id"` uses a value an administrator sets
for that principal. The MCP client sees and supplies only the other arguments.

This covers [static HTTP principals](../docs/config/access-control.mdx) and
custom SQL tools. JWT authentication is a separate proposal.

## Example

In the [reported use case](https://github.com/bytebase/dbhub/issues/710#issuecomment-8156848766),
a stored procedure needs the user ID from a legacy application for its audit
trail. Alice signs in to DBHub as `alice`. The application knows her as
employee `42`.

```toml
[[sources]]
id = "orders"
dsn = "${SQLSERVER_DSN}"

[[principals]]
id = "alice"
token = "${ALICE_TOKEN}"
claims = { employee_id = 42 }

[[tools]]
name = "approve_order"
source = "orders"
description = "Approve an order"
statement = "EXEC dbo.ApproveOrder @OrderId = @p1, @UserId = @p2"

[[tools.parameters]]
name = "order_id"
type = "integer"
description = "Order to approve"

[[tools.parameters]]
name = "actor"
type = "integer"
from = "principal.claims.employee_id"

[[iam]]
source = "orders"
tools = ["approve_order"]
members = ["alice"]
```

Alice's client calls `approve_order` with `{"order_id": 123}`. DBHub binds
`123` to `@p1` and `42` to `@p2`. It still records `alice` in the access log,
request trace and statement tag.

If the procedure accepts the DBHub ID, omit `claims` and use
`type = "string"` with `from = "principal.id"`. If the application holds the
mapping, as in the [reporter's example](https://github.com/bytebase/dbhub/issues/710#issuecomment-8157742590),
set `claims = { email = "alice.test@example.com" }`, bind it as a string and
look the user up in the statement.

```sql
DECLARE @UserId int = (SELECT UserId FROM dbo.Users WHERE Email = @p2);
IF @UserId IS NULL
    THROW 51000, 'No matching user', 1;
EXEC dbo.ApproveOrder @OrderId = @p1, @UserId = @UserId;
```

The reporter proposed a single `reference` field. Named claims cover it and
let a second application use a different ID without another DBHub field.

## Configuration

**Claims.** `claims` is an optional table on `[[principals]]`. A key is a
letter followed by letters, digits or underscores. A value is a nonblank
string or a safe integer. Use a string for a larger ID or one with leading
zeros. Existing checks for unset environment variables apply. A claim grants
nothing and does not change the principal ID.

**Bound parameters.** A parameter with `from` has exactly `name`, `type` and
`from`.

| `from` | `type` |
| --- | --- |
| `principal.id` | `string` |
| `principal.claims.<key>` | `string` or `integer` |

Reject any other `from` at load time. Also reject unknown fields on every
custom tool parameter. Today `form = "principal.id"` with a description loads
as an ordinary parameter, which lets the caller choose the identity. This can
reject an existing file that has a stray field.

**Claims are checked at load time.** Every principal granted a tool must have
each claim the tool binds, with the declared type. Otherwise the file is
rejected, as it is for a rule that names a missing tool or an unset token
variable.

```text
[[principals]] entry 3: claim 'employee_id' must be an integer. Tool 'approve_order' on source 'orders' needs it.
```

This catches `employee_id = "${ALICE_EMPLOYEE_ID}"` bound as an integer,
since interpolation always produces a string. One bad claim stops the whole
file from loading. A rejected reload keeps the previous configuration,
including its tokens and grants.

A file with a bound parameter and no `[[principals]]` is rejected too, since
nobody could call the tool.

## Behavior

1. **Listing.** A tool with a bound parameter is registered only for a named
   principal with a grant. Operator tokens and stdio do not list it, and
   calling it is answered like any unknown tool.
2. **Input.** The MCP schema has the caller's parameters only and is strict,
   so a call that passes `actor` fails validation.
3. **Values.** Once the connection is ready and the existing
   `CONFIG_CHANGED` check has passed, read the principal's ID or claims from
   the live access state. Take each value in parameter order from the
   arguments or the binding, then run the statement as today.
4. **Backstop.** If a handler is somehow reached without a principal or a
   value, fail with `PRINCIPAL_REQUIRED`. Never fall back to an argument, a
   default or NULL.

The live tool, grant and claims come from one configuration, which was
checked as a whole when it loaded. No claim values need to travel with the
request, and a call needs no comparison of its own. A claim edited while a
call waits for its connection applies to that call.

**Reporting.** At startup and after a reload, `describeAccess` prints one
line that names these tools.

```text
Access control: approve_order needs a named HTTP principal. Operator tokens and stdio do not list it.
```

The existing stdio message that the server "serves every tool" changes to
match.

**Errors.** Driver messages pass through, including business errors such as
`Order 123 is already approved`. The `Parameters:` line DBHub adds shows
`[123,"<bound>"]`.

**Workbench.** The operator API returns every parameter in order, with `from`
on bound ones and never a value. For a tool that has one, the Workbench shows
the SQL and says the tool needs a named principal, with no form or Run button.

## Limits to document

- Claims are identity data, not secrets. SQL can return them, quote them in
  an error or write them to database logs.
- A caller who also has a writable tool on the source can bypass the audited
  procedure.
- Pass the identity to the statement directly. Callers
  [share connections](../docs/config/access-control.mdx#shared-connections),
  so an ID stored in session state such as `CONTEXT_INFO` can be recorded for
  the next caller's write. Use a separate source for each caller if a trigger
  depends on it.

## Implementation

- [access-config.ts](../../src/config/access-config.ts): validate `claims`.
- [registry.ts](../../src/tools/registry.ts): validate `from` and reject
  unknown parameter fields.
- [grants.ts](../../src/access/grants.ts): keep claims by principal ID in the
  access state. Check them against granted tools in `buildAccessState`.
  Report bound tools in `describeAccess`.
- [prepare.ts](../../src/config/prepare.ts): reject bound parameters when the
  file has no principal.
- [custom-tool-handler.ts](../../src/tools/custom-tool-handler.ts): leave
  bound parameters out of the schema, resolve them and mask them in errors.
- [server.ts](../../src/server.ts): skip bound tools for callers without a
  principal, including when stdio re-registers after a reload.
- [tool-metadata.ts](../../src/utils/tool-metadata.ts),
  [openapi.yaml](../../src/api/openapi.yaml) and
  [ToolDetailView.tsx](../../frontend/src/components/views/ToolDetailView.tsx):
  the API field and Workbench notice.
- Docs: [Custom Tools](../docs/tools/custom-tools.mdx),
  [Access Control](../docs/config/access-control.mdx),
  [`--auth-token`](../docs/config/command-line.mdx),
  [dbhub.toml.example](../../dbhub.toml.example) and
  [CLAUDE.md](../../CLAUDE.md). Several say operators and stdio get every
  tool.

## Upgrade and rollback

Upgrade every instance before using `from`. An older version rejects a bound
parameter because it has no `description`, and rejects `claims` as an unknown
field. It cannot turn the identity into caller input.

To roll back, remove the bound tools, their `[[iam]]` references and all
`claims`. If that leaves a source with no `[[tools]]` entry, it gets the
default tools, including a writable `execute_sql`. Add an explicit
`search_objects` entry to avoid that.

## Tests

- Load the example. In both protocol versions, Alice lists only `order_id`,
  passing `actor` fails and the driver receives `[123, 42]`. Repeat with
  `principal.id`.
- Put the bound parameter first, and use it with numbered and positional
  placeholders and with no caller parameters.
- Reject an unknown `from`, a `form` typo, a missing or mistyped claim
  through a direct and a group grant, and a bound tool with no principal.
- Operator and stdio callers cannot list or call the tool, before and after
  a reload.
- Two principals calling at once each get their own value. A claim changed or
  a grant revoked while a call waits for its connection takes effect.
- A procedure error reaches the caller with only the bound value masked.
- The Workbench shows the notice and cannot run the tool.

## Later: JWT

A JWT authenticator could supply the same principal ID and claims from a
verified token. Those claims are not in the file, so that design has to carry
them on the request and check them at call time. It also needs its own rules
for issuers, grants and expiry.

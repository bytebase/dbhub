/**
 * The configuration examples of the Access Control page
 * (docs/docs/config/access-control.mdx), as they are written there. The
 * loader and the grant tests both read them, and the loader test checks that
 * the page still shows these, so an example in the documentation that stops
 * loading fails a test.
 */

export interface AccessExample {
  toml: string;
  /** The environment variables the example reads. */
  env: Record<string, string>;
  /** Its principals, in file order. */
  principals: string[];
}

const GETTING_STARTED = `
[[sources]]
id = "production"
dsn = "\${PROD_DSN}"

[[principals]]
id = "alice"
token = "\${ALICE_TOKEN}"

[[iam]]
source = "production"
tools = ["search_objects"]
members = ["alice"]
`;

const TEAM = `
[[principals]]
id = "alice"
token = "\${ALICE_TOKEN}"

[[principals]]
id = "claude-code"
token = "\${CLAUDE_TOKEN}"

[[principals]]
id = "weekly-report"
token = "\${REPORT_TOKEN}"

[[groups]]
id = "engineering"
members = ["alice", "claude-code"]

[[sources]]
id = "production"
dsn = "\${PROD_DSN}"

[[tools]]
source = "production"
name = "search_objects"

[[tools]]
source = "production"
name = "execute_sql"
readonly = true
max_rows = 1000

[[tools]]
source = "production"
name = "weekly_signups"
description = "Signups by UTC week"
statement = """
  SELECT date_trunc('week', created_at AT TIME ZONE 'UTC') AS week,
         count(*) AS signups
  FROM public.users WHERE NOT deleted
  GROUP BY 1 ORDER BY 1 DESC LIMIT 5
"""
readonly = true

[[iam]]
source = "production"
tools = ["search_objects"]
members = ["group:engineering"]

[[iam]]
source = "production"
tools = ["execute_sql"]
members = ["alice"]

[[iam]]
source = "production"
tools = ["weekly_signups"]
members = ["weekly-report"]
`;

const MONGODB = `
[[sources]]
id = "orders"
dsn = "\${ORDERS_RW_DSN}"

[[sources]]
id = "orders_ro"
dsn = "\${ORDERS_RO_DSN}"

[[tools]]
source = "orders_ro"
name = "search_objects"

[[tools]]
source = "orders_ro"
name = "execute_command"
readonly = true
max_rows = 1000

[[iam]]
source = "orders"
tools = ["execute_command"]
members = ["alice"]

[[iam]]
source = "orders_ro"
tools = ["search_objects", "execute_command"]
members = ["group:engineering"]
`;

const TEAM_ENV = {
  PROD_DSN: "postgres://dbhub:secret@db.internal:5432/app",
  ALICE_TOKEN: "alice-token-4f1c",
  CLAUDE_TOKEN: "claude-token-9b2e",
  REPORT_TOKEN: "report-token-7a3d",
};

/** The TOML blocks of the Access Control page, in the order it shows them. */
export const ACCESS_EXAMPLE_BLOCKS: string[] = [GETTING_STARTED, TEAM, MONGODB];

export const ACCESS_EXAMPLES: Record<string, AccessExample> = {
  "getting started": {
    toml: GETTING_STARTED,
    env: { PROD_DSN: TEAM_ENV.PROD_DSN, ALICE_TOKEN: TEAM_ENV.ALICE_TOKEN },
    principals: ["alice"],
  },
  "a team and a scheduled report": {
    toml: TEAM,
    env: TEAM_ENV,
    principals: ["alice", "claude-code", "weekly-report"],
  },
  // The design gives this one as an addition to the team's file.
  "a MongoDB source": {
    toml: TEAM + MONGODB,
    env: {
      ...TEAM_ENV,
      ORDERS_RW_DSN: "mongodb://writer:secret@mongo.internal:27017/orders",
      ORDERS_RO_DSN: "mongodb://reader:secret@mongo.internal:27017/orders",
    },
    principals: ["alice", "claude-code", "weekly-report"],
  },
};

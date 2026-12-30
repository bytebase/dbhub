import type { Tool } from '../types/datasource';
import { ApiError } from './errors';
import { generateId, ownValue } from '../lib/utils';

export interface QueryResult {
  /** Source text of the statement that produced this result, when known. */
  sql?: string;
  columns: string[];
  rows: any[][];
  rowCount: number;
  /** Whether more matching rows/objects exist beyond the applied limit. */
  truncated?: boolean;
  /** Optional engine note explaining inferred or sampled results (e.g. MongoDB/Redis). */
  note?: string;
}

interface McpResponse {
  result?: { content: Array<{ text: string }> };
  error?: { code: number; message: string };
}

type Row = Record<string, unknown>;

interface StatementResult {
  sql?: string;
  rows: Row[];
  count: number;
  truncated?: boolean;
}

interface ToolResult {
  success: boolean;
  data: {
    statements?: StatementResult[];
    rows?: Row[];
    results?: Row[];
    count?: number;
    truncated?: boolean;
    note?: string;
  } | null;
  error: string | null;
}

// Both the JSON-RPC envelope and the tool's text contain JSON. A parser
// error can quote the response body, so keep it out of Workbench errors.
function readJsonObject<T>(text: string): T {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    throw new ApiError('Invalid JSON in MCP response', 500);
  }
  throw new ApiError('Invalid response format', 500);
}

async function readToolData(response: Response): Promise<ToolResult['data']> {
  if (!response.ok) throw new ApiError(`HTTP error: ${response.status}`, response.status);

  // The legacy MCP transport wraps a single JSON-RPC reply in an SSE event.
  let body = await response.text();
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    const line = body.split('\n').find(line => line.startsWith('data: '));
    if (!line) throw new ApiError('No data event in SSE response', 500);
    body = line.slice('data: '.length);
  }

  const { error, result } = readJsonObject<McpResponse>(body);
  if (error) throw new ApiError(error.message, error.code);
  const text = result?.content?.[0]?.text;
  if (typeof text !== 'string' || !text) throw new ApiError('Invalid response format', 500);

  const tool = readJsonObject<ToolResult>(text);
  if (!tool.success || tool.error) throw new ApiError(tool.error || 'Tool execution failed', 500);
  return tool.data;
}

function toQueryResult(
  items: Row[],
  { count, sql, truncated, note }: { count: number; sql?: string; truncated?: boolean; note?: string },
): QueryResult {
  // Optional fields may first appear on a later row. Keep columns in first-seen order.
  const keys = new Set<string>();
  for (const item of items) {
    for (const key of Object.keys(item)) {
      if (item[key] !== undefined) keys.add(key);
    }
  }
  const columns = [...keys];
  return {
    sql,
    columns,
    rows: items.map(row => columns.map(key => ownValue(row, key) ?? null)),
    rowCount: count, // A write can affect rows without returning any.
    truncated,
    note,
  };
}

function queryResults(kind: Tool['kind'], data: ToolResult['data']): QueryResult[] {
  if (data && kind === 'health_check') return [toQueryResult([data], { count: 1 })];
  if (data?.statements?.length) {
    return data.statements.map(({ rows, sql, count, truncated }) =>
      toQueryResult(rows, { sql, count, truncated })
    );
  }

  // explain_sql returns plan rows and search_objects returns matching objects.
  const rows = data?.rows ?? data?.results;
  if (data && rows) {
    const { count, truncated, note } = data;
    return [toQueryResult(rows, { count: count ?? rows.length, truncated, note })];
  }
  return [{ columns: [], rows: [], rowCount: 0 }];
}

/** Return one result per statement, in execution order. */
export async function executeTool(
  tool: Pick<Tool, 'name' | 'kind'>,
  args: Record<string, any>
): Promise<QueryResult[]> {
  const response = await fetch('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: generateId(),
      method: 'tools/call',
      params: {
        name: tool.name,
        arguments: args,
      },
    }),
  });

  return queryResults(tool.kind, await readToolData(response));
}

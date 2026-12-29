import type { Tool } from '../types/datasource';
import { ApiError } from './errors';
import { generateId } from '../lib/utils';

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
  jsonrpc: string;
  id: string;
  result?: {
    content: Array<{ type: string; text: string }>;
  };
  error?: {
    code: number;
    message: string;
  };
}

interface StatementResult {
  sql?: string;
  rows: Record<string, any>[];
  count: number;
  truncated?: boolean;
}

interface ToolResultData {
  success: boolean;
  data: {
    statements?: StatementResult[];
    rows?: Record<string, any>[];
    results?: Record<string, any>[];
    count?: number;
    truncated?: boolean;
    note?: string;
    source_id?: string;
  } | null;
  error: string | null;
}

function toQueryResult(
  items: Record<string, any>[],
  meta: { sql?: string; count: number; truncated?: boolean; note?: string }
): QueryResult {
  if (items.length === 0) {
    // For INSERT/UPDATE/DELETE, rows is empty but count reflects affected rows
    return {
      sql: meta.sql,
      columns: [],
      rows: [],
      rowCount: meta.count,
      truncated: meta.truncated,
      note: meta.note,
    };
  }

  // Collect the ordered union of keys across all rows so optional fields
  // (e.g. table comment, column description, included_columns) that are absent
  // on the first row still appear as columns.
  const columnSet = new Set<string>();
  for (const item of items) {
    for (const key of Object.keys(item)) {
      if (item[key] !== undefined) {
        columnSet.add(key);
      }
    }
  }
  const columns = Array.from(columnSet);
  const rowArrays = items.map((row) =>
    columns.map((col) => (col in row && row[col] !== undefined ? row[col] : null))
  );

  return {
    sql: meta.sql,
    columns,
    rows: rowArrays,
    rowCount: meta.count,
    truncated: meta.truncated,
    note: meta.note,
  };
}

/**
 * Executes a tool and returns one `QueryResult` per statement in the batch -
 * a single SELECT (the common case) is an array of length 1, rather than
 * different statements' rows being merged together.
 */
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

  if (!response.ok) {
    throw new ApiError(`HTTP error: ${response.status}`, response.status);
  }

  // The stateless legacy path (2025-era MCP clients) answers spec-standard
  // SSE framing - a single "data: {...}" event per exchange - rather than a
  // plain JSON body, even though this fetch requests both content types.
  const text = await response.text();
  let mcpResponse: McpResponse;
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
    if (!dataLine) {
      throw new ApiError('No data event in SSE response', 500);
    }
    mcpResponse = JSON.parse(dataLine.slice('data: '.length));
  } else {
    mcpResponse = JSON.parse(text);
  }

  if (mcpResponse.error) {
    throw new ApiError(mcpResponse.error.message, mcpResponse.error.code);
  }

  if (!mcpResponse.result?.content?.[0]?.text) {
    throw new ApiError('Invalid response format', 500);
  }

  const toolResult: ToolResultData = JSON.parse(mcpResponse.result.content[0].text);

  if (!toolResult.success || toolResult.error) {
    throw new ApiError(toolResult.error || 'Tool execution failed', 500);
  }

  if (!toolResult.data) {
    return [{ columns: [], rows: [], rowCount: 0 }];
  }

  if (tool.kind === 'health_check') {
    return [toQueryResult([toolResult.data], { count: 1 })];
  }

  if (toolResult.data.statements?.length) {
    return toolResult.data.statements.map((statement) =>
      toQueryResult(statement.rows, {
        sql: statement.sql,
        count: statement.count,
        truncated: statement.truncated,
      })
    );
  }

  // explain_sql returns plan rows and search_objects returns matching objects.
  const rows = toolResult.data.rows ?? toolResult.data.results;
  if (rows) {
    return [
      toQueryResult(rows, {
        count: toolResult.data.count ?? rows.length,
        truncated: toolResult.data.truncated,
        note: toolResult.data.note,
      }),
    ];
  }

  return [{ columns: [], rows: [], rowCount: 0 }];
}

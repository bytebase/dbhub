export interface Request {
  id: string;
  timestamp: string;
  sourceId: string;
  toolName: string;
  sql: string;
  durationMs: number;
  client: string;
  /** ID of the named principal that made the call. Absent for every other caller. */
  principal?: string;
  success: boolean;
  error?: string;
}

export interface RequestsResponse {
  requests: Request[];
  total: number;
}

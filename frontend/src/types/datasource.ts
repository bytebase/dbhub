export type DatabaseType = 'postgres' | 'mysql' | 'mariadb' | 'sqlserver' | 'sqlite' | 'oracle' | 'clickhouse' | 'duckdb' | 'mongodb' | 'redis';

export interface SSHTunnel {
  enabled: boolean;
  ssh_host?: string;
  ssh_port?: number;
  ssh_user?: string;
}

export interface ToolParameter {
  name: string;
  type: string;
  required: boolean;
  description: string;
  /** Where DBHub takes the value from, for a parameter the caller does not supply. */
  from?: string;
}

export interface Tool {
  name: string;
  description: string;
  parameters: ToolParameter[];
  statement?: string;
  /** Where in `statement` ([start, end)) each parameter's value goes. */
  placeholders?: { start: number; end: number; parameter: string }[];
  readonly?: boolean;
  max_rows?: number;
}

export interface DataSource {
  id: string;
  type: DatabaseType;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  ssh_tunnel?: SSHTunnel;
  tools: Tool[];
}

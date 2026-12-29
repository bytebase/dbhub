import type { components } from '../../../src/api/openapi';

export type DataSource = components['schemas']['DataSource'];
export type DatabaseType = DataSource['type'];
export type SSHTunnel = components['schemas']['SSHTunnel'];
export type Tool = components['schemas']['Tool'];
export type ToolParameter = components['schemas']['ToolParameter'];

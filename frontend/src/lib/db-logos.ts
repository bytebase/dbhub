import type { DatabaseType } from '../types/datasource';
import PostgresLogo from '../assets/logos/postgres.svg';
import MySQLLogo from '../assets/logos/mysql.svg';
import MariaDBLogo from '../assets/logos/mariadb.svg';
import SQLServerLogo from '../assets/logos/sqlserver.svg';
import SQLiteLogo from '../assets/logos/sqlite.svg';
import OracleLogo from '../assets/logos/oracle.svg';
import ClickHouseLogo from '../assets/logos/clickhouse.svg';
import DuckDBLogo from '../assets/logos/duckdb.svg';
import MongoDBLogo from '../assets/logos/mongodb.svg';
import RedisLogo from '../assets/logos/redis.svg';

export const DB_LOGOS: Record<DatabaseType, string> = {
  postgres: PostgresLogo,
  mysql: MySQLLogo,
  mariadb: MariaDBLogo,
  sqlserver: SQLServerLogo,
  sqlite: SQLiteLogo,
  oracle: OracleLogo,
  clickhouse: ClickHouseLogo,
  duckdb: DuckDBLogo,
  mongodb: MongoDBLogo,
  redis: RedisLogo,
};

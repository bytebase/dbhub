/** Name DBHub gives the database for its connections and statements. */
export const APPLICATION_NAME = "dbhub";

let applicationVersion: string | undefined;

/** Called once at startup by server.ts, which owns reading package.json. */
export function setApplicationVersion(version: string | undefined): void {
  applicationVersion = version;
}

/** `dbhub/<version>` for connection-level identity; `dbhub` when the version is unknown (tests). */
export function getApplicationName(): string {
  return applicationVersion ? `${APPLICATION_NAME}/${applicationVersion}` : APPLICATION_NAME;
}

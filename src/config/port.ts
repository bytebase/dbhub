/** Only an HTTP listener can ask the OS to assign a port by passing zero. */
export function validPort(port: number, minimum: 0 | 1 = 1): boolean {
  return Number.isInteger(port) && port >= minimum && port <= 65535;
}

export function parsePort(value: string, label: string, minimum: 0 | 1 = 1): number {
  const port = Number(value);
  if (!/^\d+$/.test(value.trim()) || !validPort(port, minimum)) {
    throw new Error(`Invalid value for ${label}. Expected an integer between ${minimum} and 65535.`);
  }
  return port;
}

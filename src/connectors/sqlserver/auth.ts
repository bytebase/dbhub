import type sql from "mssql";
import { isDriverNotInstalled } from "../../utils/module-loader.js";
import type { SafeURL } from "../../utils/safe-url.js";

const ENTRA_METHODS = ["azure-active-directory-access-token", "entra-service-principal"] as const;
type EntraMethod = (typeof ENTRA_METHODS)[number];
export type SqlServerAuthentication = "ntlm" | EntraMethod;

export function isEntraAuthentication(method: unknown): method is EntraMethod {
  return ENTRA_METHODS.some(value => value === method);
}

// Validate the effective settings without loading Azure or reading credentials.
export function sqlServerAuth(
  query?: Map<string, string[]>,
  fields: { authentication?: SqlServerAuthentication; domain?: string } = {},
) {
  function option(key: "authentication" | "domain") {
    const values = query?.get(key);
    if (values && values.length > 1) throw new Error(`Specify ${key} only once.`);
    return fields[key] ?? values?.[0];
  }

  const method = option("authentication");
  const domain = option("domain");
  if (method === "ntlm") {
    if (typeof domain !== "string" || !domain.trim()) throw new Error("NTLM authentication requires 'domain' parameter");
    return { method, domain } as const;
  }
  if (method !== undefined && !isEntraAuthentication(method)) {
    throw new Error(`Invalid authentication. Valid values: ntlm, ${ENTRA_METHODS.join(", ")}`);
  }
  if (domain !== undefined) throw new Error("Parameter 'domain' requires 'authentication=ntlm'");
  return { method };
}

async function azureToken(): Promise<string> {
  const { DefaultAzureCredential } = await import("@azure/identity").catch(error => {
    if (!isDriverNotInstalled(error, "@azure/identity")) throw error;
    throw new Error('Azure AD authentication requires the "@azure/identity" package. Install it with: pnpm add @azure/identity');
  });
  try {
    const token = await new DefaultAzureCredential().getToken("https://database.windows.net/");
    return token.token;
  } catch (error) {
    throw new Error(`Failed to get Azure AD token: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function servicePrincipal() {
  const missing: string[] = [];
  function required(name: string) {
    const value = process.env[name] ?? "";
    if (!value.trim()) missing.push(name);
    return value;
  }
  const options = {
    clientId: required("AZURE_CLIENT_ID"),
    clientSecret: required("AZURE_CLIENT_SECRET"),
    tenantId: required("AZURE_TENANT_ID"),
  };
  if (missing.length) {
    throw new Error(`Entra service-principal authentication requires environment variables: ${missing.join(", ")}`);
  }
  return options;
}

export async function sqlServerCredentials(
  auth: ReturnType<typeof sqlServerAuth>,
  { username, password }: SafeURL,
): Promise<Pick<sql.config, "user" | "password" | "authentication">> {
  switch (auth.method) {
    case "azure-active-directory-access-token":
      return { authentication: { type: auth.method, options: { token: await azureToken() } } };
    case "entra-service-principal":
      return { authentication: { type: "azure-active-directory-service-principal-secret", options: servicePrincipal() } };
    case "ntlm":
      return { authentication: { type: auth.method, options: { domain: auth.domain, userName: username, password } } };
    case undefined:
      return { user: username, password };
  }
}

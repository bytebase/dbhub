import { isDriverNotInstalled } from "./module-loader.js";

interface RdsAuthTokenParams {
  hostname: string;
  port: number;
  username: string;
  region: string;
  profile?: string;
}

export async function generateRdsAuthToken({ profile, ...target }: RdsAuthTokenParams): Promise<string> {
  const { Signer } = await import("@aws-sdk/rds-signer").catch(error => {
    if (!isDriverNotInstalled(error, "@aws-sdk/rds-signer")) throw error;
    throw new Error(
      'AWS IAM authentication requires the "@aws-sdk/rds-signer" package. Install it with: pnpm add @aws-sdk/rds-signer'
    );
  });
  const { fromIni, fromNodeProviderChain } = await import("@aws-sdk/credential-providers");

  // Re-read rotated credentials on every request. A named profile must never
  // fall back to a different identity in the default provider chain.
  const credentials = profile
    ? fromIni({ profile, ignoreCache: true })
    : fromNodeProviderChain({ ignoreCache: true });
  return new Signer({ ...target, credentials }).getAuthToken();
}

import { isCommandConnectorType, type CommandConnectorType } from "./databases.js";

// The tools advertise these limits even when the optional drivers are absent.
const mongodb = { documentsPerCollection: 100, maxFieldDepth: 4 };
const redis = { keyTarget: 10_000, hashesPerNamespace: 100 };
const documents = `${mongodb.documentsPerCollection} documents per collection`;
const keys = `${redis.keyTarget.toLocaleString("en-US")} keys`;

interface SamplingRule {
  description: string;
  note(objectType: string, detailLevel: string): string | undefined;
}

export const SEARCH_SAMPLING = {
  mongodb: {
    ...mongodb,
    description:
      ". A schema is a database, a table is a collection and a column is a field path, " +
      `inferred from a sample of up to ${documents} (dotted paths, at most ${mongodb.maxFieldDepth} levels)`,
    note(objectType, detailLevel) {
      const listsFields =
        objectType === "column" || ((objectType === "table" || objectType === "view") && detailLevel !== "names");
      if (!listsFields) return;
      return `Fields are inferred from a sample of up to ${documents}, so one that few documents hold may be missing.`;
    },
  },
  redis: {
    ...redis,
    description:
      ". A schema is the logical database, a table is a key namespace (keys of one shape, named like user:{id}) " +
      `and a column is a hash field, all inferred from a sample of up to ${keys}. ` +
      "A namespace name is a label, not a SCAN pattern; its comment carries a key to read",
    note(objectType) {
      if (objectType !== "table" && objectType !== "column") return;
      return `Namespaces are inferred from a sample of up to ${keys}, and a comment says whether its count is counted or estimated. ` +
        "A namespace name is a label, not a SCAN pattern: {id} stands for exactly one segment; read the example key as it is, unless its comment says it is bytes shown as hex. " +
        `Fields are sampled from up to ${redis.hashesPerNamespace} hashes per namespace, so one may be missing.`;
    },
  },
} as const satisfies Record<CommandConnectorType, SamplingRule>;

export function samplingFor(dbType: string): SamplingRule | undefined {
  return isCommandConnectorType(dbType) ? SEARCH_SAMPLING[dbType] : undefined;
}

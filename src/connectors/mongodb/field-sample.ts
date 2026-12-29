/**
 * Field paths and types inferred from sampled documents, for search_objects.
 * A collection has no declared columns, so what it holds is read off a sample.
 */

import { DBRef } from "mongodb";
import type { TableColumn } from "../interface.js";
import { SEARCH_SAMPLING } from "../search-sampling.js";

/** Paths deeper than this are reported as their parent object, not descended into. */
export const MAX_FIELD_DEPTH = SEARCH_SAMPLING.mongodb.maxFieldDepth;

/** The types seen in one place: at a path, or among an array's elements. */
interface SeenTypes {
  types: Set<string>;
  /** What the arrays seen here hold */
  elements?: SeenTypes;
}

interface FieldStats extends SeenTypes {
  /** Documents in which the path held a value other than null */
  present: number;
}

const BSON_TYPE_NAMES = new Map([
  ["ObjectId", "objectId"],
  ["Int32", "int"],
  ["Double", "double"],
  ["Long", "long"],
  ["Decimal128", "decimal"],
  ["Binary", "binData"],
  ["UUID", "binData"],
  ["Timestamp", "timestamp"],
  ["BSONRegExp", "regex"],
  ["MinKey", "minKey"],
  ["MaxKey", "maxKey"],
  ["BSONSymbol", "symbol"],
]);

/**
 * The BSON type of a value read with `promoteValues: false`, by the names
 * MongoDB's own `$type` operator uses.
 */
export function bsonTypeName(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "double";
  if (typeof value === "bigint") return "long";
  if (Array.isArray(value)) return "array";
  if (value instanceof Date) return "date";
  if (value instanceof RegExp) return "regex";

  const { _bsontype } = value as { _bsontype?: unknown };
  if (typeof _bsontype !== "string") return "object";
  if (_bsontype === "Code") return (value as { scope?: unknown }).scope ? "javascriptWithScope" : "javascript";
  // Unknown tags and DBRef are documents (see fieldsOf).
  return BSON_TYPE_NAMES.get(_bsontype) ?? "object";
}

function isDocument(value: unknown): value is Record<string, unknown> {
  return bsonTypeName(value) === "object";
}

/**
 * A document's fields. bson reads a stored reference ({$ref, $id, ...}) into a
 * DBRef, but it is an ordinary document. A $ref with one dot in it is split
 * while decoding, so it also lists a $db that the document does not have:
 * nothing here can tell that from a $db that was stored.
 */
function fieldsOf(document: Record<string, unknown>): [string, unknown][] {
  return Object.entries(document instanceof DBRef ? document.toJSON() : document);
}

class FieldCollector {
  readonly fields = new Map<string, FieldStats>();

  private stats(path: string): FieldStats {
    let stats = this.fields.get(path);
    if (!stats) {
      stats = { types: new Set(), present: 0 };
      this.fields.set(path, stats);
    }
    return stats;
  }

  /** Record one document's fields; `seen` collects the paths it holds a value for. */
  addDocument(document: Record<string, unknown>): void {
    const seen = new Set<string>();
    this.addFields(document, "", 1, seen);
    for (const path of seen) {
      this.stats(path).present++;
    }
  }

  private addFields(document: Record<string, unknown>, prefix: string, depth: number, seen: Set<string>): void {
    for (const [key, value] of fieldsOf(document)) {
      const path = prefix ? `${prefix}.${key}` : key;
      const type = bsonTypeName(value);
      const stats = this.stats(path);
      stats.types.add(type);
      if (type !== "null") {
        seen.add(path);
      }
      if (type === "array") {
        this.addElements(value as unknown[], path, depth, stats, seen);
      } else if (type === "object" && depth < MAX_FIELD_DEPTH) {
        this.addFields(value as Record<string, unknown>, path, depth + 1, seen);
      }
    }
  }

  /**
   * An array contributes its element types and the paths inside its elements,
   * never one path per index. An array inside it keeps its own element types.
   */
  private addElements(elements: unknown[], path: string, depth: number, holder: SeenTypes, seen: Set<string>): void {
    const stats = (holder.elements ??= { types: new Set() });
    for (const element of elements) {
      stats.types.add(bsonTypeName(element));
      if (Array.isArray(element)) {
        this.addElements(element, path, depth, stats, seen);
      } else if (isDocument(element) && depth < MAX_FIELD_DEPTH) {
        this.addFields(element, path, depth + 1, seen);
      }
    }
  }
}

/** `string`, `objectId | null`, `array<object | string>`, `array<array<double>>`: null last, the rest as first seen. */
function describeTypes(stats: SeenTypes): string {
  const names = [...stats.types]
    .filter((type) => type !== "null")
    .map((type) => (type === "array" && stats.elements?.types.size ? `array<${describeTypes(stats.elements)}>` : type));
  if (stats.types.has("null")) {
    names.push("null");
  }
  return names.join(" | ");
}

/**
 * One TableColumn per distinct field path in the sample, in the order first
 * seen. `is_nullable` is YES when a sampled document lacks the path or holds
 * null there.
 */
export function inferFields(documents: Record<string, unknown>[]): TableColumn[] {
  const collector = new FieldCollector();
  for (const document of documents) {
    collector.addDocument(document);
  }
  return [...collector.fields].map(([path, stats]) => ({
    column_name: path,
    data_type: describeTypes(stats),
    is_nullable: stats.present < documents.length ? "YES" : "NO",
    column_default: null,
    description: null,
  }));
}

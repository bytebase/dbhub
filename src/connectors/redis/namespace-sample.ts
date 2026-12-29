/**
 * Groups sampled keys into namespaces, which search_objects lists where a
 * SQL engine has tables. The connector does the sampling.
 *
 * A key is split on ":". A segment becomes {id} when it looks like an
 * identifier, or when many distinct values follow the same prefix. Keys that
 * end up with the same shape form a namespace; a key with no {id} in its
 * shape is listed under its own name.
 *
 * A namespace name is a label for a group DBHub inferred, not a SCAN pattern:
 * {id} stands for exactly one segment and a glob `*` does not.
 */

export interface SampledKey {
  key: string;
  /** What TYPE reports: string, hash, list, set, zset, stream, ReJSON-RL, ... */
  type: string;
  /** Present only for non-UTF-8 keys. HSCAN needs the original bytes. */
  raw?: Buffer;
}

export interface KeyNamespace {
  name: string;
  /** Types seen among the namespace's sampled keys, most common first. */
  types: string[];
  /** One sampled key: one that can be read by this name, when the namespace has any. */
  example: string;
  /** False when every sampled key is bytes shown as hex, so `example` is not a name to read. */
  exampleReadable: boolean;
  /** The sampled keys, in the order they were sampled. */
  keys: SampledKey[];
}

export const ID_PLACEHOLDER = "{id}";

/** Distinct values after one prefix beyond which the position is taken for an identifier. */
const MAX_DISTINCT_VALUES = 20;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function looksLikeId(segment: string): boolean {
  return /^\d+$/.test(segment) || UUID.test(segment) || /^[0-9a-f]{16,}$/i.test(segment);
}

/** SCAN may repeat a key within or across batches. Deduplicate before TYPE. */
export function freshKeys(batch: Buffer[], seen: Set<string>): Buffer[] {
  return batch.filter((key) => {
    const id = key.toString("hex");
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** Group the distinct keys returned by SCAN, largest namespace first. */
export function groupKeyNamespaces(sample: readonly SampledKey[]): KeyNamespace[] {
  const shaped = sample.map((entry) => ({
    entry,
    segments: entry.key.split(":").map((segment) => (looksLikeId(segment) ? ID_PLACEHOLDER : segment)),
  }));

  // Left to right, so a prefix is already in its final shape when the values
  // after it are counted. The first segment has no prefix and is never folded:
  // a database of unrelated single-word keys is not one namespace.
  const depth = Math.max(0, ...shaped.map((item) => item.segments.length));
  for (let position = 1; position < depth; position++) {
    const valuesByPrefix = new Map<string, Set<string>>();
    for (const { segments } of shaped) {
      if (segments.length <= position || segments[position] === ID_PLACEHOLDER) {
        continue;
      }
      const prefix = segments.slice(0, position).join(":");
      let values = valuesByPrefix.get(prefix);
      if (!values) {
        valuesByPrefix.set(prefix, (values = new Set()));
      }
      values.add(segments[position]);
    }
    for (const { segments } of shaped) {
      if (segments.length <= position) {
        continue;
      }
      const values = valuesByPrefix.get(segments.slice(0, position).join(":"));
      if (values && values.size > MAX_DISTINCT_VALUES) {
        segments[position] = ID_PLACEHOLDER;
      }
    }
  }

  const groups = new Map<string, SampledKey[]>();
  for (const { entry, segments } of shaped) {
    const name = segments.join(":");
    const keys = groups.get(name);
    if (keys) {
      keys.push(entry);
    } else {
      groups.set(name, [entry]);
    }
  }

  return [...groups.entries()]
    .map(([name, keys]) => {
      const typeCounts = new Map<string, number>();
      for (const { type } of keys) {
        typeCounts.set(type, (typeCounts.get(type) ?? 0) + 1);
      }
      const readable = keys.find((entry) => entry.raw === undefined);
      return {
        name,
        types: [...typeCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([type]) => type),
        example: (readable ?? keys[0]).key,
        exampleReadable: readable !== undefined,
        keys,
      };
    })
    .sort((a, b) => b.keys.length - a.keys.length || a.name.localeCompare(b.name));
}

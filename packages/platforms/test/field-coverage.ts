import type { Json, Platform, RawPosting, SourceConfig } from "@tallo/contracts";
import { isObject } from "@tallo/contracts";

type Reads = Set<string>;

interface FieldCoverageOptions {
  /** Extra mapped path globs beyond the Proxy-tracked reads. */
  reads?: readonly string[];
  /** Documented-ignored path globs. */
  ignored?: readonly string[];
  /** Path globs of source subtrees copied wholesale by map; every leaf at or below one is mapped. */
  copied?: readonly string[];
}

function track(value: Json | undefined, path: string, reads: Reads): Json | undefined {
  if (value === null || typeof value !== "object") return value;
  return new Proxy(value, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && !Array.isArray(target))
        reads.add(`${path}.${prop}`.replace(/^\./, ""));
      const next = Reflect.get(target, prop, receiver) as Json | undefined;
      const segment =
        Array.isArray(target) && /^\d+$/.test(String(prop)) ? "[]" : `.${String(prop)}`;
      return typeof prop === "string"
        ? track(next, `${path}${segment}`.replace(/^\./, ""), reads)
        : next;
    },
  }) as Json;
}

function leafPaths(value: Json | undefined, path = "", out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const entry of value) leafPaths(entry, `${path}[]`, out);
  else if (isObject(value))
    for (const [key, entry] of Object.entries(value))
      leafPaths(entry, path ? `${path}.${key}` : key, out);
  else if (path) out.add(path);
  return out;
}

function normalize(path: string): string {
  return path.replace(/\[\]/g, "").replace(/^(?:listing|detail)\./, "");
}

function globMatch(pattern: string, value: string): boolean {
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`).test(value);
}

function inSubtree(patterns: readonly string[], path: string): boolean {
  const parts = path.split(".");
  for (let length = parts.length; length > 0; length--) {
    const prefix = parts.slice(0, length).join(".");
    if (patterns.some((pattern) => globMatch(pattern, prefix))) return true;
  }
  return false;
}

/**
 * Leaf paths in a fixture posting that the map neither reads (tracked access or `reads`) nor covers by
 * `ignored` globs or `copied` whole-subtree declarations.
 */
export function uncoveredFields(
  platform: Platform,
  source: SourceConfig,
  posting: RawPosting,
  spec: readonly string[] | FieldCoverageOptions = [],
): string[] {
  const options: FieldCoverageOptions = Array.isArray(spec)
    ? { ignored: spec as readonly string[] }
    : (spec as FieldCoverageOptions);
  const reads = new Set<string>();
  const tracked: RawPosting = {
    ...posting,
    listing: track(posting.listing, "listing", reads)!,
    ...(posting.detail === undefined ? {} : { detail: track(posting.detail, "detail", reads) }),
  };
  platform.map(tracked, source);
  const readPaths = new Set([...reads].map(normalize));
  const readPatterns = (options.reads ?? []).map(normalize);
  const ignoredPatterns = (options.ignored ?? []).map(normalize);
  const copiedPatterns = (options.copied ?? []).map(normalize);
  const leaves = new Set([
    ...leafPaths(posting.listing, "listing"),
    ...(posting.detail === undefined ? [] : leafPaths(posting.detail, "detail")),
  ]);
  return [...leaves]
    .filter((path) => {
      const normalized = normalize(path);
      if (readPaths.has(normalized)) return false;
      if (readPatterns.some((pattern) => globMatch(pattern, normalized))) return false;
      if (ignoredPatterns.some((pattern) => globMatch(pattern, normalized))) return false;
      return !inSubtree(copiedPatterns, normalized);
    })
    .sort();
}

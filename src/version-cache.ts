import { versionPath, type Distribution } from "./catalog.ts";
import { record, stableVersion, timestamp } from "./contract.ts";
import { MAX_AGE_SECONDS, type CheckedRelease } from "./resolver.ts";

interface EdgeCache {
  match(key: Request): Promise<Response | undefined>;
  put(key: Request, response: Response): Promise<void>;
}

// Keeps the last eligible result per route until its 24-hour stale bound, so a
// cold instance can answer while the upstream or a too-young release blocks a
// new result. Callers decide whether an entry is still fresh.
export interface VersionCache {
  read(origin: string, entry: Distribution, now: number): Promise<CheckedRelease | undefined>;
  write(origin: string, entry: Distribution, checked: CheckedRelease, now: number): void;
}

// Bounds the per-instance write deduplication; origins are configured hosts.
const MAX_WRITTEN_KEYS = 64;

const key = (origin: string, entry: Distribution) =>
  new Request(new URL(versionPath(entry), origin));

async function parse(
  result: Response | undefined,
  entry: Distribution,
  now: number,
): Promise<CheckedRelease | undefined> {
  if (!result || result.status !== 200) return;
  const value = record(await result.json());
  const release = record(value?.release);
  const checkedAt = value?.checkedAt;
  const version = release?.latest_version;
  const published = timestamp(release?.published_at, now);
  if (
    !stableVersion(version) ||
    !published ||
    typeof checkedAt !== "number" ||
    !Number.isSafeInteger(checkedAt) ||
    checkedAt > now ||
    now - checkedAt >= MAX_AGE_SECONDS * 1000 ||
    Date.parse(published) > checkedAt
  )
    return;
  const tag = encodeURIComponent(entry.source.tagPrefix + version);
  const url =
    "https://github.com/sebastian-software/" + entry.source.repository + "/releases/tag/" + tag;
  if (release?.release_url !== url) return;
  return {
    checkedAt,
    release: { latest_version: version, published_at: published, release_url: url },
  };
}

export function createVersionCache(
  open: () => Promise<EdgeCache>,
  waitUntil: (work: Promise<unknown>) => void,
): VersionCache {
  // The newest snapshot this instance already stored per key. A newer result
  // replaces it; repeating the same snapshot does not cause another write.
  const written = new Map<string, number>();
  return {
    async read(origin, entry, now) {
      // A slow cache must leave time for regular update resolution.
      let stop = () => {};
      try {
        const lookup = (async () =>
          parse(await (await open()).match(key(origin, entry)), entry, now))();
        return await Promise.race([
          lookup,
          new Promise<undefined>((resolve) => {
            const timer = setTimeout(resolve, 30);
            stop = () => clearTimeout(timer);
          }),
        ]);
      } catch {
        return undefined;
      } finally {
        stop();
      }
    },
    write(origin, entry, checked, now) {
      const remaining = Math.floor((checked.checkedAt + MAX_AGE_SECONDS * 1000 - now) / 1000);
      if (remaining <= 0) return;
      const request = key(origin, entry);
      const previous = written.get(request.url);
      if (previous !== undefined && previous >= checked.checkedAt) return;
      if (previous === undefined && written.size >= MAX_WRITTEN_KEYS) written.clear();
      written.set(request.url, checked.checkedAt);
      const write = async () => {
        const cache = await open();
        // Another instance may already have stored a newer snapshot. The Cache
        // API offers no atomic replace, so this narrows rather than closes
        // the window for an out-of-order write.
        // A failed lookup or body read skips this write (and allows a retry)
        // rather than risk replacing a newer entry. Ordering uses the raw
        // snapshot time, independent of read eligibility, so clock skew
        // between instances cannot let an older snapshot win. Only an entry
        // that was read and is malformed gets replaced.
        const stored = await cache.match(request);
        const body = stored?.status === 200 ? await stored.text() : undefined;
        let storedAt: unknown;
        try {
          storedAt = body === undefined ? undefined : record(JSON.parse(body))?.checkedAt;
        } catch {
          storedAt = undefined;
        }
        if (
          typeof storedAt === "number" &&
          Number.isSafeInteger(storedAt) &&
          storedAt >= checked.checkedAt
        )
          return;
        await cache.put(
          request,
          Response.json(checked, { headers: { "Cache-Control": "max-age=" + remaining } }),
        );
      };
      try {
        waitUntil(
          write().catch(() => {
            // Allow a later request to retry a failed write.
            if (written.get(request.url) === checked.checkedAt) written.delete(request.url);
          }),
        );
      } catch {
        // A cache write cannot change an update response.
      }
    },
  };
}

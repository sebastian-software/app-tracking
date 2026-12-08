import { versionPath, type Distribution } from "./catalog.ts";
import { record, stableVersion, timestamp } from "./contract.ts";
import { FRESH_SECONDS, type CheckedRelease } from "./resolver.ts";

interface EdgeCache {
  match(key: Request): Promise<Response | undefined>;
  put(key: Request, response: Response): Promise<void>;
}

export interface VersionCache {
  read(origin: string, entry: Distribution, now: number): Promise<CheckedRelease | undefined>;
  write(origin: string, entry: Distribution, checked: CheckedRelease, now: number): void;
}

const key = (origin: string, entry: Distribution) =>
  new Request(new URL(versionPath(entry), origin));

export function createVersionCache(
  open: () => Promise<EdgeCache>,
  waitUntil: (work: Promise<unknown>) => void,
): VersionCache {
  return {
    async read(origin, entry, now) {
      // A slow cache must leave time for regular update resolution.
      let stop = () => {};
      try {
        const lookup = (async () => {
          const result = await (await open()).match(key(origin, entry));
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
            now - checkedAt >= FRESH_SECONDS * 1000 ||
            Date.parse(published) > checkedAt
          )
            return;
          const tag = encodeURIComponent(entry.source.tagPrefix + version);
          const url =
            "https://github.com/sebastian-software/" +
            entry.source.repository +
            "/releases/tag/" +
            tag;
          if (release?.release_url !== url) return;
          return {
            checkedAt,
            release: { latest_version: version, published_at: published, release_url: url },
          };
        })();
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
      const remaining = Math.floor((checked.checkedAt + FRESH_SECONDS * 1000 - now) / 1000);
      if (remaining <= 0) return;
      const write = async () => {
        const cache = await open();
        await cache.put(
          key(origin, entry),
          Response.json(checked, { headers: { "Cache-Control": "max-age=" + remaining } }),
        );
      };
      try {
        waitUntil(write().catch(() => undefined));
      } catch {
        // A cache write cannot change an update response.
      }
    },
  };
}

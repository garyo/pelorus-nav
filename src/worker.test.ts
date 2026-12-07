import { describe, expect, it } from "vitest";
import worker, {
  assetPathFor,
  guidePageFor,
  parseRange,
  resolveRange,
} from "./worker";

type WorkerEnv = Parameters<typeof worker.fetch>[1];

const KEY = "nautical-test.pmtiles";
const DATA = new TextEncoder().encode("0123456789");

/** An R2 bucket holding DATA at KEY, with R2's range semantics: it throws
 *  for a range starting at or past the end and clamps one running past it. */
function fakeBucket(failure?: Error): R2Bucket {
  const size = DATA.length;
  const meta = {
    key: KEY,
    size,
    httpEtag: '"etag"',
    uploaded: new Date(0),
  };
  return {
    async head(key: string) {
      return key === KEY ? meta : null;
    },
    async get(key: string, options?: { range?: R2Range }) {
      if (failure) throw failure;
      if (key !== KEY) return null;
      const range = options?.range ?? { offset: 0 };
      let offset: number;
      let length: number;
      if ("suffix" in range) {
        length = Math.min(range.suffix, size);
        offset = size - length;
      } else {
        offset = range.offset ?? 0;
        length = range.length ?? size - offset;
      }
      if (offset >= size || length <= 0) {
        throw new Error("get: The requested range is not satisfiable (10039)");
      }
      const bytes = DATA.slice(offset, Math.min(offset + length, size));
      return { ...meta, body: new Response(bytes).body };
    },
  } as unknown as R2Bucket;
}

async function fetchRange(
  range: string,
  { key = KEY, bucket = fakeBucket() } = {},
): Promise<Response> {
  const request = new Request(`https://pelorus-nav.com/${key}`, {
    headers: { range, origin: "https://localhost" },
  });
  const env = { TILES: bucket } as unknown as WorkerEnv;
  return worker.fetch(request, env, {} as ExecutionContext);
}

describe("parseRange", () => {
  it("parses the three single-range forms", () => {
    expect(parseRange("bytes=2-5")).toEqual({ offset: 2, length: 4 });
    expect(parseRange("bytes=2-")).toEqual({ offset: 2 });
    expect(parseRange("bytes=-3")).toEqual({ suffix: 3 });
  });

  it("rejects malformed ranges", () => {
    for (const header of [
      "bytes=5-2",
      "bytes=-",
      "bytes=0-1,4-5",
      "items=0-1",
      "bytes=99999999999999999999-",
    ]) {
      expect(parseRange(header), header).toBeNull();
    }
  });
});

describe("resolveRange", () => {
  it("clamps to the object and rejects ranges past its end", () => {
    expect(resolveRange({ offset: 5, length: 100 }, 10)).toEqual({
      start: 5,
      end: 9,
    });
    expect(resolveRange({ suffix: 50 }, 10)).toEqual({ start: 0, end: 9 });
    expect(resolveRange({ offset: 10 }, 10)).toBeNull();
    expect(resolveRange({ suffix: 0 }, 10)).toBeNull();
    expect(resolveRange({ suffix: 1 }, 0)).toBeNull();
  });
});

describe("tile Range requests", () => {
  it.each([
    ["bytes=0-3", "bytes 0-3/10", "0123"],
    ["bytes=5-100", "bytes 5-9/10", "56789"],
    ["bytes=7-", "bytes 7-9/10", "789"],
    ["bytes=-4", "bytes 6-9/10", "6789"],
    ["bytes=-50", "bytes 0-9/10", "0123456789"],
  ])("serves %s as 206 %s", async (range, contentRange, body) => {
    const response = await fetchRange(range);
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(contentRange);
    expect(response.headers.get("content-length")).toBe(String(body.length));
    expect(await response.text()).toBe(body);
  });

  it.each([
    "bytes=999999999999-",
    "bytes=10-",
    "bytes=10-20",
    "bytes=-0",
    "bytes=5-2",
    "bytes=0-1,4-5",
  ])("answers %s with 416 and the object size", async (range) => {
    const response = await fetchRange(range);
    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe("bytes */10");
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://localhost",
    );
  });

  it("answers a missing object with 404 whatever the range", async () => {
    for (const range of ["bytes=0-3", "bytes=999999999999-", "bytes=5-2"]) {
      const response = await fetchRange(range, { key: "missing.pmtiles" });
      expect(response.status, range).toBe(404);
    }
  });

  it("propagates R2 failures unrelated to the range", async () => {
    const outage = new Error("R2 unavailable");
    await expect(
      fetchRange("bytes=0-3", { bucket: fakeBucket(outage) }),
    ).rejects.toBe(outage);
  });
});

describe("CSP reports", () => {
  const report = JSON.stringify({
    "csp-report": {
      "effective-directive": "script-src-elem",
      "blocked-uri": "inline",
      "document-uri": "https://pelorus-nav.com/app",
    },
  });

  async function postReport(putError?: Error): Promise<Response> {
    const bucket = {
      async put() {
        if (putError) throw putError;
        return null;
      },
    } as unknown as R2Bucket;
    const request = new Request("https://pelorus-nav.com/api/csp-report", {
      method: "POST",
      headers: { "content-type": "application/csp-report" },
      body: report,
    });
    const env = { TILES: bucket } as unknown as WorkerEnv;
    return worker.fetch(request, env, {} as ExecutionContext);
  }

  it("stores a report", async () => {
    expect((await postReport()).status).toBe(204);
  });

  it("accepts a report that lost a race to write the same record", async () => {
    const race = new Error(
      "put: Reduce your concurrent request rate for the same object. (10058)",
    );
    expect((await postReport(race)).status).toBe(204);
  });

  it("fails on other storage errors", async () => {
    await expect(
      postReport(new Error("put: internal (10001)")),
    ).rejects.toThrow("10001");
  });
});

describe("page routing", () => {
  /** An assets binding holding `files` (path → HTML), with the "404-page"
   *  not-found handling of wrangler.toml. */
  function fakeAssets(files: Record<string, string>): Fetcher {
    return {
      async fetch(input: Request) {
        const body = files[new URL(input.url).pathname];
        return body === undefined
          ? new Response("Not found", { status: 404 })
          : new Response(body, { headers: { "content-type": "text/html" } });
      },
    } as unknown as Fetcher;
  }

  const env = {
    ASSETS: fakeAssets({
      "/landing.html": "landing",
      "/index.html": "app shell",
      "/privacy.html": "privacy",
      "/doc/userguide/index.html": "guide",
      "/doc/userguide/routes.html": "routes",
    }),
  } as unknown as WorkerEnv;

  const get = (url: string) =>
    worker.fetch(new Request(url), env, {} as ExecutionContext);

  it("maps page URLs to their assets", () => {
    expect(assetPathFor("/")).toBe("/landing.html");
    expect(assetPathFor("/privacy")).toBe("/privacy.html");
    expect(assetPathFor("/app")).toBe("/index.html");
    expect(assetPathFor("/app/")).toBe("/index.html");
    expect(assetPathFor("/doc/userguide/")).toBe("/doc/userguide/index.html");
    expect(assetPathFor("/doc/userguide/routes.html")).toBe(
      "/doc/userguide/routes.html",
    );
    expect(assetPathFor("/apple")).toBe("/apple");
  });

  it("guesses the guide page a bare page name meant", () => {
    expect(guidePageFor("/features")).toBe("/doc/userguide/features.html");
    expect(guidePageFor("/doc/userguide/routes/")).toBe(
      "/doc/userguide/routes.html",
    );
    expect(guidePageFor("/a/b")).toBeNull();
    expect(guidePageFor("/404")).toBeNull();
  });

  it("redirects plain HTTP to HTTPS", async () => {
    const response = await get("http://pelorus-nav.com/privacy?x=1");
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe(
      "https://pelorus-nav.com/privacy?x=1",
    );
    expect((await get("http://localhost:8787/privacy")).status).toBe(200);
  });

  it("redirects /privacy.html to its clean URL", async () => {
    const response = await get("https://pelorus-nav.com/privacy.html");
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe(
      "https://pelorus-nav.com/privacy",
    );
  });

  it("serves the app shell only under /app", async () => {
    expect(await (await get("https://pelorus-nav.com/app")).text()).toBe(
      "app shell",
    );
    expect((await get("https://pelorus-nav.com/nowhere")).status).toBe(404);
    expect(
      (await get("https://pelorus-nav.com/doc/userguide/nowhere.html")).status,
    ).toBe(404);
  });

  it("redirects a bare guide page name to the page", async () => {
    for (const url of [
      "https://pelorus-nav.com/routes",
      "https://pelorus-nav.com/doc/userguide/routes",
    ]) {
      const response = await get(url);
      expect(response.status).toBe(301);
      expect(response.headers.get("location")).toBe(
        "https://pelorus-nav.com/doc/userguide/routes.html",
      );
    }
  });
});

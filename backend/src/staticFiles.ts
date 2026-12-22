/**
 * Serves the game page (frontend build embedded into the binary) from the
 * boardgame.io server, so page, lobby API and Socket.IO share one origin.
 *
 * Registered before the lobby router:
 * - GET/HEAD of an embedded file → the file
 * - any other GET/HEAD path without a file extension → index.html (the page
 *   handles its own routes)
 * - /games and /games/... → untouched, the lobby API answers as before
 * Socket.IO requests never reach Koa: engine.io handles /socket.io/ first.
 */
import { extname } from "path";
import { Readable } from "stream";

/** Minimal Koa context — Koa itself is only a transitive dependency. */
export interface StaticContext {
  method: string;
  path: string;
  status: number;
  body: unknown;
  type: string;
  set(field: string, value: string): void;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

/** Hashed build output never changes under the same name. */
const IMMUTABLE = "public, max-age=31536000, immutable";
/** Everything else (index.html, sw.js, manifest, icons) is revalidated. */
const REVALIDATE = "no-cache";

/** Bun.file can read the binary's "/$bunfs/" — fs streams cannot. */
function openFile(path: string): Readable {
  const { Bun } = globalThis as unknown as { Bun: { file(p: string): Blob } };
  return Readable.fromWeb(Bun.file(path).stream() as never);
}

function isApiPath(path: string): boolean {
  return path === "/games" || path.startsWith("/games/");
}

/**
 * Files are streamed from the binary on every request, not cached: a cached
 * copy of the page stays on the JS heap for the life of the process.
 *
 * @param assets URL path → readable file path (see embedded/index.ts)
 * @param open   opens a file as a stream (injectable for tests)
 */
export function serveStatic(
  assets: Record<string, string>,
  open: (path: string) => Readable = openFile,
) {
  const hasPage = "/index.html" in assets;

  return async (ctx: StaticContext, next: () => Promise<unknown>): Promise<unknown> => {
    if ((ctx.method !== "GET" && ctx.method !== "HEAD") || isApiPath(ctx.path)) return next();

    let urlPath = ctx.path === "/" ? "/index.html" : ctx.path;
    if (!(urlPath in assets)) {
      // Unknown file → 404 from the router; unknown page route → the page
      if (!hasPage || extname(urlPath) !== "") return next();
      urlPath = "/index.html";
    }

    ctx.status = 200;
    ctx.type = CONTENT_TYPES[extname(urlPath).toLowerCase()] ?? "application/octet-stream";
    ctx.set("Cache-Control", urlPath.startsWith("/assets/") ? IMMUTABLE : REVALIDATE);
    ctx.body = open(assets[urlPath]);
    return undefined;
  };
}

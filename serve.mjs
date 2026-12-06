import http from "node:http";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const files = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/404.html", ["404.html", "text/html; charset=utf-8"]],
  ["/favicon.ico", ["favicon.ico", "image/x-icon"]],
  ["/robots.txt", ["robots.txt", "text/plain; charset=utf-8"]],
  ["/sitemap.xml", ["sitemap.xml", "application/xml; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/script.js", ["script.js", "text/javascript; charset=utf-8"]],
  ["/repository-order.mjs", ["repository-order.mjs", "text/javascript; charset=utf-8"]],
  ["/repositories-data.mjs", ["repositories-data.mjs", "text/javascript; charset=utf-8"]],
  ["/donation-addresses.mjs", ["donation-addresses.mjs", "text/javascript; charset=utf-8"]],
  ["/alien-backdrop.mjs", ["alien-backdrop.mjs", "text/javascript; charset=utf-8"]],
  ["/assets/wordmark.svg", ["assets/wordmark.svg", "image/svg+xml"]],
  ["/assets/favicon.svg", ["assets/favicon.svg", "image/svg+xml"]],
  ["/assets/apple-touch-icon.png", ["assets/apple-touch-icon.png", "image/png"]],
  ["/assets/momentum-falls.png", ["assets/momentum-falls.png", "image/png"]],
  ["/assets/edgepillar-card.png", ["assets/edgepillar-card.png", "image/png"]],
  ["/dev/", ["dev/index.html", "text/html; charset=utf-8"]],
  ["/dev/index.html", ["dev/index.html", "text/html; charset=utf-8"]],
  ["/dev/styles.css", ["dev/styles.css", "text/css; charset=utf-8"]],
  ["/dev/app.mjs", ["dev/app.mjs", "text/javascript; charset=utf-8"]],
  ["/dev/feed-model.mjs", ["dev/feed-model.mjs", "text/javascript; charset=utf-8"]],
  ["/dev/view-helpers.mjs", ["dev/view-helpers.mjs", "text/javascript; charset=utf-8"]],
  ["/dev/volume-history.mjs", ["dev/volume-history.mjs", "text/javascript; charset=utf-8"]],
  ["/dev/volume-history.json", ["dev/volume-history.json", "application/json; charset=utf-8"]],
  ["/dev/feed.json", ["dev/feed.json", "application/json; charset=utf-8"]],
  ["/dev/fonts/space-grotesk-latin-wght-normal.woff2", ["dev/fonts/space-grotesk-latin-wght-normal.woff2", "font/woff2"]],
  ["/dev/fonts/jetbrains-mono-latin-wght-normal.woff2", ["dev/fonts/jetbrains-mono-latin-wght-normal.woff2", "font/woff2"]],
  ["/dev/fonts/space-grotesk-OFL.txt", ["dev/fonts/space-grotesk-OFL.txt", "text/plain; charset=utf-8"]],
  ["/dev/fonts/jetbrains-mono-OFL.txt", ["dev/fonts/jetbrains-mono-OFL.txt", "text/plain; charset=utf-8"]],
]);

const port = Number(process.env.PORT || 4173);
const server = http.createServer(async (request, response) => {
  const pathname = new URL(request.url, "http://localhost").pathname;
  const file = files.get(pathname);
  if (!["GET", "HEAD"].includes(request.method)) {
    response.writeHead(405, { Allow: "GET, HEAD" });
    response.end("Method not allowed");
    return;
  }
  if (pathname === "/dev") {
    response.writeHead(308, { Location: "/dev/" });
    response.end();
    return;
  }
  if (!file) {
    // GitHub Pages answers missing paths with the site's 404 page.
    const body = await readFile(new URL("404.html", import.meta.url));
    response.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    response.end(request.method === "HEAD" ? undefined : body);
    return;
  }
  try {
    const body = await readFile(new URL(file[0], import.meta.url));
    const headers = {
      "Content-Type": file[1],
      "Content-Length": body.byteLength,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    };
    if (pathname === "/dev/feed.json") {
      headers.ETag = '"' + createHash("sha256").update(body).digest("hex") + '"';
      if (request.headers["if-none-match"] === headers.ETag) {
        response.writeHead(304, { ETag: headers.ETag, "Cache-Control": headers["Cache-Control"] });
        response.end();
        return;
      }
    }
    response.writeHead(200, headers);
    response.end(request.method === "HEAD" ? undefined : body);
  } catch {
    response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Unable to read the requested file");
  }
});
server.on("error", (error) => {
  console.error(error.code === "EADDRINUSE" ? "Port is already in use. Choose another PORT." : "Preview server failed to start.");
  process.exitCode = 1;
});
server.listen(port, "127.0.0.1", () => console.log(`Local: http://127.0.0.1:${port}`));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close());

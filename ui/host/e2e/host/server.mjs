import { build } from "vite";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, extname } from "node:path";

const output = await mkdtemp(join(tmpdir(), "pitot-mcp-host-"));
process.env.PITOT_APPS_OUT = join(output, "apps");
const product = join(output, "product");
try {
  await build({ configFile: "vite.apps.config.ts" });
  await build({ configFile: "vite.config.ts", build: { outDir: product } });
  await build({ configFile: "e2e/host/vite.config.ts", base: "/mcp-host/", build: { outDir: join(output, "host") } });
} catch (error) { await rm(output, { recursive: true, force: true }); throw error; }
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const server = createServer(async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  const pathname = new URL(request.url, "http://localhost").pathname;
  const file = pathname === "/panels.html" ? join(output, "apps/panels.html")
    : pathname === "/mcp-host/" ? join(output, "host/index.html")
    : pathname.startsWith("/mcp-host/assets/") ? join(output, "host", pathname.slice("/mcp-host/".length))
    : pathname.startsWith("/assets/") ? resolve(product, `.${pathname}`)
    : request.headers.accept?.includes("text/html") && !pathname.startsWith("/api/") ? join(product, "index.html")
    : null;
  if (!file || !file.startsWith(output + "/")) { response.writeHead(404).end(); return; }
  try { response.setHeader("Content-Type", types[extname(file)] ?? "application/octet-stream"); response.end(await readFile(file)); }
  catch { response.writeHead(404).end(); }
});
server.listen(0, "127.0.0.1", () => console.log(`listening on ${server.address().port}`));
process.on("SIGTERM", () => server.close(async () => { await rm(output, { recursive: true, force: true }); process.exit(0); }));

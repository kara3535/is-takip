import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 4173);
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml"
};
const publicAssets = new Set(["index.html", "styles.css", "app.js", "manifest.webmanifest", "icon.svg", "sw.js"]);

async function loadSupabaseConfig() {
  const values = new Map();
  const envPath = path.join(root, ".env");
  try {
    for (const line of (await readFile(envPath, "utf8")).split(/\r?\n/)) {
      const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!match || match[1] !== "SUPABASE_URL" && match[1] !== "SUPABASE_KEY" && match[1] !== "SUPABASE_ANON_KEY") continue;
      values.set(match[1], match[2].replace(/^(["'])(.*)\1$/, "$2"));
    }
  } catch { /* Hosting can provide variables directly in its environment. */ }
  const url = process.env.SUPABASE_URL || values.get("SUPABASE_URL") || "";
  const key = process.env.SUPABASE_KEY || process.env.SUPABASE_ANON_KEY || values.get("SUPABASE_KEY") || values.get("SUPABASE_ANON_KEY") || "";
  const isPublishable = key.startsWith("sb_publishable_");
  const isLegacyAnon = (() => {
    try {
      const payloadPart = key.split(".")[1];
      if (!payloadPart) return false;
      const payload = JSON.parse(Buffer.from(payloadPart.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
      return payload.role === "anon";
    } catch { return false; }
  })();
  if (!url.startsWith("https://") || !(isPublishable || isLegacyAnon)) return { configured: false };
  return { configured: true, url, key };
}

const supabaseConfig = await loadSupabaseConfig();

const server = http.createServer(async (request, response) => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { "Allow": "GET, HEAD" }).end("Method not allowed");
    return;
  }
  let pathname;
  try { pathname = decodeURIComponent(new URL(request.url, `http://${host}:${port}`).pathname); }
  catch { response.writeHead(400).end("Bad request"); return; }
  if (pathname === "/runtime-config.js") {
    const body = `window.APP_CONFIG = Object.freeze(${JSON.stringify(supabaseConfig)});`;
    response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    response.end(body);
    return;
  }
  if (pathname.split("/").some(part => part.startsWith("."))) {
    response.writeHead(404).end("Not found");
    return;
  }
  if (pathname === "/") pathname = "/index.html";
  const target = path.resolve(root, `.${pathname}`);
  const relative = path.relative(root, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) { response.writeHead(403).end("Forbidden"); return; }
  if (path.dirname(target) !== root || !publicAssets.has(path.basename(target))) { response.writeHead(404).end("Not found"); return; }
  try {
    const body = await readFile(target);
    response.writeHead(200, {
      "Content-Type": types[path.extname(target).toLowerCase()] || "application/octet-stream",
      "Content-Length": body.length,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-cache"
    });
    response.end(request.method === "HEAD" ? undefined : body);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found");
  }
});

server.listen(port, host, () => {
  process.stdout.write(`İş Defteri hazır: http://${host}:${port}\n`);
  process.stdout.write("Bu yerel sunucu yalnızca bu bilgisayarda erişilebilir.\n");
});

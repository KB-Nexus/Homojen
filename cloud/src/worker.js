// Kenan Metal - Homojen guncelleme dagitim worker'i (electron-updater "generic"
// provider'i icin).
//
// /updates/*  -> herkese acik (kimlik dogrulamasiz) GET, "homojen-updates" R2
//                bucket'indan latest.yml + kurulum exe'sini servis eder.

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method !== "GET" || !url.pathname.startsWith("/updates/")) {
      return new Response("Not Found", { status: 404 });
    }
    return serveUpdate(url, env);
  },
};

async function serveUpdate(url, env) {
  const key = decodeURIComponent(url.pathname.slice("/updates/".length));
  if (!key || key.includes("..") || key.includes("\\") || key.startsWith("/")) {
    return new Response("Not Found", { status: 404 });
  }

  const object = await env.UPDATES.get(key);
  if (!object) {
    return new Response("Not Found", { status: 404 });
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("ETag", object.httpEtag);
  headers.set(
    "Cache-Control",
    key === "latest.yml" ? "no-cache, no-store, must-revalidate" : "public, max-age=31536000, immutable",
  );
  headers.set("X-Content-Type-Options", "nosniff");
  if (key.endsWith(".yml")) headers.set("Content-Type", "text/yaml; charset=utf-8");
  if (key.endsWith(".exe")) headers.set("Content-Type", "application/vnd.microsoft.portable-executable");

  return new Response(object.body, { headers });
}

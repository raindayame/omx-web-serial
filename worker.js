// Cloudflare Worker entrypoint for omx-web-serial.
// Serves the static files (via the ASSETS binding) and handles POST /api/report
// by opening a GitHub issue with GITHUB_TOKEN (set as a Worker secret variable
// in the dashboard). This site deploys as a Worker (wrangler deploy), NOT Pages,
// so a functions/ directory does not run here and breaks wrangler's
// auto-detection -- do not re-add functions/.
const OWNER = "raindayame";
const REPO = "omx-web-serial";
const MAX_LOG = 20000;
const MAX_BODY = 30000;
const seen = new Map(); // ip -> last report timestamp (ms), best-effort per isolate

function buildTitle(p) {
  const n = p.channels ? p.channels.split(",").filter(Boolean).length : 0;
  return `[回報] ${p.timeLocal || p.time || ""} ${n}通道`;
}

function buildBody(p) {
  const lines = (p.log || "").split("\n").slice(-80).join("\n") || "(無日誌)";
  return [
    "## 回報資訊",
    `- 時間：${p.timeLocal || p.time || ""}`,
    `- 版本：${p.version || ""}`,
    `- 頁面：${p.url || ""}`,
    `- 儀器：${p.instrument || ""} / 模式：${p.mode || ""} / 通道：${p.channels || ""}`,
    `- 瀏覽器：${p.userAgent || ""}`,
    "",
    "## 日誌（最後 80 行）",
    "```",
    lines,
    "```",
    "",
  ].join("\n");
}

async function handleReport(request, env) {
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY) {
      return Response.json({ ok: false, error: "內容過長" }, { status: 413 });
    }
    let p;
    try { p = JSON.parse(raw); } catch { return Response.json({ ok: false, error: "JSON 格式錯誤" }, { status: 400 }); }
    if (!p || typeof p !== "object") return Response.json({ ok: false, error: "內容錯誤" }, { status: 400 });
    const log = typeof p.log === "string" ? p.log.slice(0, MAX_LOG) : "";
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const now = Date.now();
    if (seen.has(ip) && now - seen.get(ip) < 60000) {
      return Response.json({ ok: false, error: "回報太頻繁，請稍後再試" }, { status: 429 });
    }
    seen.set(ip, now);
    const title = buildTitle({ ...p, log });
    const body = buildBody({ ...p, log });
    if (!env.GITHUB_TOKEN) {
      return Response.json({ ok: false, error: "尚未設定 GITHUB_TOKEN" }, { status: 503 });
    }
    const gh = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/issues`, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        "User-Agent": "omx-web-serial-report",
      },
      body: JSON.stringify({ title, body }),
    });
    if (!gh.ok) {
      const detail = await gh.text().catch(() => "");
      return Response.json({ ok: false, error: `GitHub API ${gh.status} ${detail.slice(0, 200)}` }, { status: 502 });
    }
    const issue = await gh.json();
    return Response.json({ ok: true, number: issue.number, url: issue.html_url });
  } catch (e) {
    return Response.json({ ok: false, error: String(e && e.message || e) }, { status: 500 });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/report" && request.method === "POST") {
      return handleReport(request, env);
    }
    // Assets directory is the repo root, so block repo internals that must
    // never be served: dotfiles/dirs (.git, .env, ...), the Worker source,
    // and the wrangler config. (.assetsignore also excludes them at deploy
    // time; this is the runtime backstop.)
    const p = decodeURIComponent(url.pathname).replace(/\\/g, "/");
    const lowerP = p.toLowerCase();
    if (
      p.split("/").some((seg) => seg.startsWith(".")) ||
      lowerP === "/worker.js" ||
      lowerP === "/wrangler.toml"
    ) {
      return new Response("Not found", { status: 404 });
    }
    return env.ASSETS.fetch(request);
  },
};

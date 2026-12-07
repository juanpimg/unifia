// Automated layout/state check of the scene at key times.
import puppeteer from "puppeteer-core";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIME = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".svg": "image/svg+xml" };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const file = path.join(ROOT, decodeURIComponent(url.pathname));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome-stable",
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
  defaultViewport: { width: 1920, height: 1080, deviceScaleFactor: 1 },
});
const page = await browser.newPage();
await page.goto(`http://127.0.0.1:${server.address().port}/src/index.html?lang=en`, { waitUntil: "networkidle0" });
await page.waitForFunction("window.READY === true");

const times = [0.5, 1.5, 2.5, 4, 6, 8, 9.5, 10.4, 10.8, 11.5, 12.5, 13.2, 14, 15, 16.5, 17.5, 19];
for (const t of times) {
  const info = await page.evaluate((tt) => {
    window.seek(tt);
    const st = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        opacity: +(+cs.opacity).toFixed(2),
        rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
      };
    };
    const overflow = [...document.querySelectorAll("#stage *")]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        if (cs.display === "none" || +cs.opacity === 0) return false;
        return r.right > 1920.5 || r.bottom > 1080.5 || r.left < -0.5 || r.top < -0.5;
      })
      .map((el) => el.id || el.className.baseVal || el.className || el.tagName)
      .slice(0, 6);
    return {
      headline: document.getElementById("headline-text").textContent,
      hud: document.getElementById("hud-num").textContent,
      oc: st("#panel-oc"), ds: st("#panel-ds"), uni: st("#panel-uni"),
      cursor: (() => {
        const el = document.getElementById("cursor");
        const cs = getComputedStyle(el);
        const m = cs.transform.match(/matrix\(([^)]+)\)/);
        const parts = m ? m[1].split(",").map(Number) : [1, 0, 0, 1, 0, 0];
        return { opacity: +(+cs.opacity).toFixed(2), x: Math.round(parts[4]), y: Math.round(parts[5]) };
      })(),
      mergeA: st("#merge-a"), mergeB: st("#merge-b"),
      endcard: st("#endcard"),
      overflow,
    };
  }, t);
  console.log(`\n=== t=${t}s ===`);
  console.log(JSON.stringify(info, null, 1));
}
await browser.close();
server.close();

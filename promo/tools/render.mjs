// Capture the GSAP scene frame by frame with headless Chrome.
// usage: node tools/render.mjs <en|es> [--stills 0,3.5,12.2]
import puppeteer from "puppeteer-core";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = "/usr/bin/google-chrome-stable";
const TL = JSON.parse(fs.readFileSync(path.join(ROOT, "timeline.json"), "utf8"));
const FPS = TL.fps;
const DURATION = TL.duration;
const WIDTH = 1920;
const HEIGHT = 1080;

const args = process.argv.slice(2);
const lang = args[0] === "es" ? "es" : "en";
const stillsIdx = args.indexOf("--stills");
const stills = stillsIdx >= 0 ? args[stillsIdx + 1].split(",").map(Number) : null;

const MIME = {
  ".html": "text/html", ".css": "text/css", ".js": "text/javascript",
  ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2",
  ".png": "image/png", ".jpg": "image/jpeg", ".webmanifest": "application/manifest+json",
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const file = path.join(ROOT, decodeURIComponent(url.pathname));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end("not found"); return;
  }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--hide-scrollbars", "--force-color-profile=srgb"],
  defaultViewport: { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 },
});
const page = await browser.newPage();
page.on("console", (m) => console.log("[page]", m.text()));
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.goto(`http://127.0.0.1:${port}/src/index.html?lang=${lang}`, { waitUntil: "networkidle0" });
await page.waitForFunction("window.READY === true", { timeout: 15000 });

if (stills) {
  const dir = path.join(ROOT, "out", "stills", lang);
  fs.mkdirSync(dir, { recursive: true });
  for (const t of stills) {
    await page.evaluate((tt) => window.seek(tt), t);
    await new Promise((r) => setTimeout(r, 50));
    await page.screenshot({ path: path.join(dir, `t${t.toFixed(1).padStart(5, "0")}.png`) });
    console.log("still", t);
  }
} else {
  const dir = path.join(ROOT, "frames", lang);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const total = Math.round(FPS * DURATION);
  const t0 = Date.now();
  for (let f = 0; f < total; f++) {
    await page.evaluate((tt) => window.seek(tt), f / FPS);
    await page.screenshot({ path: path.join(dir, `${String(f).padStart(5, "0")}.jpg`), type: "jpeg", quality: 94 });
    if (f % 90 === 0) {
      const el = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(`[${lang}] frame ${f}/${total} (${el}s)`);
    }
  }
  console.log(`[${lang}] done: ${total} frames in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

await browser.close();
server.close();

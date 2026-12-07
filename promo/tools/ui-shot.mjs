// Load a real UI at panel size, optionally log in, dump visible text, capture screenshots.
// usage: node tools/ui-shot.mjs <url> <name> [width] [height] [--password=...] [--lang=en-US|es] [--shots=1]
import puppeteer from "puppeteer-core";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const pos = args.filter((a) => !a.startsWith("--"));
const opt = (name, dflt) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=").slice(1).join("=") : dflt;
};
const [url, name, width = "600", height = "598"] = pos;
const password = opt("password", null);
const lang = opt("lang", "en-US");
const clickText = opt("click", null);
const clickAria = opt("click-aria", null);
const typeText = opt("type", null);

const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome-stable",
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--hide-scrollbars", "--force-color-profile=srgb", `--lang=${lang}`],
  env: { ...process.env, LANG: lang === "es" ? "es_ES.UTF-8" : "en_US.UTF-8" },
  defaultViewport: { width: +width, height: +height, deviceScaleFactor: 2 },
});
const page = await browser.newPage();
await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
await new Promise((r) => setTimeout(r, 2500));

// optional password login (OpenCode web UI)
if (password) {
  const clicked = await page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((b) => /password/i.test(b.innerText));
    if (btn) { btn.click(); return true; }
    return false;
  });
  if (clicked) {
    await new Promise((r) => setTimeout(r, 400));
    const origin = new URL(url).origin;
    await page.evaluate((o) => {
      const u = document.querySelector("#server-connect-url");
      if (u) { u.value = o; u.dispatchEvent(new Event("input", { bubbles: true })); }
    }, origin);
    const input = await page.$("input#server-connect-password, input[type=password]");
    if (input) { await input.click({ clickCount: 3 }); await input.type(password); }
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll("button")].find((b) => /connect|conectar/i.test(b.innerText));
      if (btn) btn.click();
    });
    await new Promise((r) => setTimeout(r, 4000));
  }
}

if (clickText || clickAria) {
  await page.evaluate((txt, aria) => {
    const all = [...document.querySelectorAll("button, [role=button], a")];
    const btn = aria
      ? all.find((b) => (b.getAttribute("aria-label") || "").toLowerCase().includes(aria.toLowerCase()))
      : all.find((b) => b.innerText.trim().toLowerCase().includes(txt.toLowerCase()));
    if (btn) btn.click();
  }, clickText || "", clickAria || "");
  await new Promise((r) => setTimeout(r, 1500));
}

if (typeText) {
  const candidates = await page.$$("textarea, [contenteditable=true], div[role=textbox], input[type=text]");
  for (const box of candidates) {
    const bb = await box.boundingBox();
    if (bb && bb.width > 40 && bb.height > 10) {
      await box.click();
      await page.keyboard.type(typeText, { delay: 12 });
      await new Promise((r) => setTimeout(r, 500));
      break;
    }
  }
}

const info = await page.evaluate(() => {
  const visible = (el) => {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return cs.display !== "none" && cs.visibility !== "hidden" && +cs.opacity > 0 && r.width > 0 && r.height > 0;
  };
  const lines = [...document.querySelectorAll("button, a, input, textarea, [role], h1, h2, h3, header, nav, aside, main, footer")]
    .filter(visible)
    .map((el) => {
      const r = el.getBoundingClientRect();
      const label = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.innerText || el.tagName).trim().replace(/\s+/g, " ");
      return `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""} [${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}] ${label.slice(0, 80)}`;
    });
  return {
    title: document.title,
    bg: getComputedStyle(document.body).backgroundColor,
    text: document.body.innerText.slice(0, 1600),
    elements: lines.slice(0, 90),
  };
});
console.log(JSON.stringify(info, null, 1));

fs.mkdirSync(path.join(ROOT, "out", "ui"), { recursive: true });
await page.screenshot({ path: path.join(ROOT, "out", "ui", `${name}.png`) });
console.log("saved out/ui/" + name + ".png");
await browser.close();

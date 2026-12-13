import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(rootDir, "apps", "web", "out");

async function stampHtmlLang(dir, lang) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await stampHtmlLang(full, lang);
    } else if (entry.name.endsWith(".html")) {
      const html = await fs.readFile(full, "utf8");
      const updated = html.replace(/<html lang="en"/g, `<html lang="${lang}"`);
      if (updated !== html) {
        await fs.writeFile(full, updated, "utf8");
      }
    }
  }
}

await stampHtmlLang(path.join(outDir, "uk"), "uk");
await stampHtmlLang(path.join(outDir, "cs"), "cs");

const requiredFiles = [
  "404.html",
  "robots.txt",
  "sitemap.xml",
  "staticwebapp.config.json",
  "en/index.html",
  "uk/index.html",
  "cs/index.html",
  "en/portfolio/index.html",
  "uk/portfolio/index.html",
  "cs/portfolio/index.html",
  "en/contact/index.html",
  "uk/contact/index.html",
  "cs/contact/index.html",
  "en/privacy-policy/index.html",
  "uk/privacy-policy/index.html",
  "cs/privacy-policy/index.html",
  "en/terms-and-conditions/index.html",
  "uk/terms-and-conditions/index.html",
  "cs/terms-and-conditions/index.html",
];

for (const rel of requiredFiles) {
  await fs.access(path.join(outDir, rel));
}

async function scanSecrets(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await scanSecrets(full);
    } else if (/\.(html|js|json|txt|xml|css)$/i.test(entry.name)) {
      const text = await fs.readFile(full, "utf8");
      if (
        text.includes("cloudinary://") ||
        text.includes("API_HASH_SECRET") ||
        text.includes("CONTACT_HASH_SECRET") ||
        text.includes("GOOGLE_API_KEY") ||
        text.includes("OPENAI_API_KEY") ||
        text.includes("MS_CLIENT_SECRET") ||
        text.includes("MS_REFRESH_TOKEN") ||
        text.includes("CHAT_TOKEN_ENCRYPTION_KEY") ||
        text.includes("AIzaSy") ||
        text.includes("sk-proj-")
      ) {
        throw new Error(`Forbidden secret pattern detected in ${entry.name}`);
      }
    }
  }
}

await scanSecrets(outDir);
console.log("Static export verified in apps/web/out");

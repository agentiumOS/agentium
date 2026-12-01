/**
 * In-page CAPTCHA solving — BrowserAgent clicks the widget, the planner does not.
 *
 *   OPENAI_API_KEY=... npx tsx examples/browser-captcha.ts
 *
 * Point startUrl at a page you are allowed to automate. Headed so you can watch.
 */

import { BrowserAgent } from "@agentium/browser";
import { openai } from "@agentium/core";

if (!process.env.OPENAI_API_KEY) {
  console.error("Set OPENAI_API_KEY.");
  process.exit(1);
}

const browser = new BrowserAgent({
  name: "captcha-demo",
  model: openai("gpt-4o"),
  stealth: true,
  headless: false,
  solveCaptchas: true,
  captchaTimeoutMs: 120_000,
  captchaFallback: "human",
  startUrl: process.env.CAPTCHA_DEMO_URL ?? "https://example.com",
  logLevel: "info",
});

browser.eventBus.on("browser.captcha", ({ kind }) => {
  console.log(`CAPTCHA detected (${kind}) — solving in page`);
});
browser.eventBus.on("browser.captcha_solved", ({ kind }) => {
  console.log(`CAPTCHA cleared (${kind})`);
});
browser.eventBus.on("browser.captcha_stuck", ({ kind }) => {
  console.log(`CAPTCHA still up (${kind}) — clear it in the window`);
});

const result = await browser.run("Read the main heading and finish.");
console.log("Success:", result.success);
console.log(result.result);

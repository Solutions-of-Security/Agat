import { test, expect } from "@playwright/test";

test("the service worker only rotates and reads Agat shell caches", async ({ page, context }) => {
  await page.goto("/api/v1/health");
  await page.evaluate(async () => {
    await caches.open("agat-shell-v1");
    const other = await caches.open("other-app");
    await other.put("/assets/other-app.js", new Response("other"));
    await caches.open("agat-shell-v1-backup");
    await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise(resolve => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }));
    }
  });
  const names = await page.evaluate(() => caches.keys());
  expect(names).toContain("other-app");
  expect(names).toContain("agat-shell-v1-backup");
  expect(names).not.toContain("agat-shell-v1");
  expect(names.filter(name => /^agat-shell-v\d+$/.test(name))).toHaveLength(1);

  await page.evaluate(async () => {
    await fetch("/?code=synthetic-callback");
    await fetch("/api/v1/health");
    await fetch("/other-app/index.html");
    await fetch("/favicon.svg");
  });
  const cachedUrls = () => page.evaluate(async () => {
    const name = (await caches.keys()).find(key => /^agat-shell-v\d+$/.test(key));
    const cache = await caches.open(name);
    return (await cache.keys()).map(request => new URL(request.url).pathname + new URL(request.url).search);
  });
  await expect.poll(cachedUrls).toContain("/favicon.svg");
  const urls = await cachedUrls();
  expect(urls).not.toContain("/?code=synthetic-callback");
  expect(urls).not.toContain("/api/v1/health");
  expect(urls).not.toContain("/other-app/index.html");

  await context.setOffline(true);
  const offline = await page.evaluate(async () => {
    const shell = await fetch("/manifest.webmanifest");
    const foreign = await fetch("/assets/other-app.js").then(response => response.text(), () => null);
    return { shell: shell.ok, foreign };
  });
  expect(offline).toEqual({ shell: true, foreign: null });
});

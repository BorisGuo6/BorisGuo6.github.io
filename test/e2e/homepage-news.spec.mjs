import { expect, test } from "@playwright/test";

test("homepage News includes publication awards in minimal and full modes", async ({ page }) => {
  await page.goto("/");

  const news = page.locator("#news-list");
  await expect(news).toContainText("TelePreview won the Best Paper Award");
  await expect(news).toContainText("ICRA 2025 Best Paper Award on Robot Manipulation and Locomotion");
  await expect(news).toContainText("Best Robotics Paper Award");
  await expect(news).not.toContainText("Best Demo Award Finalist");

  await page.evaluate(() => window.applyMode(true));
  await expect(news).toContainText("SayWhen won the Best Demo Award Finalist");
});

test("homepage uses one heading weight and shows the updated advisor name", async ({ page }) => {
  await page.goto("/");

  await expect(page.locator("h2 b, h2 strong")).toHaveCount(0);

  await page.evaluate(() => window.applyMode(true));
  await expect(page.locator("#entre-entries")).toContainText("Huazhi AI");
  await expect(page.locator("#entre-entries")).not.toContainText("TBA");
});

test("timeline detail logo canvases and compact cards remain uniform", async ({ page }) => {
  for (const width of [320, 390, 768, 1200]) {
    await page.setViewportSize({ width, height: 850 });
    await page.goto("/");
    await expect(page.locator("#cv-timeline")).toContainText("Samsung");
    const measurements = await page.evaluate(() => {
      window.applyMode(false);
      return Object.keys(window._cachedTimeline.details).map(id => {
        window.tlShowDetail(id);
        const card = document.querySelector("#tl-detail-panel");
        const logo = card.querySelector(".timeline-logo-frame");
        return {
          height: Math.round(card.getBoundingClientRect().height),
          logoWidth: logo.offsetWidth,
          logoHeight: logo.offsetHeight,
          overflow: card.scrollWidth > card.clientWidth
        };
      });
    });
    expect(measurements.length).toBeGreaterThan(15);
    expect(new Set(measurements.map(m => m.height)).size).toBe(1);
    expect(new Set(measurements.map(m => m.logoHeight)).size).toBe(1);
    expect(new Set(measurements.map(m => m.logoWidth)).size).toBe(1);
    expect(measurements.every(m => !m.overflow)).toBeTruthy();
  }
});

test("selected timeline bars and cards hide employer roles", async ({ page }) => {
  await page.goto("/");
  for (const [id, company, role] of [
    ["tl-samsung", "Samsung", "Research Intern"],
    ["tl-alchedata", "Alchedata", "Remote Collaborator"],
    ["tl-daimon-robotics", "Daimon Robotics", "Model Algorithm Intern"]
  ]) {
    const bar = page.locator(`#cv-timeline [onclick="tlShowDetail('${id}')"]`);
    await expect(bar).toHaveText(company);
    await expect(bar).toHaveAttribute("title", company);
    await bar.click();
    await expect(page.locator("#tl-detail-panel")).toContainText(company);
    await expect(page.locator("#tl-detail-panel")).not.toContainText(role);
  }
});

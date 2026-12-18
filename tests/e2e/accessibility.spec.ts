import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

async function expectNoA11yViolations(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  const summary = results.violations.map((v) => ({
    id: v.id,
    impact: v.impact,
    help: v.help,
    nodes: v.nodes.map((n) => n.html),
  }));
  expect(summary).toEqual([]);
}

test.describe("Accessibility (WCAG 2.1 / 2.2 AA)", () => {
  const staticRoutes = [
    "/en/",
    "/uk/",
    "/cs/",
    "/en/portfolio/",
    "/en/contact/",
    "/en/privacy-policy/",
    "/en/terms-and-conditions/",
    "/does-not-exist-a11y",
  ];

  for (const route of staticRoutes) {
    test(`has no axe-core violations on ${route}`, async ({ page }) => {
      await page.goto(route);
      await expectNoA11yViolations(page);
    });
  }

  test("skip link moves focus into main content", async ({ page }) => {
    await page.goto("/en/");
    await page.keyboard.press("Tab");
    const skipLink = page.getByRole("link", { name: "Skip to content" });
    await expect(skipLink).toBeFocused();
    await skipLink.press("Enter");
    await expect(page.locator("#main-content")).toBeFocused();
  });

  test("mobile menu opens, passes axe, and closes on Escape", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/en/");

    const summary = page.locator("header details summary");
    await summary.click();
    await expect(page.locator("header details")).toHaveAttribute("open", "");
    await expectNoA11yViolations(page);

    await page.keyboard.press("Escape");
    await expect(page.locator("header details")).not.toHaveAttribute("open", "");
    await expect(summary).toBeFocused();
  });

  test("portfolio lightbox isolates background and passes axe", async ({
    page,
  }) => {
    await page.goto("/en/portfolio/");
    const firstCardLink = page
      .getByTestId("portfolio-grid")
      .locator("li a")
      .first();
    await firstCardLink.click();

    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.getByTestId("portfolio-grid")).toHaveAttribute(
      "inert",
      "",
    );
    await expectNoA11yViolations(page);

    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(firstCardLink).toBeFocused();
  });

  test("contact form shows accessible inline validation errors and focuses first invalid field", async ({
    page,
  }) => {
    await page.goto("/en/contact/");
    await page.getByRole("button", { name: "Send message" }).click();

    const nameInput = page.getByLabel("Your name");
    await expect(nameInput).toBeFocused();
    await expect(nameInput).toHaveAttribute("aria-invalid", "true");
    await expect(
      page.locator("#contact-name-error"),
    ).toContainText("Please enter your name");

    await expectNoA11yViolations(page);
  });

  test("chat panel passes axe and restores focus on Escape", async ({
    page,
  }) => {
    await page.goto("/en/");
    const launcher = page.getByRole("button", {
      name: "Open Lana Fox assistant",
    });
    await launcher.click();

    const dialog = page.getByRole("dialog", { name: "Lana Fox Assistant" });
    await expect(dialog).toBeVisible();
    await expect(page.locator("#lanafox-chat-input")).toBeFocused();
    await expectNoA11yViolations(page);

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(launcher).toBeFocused();
  });
});

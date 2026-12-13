import { expect, test } from "@playwright/test";

test.describe("Contact form and local loopback test inbox", () => {
  test("submits contact form cleanly and records message in mock inbox without sending email", async ({
    page,
    request,
  }) => {
    await page.goto("/en/contact/");

    await expect(page.getByTestId("local-inbox-notice")).toHaveCount(0);

    const uniqueEmail = `e2e-${Date.now()}@example.com`;
    await page.getByLabel("Your name").fill("Iryna Test");
    await page.getByLabel("Your email").fill(uniqueEmail);
    await page
      .getByLabel("Message")
      .fill("Hello! Testing the contact form via Playwright.");

    await page.getByRole("button", { name: "Send message" }).click();

    const statusBox = page.getByRole("status");
    await expect(statusBox).toContainText("Thank you for your message!");
    await expect(statusBox).toContainText(
      "We will get back to you as soon as possible.",
    );

    const inboxRes = await request.get("http://localhost:7071/__test/inbox");
    expect(inboxRes.status()).toBe(200);
    const messages = (await inboxRes.json()) as {
      name: string;
      email: string;
      message: string;
    }[];
    const match = messages.find((m) => m.email === uniqueEmail);
    expect(match).toBeDefined();
    expect(match?.name).toBe("Iryna Test");
  });

  test("renders localized FAQ accordion below the contact form on EN, UK, and CS pages", async ({
    page,
  }) => {
    await page.goto("/en/contact/");

    const faqSection = page.getByRole("region", {
      name: "Frequently Asked Questions",
    });
    await expect(faqSection).toBeVisible();
    await expect(faqSection.locator("details")).toHaveCount(11);

    // Ensure FAQ appears visually below the contact form
    const formBox = await page.locator("form").boundingBox();
    const faqBox = await faqSection.boundingBox();
    expect(formBox).not.toBeNull();
    expect(faqBox).not.toBeNull();
    expect(faqBox!.y).toBeGreaterThan(formBox!.y + formBox!.height);

    // Expanding an item reveals its answer and clickable email link
    const bookingSummary = faqSection.locator("summary", {
      hasText: "How do I book a photoshoot",
    });
    await bookingSummary.click();
    await expect(
      faqSection.locator("a[href='mailto:contact@lanafox.eu']").first(),
    ).toBeVisible();

    // Ukrainian locale parity
    await page.goto("/uk/contact/");
    const ukFaqSection = page.getByRole("region", { name: "Часті запитання" });
    await expect(ukFaqSection).toBeVisible();
    await expect(ukFaqSection.locator("details")).toHaveCount(11);

    const ukLocationSummary = ukFaqSection.locator("summary", {
      hasText: "Де ви знаходитесь",
    });
    await ukLocationSummary.click();
    await expect(ukFaqSection).toContainText("Празі й по всій Чехії");

    // Czech locale parity
    await page.goto("/cs/contact/");
    const csFaqSection = page.getByRole("region", {
      name: "Často kladené dotazy",
    });
    await expect(csFaqSection).toBeVisible();
    await expect(csFaqSection.locator("details")).toHaveCount(11);

    const csLocationSummary = csFaqSection.locator("summary", {
      hasText: "Kde působíte",
    });
    await csLocationSummary.click();
    await expect(csFaqSection).toContainText("v Praze a po celé České republice");
  });
});

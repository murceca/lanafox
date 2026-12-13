import { expect, test } from "@playwright/test";

test.describe("Contact form and local loopback test inbox", () => {
  test("displays honest local preview notice and records message in mock inbox without sending email", async ({
    page,
    request,
  }) => {
    await page.goto("/en/contact/");

    // L4: Honest local inbox notice must be visible
    await expect(page.getByTestId("local-inbox-notice")).toContainText(
      "no real email is sent",
    );

    const uniqueEmail = `e2e-${Date.now()}@example.com`;
    await page.getByLabel("Your name").fill("Iryna Test");
    await page.getByLabel("Your email").fill(uniqueEmail);
    await page
      .getByLabel("Message")
      .fill("Hello! Testing the local preview contact form via Playwright.");

    await page.getByRole("button", { name: "Send message" }).click();

    const statusBox = page.getByRole("status");
    await expect(statusBox).toContainText("Thank you for your message!");
    await expect(statusBox).toContainText("no email was sent");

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

  test("renders bilingual FAQ accordion below the contact form on EN and UK pages", async ({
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
  });
});


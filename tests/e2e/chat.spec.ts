import { expect, test } from "@playwright/test";

test.describe("Trilingual AI Chatbot Widget (EN / UK / CS)", () => {
  test("answers FAQ, checks Prague slots, handles booking confirm/cancel, and supports Escape focus return on /en/", async ({
    page,
    request,
  }) => {
    await page.goto("/en/");

    const launcher = page.getByRole("button", {
      name: "Open Lana Fox assistant",
    });
    await expect(launcher).toBeVisible();
    await launcher.click();

    const dialog = page.getByRole("dialog", { name: "Lana Fox Assistant" });
    await expect(dialog).toBeVisible();

    // 1. Quick FAQ chip -> RAW files & delivery time
    await dialog.getByRole("button", { name: "RAW files & delivery" }).click();
    await expect(dialog.getByRole("log")).toContainText(/RAW/i);
    await expect(dialog.getByRole("log")).toContainText(/1 week/i);

    // 2. Check open Prague slots
    const input = dialog.getByLabel("Message the assistant");
    await input.fill("What open slots are available in Prague?");
    await dialog.getByRole("button", { name: "Send" }).click();
    await expect(dialog.getByRole("log")).toContainText("Europe/Prague");

    // 3. Request booking -> confirmation card -> Cancel does not create booking
    const beforeBookingsRes = await request.get(
      "http://localhost:7071/__test/bookings",
    );
    expect(beforeBookingsRes.status()).toBe(200);
    const initialCount = ((await beforeBookingsRes.json()) as unknown[]).length;

    const cancelEmail = `cancel-${Date.now()}@example.com`;
    await input.fill(
      `Book a Portrait shoot in Prague. Name: Cancel Tester, Email: ${cancelEmail}`,
    );
    await dialog.getByRole("button", { name: "Send" }).click();

    const confirmCard = dialog.getByTestId("chat-confirmation-card");
    await expect(confirmCard).toBeVisible();
    await expect(confirmCard).toContainText(cancelEmail);
    await confirmCard.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog.getByRole("log")).toContainText(/cancelled/i);

    const afterCancelRes = await request.get(
      "http://localhost:7071/__test/bookings",
    );
    const afterCancel = (await afterCancelRes.json()) as {
      booking: { clientEmail: string };
    }[];
    expect(afterCancel.length).toBe(initialCount);

    // 4. Confirm booking -> recorded as tentative in /__test/bookings
    const confirmEmail = `book-${Date.now()}@example.com`;
    await input.fill(
      `Book a Portrait shoot in Prague Old Town. Name: Lena Client, Email: ${confirmEmail}`,
    );
    await dialog.getByRole("button", { name: "Send" }).click();

    await expect(confirmCard).toBeVisible();
    await confirmCard.getByRole("button", { name: "Confirm" }).click();
    await expect(dialog.getByRole("log")).toContainText(/tentative/i);

    const afterConfirmRes = await request.get(
      "http://localhost:7071/__test/bookings",
    );
    const bookings = (await afterConfirmRes.json()) as {
      showAs: string;
      booking: { clientEmail: string; locale: string };
    }[];
    const match = bookings.find((b) => b.booking.clientEmail === confirmEmail);
    expect(match).toBeDefined();
    expect(match?.showAs).toBe("tentative");
    expect(match?.booking.locale).toBe("en");

    // 5. Escape closes dialog and restores focus to launcher
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(launcher).toBeFocused();
  });

  test("renders localized Ukrainian chatbot and submits confirmed contact message to /__test/inbox", async ({
    page,
    request,
  }) => {
    await page.goto("/uk/");

    await page
      .getByRole("button", { name: "Асистент Lana Fox — відкрити чат" })
      .click();
    const dialog = page.getByRole("dialog", { name: "Асистент Lana Fox" });
    await expect(dialog).toBeVisible();

    const uniqueEmail = `uk-chat-${Date.now()}@example.com`;
    const input = dialog.getByLabel("Повідомлення асистенту");
    await input.fill(
      `Надіслати повідомлення. Ім’я: Софія Тест, Email: ${uniqueEmail}, Повідомлення: Вітаю, хочу дізнатися деталі про портретну фотосесію у Празі.`,
    );
    await dialog.getByRole("button", { name: "Надіслати" }).click();

    const confirmCard = dialog.getByTestId("chat-confirmation-card");
    await expect(confirmCard).toBeVisible();
    await confirmCard.getByRole("button", { name: "Підтвердити" }).click();

    await expect(dialog.getByRole("log")).toContainText(/надіслано/i);

    const inboxRes = await request.get("http://localhost:7071/__test/inbox");
    expect(inboxRes.status()).toBe(200);
    const messages = (await inboxRes.json()) as {
      email: string;
      locale: string;
      name: string;
    }[];
    const match = messages.find((m) => m.email === uniqueEmail);
    expect(match).toBeDefined();
    expect(match?.locale).toBe("uk");
    expect(match?.name).toBe("Софія Тест");
  });

  test("renders localized Czech chatbot and answers Czech FAQ", async ({
    page,
  }) => {
    await page.goto("/cs/");

    await page
      .getByRole("button", { name: "Asistent Lana Fox — otevřít chat" })
      .click();
    const dialog = page.getByRole("dialog", { name: "Asistent Lana Fox" });
    await expect(dialog).toBeVisible();

    await dialog
      .getByRole("button", { name: "RAW soubory a dodání" })
      .click();
    await expect(dialog.getByRole("log")).toContainText(/RAW/i);
    await expect(dialog.getByRole("log")).toContainText(/1 týden/i);
  });
});

import type { Locale } from "@lanafox/contracts";
import type enMessages from "./messages/en.json";

declare module "next-intl" {
  interface AppConfig {
    Locale: Locale;
    Messages: typeof enMessages;
  }
}

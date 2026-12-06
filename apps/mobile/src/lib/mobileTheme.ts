import {
  DEFAULT_MOBILE_THEME_ID,
  MOBILE_THEME_OPTIONS as sharedMobileThemeOptions,
} from "@t3tools/shared/mobileTheme";
import { MOBILE_APP_BASE_NAME } from "./mobileBranding";

export * from "@t3tools/shared/mobileTheme";

export const MOBILE_THEME_OPTIONS = sharedMobileThemeOptions.map((option) =>
  option.id === DEFAULT_MOBILE_THEME_ID ? { ...option, label: MOBILE_APP_BASE_NAME } : option,
);

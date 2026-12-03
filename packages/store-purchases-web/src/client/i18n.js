import { createTextError, registerJskitMessages } from "@jskit-ai/kernel/client/i18n";
import en from "../../locales/en.json" with { type: "json" };

// store-purchases-web's English, registered on import so its errors render in the user's language.
registerJskitMessages(en);

export { createTextError };

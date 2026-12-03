import { createTextError, registerJskitMessages, useJskitText } from "@jskit-ai/kernel/client/i18n";
import en from "../../locales/en.json" with { type: "json" };

// push-web's English, registered on import so its errors and settings render in the user's language.
registerJskitMessages(en);

export { createTextError, useJskitText };

import { createTextError, registerJskitMessages } from "@jskit-ai/kernel/client/i18n";
import en from "../../locales/en.json" with { type: "json" };

// uploads-runtime's English, registered on import so the phone sources' failures read in the person's language.
registerJskitMessages(en);

export { createTextError };

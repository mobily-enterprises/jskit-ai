import { defineConfig } from "vitepress";

const repoName = process.env.GITHUB_REPOSITORY?.split("/")[1];
const base = repoName ? `/${repoName}/` : "/";

export default defineConfig({
  title: "JSKIT",
  description: "Fresh documentation for the JSKIT framework.",
  base,
  cleanUrls: true,
  lastUpdated: true,
  themeConfig: {
    siteTitle: "JSKIT",
    nav: [
      { text: "AI Ready", link: "/ai-ready" },
      { text: "Vibe Guide", link: "/vibe-guide" },
      { text: "Guide", link: "/guide/" },
      { text: "Patterns", link: "/patterns/" },
      { text: "GitHub", link: "https://github.com/mobily-enterprises/jskit-ai" }
    ],
    sidebar: {
      "/guide/": [
        {
          text: "Overview",
          items: [{ text: "Guide Index", link: "/guide/" }]
        },
        {
          text: "App Setup",
          items: [
            { text: "Quickstart", link: "/guide/app-setup/quickstart" },
            { text: "Application Foundations", link: "/guide/app-setup/initial-scaffolding" },
            { text: "Upgrade JSKIT", link: "/guide/app-setup/upgrading-jskit" },
            { text: "Package an App with Nix", link: "/guide/app-setup/package-with-nix" },
            { text: "Run on More than One Server", link: "/guide/app-setup/more-than-one-server" },
            { text: "Move to the Material 3 Defaults", link: "/guide/app-setup/material-3-migration" },
            { text: "Migrate an Existing Application", link: "/guide/app-setup/existing-application-migration" },
            { text: "A More Interesting Shell", link: "/guide/app-setup/a-more-interesting-shell" },
            { text: "Authentication", link: "/guide/app-setup/authentication" },
            { text: "Sign In Through an OIDC Issuer", link: "/guide/app-setup/sign-in-through-oidc-issuer" },
            { text: "Service Keys", link: "/guide/app-setup/service-keys" },
            { text: "Run an Accounts Hub", link: "/guide/app-setup/run-an-accounts-hub" },
            { text: "Database Layer", link: "/guide/app-setup/database-layer" },
            { text: "Users", link: "/guide/app-setup/users" },
            { text: "Multi-homing", link: "/guide/app-setup/multi-homing" },
            { text: "Console", link: "/guide/app-setup/console" }
          ]
        },
        {
          text: "App Extras",
          items: [
            { text: "Mobile Capacitor", link: "/guide/app-extras/mobile-capacitor" },
            { text: "Live updates", link: "/guide/app-extras/mobile-live-updates" },
            { text: "Realtime", link: "/guide/app-extras/realtime" },
            { text: "Push Notifications", link: "/guide/app-extras/push-notifications" },
            { text: "Assistant", link: "/guide/app-extras/assistant" },
            { text: "Assistant Conversations", link: "/guide/app-extras/assistant-conversation" },
            { text: "Voice conversations", link: "/guide/app-extras/assistant-voice" }
          ]
        },
        {
          text: "Framework Reference",
          items: [
            { text: "Application Operations", link: "/guide/framework/application-operations" },
            { text: "Data Access", link: "/guide/framework/data-access" },
            { text: "CRUD Operations", link: "/guide/framework/crud-operations" },
            { text: "Record Form Actions", link: "/guide/framework/crud-form-actions" },
            { text: "Typed Features", link: "/guide/framework/typed-features" },
            { text: "Client Features", link: "/guide/framework/client-features" },
            { text: "UI Operations", link: "/guide/framework/ui-operations" },
            { text: "Material 3", link: "/guide/framework/material-3" },
            { text: "UI Pass", link: "/guide/framework/ui-pass" },
            { text: "Visual Identity", link: "/guide/framework/visual-identity" },
            { text: "Quality Pass", link: "/guide/framework/quality-pass" },
            { text: "Data Pass", link: "/guide/framework/data-pass" },
            { text: "Security Pass", link: "/guide/framework/security-pass" },
            { text: "User Experience Pass", link: "/guide/framework/ux-pass" },
            { text: "Speed Pass", link: "/guide/framework/speed-pass" },
            { text: "Test Pass", link: "/guide/framework/test-pass" },
            { text: "Sanity Checks", link: "/guide/framework/sanity-checks" },
            { text: "Environments", link: "/guide/framework/environments" },
            { text: "Translating an App", link: "/guide/framework/translation" },
            { text: "Source Patterns", link: "/patterns/" }
          ]
        },
        {
          text: "Recipes",
          items: [
            { text: "Install from the Website", link: "/guide/recipes/installable-app" },
            { text: "Offline Study", link: "/guide/recipes/offline-study" },
            { text: "Usefulness Study", link: "/guide/recipes/usefulness-study" },
            { text: "Payments and Subscriptions", link: "/guide/recipes/payments-and-subscriptions" },
            { text: "Inviting People with Roles", link: "/guide/recipes/invite-people-with-roles" },
            { text: "File Uploads and Images", link: "/guide/recipes/file-uploads-and-images" },
            { text: "Reminders and Digests", link: "/guide/recipes/reminders-and-digests" },
            { text: "Another Language", link: "/guide/recipes/another-language" }
          ]
        }
      ],
      "/patterns/": [
        {
          text: "Source Patterns",
          items: [{ text: "Pattern Index", link: "/patterns/" }]
        }
      ]
    },
    search: {
      provider: "local"
    },
    socialLinks: [
      { icon: "github", link: "https://github.com/mobily-enterprises/jskit-ai" }
    ],
    footer: {
      message: "JSKIT documentation",
      copyright: "Copyright 2026 Mobily Enterprises"
    }
  }
});

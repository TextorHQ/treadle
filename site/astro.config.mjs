import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://treadle.textorhq.com",
  trailingSlash: "always",
  integrations: [
    starlight({
      title: "Treadle",
      description: "Accounts, people, roles and sign-in for every Textor product.",
      logo: { light: "./src/assets/logo.svg", dark: "./src/assets/logo-dark.svg", replacesTitle: true },
      favicon: "/favicon.svg",
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/TextorHQ/treadle" }],
      customCss: ["./src/styles/tokens.css", "./src/styles/docs.css"],
      lastUpdated: false,
    }),
  ],
});

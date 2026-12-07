import { defineConfig } from "vitepress";

const SITE_URL = "https://pelorus-nav.com/doc/userguide/";

// The user guide is served at pelorus-nav.com/doc/userguide/ (see the /doc
// route in src/worker.ts). `bun run build` appends this site's output to
// dist/ after the app build, so it deploys with every push to main.
export default defineConfig({
  title: "Pelorus Nav User Guide",
  description: "How to use Pelorus Nav, the open-source marine chartplotter",
  lang: "en-US",
  base: "/doc/userguide/",
  outDir: "../dist/doc/userguide",
  sitemap: { hostname: SITE_URL },
  // Each page declares its canonical URL, so search engines don't index the
  // index.html or http:// variants as duplicates.
  transformPageData(pageData) {
    const page = pageData.relativePath
      .replace(/(^|\/)index\.md$/, "$1")
      .replace(/\.md$/, ".html");
    pageData.frontmatter.head ??= [];
    pageData.frontmatter.head.push([
      "link",
      { rel: "canonical", href: `${SITE_URL}${page}` },
    ]);
  },
  // head hrefs are not base-prefixed automatically, so spell out the path.
  head: [
    [
      "link",
      { rel: "icon", type: "image/svg+xml", href: "/doc/userguide/icon.svg" },
    ],
  ],
  themeConfig: {
    logo: "/icon.svg",
    siteTitle: "Pelorus Nav User Guide",
    nav: [
      { text: "Pelorus Nav", link: "https://pelorus-nav.com/" },
      { text: "Open the App", link: "https://pelorus-nav.com/app" },
    ],
    sidebar: [
      {
        text: "User Guide",
        items: [
          { text: "Introduction", link: "/" },
          { text: "Getting Started", link: "/getting-started" },
          { text: "Features", link: "/features" },
          { text: "The Chart Display", link: "/chart-display" },
          { text: "Your Own Charts", link: "/own-charts" },
          { text: "Routes", link: "/routes" },
          { text: "Tracks", link: "/tracks" },
          { text: "Anchor Watch", link: "/anchor-watch" },
          { text: "Tides, Wind & Sun", link: "/environment" },
          { text: "Traditional Plotting", link: "/plotting" },
          { text: "Signal K", link: "/signal-k" },
        ],
      },
    ],
    search: { provider: "local" },
    outline: { level: [2, 3] },
    socialLinks: [
      { icon: "github", link: "https://github.com/garyo/pelorus-nav" },
    ],
    footer: {
      message:
        "Not for primary navigation. Always maintain a proper lookout and use official charts.",
    },
  },
});

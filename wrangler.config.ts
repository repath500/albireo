import { defineWranglerConfig } from "wrangler/experimental-config";

// Build settings for the Wrangler bundler: the static site is built into ./public by build.py.
export default defineWranglerConfig({
  assetsDirectory: "./public",
});

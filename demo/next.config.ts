import type { NextConfig } from "next";

import { resolve } from "node:path";

const nextConfig: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: resolve(process.cwd(), ".."),
  turbopack: { root: resolve(process.cwd(), "..") },
};

export default nextConfig;

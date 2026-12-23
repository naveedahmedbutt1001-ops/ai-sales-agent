import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Hostinger runs `next start` on a standard Node.js server.
  poweredByHeader: false,
  serverExternalPackages: ["cheerio", "nodemailer", "imapflow", "mailparser"],
  experimental: {
    // Hostinger's build sandbox blocks loopback TCP, so run loaders in worker threads.
    turbopackPluginRuntimeStrategy: "workerThreads",
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
    ];
  },
};

export default nextConfig;

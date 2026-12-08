const nextConfig = {
  output: "standalone",
  compiler: {
    removeConsole: process.env.NODE_ENV === "production"
      ? { exclude: ["error", "warn"] }
      : false,
  },
  // No gzip: with compression on, Next buffers text/event-stream frames and the SSE stalls.
  compress: false,
  // Evaluated at `next build`: INTERNAL_PROXY_URL must be set as a build arg.
  async rewrites() {
    return [
      {
        source: "/api/proxy/:path*",
        destination: `${
          process.env.INTERNAL_PROXY_URL || "http://f1-prod-api:4000"
        }/:path*`,
      },
    ];
  },
};

module.exports = nextConfig;

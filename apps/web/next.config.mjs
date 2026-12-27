if (process.env.NODE_ENV === "production" && process.env.NEXT_PUBLIC_VERIFLOW_MOCK_API === "1") {
  throw new Error("VERIFLOW_MOCK_API_FORBIDDEN_IN_PRODUCTION: use next dev for isolated visual fixtures");
}

const nextConfig = {
  output: "standalone",
  async redirects() {
    return [
      { source: "/cms-rollouts", destination: "/dashboard", permanent: false },
      { source: "/learning", destination: "/dashboard", permanent: false }
    ];
  },
  async rewrites() {
    const api = process.env.INTERNAL_API_URL ?? "http://api:4000";
    return [
      {
        source: "/api/:path*",
        destination: `${api}/api/:path*`
      }
    ];
  }
};

export default nextConfig;

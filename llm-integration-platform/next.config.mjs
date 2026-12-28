/** @type {import('next').NextConfig} */
const nextConfig = {
  // Deploys build into the idle folder (.next-a / .next-b) while the live server keeps serving the other one.
  // Building over the folder a running server is using breaks lazy-loaded routes ("Cannot find module …/route.js").
  distDir: process.env.NEXT_DIST_DIR || '.next',
  experimental: {
    // src/instrumentation.ts loads the token-revocation list and the device registry at server start.
    instrumentationHook: true,
  },
};

export default nextConfig;

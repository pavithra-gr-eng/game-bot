/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ['@gaa/shared'],
  reactStrictMode: true,
  // The dev-mode badge sat on top of the assistant's question box in the companion window.
  devIndicators: false,
};
export default nextConfig;

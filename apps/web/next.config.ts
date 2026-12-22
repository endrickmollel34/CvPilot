import type { NextConfig } from 'next';
import { withSentryConfig } from '@sentry/nextjs/config';

// Render builds staging and production with NODE_ENV=production.
const staging =
  process.env['RENDER_EXTERNAL_HOSTNAME'] === 'cvpilot-staging-web.onrender.com' ||
  process.env['NEXT_PUBLIC_API_URL']?.replace(/\/+$/, '') ===
    'https://cvpilot-staging-api.onrender.com/api';

const nextConfig: NextConfig = {
  transpilePackages: ['@cvpilot/shared'],
  env: { CVPILOT_STAGING_BUILD: staging ? 'yes' : 'no' },
  async headers() {
    // Allow crawlers to fetch the directive instead of blocking them in robots.txt.
    return staging
      ? [{ source: '/:path*', headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }] }]
      : [];
  },
};

// RABBIT_NOTEBOOK.md — minimal, errors-only production monitoring. No
// Sentry org/project/auth token exists yet (no account has been created —
// see RABBIT_NOTEBOOK.md's remaining-setup section), so source map upload
// and Sentry's own build telemetry are both explicitly disabled here
// rather than left to silently no-op on missing credentials; the app must
// build the same way with or without them.
export default withSentryConfig(nextConfig, {
  silent: true,
  telemetry: false,
  sourcemaps: { disable: true },
});

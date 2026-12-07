// The short host for the venue board. Kept as a constant because it appears
// in both a rewrite and a redirect, and a typo in one of them is a 404 at a
// gig rather than a build error.
const TV_HOST = "tv.tellmewhat2play.com";

/** @type {import('next').NextConfig} */
const nextConfig = {
  images: {
    loader: "imgix", // or use 'cloudinary', 'akamai', or other supported loaders
    path: "", // or specify a custom path if needed,
    unoptimized: true, // Disables the default behavior of optimizing images with the next/image component
    // disableStaticImages: true, // Disable the default image optimization
  },
  // Dynamic (SSR) mode — runs on Vercel; artist pages render per-request with live data.
  reactStrictMode: true,

  // qrcode-svg IN THE BROWSER, for the stage board only.
  //
  // The stage wall builds its QR client-side, because the code it points at
  // changes when the host swaps acts and the swap happens without a
  // navigation (app/tv/stage/[slug]/StageBoard.tsx). That puts qrcode-svg in
  // a client bundle, and webpack then cannot resolve the `fs` it names.
  //
  // THE REQUIRE IS UNREACHABLE HERE. It is not a top-level import: it sits
  // inside the library's `save(file, callback)` method
  // (node_modules/qrcode-svg/lib/qrcode.js:413), which writes an SVG to disk.
  // Nothing in this repo calls save() — we only ever call svg(), which
  // returns a string — so the branch holding that require never executes in
  // any bundle, server or client. Telling webpack so turns a warning on every
  // build into a stated fact.
  //
  // What would invalidate this: calling save() anywhere, or a qrcode-svg
  // upgrade that moves the require to module scope. Either one makes the
  // library genuinely need a filesystem, and `false` would then hand it
  // nothing at runtime instead of failing at build time.
  webpack: (config, { isServer }) => {
    if (!isServer) {
      config.resolve.fallback = { ...config.resolve.fallback, fs: false };
    }
    return config;
  },

  // tv.tellmewhat2play.com/ABC-123 serves the board that lives at /tv/ABC-123
  // on the main host.
  //
  // Worth the indirection because of WHO types this URL: someone on a
  // borrowed laptop, in a dark bar, minutes before going on. That is 30
  // characters against 38, and no /tv/ segment to get wrong.
  //
  // The www path is NOT retired. getTvBoardCode has already handed it out and
  // some artists have it written down, so both hosts serve the same board
  // forever — this is an alias, not a move.
  async rewrites() {
    return {
      // beforeFiles, so the code is claimed before /[webRoute] can read it as
      // an artist page. That only matters on this host; www is untouched.
      beforeFiles: [
        // A STAGE, NOT A CODE. Two segments, which is what keeps it clear of
        // the single-segment code rule below — a one-word slug could not be
        // safe here: /stage is five characters so it would miss that rule and
        // fall through to /[webRoute] as an artist named "stage", while
        // /mystage is seven so it would MATCH and be looked up as a board
        // code that does not exist. Both failures are a 404 at a gig.
        {
          source: "/stage/:slug",
          has: [{ type: "host", value: TV_HOST }],
          destination: "/tv/stage/:slug",
        },
        {
          // The host's picker, a guessable sibling of the wall's own URL.
          source: "/stage/:slug/control",
          has: [{ type: "host", value: TV_HOST }],
          destination: "/tv/stage/:slug/control",
        },
        {
          // Six alphanumerics, with or without the separator — the same shapes
          // normalizeBoardCode already forgives. The page re-canonicalises and
          // redirects, so a sloppy hand-typed code still lands.
          source: "/:code([A-Za-z0-9-]{6,8})",
          has: [{ type: "host", value: TV_HOST }],
          destination: "/tv/:code",
        },
      ],
    };
  },

  async redirects() {
    return [
      {
        // A bare tv.* has no code to show, and would otherwise fall through to
        // /[webRoute] and render a not-found page for an artist called "".
        source: "/",
        has: [{ type: "host", value: TV_HOST }],
        destination: "https://www.tellmewhat2play.com/",
        permanent: false,
      },
    ];
  },
};

export default nextConfig;
// module.exports = nextConfig;

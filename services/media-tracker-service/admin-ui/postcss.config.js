import tailwindcss from '@tailwindcss/postcss';

/**
 * PostCSS configuration for the admin SPA.
 *
 * Tailwind CSS 4 ships its PostCSS plugin as `@tailwindcss/postcss`; the old
 * `tailwindcss` plugin entry point was removed. The v4 engine detects content
 * sources from the stylesheet directory, so the `tailwind.config.js` file is
 * no longer needed for content paths or `darkMode` (see `styles.css`).
 */
export default {
  plugins: [tailwindcss()],
};

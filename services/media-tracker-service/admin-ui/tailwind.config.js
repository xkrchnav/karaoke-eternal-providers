/**
 * Tailwind configuration for the admin SPA.
 *
 * The service runs Vite from the service root, so the content paths are
 * resolved relative to this file (`content.relative`) instead of the process
 * working directory. Without that, a production build would find no classes.
 *
 * @type {import('tailwindcss').Config}
 */
export default {
  content: {
    relative: true,
    files: ['./index.html', './src/**/*.{ts,tsx}'],
  },
  darkMode: 'class',
  theme: {
    extend: {},
  },
  plugins: [],
};

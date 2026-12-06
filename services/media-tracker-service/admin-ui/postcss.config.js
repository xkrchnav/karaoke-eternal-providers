import { fileURLToPath } from 'node:url';

import autoprefixer from 'autoprefixer';
import tailwindcss from 'tailwindcss';

/**
 * PostCSS configuration for the admin SPA.
 *
 * The Tailwind config is passed by absolute path: Vite builds with the service
 * root as its working directory, and Tailwind's default lookup would otherwise
 * look for `/tailwind.config.js` there instead of next to this file.
 */
const tailwindConfig = fileURLToPath(new URL('./tailwind.config.js', import.meta.url));

export default {
  plugins: [tailwindcss({ config: tailwindConfig }), autoprefixer()],
};

import { defineMiddleware } from 'astro:middleware';

/**
 * Legacy URLs from the removed internal CRM.
 * Old shared links (presupuestos sent to clients, the old login page)
 * land on the public contact page instead of a 404.
 *
 * Handled here instead of `redirects` in astro.config.mjs because the
 * project uses i18n routing with prefixed locales: pages without a locale
 * prefix are not matched by the router, and wildcard config redirects are
 * emitted into `_redirects` where they get rejected.
 */
export const onRequest = defineMiddleware(({ url, redirect }, next) => {
  const { pathname } = url;

  if (pathname === '/presupuestos' || pathname.startsWith('/presupuestos/')) {
    return redirect('/es/contact', 301);
  }

  if (pathname === '/login' || pathname.startsWith('/login/')) {
    return redirect('/es/contact', 301);
  }

  return next();
});
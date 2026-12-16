import type { Reroute } from '@sveltejs/kit';

// Kit decodes route parameters before the page can reject a malformed coin.
export const reroute: Reroute = ({ url }) => {
  if (!url.pathname.startsWith('/trade/')) return;
  try {
    decodeURIComponent(url.pathname);
  } catch {
    return '/';
  }
};

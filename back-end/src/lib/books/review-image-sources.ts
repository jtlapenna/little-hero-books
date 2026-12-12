/** Resolve the optimized review image before the authenticated original. */
export function reviewImageSources(previewUrl: unknown, originalUrl: string): string[] {
  const sources: string[] = [];
  if (typeof previewUrl === 'string' && previewUrl) {
    try {
      const url = new URL(previewUrl);
      const parts = url.pathname.split('/').filter(Boolean);
      if (url.origin === 'https://imagedelivery.net' && parts.length >= 2 && parts.length <= 3) {
        // Some early W3 and replacement records point at a variant that does not exist.
        // Keep signed URLs intact since the signature can depend on their path.
        if (!url.searchParams.has('token') && (parts.length === 2 || parts[2] === 'preview')) {
          url.pathname = '/' + parts.slice(0, 2).join('/') + '/backend';
          url.searchParams.delete('width');
          sources.push(url.href);
        } else {
          sources.push(url.href);
        }
      }
    } catch {
      // The authenticated original is still available for relative or malformed values.
    }
  }
  if (originalUrl && !sources.includes(originalUrl)) sources.push(originalUrl);
  return sources;
}

export function isSearchResultPlacementUrl(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    const pathname = url.pathname.toLowerCase();
    const search = url.search.toLowerCase();
    return /(?:^|\/)(?:search|search-results?|results?)(?:\/|$)/.test(pathname) || /[?&](?:q|s|search|searchtext|srchtext|query)=/.test(search);
  } catch {
    return true;
  }
}

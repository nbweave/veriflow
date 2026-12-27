export interface SerperSearchRequest {
  q: string;
  num: number;
  page?: number;
  hl?: string;
  gl?: string;
}

export interface SerperSearchResponse {
  organic?: Array<{ link?: string | null }>;
}

export function buildSerperSearchRequest(input: { query: string; language?: string | null; region?: string | null; results: number; page?: number }): SerperSearchRequest {
  const language = input.language?.trim().toLowerCase();
  const region = input.region?.trim().toLowerCase();
  return {
    q: input.query,
    num: input.results,
    ...(input.page && input.page > 1 ? { page: input.page } : {}),
    ...(language ? { hl: language } : {}),
    ...(region ? { gl: region } : {})
  };
}

export function readSerperOrganicLinks(payload: SerperSearchResponse): string[] {
  return Array.from(new Set((payload.organic ?? []).map((result) => result.link?.trim()).filter((link): link is string => Boolean(link))));
}

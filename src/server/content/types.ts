export const MAX_TEXT_LENGTH = 30_000;
export interface Quote {
  post_id: string;
  url: string;
  author: { name: string; screen_name: string };
  text: string;
}
export interface LinkCard { url: string; title: string; description: string; domain: string }
export interface Content {
  thumbnail?: string | null;
  sourceTitle: string;
  author: string | null;
  siteName: string;
  text: string;
  quotes: Quote[];
  postIds: string[];
  refUrls?: string[];
  links?: LinkCard[];
  quoteIds?: string[];
  threadPartial: boolean;
  images: string[];
  publishedAt: number | null;
  // A warning can coexist with usable text, e.g. Syndication truncates long posts.
  warning: string | null;
}

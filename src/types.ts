export interface CatalogEntry {
  method: "GET";
  path: string;
  summary: string;
  tag: string;
  pathParams: string[];
  queryParams: string[];
  hasBody: false;
}

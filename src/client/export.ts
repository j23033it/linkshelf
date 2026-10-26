export type ExportPage = {
  version: number; exported_at: number; tags?: unknown[]; lists?: unknown[];
  items: unknown[]; next_cursor: string | null;
};
export async function collectExport(request: (path: string) => Promise<ExportPage>) {
  const first = await request('/api/export'), { next_cursor: _, ...data } = first;
  let cursor = first.next_cursor;
  const seen = new Set<string>();
  while (cursor !== null) {
    // Fail closed if a broken server repeats a cursor; never retry indefinitely.
    if (seen.has(cursor)) throw new Error('repeated_export_cursor');
    seen.add(cursor);
    const page = await request('/api/export?cursor=' + encodeURIComponent(cursor));
    data.items.push(...page.items); cursor = page.next_cursor;
  }
  return data;
}
export async function downloadExport(request: (path: string) => Promise<ExportPage>) {
  const data = await collectExport(request), url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = 'linkshelf-export.json';
  document.body.appendChild(link); link.click(); link.remove();
  // Keep the URL alive until the browser has accepted the download.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

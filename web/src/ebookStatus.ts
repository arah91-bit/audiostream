import type { EbookImport } from '@audiostream/shared';

export function ebookStatus(item: EbookImport) {
  switch (item.status) {
    case 'searching': return 'Searching for ebook…';
    case 'ready': return 'Ebook ready';
    case 'needs-review': return 'Ebook edition needs review';
    case 'failed': return 'Ebook search failed';
    case 'unavailable': return 'No matching ebook found';
  }
}

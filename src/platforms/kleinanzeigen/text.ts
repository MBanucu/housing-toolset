// Shared offline text helpers live in src/shared/html.ts. This module keeps
// the issue 3 import path stable.
export {
  decodeEntities,
  stripTags,
  parseJsonLdBlocks,
  parseGermanAmount,
  extractPageTitle,
  parseAttribute,
} from '../../shared/html.ts';

/* Parse an E-utilities efetch (db=pubmed, retmode=xml) response into SlimArticles.
 * Replaces the prototype's slimArticle, which read the claude.ai PubMed connector's JSON. */
import { XMLParser } from 'fast-xml-parser';
import type { SlimArticle } from '@/core/pubmed-match';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  textNodeName: '#text',
  // Titles and abstracts can contain inline markup (<i>, <sup>…); keep them raw and strip tags ourselves.
  stopNodes: ['*.ArticleTitle', '*.AbstractText', '*.BookTitle'],
  isArray: (name) => ['PubmedArticle', 'Author', 'PublicationType', 'ArticleId', 'AbstractText', 'ELocationID'].includes(name),
  processEntities: true,
  htmlEntities: false,
  parseTagValue: false,
});

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Strip tags and decode XML entities from a raw stop-node string. */
export function plain(v: unknown): string {
  const s = typeof v === 'string' ? v : v && typeof v === 'object' && '#text' in v ? String((v as Record<string, unknown>)['#text']) : v == null ? '' : String(v);
  return s
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === '#') {
        const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

type Node = Record<string, unknown>;
const obj = (v: unknown): Node => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Node) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : v == null ? [] : [v]);

function yearOf(pubDate: Node): number | '' {
  const y = parseInt(plain(pubDate.Year), 10);
  if (isFinite(y)) return y;
  const m = plain(pubDate.MedlineDate).match(/\d{4}/);
  return m ? parseInt(m[0], 10) : '';
}

export function parseEfetchXml(xml: string): SlimArticle[] {
  const doc = obj(parser.parse(xml));
  const set = obj(doc.PubmedArticleSet);
  return arr(set.PubmedArticle).flatMap((pa) => {
    const mc = obj(obj(pa).MedlineCitation);
    const pmid = plain(mc.PMID);
    if (!/^\d{1,9}$/.test(pmid)) return [];
    const art = obj(mc.Article);
    const journal = obj(art.Journal);
    const ids = arr(obj(obj(obj(pa).PubmedData).ArticleIdList).ArticleId).map(obj);
    const eloc = arr(art.ELocationID).map(obj);
    const doi =
      plain(ids.find((x) => x['@IdType'] === 'doi')) || plain(eloc.find((x) => x['@EIdType'] === 'doi'));
    const authors = arr(obj(art.AuthorList).Author).map(obj).map((a) => plain(a.LastName) || plain(a.CollectiveName)).filter(Boolean);
    const abstract = arr(obj(art.Abstract).AbstractText)
      .map((t) => {
        const label = obj(t)['@Label'];
        const body = plain(t);
        return label ? `${plain(label)}: ${body}` : body;
      })
      .join(' ');
    return [
      {
        pmid,
        doi: doi.slice(0, 200),
        title: plain(art.ArticleTitle).slice(0, 500),
        journal: (plain(journal.ISOAbbreviation) || plain(journal.Title)).slice(0, 200),
        year: yearOf(obj(obj(journal.JournalIssue).PubDate)),
        authors: authors.slice(0, 50),
        types: arr(obj(art.PublicationTypeList).PublicationType).map(plain).filter(Boolean),
        abstract: abstract.slice(0, 1500),
      },
    ];
  });
}

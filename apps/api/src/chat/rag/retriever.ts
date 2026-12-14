import fs from "node:fs";
import path from "node:path";
import type { Locale } from "@lanafox/contracts";
import type {
  FaqDocument,
  FaqIndexFile,
  QueryEmbedder,
  RetrievedFaqChunk,
} from "./types";

const BM25_K1 = 1.5;
const BM25_B = 0.75;
const RRF_K = 60;
const MAX_EMBEDDING_CACHE_SIZE = 128;

export function tokenizeText(input: string): string[] {
  const normalized = input
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "");
  const matches = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  const tokens: string[] = [];
  for (const word of matches) {
    if (word.length < 2) continue;
    tokens.push(word);
    // Prefix stem helps match inflected Ukrainian and Czech word forms in BM25
    if (word.length >= 6) {
      tokens.push(`${word.slice(0, 5)}*`);
    } else if (word.length === 5) {
      tokens.push(`${word.slice(0, 4)}*`);
    }
  }
  return tokens;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    magA += va * va;
    magB += vb * vb;
  }
  if (magA === 0 || magB === 0) return 0;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

interface IndexedDoc {
  doc: FaqDocument;
  termFreq: Map<string, number>;
  length: number;
}

export class HybridFaqRetriever {
  private readonly indexed: IndexedDoc[];
  private readonly docFreq: Map<string, number>;
  private readonly avgDocLength: number;
  private readonly hasEmbeddings: boolean;
  private readonly embedQuery?: QueryEmbedder;
  private readonly embeddingCache = new Map<string, number[]>();

  constructor(index: FaqIndexFile, embedQuery?: QueryEmbedder) {
    this.docFreq = new Map<string, number>();
    this.indexed = [];
    this.embedQuery = embedQuery;

    let totalLen = 0;
    let embeddingsCount = 0;

    for (const doc of index.documents) {
      const tokens = tokenizeText(`${doc.title} ${doc.text}`);
      const termFreq = new Map<string, number>();
      for (const token of tokens) {
        termFreq.set(token, (termFreq.get(token) ?? 0) + 1);
      }
      for (const uniqueTerm of termFreq.keys()) {
        this.docFreq.set(uniqueTerm, (this.docFreq.get(uniqueTerm) ?? 0) + 1);
      }
      totalLen += tokens.length;
      if (doc.embedding && doc.embedding.length > 0) {
        embeddingsCount++;
      }
      this.indexed.push({ doc, termFreq, length: tokens.length });
    }

    this.avgDocLength =
      this.indexed.length > 0 ? totalLen / this.indexed.length : 1;
    this.hasEmbeddings =
      embeddingsCount > 0 && embeddingsCount === this.indexed.length;
  }

  get documentCount(): number {
    return this.indexed.length;
  }

  private bm25Score(queryTokens: readonly string[], item: IndexedDoc): number {
    const n = this.indexed.length;
    if (n === 0 || queryTokens.length === 0) return 0;
    let score = 0;
    for (const token of queryTokens) {
      const tf = item.termFreq.get(token) ?? 0;
      if (tf === 0) continue;
      const df = this.docFreq.get(token) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      const denom =
        tf + BM25_K1 * (1 - BM25_B + BM25_B * (item.length / this.avgDocLength));
      score += idf * ((tf * (BM25_K1 + 1)) / denom);
    }
    return score;
  }

  async search(
    query: string,
    locale: Locale,
    topK = 4,
  ): Promise<RetrievedFaqChunk[]> {
    const queryTokens = tokenizeText(query);
    if (this.indexed.length === 0 || (queryTokens.length === 0 && !this.hasEmbeddings)) {
      return [];
    }

    const localeDocs = this.indexed.filter((item) => item.doc.locale === locale);
    const candidates = localeDocs.length > 0 ? localeDocs : this.indexed;

    const bm25Ranked = candidates
      .map((item) => ({
        item,
        score: this.bm25Score(queryTokens, item),
      }))
      .sort((a, b) => b.score - a.score);

    let queryVector: number[] | null = null;
    if (this.hasEmbeddings && this.embedQuery) {
      const cacheKey = query.trim().toLowerCase();
      const cached = this.embeddingCache.get(cacheKey);
      if (cached) {
        // Refresh LRU order
        this.embeddingCache.delete(cacheKey);
        this.embeddingCache.set(cacheKey, cached);
        queryVector = cached;
      } else {
        try {
          queryVector = await this.embedQuery(query);
          if (queryVector && queryVector.length > 0) {
            if (this.embeddingCache.size >= MAX_EMBEDDING_CACHE_SIZE) {
              const oldestKey = this.embeddingCache.keys().next().value;
              if (oldestKey !== undefined) {
                this.embeddingCache.delete(oldestKey);
              }
            }
            this.embeddingCache.set(cacheKey, queryVector);
          }
        } catch {
          queryVector = null;
        }
      }
    }

    if (queryVector && queryVector.length > 0) {
      const vectorRanked = candidates
        .map((item) => ({
          item,
          score: item.doc.embedding
            ? cosineSimilarity(queryVector, item.doc.embedding)
            : 0,
        }))
        .sort((a, b) => b.score - a.score);

      const fused = new Map<string, { doc: FaqDocument; score: number }>();
      bm25Ranked.forEach((entry, rank) => {
        const contribution = entry.score > 0 ? 1 / (RRF_K + rank + 1) : 0;
        fused.set(entry.item.doc.id, {
          doc: entry.item.doc,
          score: contribution,
        });
      });
      vectorRanked.forEach((entry, rank) => {
        const current = fused.get(entry.item.doc.id) ?? {
          doc: entry.item.doc,
          score: 0,
        };
        const contribution = entry.score > 0 ? 1 / (RRF_K + rank + 1) : 0;
        current.score += contribution;
        fused.set(entry.item.doc.id, current);
      });

      const results = [...fused.values()]
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, topK)
        .map((entry) => ({ document: entry.doc, score: entry.score }));

      if (results.length > 0) {
        return results;
      }
    }

    const lexicalMatches = bm25Ranked
      .filter((entry) => entry.score > 0)
      .slice(0, topK)
      .map((entry) => ({ document: entry.item.doc, score: entry.score }));

    if (lexicalMatches.length > 0) {
      return lexicalMatches;
    }

    // Cross-locale fallback when a user asks in a different language than the page URL
    const crossLocaleMatches = this.indexed
      .map((item) => ({
        item,
        score: this.bm25Score(queryTokens, item),
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
      .map((entry) => ({ document: entry.item.doc, score: entry.score }));

    return crossLocaleMatches;
  }
}

export function loadDefaultFaqIndex(customPath?: string): FaqIndexFile {
  const candidates = customPath
    ? [customPath]
    : [
        path.join(__dirname, "faq-index.json"),
        path.resolve(
          process.cwd(),
          "apps",
          "api",
          "src",
          "chat",
          "rag",
          "faq-index.json",
        ),
        path.resolve(
          process.cwd(),
          "apps",
          "api",
          "dist",
          "chat",
          "rag",
          "faq-index.json",
        ),
      ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const raw = fs.readFileSync(candidate, "utf8");
      return JSON.parse(raw) as FaqIndexFile;
    }
  }

  throw new Error(
    "Missing FAQ index file (faq-index.json). Run `npm run build:faq-index` first.",
  );
}

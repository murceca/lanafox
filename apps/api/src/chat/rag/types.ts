import type { Locale } from "@lanafox/contracts";

export type FaqSource =
  | "faq"
  | "home"
  | "privacy-policy"
  | "terms-and-conditions";

export interface FaqDocument {
  id: string;
  locale: Locale;
  source: FaqSource;
  title: string;
  text: string;
  embedding?: number[];
}

export interface FaqIndexFile {
  version: 1;
  embeddingProvider: "none" | "google" | "openai";
  embeddingModel: string | null;
  dimensions: number;
  generatedAt: string;
  documents: FaqDocument[];
}

export interface RetrievedFaqChunk {
  document: FaqDocument;
  score: number;
}

export type QueryEmbedder = (text: string) => Promise<number[] | null>;

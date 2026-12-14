import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { locales, type Locale } from "@lanafox/contracts";
import type { FaqDocument, FaqIndexFile } from "../apps/api/src/chat/rag/types";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const messagesDir = path.join(rootDir, "apps", "web", "messages");
const policiesPath = path.join(rootDir, "apps", "web", "content", "policies.json");
const outPath = path.join(
  rootDir,
  "apps",
  "api",
  "src",
  "chat",
  "rag",
  "faq-index.json",
);

interface LocaleMessagesFile {
  Home: {
    aboutHeading: string;
    bioP1: string;
    bioP2: string;
    bioP3: string;
    bioP4: string;
    servicesHeading: string;
    services: Record<string, string>;
    testimonialsHeading: string;
    testimonial1Title: string;
    testimonial1P1: string;
    testimonial1P2: string;
    testimonial1P3: string;
    testimonial1Footer: string;
    testimonial1Name: string;
  };
  Faq: {
    heading: string;
    items: Record<string, { question: string; answer: string }>;
  };
}

type PoliciesFile = Record<
  Locale,
  {
    "privacy-policy": [string, string[]][];
    "terms-and-conditions": [string, string[]][];
  }
>;

function stripInlineTags(text: string): string {
  return text.replace(/<\/?[a-z]+>/gi, "");
}

function roundVector(values: number[]): number[] {
  return values.map((v) => Math.round(v * 10000) / 10000);
}

export async function collectSourceDocuments(): Promise<FaqDocument[]> {
  const docs: FaqDocument[] = [];
  const policiesRaw = await fs.readFile(policiesPath, "utf8");
  const policies = JSON.parse(policiesRaw) as PoliciesFile;

  for (const locale of locales) {
    const msgRaw = await fs.readFile(
      path.join(messagesDir, `${locale}.json`),
      "utf8",
    );
    const msg = JSON.parse(msgRaw) as LocaleMessagesFile;

    for (const [key, item] of Object.entries(msg.Faq.items)) {
      docs.push({
        id: `${locale}:faq:${key}`,
        locale,
        source: "faq",
        title: item.question,
        text: `${item.question}\n${item.answer}`,
      });
    }

    const home = msg.Home;
    docs.push({
      id: `${locale}:home:bio`,
      locale,
      source: "home",
      title: home.aboutHeading,
      text: [
        home.aboutHeading,
        home.bioP1,
        home.bioP2,
        stripInlineTags(home.bioP3),
        stripInlineTags(home.bioP4),
      ].join("\n"),
    });

    docs.push({
      id: `${locale}:home:services`,
      locale,
      source: "home",
      title: home.servicesHeading,
      text: `${home.servicesHeading}: ${Object.values(home.services).join(", ")}.`,
    });

    docs.push({
      id: `${locale}:home:testimonial`,
      locale,
      source: "home",
      title: `${home.testimonialsHeading}: ${home.testimonial1Title}`,
      text: [
        home.testimonial1Title,
        home.testimonial1P1,
        home.testimonial1P2,
        home.testimonial1P3,
        home.testimonial1Footer,
        home.testimonial1Name,
      ].join("\n"),
    });

    const localePolicies = policies[locale];
    for (const policyType of [
      "privacy-policy",
      "terms-and-conditions",
    ] as const) {
      localePolicies[policyType].forEach(([heading, paragraphs], idx) => {
        docs.push({
          id: `${locale}:${policyType}:${idx}`,
          locale,
          source: policyType,
          title: heading,
          text: `${heading}\n${paragraphs.join("\n")}`,
        });
      });
    }
  }

  return docs;
}

async function computeEmbeddings(
  docs: FaqDocument[],
  mode: "offline" | "google" | "openai",
): Promise<{
  provider: "none" | "google" | "openai";
  model: string | null;
  dimensions: number;
}> {
  if (mode === "offline") {
    return { provider: "none", model: null, dimensions: 0 };
  }

  const inputs = docs.map((d) => d.text);

  if (mode === "google") {
    const apiKey = process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      throw new Error(
        "FAQ_EMBEDDINGS_MODE=google requires GOOGLE_API_KEY in environment",
      );
    }
    const model = process.env.GOOGLE_EMBEDDING_MODEL || "gemini-embedding-001";
    const { GoogleGenerativeAIEmbeddings } = await import(
      "@langchain/google-genai"
    );
    const embedder = new GoogleGenerativeAIEmbeddings({
      apiKey,
      model,
    });
    const vectors = await embedder.embedDocuments(inputs);
    const dims = vectors[0]?.length ?? 0;
    docs.forEach((doc, idx) => {
      doc.embedding = roundVector(vectors[idx] ?? []);
    });
    return { provider: "google", model, dimensions: dims };
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "FAQ_EMBEDDINGS_MODE=openai requires OPENAI_API_KEY in environment",
    );
  }
  const model = process.env.OPENAI_EMBEDDING_MODEL || "text-embedding-3-small";
  const { OpenAIEmbeddings } = await import("@langchain/openai");
  const embedder = new OpenAIEmbeddings({
    apiKey,
    model,
    dimensions: 512,
  });
  const vectors = await embedder.embedDocuments(inputs);
  const dims = vectors[0]?.length ?? 0;
  docs.forEach((doc, idx) => {
    doc.embedding = roundVector(vectors[idx] ?? []);
  });
  return { provider: "openai", model, dimensions: dims };
}

function resolveMode(): "offline" | "google" | "openai" {
  const raw = (process.env.FAQ_EMBEDDINGS_MODE || "offline").toLowerCase();
  if (raw === "google" || raw === "openai" || raw === "offline") {
    return raw;
  }
  if (raw === "auto") {
    if (process.env.GOOGLE_API_KEY) return "google";
    if (process.env.OPENAI_API_KEY) return "openai";
    return "offline";
  }
  return "offline";
}

async function main() {
  const mode = resolveMode();
  const documents = await collectSourceDocuments();
  const embeddingMeta = await computeEmbeddings(documents, mode);

  const payload: FaqIndexFile = {
    version: 1,
    embeddingProvider: embeddingMeta.provider,
    embeddingModel: embeddingMeta.model,
    dimensions: embeddingMeta.dimensions,
    generatedAt:
      mode === "offline" ? "deterministic-offline" : new Date().toISOString(),
    documents,
  };

  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(
    `Built trilingual FAQ index (${documents.length} chunks, provider=${embeddingMeta.provider}, dims=${embeddingMeta.dimensions}) -> ${path.relative(rootDir, outPath)}`,
  );
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : "Failed to build FAQ index");
    process.exit(1);
  });
}

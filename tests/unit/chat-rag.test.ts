import assert from "node:assert/strict";
import test from "node:test";
import {
  cosineSimilarity,
  HybridFaqRetriever,
  loadDefaultFaqIndex,
  tokenizeText,
  type FaqIndexFile,
} from "../../apps/api/src";

test("trilingual static FAQ index retrieves grounded answers in EN, UK, and CS offline", async () => {
  const index = loadDefaultFaqIndex();
  assert.ok(index.documents.length >= 60);
  const retriever = new HybridFaqRetriever(index);

  // English: RAW files & editing delivery
  const enRaw = await retriever.search(
    "Do you provide RAW files and how long does editing take?",
    "en",
    3,
  );
  assert.ok(enRaw.length > 0);
  assert.equal(enRaw[0].document.locale, "en");
  assert.match(enRaw[0].document.text, /RAW/i);
  assert.match(enRaw[0].document.text, /1 week/i);

  // Ukrainian: Prague location & deposit/cancellation
  const ukLoc = await retriever.search(
    "Де ви проводите фотосесії? Чи працюєте у Празі?",
    "uk",
    3,
  );
  assert.ok(ukLoc.length > 0);
  assert.equal(ukLoc[0].document.locale, "uk");
  assert.match(ukLoc[0].document.text, /Празі/i);

  const ukDeposit = await retriever.search(
    "Чи потрібна передоплата і як скасувати зйомку?",
    "uk",
    3,
  );
  assert.ok(ukDeposit.length > 0);
  assert.match(
    ukDeposit.map((r) => r.document.text).join(" "),
    /передоплата/i,
  );

  // Czech: languages & licensing
  const csLang = await retriever.search(
    "V jakých jazycích komunikujete při focení?",
    "cs",
    3,
  );
  assert.ok(csLang.length > 0);
  assert.equal(csLang[0].document.locale, "cs");
  assert.match(csLang[0].document.text, /češtině/i);

  const csLicense = await retriever.search(
    "Mohu použít nebo licencovat fotografie z portfolia?",
    "cs",
    3,
  );
  assert.ok(csLicense.length > 0);
  assert.match(csLicense[0].document.text, /contact@lanafox\.eu/i);
});

test("HybridFaqRetriever fuses BM25 and vector cosine similarity when embeddings exist", async () => {
  const miniIndex: FaqIndexFile = {
    version: 1,
    embeddingProvider: "google",
    embeddingModel: "gemini-embedding-001",
    dimensions: 3,
    generatedAt: "test",
    documents: [
      {
        id: "en:faq:weather",
        locale: "en",
        source: "faq",
        title: "Weather policy",
        text: "If outdoor weather is bad, we reschedule together.",
        embedding: [1, 0, 0],
      },
      {
        id: "en:faq:raw",
        locale: "en",
        source: "faq",
        title: "RAW policy",
        text: "Unedited RAW files are not provided.",
        embedding: [0, 1, 0],
      },
    ],
  };

  assert.equal(Math.round(cosineSimilarity([1, 0], [1, 0]) * 100), 100);
  assert.ok(tokenizeText("Přesunutí focení v Praze").includes("praze"));

  let embedCalls = 0;
  const retriever = new HybridFaqRetriever(miniIndex, async () => {
    embedCalls++;
    return [0, 1, 0];
  });
  const semanticOnly = await retriever.search("camera negatives", "en", 1);
  assert.equal(semanticOnly.length, 1);
  assert.equal(semanticOnly[0].document.id, "en:faq:raw");
  assert.equal(embedCalls, 1);

  // Repeated normalized query hits LRU cache without invoking embedder again
  const cachedRepeat = await retriever.search("  CAMERA negatives  ", "en", 1);
  assert.equal(cachedRepeat[0].document.id, "en:faq:raw");
  assert.equal(embedCalls, 1);
});

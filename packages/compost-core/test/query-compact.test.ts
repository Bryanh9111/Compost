import { test, expect } from "bun:test";
import { compactQueryResult, type QueryResult } from "../src/query/search";

function fixture(contexts: string[]): QueryResult {
  return {
    query_id: "q1",
    ranking_profile_id: "rp-fixture",
    budget: 20,
    hits: [
      {
        fact: { subject: "subject", predicate: "describes", object: "object text" },
        fact_id: "fact-1",
        confidence: 0.8,
        provenance: {
          source_uri: "file:///notes/a.md",
          captured_at: "2026-12-01T00:00:00Z",
          adapter: "local-file",
          transform_policy: "tp-2026-04",
        },
        contexts,
        ranking_components: { w1_semantic: 0.5, retrieval_rrf: 0.03 },
        final_score: 0.42,
      },
    ],
  };
}

test("compactQueryResult keeps the fact and its provenance pointer and drops ranking internals", () => {
  expect(compactQueryResult(fixture([]))).toEqual({
    query_id: "q1",
    ranking_profile_id: "rp-fixture",
    budget: 20,
    hits: [
      {
        fact_id: "fact-1",
        subject: "subject",
        predicate: "describes",
        object: "object text",
        confidence: 0.8,
        score: 0.42,
        source_uri: "file:///notes/a.md",
        captured_at: "2026-12-01T00:00:00Z",
        adapter: "local-file",
      },
    ],
  });
});

test("compactQueryResult keeps contexts only when a hit has them", () => {
  const [hit] = compactQueryResult(fixture(["athena"])).hits;
  expect(hit?.contexts).toEqual(["athena"]);
});

test("compactQueryResult leaves the full result untouched", () => {
  const full = fixture([]);
  const before = JSON.stringify(full);
  compactQueryResult(full);
  expect(JSON.stringify(full)).toBe(before);
});

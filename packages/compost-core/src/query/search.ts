import type { Database } from "bun:sqlite";
import {lexicalCandidates} from "./lexical";
import { v7 as uuidv7 } from "uuid";
import type { VectorStore } from "../storage/lancedb";
import { loadRankingProfile } from "../ranking/profile";

/**
 * QueryOptions — spec §5 API contract.
 */
export interface QueryOptions {
  budget?: number; // max results, default 20
  semantic_timeout_ms?: number; // default 1500; 0 requests lexical only
  ranking_profile_id?: string; // default 'rp-phase3-default'
  contexts?: string[]; // context filter
  as_of_unix_sec?: number; // decay reference time
  debug_ranking?: boolean; // writes to ranking_audit_log if true
}

/**
 * QueryHit — spec §5 return shape. ranking_components is Record<string, number>,
 * NOT a fixed tuple.
 */
export interface QueryHit {
  fact: { subject: string; predicate: string; object: string };
  fact_id: string;
  confidence: number;
  provenance: {
    source_uri: string;
    captured_at: string;
    adapter: string;
    transform_policy: string;
  };
  contexts: string[];
  ranking_components: Record<string, number>;
  final_score: number;
}

export interface QueryResult {
  query_id: string;
  hits: QueryHit[];
  ranking_profile_id: string;
  budget: number;
}

/** A hit reduced to the fact and its provenance pointer, for context-limited callers. */
export interface CompactQueryHit {
  fact_id: string;
  subject: string;
  predicate: string;
  object: string;
  confidence: number;
  score: number;
  source_uri: string;
  captured_at: string;
  adapter: string;
  contexts?: string[];
}

export interface CompactQueryResult {
  query_id: string;
  hits: CompactQueryHit[];
  ranking_profile_id: string;
  budget: number;
}

export function compactQueryResult(result: QueryResult): CompactQueryResult {
  return {
    query_id: result.query_id,
    ranking_profile_id: result.ranking_profile_id,
    budget: result.budget,
    hits: result.hits.map((hit) => ({
      fact_id: hit.fact_id,
      subject: hit.fact.subject,
      predicate: hit.fact.predicate,
      object: hit.fact.object,
      confidence: hit.confidence,
      score: hit.final_score,
      source_uri: hit.provenance.source_uri,
      captured_at: hit.provenance.captured_at,
      adapter: hit.provenance.adapter,
      ...(hit.contexts.length > 0 ? { contexts: hit.contexts } : {}),
    })),
  };
}

// ---------------------------------------------------------------------------
// RRF (Reciprocal Rank Fusion) — Debate 8 consensus
// Extracted as reusable helper in `./rrf.ts` (debate 025) so Phase 7 L5
// reasoning shares one implementation with the Phase 2 query path.
// ---------------------------------------------------------------------------

import { rrfMergeAnnBm25 } from "./rrf";

const rrfMerge = rrfMergeAnnBm25;

// ---------------------------------------------------------------------------
// BM25 via FTS5
// ---------------------------------------------------------------------------

function bm25Search(db:Database,q:string,contexts:string[]=[]):Array<{fact_id:string;score:number}> {
  const where=["s.archived_at IS NULL"];
  if(contexts.length)where.push(`EXISTS (SELECT 1 FROM fact_context fc WHERE fc.fact_id=s.fact_id AND fc.context_id IN (${contexts.map(()=>'?').join(',')}))`);
  const rows=lexicalCandidates(db,'facts',q,{where:where.join(' AND '),params:contexts});
  const lookup=db.query('SELECT fact_id FROM facts WHERE rowid=?');
  return rows.map((row,i)=>({fact_id:(lookup.get(row.rowid) as {fact_id:string}).fact_id,score:1/(i+1)}));
}

async function boundedSemanticSearch(store:VectorStore,q:string,timeoutMs:number){
  if(timeoutMs<=0)return [];
  const controller=new AbortController();
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
    return await Promise.race([
      store.search(q,200,controller.signal).catch(()=>[]),
      new Promise<never[]>((resolve)=>{timer=setTimeout(()=>{controller.abort();resolve([]);},timeoutMs);}),
    ]);
  }finally{if(timer!==undefined)clearTimeout(timer);}
}

/**
 * Phase 2 query implementation — hybrid retrieval.
 * Stage-0a: BM25 via FTS5 (always available, no external deps)
 * Stage-0b: LanceDB ANN (optional — degrades to BM25-only if absent)
 * RRF merge → unified candidate set
 * Stage-2: SQLite rerank with ranking formula
 * Spec §5.1 + Debate 8 consensus.
 */
export async function query(
  db: Database,
  q: string,
  opts: QueryOptions = {},
  vectorStore?: VectorStore
): Promise<QueryResult> {
  const queryId = uuidv7();
  const profileId = opts.ranking_profile_id ?? "rp-phase3-default";
  const budget = opts.budget ?? 20;
  const asOf = opts.as_of_unix_sec ?? Math.floor(Date.now() / 1000);

  if (!q.trim()) {
    return { query_id: queryId, hits: [], ranking_profile_id: profileId, budget };
  }

  const profile = loadRankingProfile(db, profileId);

  // Stage-0a: BM25 candidates (always available)
  const bm25Hits = bm25Search(db, q, opts.contexts);

  // Stage-0b: ANN candidates (optional)
  let annHits: Array<{ fact_id: string; score: number }> = [];
  if (vectorStore) {
    const requested=opts.semantic_timeout_ms ?? Number(process.env.COMPOST_SEMANTIC_TIMEOUT_MS ?? 1500);
    const timeout=Number.isFinite(requested) ? Math.max(0,Math.min(requested,60000)) : 1500;
    const rawHits = await boundedSemanticSearch(vectorStore,q,timeout);
    // Deduplicate chunks to fact_id level (take max score per fact)
    const factScores = new Map<string, number>();
    for (const h of rawHits) {
      const existing = factScores.get(h.fact_id);
      if (!existing || h.score > existing) {
        factScores.set(h.fact_id, h.score);
      }
    }
    annHits = Array.from(factScores.entries())
      .map(([fact_id, score]) => ({ fact_id, score }))
      .sort((a, b) => b.score - a.score);
  }

  // No candidates from either source = empty
  if (bm25Hits.length === 0 && annHits.length === 0) {
    return { query_id: queryId, hits: [], ranking_profile_id: profileId, budget };
  }

  // RRF merge
  const merged = rrfMerge(annHits, bm25Hits);

  // Stage-2: SQLite rerank via temp table bridge
  db.exec(`
    DROP TABLE IF EXISTS query_candidates;
    CREATE TEMP TABLE query_candidates (
      fact_id TEXT PRIMARY KEY,
      semantic_score REAL NOT NULL,
      bm25_score REAL NOT NULL,
      rrf_score REAL NOT NULL,
      retrieval_score REAL NOT NULL
    );
  `);

  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS query_context_filter (
      context_id TEXT PRIMARY KEY
    );
    DELETE FROM query_context_filter;
  `);

  const insertCandidate = db.prepare(
    `INSERT OR IGNORE INTO query_candidates
     (fact_id, semantic_score, bm25_score, rrf_score, retrieval_score)
     VALUES (?, ?, ?, ?, ?)`
  );
  for (const c of merged) {
    insertCandidate.run(
      c.fact_id,
      c.semantic_score,
      c.bm25_score,
      c.rrf_score,
      c.retrieval_score
    );
  }

  // Context filter
  const hasContextFilter = opts.contexts && opts.contexts.length > 0;
  if (hasContextFilter) {
    const insertCtx = db.prepare(
      "INSERT INTO query_context_filter (context_id) VALUES (?)"
    );
    for (const ctxId of opts.contexts!) {
      insertCtx.run(ctxId);
    }
  }

  // Main rerank query
  const reranked = db
    .prepare(
      `SELECT
        f.fact_id, f.subject, f.predicate, f.object, f.confidence,
        f.importance, f.half_life_seconds, f.last_reinforced_at_unix_sec,
        o.source_uri, o.captured_at, o.adapter, o.transform_policy,
        qc.semantic_score, qc.bm25_score, qc.rrf_score, qc.retrieval_score,
        COALESCE(al.cnt, 0) AS access_count,
        ($w1_semantic * COALESCE(qc.retrieval_score, 0.0)) AS w1_val,
        ($w2_temporal * CASE
          WHEN f.half_life_seconds > 0
          THEN POW(0.5, ($as_of - f.last_reinforced_at_unix_sec) * 1.0 / f.half_life_seconds)
          ELSE 1.0
        END) AS w2_val,
        ($w3_access * MIN(1.0, LN(1 + COALESCE(al.cnt, 0)) * 1.0 / LN(1 + $access_sat))) AS w3_val,
        ($w4_importance * COALESCE(f.importance, 0.0)) AS w4_val,
        (SELECT json_group_array(fc2.context_id) FROM fact_context fc2 WHERE fc2.fact_id = f.fact_id) AS contexts_json,
        (
          ($w1_semantic * COALESCE(qc.retrieval_score, 0.0))
          + ($w2_temporal * CASE
              WHEN f.half_life_seconds > 0
              THEN POW(0.5, ($as_of - f.last_reinforced_at_unix_sec) * 1.0 / f.half_life_seconds)
              ELSE 1.0
            END)
          + ($w3_access * MIN(1.0, LN(1 + COALESCE(al.cnt, 0)) * 1.0 / LN(1 + $access_sat)))
          + ($w4_importance * COALESCE(f.importance, 0.0))
        ) AS final_score
      FROM facts f
      JOIN query_candidates qc ON qc.fact_id = f.fact_id
      JOIN observations o ON o.observe_id = f.observe_id
      LEFT JOIN (
        SELECT al_inner.fact_id, COUNT(*) AS cnt
        FROM access_log al_inner
        WHERE al_inner.fact_id IN (SELECT fact_id FROM query_candidates)
        GROUP BY al_inner.fact_id
      ) al USING (fact_id)
      WHERE f.archived_at IS NULL
        AND (
          $has_context_filter = 0
          OR EXISTS (
            SELECT 1 FROM fact_context fc
            JOIN query_context_filter qcf ON qcf.context_id = fc.context_id
            WHERE fc.fact_id = f.fact_id
          )
        )
      ORDER BY final_score DESC
      LIMIT $budget`
    )
    .all({
      $w1_semantic: profile.w1_semantic,
      $w2_temporal: profile.w2_temporal,
      $w3_access: profile.w3_access,
      $w4_importance: profile.w4_importance,
      $as_of: asOf,
      $access_sat: profile.access_saturation,
      $budget: budget,
      $has_context_filter: hasContextFilter ? 1 : 0,
    }) as Array<Record<string, unknown>>;

  // Build QueryHit results
  const hits: QueryHit[] = reranked.map((r) => ({
    fact: {
      subject: r.subject as string,
      predicate: r.predicate as string,
      object: r.object as string,
    },
    fact_id: r.fact_id as string,
    confidence: r.confidence as number,
    provenance: {
      source_uri: r.source_uri as string,
      captured_at: r.captured_at as string,
      adapter: r.adapter as string,
      transform_policy: r.transform_policy as string,
    },
    contexts: (() => {
      try {
        const parsed = JSON.parse(r.contexts_json as string);
        return Array.isArray(parsed) ? parsed.filter((x: unknown): x is string => typeof x === "string") : [];
      } catch {
        return [];
      }
    })(),
    ranking_components: {
      w1_semantic: r.w1_val as number,
      w2_temporal: r.w2_val as number,
      w3_access: r.w3_val as number,
      w4_importance: r.w4_val as number,
      retrieval_semantic: r.semantic_score as number,
      retrieval_bm25: r.bm25_score as number,
      retrieval_rrf: r.rrf_score as number,
    },
    final_score: r.final_score as number,
  }));

  // Telemetry: append access_log
  if (hits.length > 0) {
    const insertAccess = db.prepare(
      "INSERT INTO access_log (fact_id, accessed_at_unix_sec, query_id, ranking_profile_id) VALUES (?, ?, ?, ?)"
    );
    for (const hit of hits) {
      insertAccess.run(hit.fact_id, asOf, queryId, profileId);
    }
  }

  // Telemetry: ranking_audit_log (if debug or sampled)
  const sampleRate = parseFloat(process.env.COMPOST_RANKING_SAMPLE_RATE ?? "0");
  const shouldAudit = opts.debug_ranking || Math.random() < sampleRate;
  if (shouldAudit && hits.length > 0) {
    const insertAudit = db.prepare(
      `INSERT INTO ranking_audit_log
       (query_id, profile_id, fact_id, queried_at_unix_sec, rank_position,
        w1_semantic, w2_temporal, w3_access, w4_importance, final_score)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (let i = 0; i < hits.length; i++) {
      const h = hits[i]!;
      insertAudit.run(
        queryId,
        profileId,
        h.fact_id,
        asOf,
        i + 1,
        h.ranking_components.w1_semantic ?? 0,
        h.ranking_components.w2_temporal ?? 0,
        h.ranking_components.w3_access ?? 0,
        h.ranking_components.w4_importance ?? 0,
        h.final_score
      );
    }
  }

  return { query_id: queryId, hits, ranking_profile_id: profileId, budget };
}

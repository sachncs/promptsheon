import { z } from 'zod';
import type { GoldenQuery } from './retrieval-evaluation.js';

/** Most documents a benchmark corpus may hold. */
export const MAX_BENCHMARK_DOCUMENTS = 500;
/** Most questions a benchmark may hold. */
export const MAX_BENCHMARK_QUERIES = 200;
/** Longest document body kept. */
const MAX_DOCUMENT_CHARS = 20_000;

/** A BEIR dataset as uploaded: `corpus.jsonl`, `queries.jsonl` and a `qrels` TSV, as text. */
export interface BeirFiles {
  corpus: string;
  queries: string;
  qrels: string;
}

/** A parsed benchmark: documents to index as concepts and questions answered by them. */
export interface Benchmark {
  documents: Array<{ id: string; title: string; body: string }>;
  queries: GoldenQuery[];
}

/** Raised when an uploaded dataset is not in BEIR form or is too large. */
export class BenchmarkFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BenchmarkFormatError';
  }
}

const CorpusLine = z.object({ _id: z.union([z.string(), z.number()]).transform(String), title: z.string().optional(), text: z.string() });
const QueryLine = z.object({ _id: z.union([z.string(), z.number()]).transform(String), text: z.string().min(1) });

function jsonLines<T>(text: string, schema: z.ZodType<T>, file: string): T[] {
  return text.split(/\r?\n/).filter((line) => line.trim() !== '').map((line, index) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new BenchmarkFormatError(`${file} line ${index + 1} is not JSON`);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new BenchmarkFormatError(`${file} line ${index + 1}: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'line'} ${issue.message}`).join('; ')}`);
    return parsed.data;
  });
}

/**
 * Parses a BEIR-format dataset (as published for SciFact, NFCorpus and the
 * rest) into a benchmark. Document IDs become concept IDs `doc/<n>`, since
 * BEIR IDs need not be valid concept IDs. A question with no document of
 * positive relevance is dropped, as BEIR's own evaluation does.
 *
 * @throws BenchmarkFormatError when a file is malformed, a judgement names
 *   a document or question that is not there, or a limit is exceeded
 */
export function parseBeir(files: BeirFiles): Benchmark {
  const corpus = jsonLines(files.corpus, CorpusLine, 'corpus.jsonl');
  if (corpus.length === 0) throw new BenchmarkFormatError('corpus.jsonl has no documents');
  if (corpus.length > MAX_BENCHMARK_DOCUMENTS) throw new BenchmarkFormatError(`corpus.jsonl may hold at most ${MAX_BENCHMARK_DOCUMENTS} documents`);
  const conceptOf = new Map<string, string>();
  const documents = corpus.map((document, index) => {
    if (conceptOf.has(document._id)) throw new BenchmarkFormatError(`corpus.jsonl repeats document ${document._id}`);
    const id = `doc/${index}`;
    conceptOf.set(document._id, id);
    return { id, title: (document.title ?? '').trim() || `Document ${document._id}`, body: document.text.slice(0, MAX_DOCUMENT_CHARS) };
  });

  const questions = new Map(jsonLines(files.queries, QueryLine, 'queries.jsonl').map((query) => [query._id, query.text] as const));
  const relevant = new Map<string, Set<string>>();
  for (const [index, line] of files.qrels.split(/\r?\n/).entries()) {
    const fields = line.trim().split(/\t/);
    if (fields.length < 3 || (index === 0 && fields[0] === 'query-id')) continue;
    const [queryId, documentId, score] = fields as [string, string, string];
    if (!questions.has(queryId)) throw new BenchmarkFormatError(`qrels line ${index + 1} names unknown query ${queryId}`);
    const concept = conceptOf.get(documentId);
    if (!concept) throw new BenchmarkFormatError(`qrels line ${index + 1} names unknown document ${documentId}`);
    if (Number(score) > 0) relevant.set(queryId, (relevant.get(queryId) ?? new Set()).add(concept));
  }
  const queries = [...relevant.entries()].map(([id, concepts]) => ({ id, query: questions.get(id)!, relevant: [...concepts] }));
  if (queries.length === 0) throw new BenchmarkFormatError('no question has a relevant document');
  if (queries.length > MAX_BENCHMARK_QUERIES) throw new BenchmarkFormatError(`a benchmark may hold at most ${MAX_BENCHMARK_QUERIES} judged questions`);
  return { documents, queries };
}

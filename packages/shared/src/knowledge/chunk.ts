/** Longest chunk, in characters, unless one indivisible unit (a code block) is longer. */
export const MAX_CHUNK_CHARS = 1_200;

/**
 * Lower-cased, diacritic-free words of `text`, matching how the knowledge
 * full-text indexes (unicode61, remove_diacritics 2) tokenize it.
 */
export function searchTokens(text: string): string[] {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** One retrievable section of a concept. */
export interface KnowledgeChunk {
  /** Position within the concept, from 0. */
  ordinal: number;
  /** The headings the chunk sits under, outermost first, joined with " > "; empty above the first heading. */
  heading: string;
  text: string;
}

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;

/** Paragraphs of a section; a fenced code block is one paragraph however many blank lines it holds. */
function paragraphs(lines: readonly string[]): string[] {
  const units: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    const text = current.join('\n').trim();
    if (text) units.push(text);
    current = [];
  };
  for (const line of lines) {
    const opener = FENCE.exec(line)?.[1] ?? null;
    if (fence === null && opener !== null) {
      flush();
      fence = opener;
      current.push(line);
      continue;
    }
    if (fence !== null) {
      current.push(line);
      if (opener === fence) {
        fence = null;
        flush();
      }
      continue;
    }
    if (line.trim() === '') flush();
    else current.push(line);
  }
  flush();
  return units;
}

/** Splits text longer than the limit at sentence ends, then at the limit. */
function splitLong(text: string): string[] {
  if (text.length <= MAX_CHUNK_CHARS || FENCE.test(text)) return [text];
  const sentences = text.match(/[^.!?]+(?:[.!?]+|$)\s*/g) ?? [text];
  const pieces: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    if (current && current.length + sentence.length > MAX_CHUNK_CHARS) {
      pieces.push(current.trim());
      current = '';
    }
    current += sentence;
    while (current.length > MAX_CHUNK_CHARS) {
      pieces.push(current.slice(0, MAX_CHUNK_CHARS).trim());
      current = current.slice(MAX_CHUNK_CHARS);
    }
  }
  if (current.trim()) pieces.push(current.trim());
  return pieces;
}

/**
 * Splits a concept into retrievable chunks along its structure: a new chunk
 * starts at every markdown heading, and a section's paragraphs are packed
 * into chunks of at most {@link MAX_CHUNK_CHARS} characters without
 * breaking a paragraph unless it alone is too long. Code blocks are never
 * split. Each chunk records the headings above it, so a chunk read on its
 * own still says where it came from. A concept with no body is one chunk of
 * its description, or of its title, so every concept can be retrieved.
 * Deterministic: the same concept always yields the same chunks.
 */
export function chunkConcept(concept: { title: string; description: string; body: string }): KnowledgeChunk[] {
  const sections: Array<{ heading: string; lines: string[] }> = [{ heading: '', lines: [] }];
  const path: string[] = [];
  let inFence: string | null = null;
  for (const line of concept.body.split(/\r?\n/)) {
    const opener = FENCE.exec(line)?.[1] ?? null;
    if (opener !== null) inFence = inFence === null ? opener : inFence === opener ? null : inFence;
    const heading = inFence === null && opener === null ? HEADING.exec(line) : null;
    if (heading) {
      const depth = heading[1]!.length;
      path.splice(depth - 1, path.length, heading[2]!.trim());
      sections.push({ heading: path.filter(Boolean).join(' > '), lines: [] });
    } else {
      sections[sections.length - 1]!.lines.push(line);
    }
  }

  const chunks: KnowledgeChunk[] = [];
  for (const section of sections) {
    let current = '';
    const emit = () => {
      if (current) chunks.push({ ordinal: chunks.length, heading: section.heading, text: current });
      current = '';
    };
    for (const unit of paragraphs(section.lines).flatMap(splitLong)) {
      if (current && current.length + 2 + unit.length > MAX_CHUNK_CHARS) emit();
      current = current ? `${current}\n\n${unit}` : unit;
    }
    emit();
  }
  if (chunks.length === 0) {
    chunks.push({ ordinal: 0, heading: '', text: concept.description.trim() || concept.title.trim() });
  }
  return chunks;
}

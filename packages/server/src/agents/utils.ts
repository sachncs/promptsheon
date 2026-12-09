import type { AgentResult, TextBlock } from '@strands-agents/sdk';

/**
 * Concatenate the text blocks of an agent's final message. Structured
 * output is carried separately on `result.structuredOutput`, not here.
 */
export function extractText(result: AgentResult): string {
  return result.lastMessage.content
    .filter((block): block is TextBlock => block.type === 'textBlock')
    .map((block) => block.text)
    .join('');
}

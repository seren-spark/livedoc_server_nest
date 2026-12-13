import { selectAgentCitations } from '../document-agent.validation.js';
import { type WorkerOutput } from '../agent-runtime.types.js';

export function candidateEvidence(output: WorkerOutput) {
  const adopted = selectAgentCitations(
    output.result,
    new Map(output.citations.map((citation) => [citation.id, citation])),
  );
  const ids = new Set(adopted.map((citation) => citation.id));
  if (output.result.kind === 'edits' || !ids.size)
    output.citations
      .filter((citation) => citation.kind === 'current_document')
      .forEach((citation) => ids.add(citation.id));
  return {
    citations: output.citations.filter((citation) => ids.has(citation.id)),
    evidence: output.evidence.filter(([id]) => ids.has(id)),
  };
}

export function writingConstraints(context: Record<string, any>) {
  return {
    conversation_constraints: context.conversation_constraints,
    user_preferences: context.user_preferences,
    template_instructions: context.template?.instructions,
    skill_acceptance: context.skill_snapshot?.skill.acceptance,
  };
}

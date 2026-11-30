// Deterministic SystemOne answers shared by the Bun and Playwright fixtures.
interface Question { criteria: Record<string, unknown> }
interface Candidate { id?: string; type?: string; content?: unknown }
export function chooseAnswers(questions: Record<string, Question>, state: { selected_elements?: Candidate[] } = {}) {
  const selected = Array.isArray(state.selected_elements) ? state.selected_elements : [];
  const byId = new Map(selected.map(item => [item.id, item]));
  return {
    answers: Object.fromEntries(Object.entries(questions).map(([name, q]) => {
      const keys = Object.keys(q.criteria); let choice = keys[0]!;
      if (name === 'root') choice = keys.find(k => k !== 'unavailable') ?? choice;
      else if (name.startsWith('select_')) choice = keys.find(k => k.startsWith('use:')) ?? (keys.includes('1') ? '1' : choice);
      else if (name.startsWith('parent_')) {
        const child = byId.get(name.slice('parent_'.length));
        const text = String(child?.content || '').toLowerCase();
        if (child?.type === 'Link') {
          const wanted = text.includes('related search') ? 'related'
            : text.includes('outgoing navigation') ? 'outgoing'
            : 'search result';
          choice = Object.entries(q.criteria).find(([key, description]) =>
            byId.get(key.split(':', 1)[0])?.type === 'Links' && String(description).toLowerCase().includes(wanted))?.[0] ?? choice;
        } else {
          choice = keys.find(key => byId.get(key.split(':', 1)[0])?.type === 'Surface') ?? choice;
        }
      } else if (name.startsWith('order_')) choice = keys.includes('1') ? '1' : choice;
      return [name, {
        type: 'choice' as const,
        choice,
        confidence: 1,
        probabilities: Object.fromEntries(keys.map(k => [k, k === choice ? 1 : 0])),
      }];
    })),
  };
}

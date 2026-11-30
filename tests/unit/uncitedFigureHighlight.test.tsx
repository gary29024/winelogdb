// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { buildFieldProvenance } from '../../src/lib/research/provenance';
import { ResearchText } from '../../src/features/wines/ResearchPresentation';
import { uncitedFigures } from '../../src/features/wines/researchSections';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function marked(text: string, flagged: string[]) {
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(<ResearchText text={text} flagged={flagged} />));
  const out = [...host.querySelectorAll('mark.uncited-figure')].map((mark) => mark.firstChild?.textContent);
  act(() => root.unmount());
  return out;
}

describe('unverified figures are visibly highlighted', () => {
  it('marks a flagged sentence found whole in the text', () => {
    expect(marked('Aged for 18 months in oak. Bottled unfined.', ['Aged for 18 months in oak.'])).toEqual([
      'Aged for 18 months in oak.',
    ]);
  });

  it('marks a flagged sentence that research joined across two bullets', () => {
    // "pH: 3.55." is short, so research glues it onto the acidity bullet as one claim.
    const text = '- Alcohol: 13.0% vol.\n- Total acidity: 5.7 g/L (76.0 meq/L).\n- pH: 3.55.';
    const flagged = uncitedFigures(
      { provenance: { version: 1, fields: { winemakingTechniques: buildFieldProvenance(text) } } },
      'winemakingTechniques',
    );
    expect(flagged).toContain('Total acidity: 5.7 g/L (76.0 meq/L). pH: 3.55.');
    expect(marked(text, flagged)).toEqual(
      expect.arrayContaining(['Total acidity: 5.7 g/L (76.0 meq/L).', 'pH: 3.55.']),
    );
  });
});

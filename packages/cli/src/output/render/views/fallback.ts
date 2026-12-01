import { scalarSummary, type ViewProjector } from '../document.js';

export const fallbackView: ViewProjector = (result) => ({
  summary: scalarSummary(result.data),
  sections: [],
});

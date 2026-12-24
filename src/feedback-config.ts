// Where Optimus feedback goes. A public report opens a prefilled GitHub issue that the person submits themselves. Optimus has no private contact
// address yet: a report marked private is never offered for a public issue, and stays copy-and-download until one is set here.
import type { DestinationConfig } from './vendor/shared-plugin/feedback/draft.js';

export const FEEDBACK: DestinationConfig = { repo: 'qwickapps/cloudroom-governor', labels: { bug: 'bug', feature: 'enhancement' } };

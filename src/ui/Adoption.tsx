import { FeedbackWidget } from '../vendor/shared-plugin/feedback/FeedbackWidget.js';
import '../vendor/shared-plugin/feedback/feedback.css';
import { WhatsNew } from '../vendor/shared-plugin/whats-new/WhatsNew.js';
import '../vendor/shared-plugin/whats-new/whats-new.css';
import { FEEDBACK } from '../feedback-config.js';
import { RELEASE } from '../release.js';
import './adoption.css';

/** What's New for the installed version, on the Overview. The plugin app has no user identity, so a dismissal is kept on this browser. */
export function WhatsNewPanel() {
  return <WhatsNew pluginId={RELEASE.pluginId} pluginName="Optimus" version={RELEASE.version} changelog={RELEASE.changelog} changelogUrl="https://github.com/qwickapps/cloudroom-governor/blob/main/CHANGELOG.md" />;
}

/** Bug and feature reports: the person writes it, sees the exact text, and submits it themselves. */
export function FeedbackButton() {
  return <FeedbackWidget pluginName="Optimus" version={RELEASE.version} buttonLabel="Report a bug or suggest a feature" {...FEEDBACK} />;
}

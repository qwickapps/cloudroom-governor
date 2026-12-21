// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from '@cloudroom-dev/plugin-sdk/testing/app';
import app from '../../app.js';
import { backend, readQuota } from './fake-backend.js';

// jsdom has no HTMLDialogElement.showModal; test-only stub that sets or removes `open`.
const dialogProto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
dialogProto.showModal = function (this: HTMLDialogElement) {
  this.setAttribute('open', '');
};
dialogProto.close = function (this: HTMLDialogElement) {
  this.removeAttribute('open');
};

async function open(subPath: string, b: Awaited<ReturnType<typeof backend>>) {
  const captured = await loadPluginApp(app);
  return renderSlot(captured.navPanels[0]!, { subPath }, { rpc: b.rpc, pluginId: 'usage-governor' });
}

export { backend, readQuota, open };

import React from 'react';
import { LOG_GROUPS } from '../../src/core/logs';
import fixtures from './page-fixtures.json';

const rpc = {
  async call(method: string, input: Record<string, unknown> | null) {
    if (method === 'changes.apply') return {ok:false,error:'Changes are disabled in this offline preview.'};
    if (method === 'logs.query') {
      const page = fixtures['logs.query'];
      const groups=Array.isArray(input?.groups)?input.groups:[];
      const events=page.events.filter(row=>
        (!input?.threadId || row.thread_id===input.threadId) &&
        (!input?.policyId || row.policy_id===input.policyId) &&
        (!input?.after || row.id>Number(input.after)) &&
        (!groups.length || groups.some(group=>LOG_GROUPS[group]?.kinds.some(kind=>kind===row.kind))) &&
        (!input?.text || (row.detail+' '+row.title).toLowerCase().includes(String(input.text).toLowerCase()))
      );
      return {...page,events,total:events.length};
    }
    if (Object.hasOwn(fixtures,method)) return fixtures[method as keyof typeof fixtures];
    throw new Error('Changes are disabled in this offline preview.');
  }
};
export function useRpc() { return rpc; }
export function useRealtime() { /* The offline catalog is fixed. */ }
export function experimental_ProviderIcon({name}: {name?:string}) {
  return <span aria-hidden="true">{name?.slice(0,1)}</span>;
}

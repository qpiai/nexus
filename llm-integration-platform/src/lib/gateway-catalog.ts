/** The model list a key sees, in OpenAI format plus the context size agent clients need to plan prompts. */
import { keyMayUseModel, type ApiKeyRecord } from './api-keys';
import { listGatewayModels } from './model-gateway';
import { readGatewaySettings } from './gateway-settings';
import { sharedDevices, modelIdFor } from './device-relay';
import { getOwnedDevice } from './device-registry';
import { POOL, stateOf } from './llama-pool';
import { GATEWAY_LIMITS } from './gateway-normalize';

export interface VisibleModel {
  id: string; object: 'model'; created: number; owned_by: string;
  /** Extra fields (ignored by strict clients): where it runs, its state, and its limits. */
  context_length: number; max_output_tokens: number; nexus: { runs_on: 'server' | 'device'; state: string; device?: string };
}

export function listVisibleModels(key: Pick<ApiKeyRecord, 'userId' | 'models'>): VisibleModel[] {
  const { enabled } = readGatewaySettings();
  const out: VisibleModel[] = listGatewayModels(key.userId)
    .filter((m) => enabled.includes(m.id) && keyMayUseModel(key, m.id))
    .map((m) => ({ id: m.id, object: 'model', created: m.created, owned_by: 'nexus', context_length: POOL.ctx, max_output_tokens: GATEWAY_LIMITS.maxTokens, nexus: { runs_on: 'server', state: stateOf(m.id).state } }));
  for (const d of sharedDevices()) {
    const dev = getOwnedDevice(d.deviceId, key.userId); const id = modelIdFor(d.model, d.deviceId);
    if (dev && keyMayUseModel(key, id)) out.push({ id, object: 'model', created: Math.floor((dev.lastSeen ?? Date.now()) / 1000), owned_by: `device:${dev.name}`, context_length: 4096, max_output_tokens: 2048, nexus: { runs_on: 'device', state: 'running', device: dev.name } });
  }
  return out;
}

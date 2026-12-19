/**
 * src/bridge-client/api-client.mjs — Cliente HTTP tipado contra INAGATE Bridge Staging/Prod (Slice 1).
 *
 * Conecta `TerminalSessionController` y `bin/inagate.mjs` con las 12 rutas REST T8/T9 sin tokens en URLs.
 */

import { GatewayError, ERROR_CODES } from '../errors.mjs';
import { DEFAULT_BRIDGE_URL, buildBridgeUrlCandidates, normalizeBridgeUrl } from './url.mjs';

export class BridgeApiClient {
  constructor({
    bridgeUrl = DEFAULT_BRIDGE_URL,
    getToken = () => null,
    fetchFn = globalThis.fetch,
    timeoutMs = 15_000,
  } = {}) {
    this.bridgeUrl = normalizeBridgeUrl(bridgeUrl);
    this.getToken = typeof getToken === 'function' ? getToken : () => getToken;
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
  }

  async _request(method, route, { body = undefined, query = null, baseUrl = this.bridgeUrl } = {}) {
    const token = await this.getToken();
    const qs = query ? new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString() : '';
    const url = `${baseUrl}${route}${qs ? `?${qs}` : ''}`;
    const headers = {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const res = await this.fetchFn(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ac.signal,
      });
      const text = await res.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { raw: text };
      }
      if (!res.ok) {
        throw new GatewayError(
          res.status === 401 ? ERROR_CODES.GATEWAY_UNAUTHORIZED : ERROR_CODES.PROVIDER_SERVER_ERROR,
          parsed?.error || parsed?.message || `Bridge HTTP ${res.status} en ${method} ${route}`,
          { status: res.status, detail: parsed }
        );
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  async bootstrap({ companyId = null, cwdHash = null } = {}) {
    const candidates = buildBridgeUrlCandidates(this.bridgeUrl);
    let lastErr = null;
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      try {
        const res = await this._request('GET', '/api/terminal/bootstrap', {
          query: { company_id: companyId, cwd_hash: cwdHash },
          baseUrl: candidate,
        });
        this.bridgeUrl = candidate;
        return res;
      } catch (err) {
        lastErr = err;
        if (err?.status === 401) {
          this.bridgeUrl = candidate;
          throw err;
        }
        if (err?.status === 404 && i < candidates.length - 1) {
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  async setDefaultCompany(companyId) {
    return this._request('PUT', '/api/users/me/default-company', { body: { company_id: companyId } });
  }

  async setTrustedEmployee(companyId, employeeId) {
    return this._request('PUT', `/api/companies/${encodeURIComponent(companyId)}/trusted-employee`, {
      body: { employee_id: employeeId },
    });
  }

  async listEmployeesByDepartment(companyId) {
    return this._request('GET', `/api/companies/${encodeURIComponent(companyId)}/employees-by-department`);
  }

  async setEmployeeModel(companyId, employeeId, modelKey, effort = null) {
    return this._request(
      'PATCH',
      `/api/companies/${encodeURIComponent(companyId)}/employees/${encodeURIComponent(employeeId)}/model`,
      { body: { model_key: modelKey, ...(effort ? { default_effort: effort } : {}) } }
    );
  }

  async mascotaOnboard({ companyName, trustedEmployeeName, modelKey, effort = 'low' }) {
    return this._request('POST', '/api/companies/mascota-onboard', {
      body: {
        company_name: companyName,
        trusted_employee_name: trustedEmployeeName,
        model_key: modelKey,
        default_effort: effort,
      },
    });
  }

  async listUnifiedApprovals() {
    return this._request('GET', '/api/approvals/unified');
  }

  async decideApproval(approvalId, decision, { reason = '', channel = 'terminal', targetTaskId = null } = {}) {
    const verb = decision === 'approve' || decision === 'approved' ? 'approve' : 'reject';
    return this._request('POST', `/api/action-requests/${encodeURIComponent(approvalId)}/${verb}`, {
      body: {
        reason,
        channel,
        ...(targetTaskId ? { target_task_id: targetTaskId } : {}),
      },
    });
  }

  async setGlobalPause(paused) {
    return this._request('POST', '/api/gateway/pause', { body: { paused: Boolean(paused), channel: 'terminal' } });
  }

  async cancelTask(taskId, reason = 'cancelled by the user') {
    return this._request('POST', `/api/gateway/tasks/${encodeURIComponent(taskId)}/cancel`, {
      body: { reason, channel: 'terminal' },
    });
  }

  async publishHandoff(handoff) {
    return this._request('POST', '/api/gateway/handoff', { body: handoff });
  }

  async importCompanySkill(companyId, payload) {
    return this._request('POST', `/api/companies/${encodeURIComponent(companyId)}/skills/import`, {
      body: payload,
    });
  }

  async registerProviderAccount({ provider = 'antigravity', accountLabel, sessionRef = null } = {}) {
    return this._request('POST', '/api/provider-accounts', {
      body: {
        provider,
        account_label: accountLabel,
        ...(sessionRef ? { session_ref: sessionRef } : {}),
      },
    });
  }

  async listProviderAccounts() {
    return this._request('GET', '/api/provider-accounts');
  }

  async sendChatTurn({ companyId, employeeId, channel = 'general', text, runtimeContext = null, workspaceRoot = null }) {
    return this._request('POST', '/api/messages', {
      body: {
        company_id: companyId,
        employee_id: employeeId,
        channel,
        text,
        source: 'terminal_t9',
        metadata: {
          runtime_context: runtimeContext,
          workspace_root: workspaceRoot,
        },
      },
    });
  }
}

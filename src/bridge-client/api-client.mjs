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

  async createCompany({ name, description = '', trustedEmployeeName = 'Asistente de Confianza', modelKey = null, effort = 'low' } = {}) {
    return this._request('POST', '/api/companies/mascota-onboard', {
      body: {
        company_name: name,
        description,
        trusted_employee_name: trustedEmployeeName,
        model_key: modelKey,
        default_effort: effort,
      },
    });
  }

  async listUnifiedApprovals() {
    return this._request('GET', '/api/approvals/unified');
  }

  async listMySessions() {
    return this._request('GET', '/api/auth/sessions/mine');
  }

  async revokeMySession(familyId) {
    return this._request('DELETE', `/api/auth/sessions/mine/${encodeURIComponent(familyId)}`);
  }

  async revokeOtherSessions({ exceptFamilyId = null, exceptRefreshToken = null } = {}) {
    return this._request('DELETE', '/api/auth/sessions/mine', {
      body: {
        ...(exceptFamilyId ? { except_family_id: exceptFamilyId } : {}),
        ...(exceptRefreshToken ? { except_refresh_token: exceptRefreshToken } : {}),
      },
    });
  }

  async revokeDevice(deviceId) {
    return this._request('POST', '/api/auth/device/revoke', { body: { device_id: deviceId } });
  }

  async lookupDeviceCode(userCode) {
    return this._request('POST', '/api/auth/device/lookup', { body: { user_code: userCode } });
  }

  async approveDeviceCode(userCode, approve = true) {
    return this._request('POST', '/api/auth/device/approve', { body: { user_code: userCode, approve: Boolean(approve) } });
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
    return this.sendTerminalChat({
      companyId,
      employeeId,
      senderType: 'human',
      content: text,
      metadata: {
        channel,
        source: 'terminal_t9',
        runtime_context: runtimeContext,
        workspace_root: workspaceRoot,
      },
    });
  }

  async sendTerminalChat({ companyId, employeeId = null, senderType = 'human', content, metadata = {}, limit = 16 }) {
    return this._request('POST', '/api/terminal/chat', {
      body: {
        company_id: companyId,
        ...(employeeId ? { employee_id: employeeId } : {}),
        sender_type: senderType,
        content,
        metadata,
        limit,
      },
    });
  }

  async getTerminalChatHistory({ companyId, employeeId = null, limit = 16 } = {}) {
    return this._request('GET', '/api/terminal/chat', {
      query: { company_id: companyId, employee_id: employeeId, limit },
    });
  }

  async listTasks({ status = null, companyId = null } = {}) {
    return this._request('GET', '/api/tasks', {
      query: { status, company_id: companyId },
    });
  }

  async getAdminPendingUsers() {
    return this._request('GET', '/api/admin/users/pending');
  }

  async decideAdminPendingUser(userId, approve = true, reason = '') {
    const isApprove = approve === true || approve === 'approve';
    const verb = isApprove ? 'approve' : 'reject';
    return this._request('POST', `/api/admin/users/${encodeURIComponent(userId)}/${verb}`, {
      body: reason ? { reason } : {},
    });
  }

  async getAdminProjects() {
    return this._request('GET', '/api/admin/projects');
  }

  async getAdminSessions() {
    return this._request('GET', '/api/admin/sessions');
  }

  async getAdminPermissionsMatrix() {
    return this._request('GET', '/api/admin/permissions/matrix');
  }

  async getCompanyAudit(companyId) {
    return this._request('GET', `/api/companies/${encodeURIComponent(companyId)}/audit`);
  }

  async searchStoreSkills({ q = '', category = null, source = null, hasScripts = undefined } = {}) {
    return this._request('GET', '/api/store/skills', {
      query: { q, category, source, has_scripts: hasScripts },
    });
  }

  async getStoreSkillDetail(slug, version = null) {
    return this._request('GET', `/api/store/skills/${encodeURIComponent(slug)}`, {
      query: { version },
    });
  }

  async getStoreSkillFiles(slug, version = null, filePath = null) {
    const route = version
      ? `/api/store/skills/${encodeURIComponent(slug)}/${encodeURIComponent(version)}/files`
      : `/api/store/skills/${encodeURIComponent(slug)}/files`;
    return this._request('GET', route, { query: { path: filePath } });
  }

  async downloadStoreSkillArchive(slug, version = null) {
    const token = await this.getToken();
    const route = version
      ? `/api/store/skills/${encodeURIComponent(slug)}/${encodeURIComponent(version)}/download`
      : `/api/store/skills/${encodeURIComponent(slug)}/download`;
    const url = `${this.bridgeUrl}${route}`;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 30_000);
    timer.unref?.();
    try {
      const res = await this.fetchFn(url, {
        method: 'GET',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: ac.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        let errJson = {};
        try { errJson = JSON.parse(errText); } catch { /* ignore */ }
        throw new GatewayError(
          res.status === 401 ? ERROR_CODES.GATEWAY_UNAUTHORIZED : ERROR_CODES.PROVIDER_SERVER_ERROR,
          errJson.error || `Error descargando skill '${slug}' (HTTP ${res.status}).`,
          { status: res.status }
        );
      }
      const buffer = Buffer.from(await res.arrayBuffer());
      return {
        buffer,
        sha256: res.headers?.get?.('x-package-sha256') || null,
        version: res.headers?.get?.('x-skill-version') || version || 'latest',
        size: buffer.length,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // --- Agente Muse de Confianza (invitación, doble huella, turnos, vocero provisional) ---
  async listMuseBindings({ companyId = null } = {}) {
    return this._request('GET', '/api/muse-trusted/bindings', {
      query: { company_id: companyId },
    });
  }

  async createMuseInvite({ companyId, employeeId = null, agentLabel = 'Mi Agente Muse', roleTitle = 'Agente Muse de Confianza', scope = null, ttlSec = 900 }) {
    return this._request('POST', '/api/muse-trusted/invites', {
      body: {
        company_id: companyId,
        ...(employeeId ? { employee_id: employeeId } : {}),
        agent_label: agentLabel,
        role_title: roleTitle,
        ...(scope ? { scope } : {}),
        ttl_sec: ttlSec,
      },
    });
  }

  async confirmMuseBinding(bindingId, agentFingerprint) {
    return this._request('POST', `/api/muse-trusted/bindings/${encodeURIComponent(bindingId)}/confirm`, {
      body: { agent_fingerprint: agentFingerprint },
    });
  }

  async revokeMuseBinding(bindingId, reason = 'revoked_by_owner') {
    return this._request('POST', `/api/muse-trusted/bindings/${encodeURIComponent(bindingId)}/revoke`, {
      body: { reason },
    });
  }

  async enqueueMuseTurn({ bindingId, companyId = null, conversationId = null, content, maxWaitSec = 90, metadata = {} }) {
    return this._request('POST', '/api/muse-trusted/turns', {
      body: {
        binding_id: bindingId,
        ...(companyId ? { company_id: companyId } : {}),
        ...(conversationId ? { conversation_id: conversationId } : {}),
        content,
        max_wait_sec: maxWaitSec,
        metadata,
      },
    });
  }

  async getMuseTurn(turnId) {
    return this._request('GET', `/api/muse-trusted/turns/${encodeURIComponent(turnId)}`);
  }

  async recordProvisionalAgyReply(turnId, { content, reason = 'muse_sleeping' }) {
    return this._request('POST', `/api/muse-trusted/turns/${encodeURIComponent(turnId)}/provisional-reply`, {
      body: { content, reason },
    });
  }
}

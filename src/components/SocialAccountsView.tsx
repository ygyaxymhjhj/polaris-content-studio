"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, ExternalLink, Link2, Plus, RefreshCw } from "lucide-react";
import { useTranslation } from "@/lib/i18n";
import { normalizeSocialPlatform } from "@/lib/social-account-platform";
import { SOCIAL_PLATFORM_META as PLATFORM_META, type EngineHealth, type SocialPlatform as Platform, type SocialAccount } from "@/lib/types";

type AssignableMember = { id: string; displayName: string; disabled: boolean };

type Props = {
  accounts: SocialAccount[];
  engines?: EngineHealth[];
  configured: boolean;
  uiUrl: string;
  loading: boolean;
  error: string;
  partialError?: string;
  notice: string;
  syncedAt: string;
  isAdmin: boolean;
  onAddAccount: () => void;
  onRefresh: () => Promise<void>;
};

export default function SocialAccountsView({ accounts, engines, configured, uiUrl, loading, error, partialError, notice, syncedAt, isAdmin, onAddAccount, onRefresh }: Props) {
  const translate = useTranslation();
  const [engineFilter, setEngineFilter] = useState<string>("all");
  const [members, setMembers] = useState<AssignableMember[]>([]);
  const [membersLoaded, setMembersLoaded] = useState(false);
  const [membersError, setMembersError] = useState(false);
  const [assigningId, setAssigningId] = useState("");
  const assignmentFlight = useRef(false);
  const [pending, setPending] = useState<{ integrationId: string; userIds: string[] } | null>(null);
  const [assignError, setAssignError] = useState("");

  const engineList = useMemo(() => engines ?? [], [engines]);
  const showEngineControls = isAdmin && engineList.length > 1;
  const filteredAccounts = useMemo(
    () => (showEngineControls && engineFilter !== "all"
      ? accounts.filter((account) => account.engineId === engineFilter)
      : accounts),
    [accounts, engineFilter, showEngineControls]
  );
  const readyCount = filteredAccounts.filter(account => !account.disabled).length;

  // Detect duplicate name+platform across different engines so admins can group/set primary routes.
  const duplicateKeys = useMemo(() => {
    const enginesByKey = new Map<string, Set<string>>();
    for (const account of accounts) {
      const plat = account.platform ?? normalizeSocialPlatform(account.identifier) ?? account.identifier.toLowerCase();
      const key = `${plat}:${account.name.trim().toLowerCase()}`;
      const set = enginesByKey.get(key) ?? new Set<string>();
      set.add(account.engineId || "postiz-default");
      enginesByKey.set(key, set);
    }
    const keys = new Set<string>();
    for (const [key, set] of enginesByKey) {
      if (set.size > 1) keys.add(key);
    }
    return keys;
  }, [accounts]);

  // The member list only feeds the administrator's assignment checkboxes; /api/auth/users is itself
  // administrator-gated, so a failed load pauses assignment instead of offering an empty list.
  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    fetch("/api/auth/users", { cache: "no-store" })
      .then((response) => {
        if (!response.ok) throw new Error("member list unavailable");
        return response.json();
      })
      .then((data) => {
        if (cancelled) return;
        const users: Array<{ id?: unknown; displayName?: unknown; disabled?: unknown }> = Array.isArray(data?.users) ? data.users : [];
        setMembers(users
          .filter((member) => typeof member.id === "string" && typeof member.displayName === "string")
          .map((member) => ({ id: member.id as string, displayName: member.displayName as string, disabled: Boolean(member.disabled) })));
        setMembersError(false);
        setMembersLoaded(true);
      })
      .catch(() => { if (!cancelled) { setMembers([]); setMembersError(true); setMembersLoaded(true); } });
    return () => { cancelled = true; };
  }, [isAdmin]);

  const assignedUsers = (account: SocialAccount) => account.assignedUsers ?? [];
  const assignedIds = (account: SocialAccount) => pending?.integrationId === account.id
    ? pending.userIds
    : assignedUsers(account).map((user) => user.id);

  const patchAccount = useCallback(async (integrationId: string, payload: Record<string, unknown>) => {
    if (assignmentFlight.current) return;
    assignmentFlight.current = true;
    setAssigningId(integrationId);
    setAssignError("");
    try {
      const response = await fetch(`/api/social/accounts/${encodeURIComponent(integrationId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Could not update the account assignment.");
      await onRefresh();
    } catch (assignmentFailure) {
      setAssignError(assignmentFailure instanceof Error ? assignmentFailure.message : "Could not update the account assignment.");
    } finally {
      assignmentFlight.current = false;
      setPending(null);
      setAssigningId("");
    }
  }, [onRefresh]);

  const saveAssignments = useCallback(async (integrationId: string, userIds: string[]) => {
    if (assignmentFlight.current || membersError) return;
    setPending({ integrationId, userIds });
    await patchAccount(integrationId, { userIds });
  }, [membersError, patchAccount]);

  const toggleAssignment = (account: SocialAccount, memberId: string) => {
    if (assignmentFlight.current) return;
    const current = assignedIds(account);
    void saveAssignments(account.id, current.includes(memberId) ? current.filter(id => id !== memberId) : [...current, memberId]);
  };

  const toggleRouting = (account: SocialAccount) => {
    if (assignmentFlight.current) return;
    void patchAccount(account.id, { routingEnabled: account.routingEnabled === false });
  };

  return (
    <section className="social-accounts-view" aria-labelledby="social-accounts-title">
      <div className="page-heading compact-heading accounts-heading">
        <div>
          <div className="eyebrow">{translate("ACCOUNT CONNECTIONS")}</div>
          <h1 id="social-accounts-title">{translate("Social accounts")}</h1>
          <p>{translate(isAdmin
            ? "Manage accounts and member assignments."
            : "Manage your connected accounts.")}</p>
        </div>
        <button type="button" className="primary-button" onClick={onAddAccount}><Plus size={16} /> {translate("Add social account")}</button>
      </div>

      {notice && <p className="connection-notice" role="status">{translate(notice)}</p>}
      {!loading && !configured && !accounts.length && <div className="info-banner" role="status"><AlertTriangle size={18} /><div>{translate("Postiz is not configured on the server. Set POSTIZ_API_URL and POSTIZ_API_KEY.")}</div></div>}

      <div className="accounts-layout">
        <section className="panel accounts-panel" aria-labelledby="authorised-accounts-title" aria-busy={loading}>
          <div className="accounts-list-header">
            <div><h2 id="authorised-accounts-title">{translate("Authorised accounts")}</h2><p>{filteredAccounts.length} {translate("connected")} / {readyCount} {translate("Ready")}</p></div>
            <button type="button" className="secondary-button" onClick={() => void onRefresh()} disabled={loading}><RefreshCw size={14} className={loading ? "spin" : undefined} /> {translate("Refresh accounts")}</button>
          </div>
          {showEngineControls && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 12 }} role="tablist" aria-label={translate("Filter by publishing service")}>
              <button
                type="button"
                role="tab"
                aria-selected={engineFilter === "all"}
                className={`small-button ${engineFilter === "all" ? "active" : ""}`}
                onClick={() => setEngineFilter("all")}
              >
                {translate("All services")} ({accounts.length})
              </button>
              {engineList.map((engine) => (
                <button
                  key={engine.id}
                  type="button"
                  role="tab"
                  aria-selected={engineFilter === engine.id}
                  className={`small-button ${engineFilter === engine.id ? "active" : ""}`}
                  onClick={() => setEngineFilter(engine.id)}
                >
                  <span className={`accounts-service-dot ${engine.ok ? "" : "unavailable"}`} style={{ display: "inline-block", marginRight: 6 }} />
                  {engine.label} ({engine.accountCount ?? 0})
                </button>
              ))}
            </div>
          )}
          {error && <div className="accounts-error" role="alert"><AlertTriangle size={16} /><span>{translate(error)}</span></div>}
          {!error && partialError && <div className="accounts-error" role="status"><AlertTriangle size={16} /><span>{translate("Some publishing services are temporarily unavailable.")}</span></div>}
          {assignError && <div className="accounts-error" role="alert"><AlertTriangle size={16} /><span>{translate(assignError)}</span></div>}

          {loading && !accounts.length ? (
            <div className="accounts-loading" role="status"><div className="account-skeleton" /><div className="account-skeleton" /><span>{translate("Loading accounts...")}</span></div>
          ) : filteredAccounts.length ? (
            <ul className="accounts-directory">
              {filteredAccounts.map(account => {
                const canonical = account.platform ?? normalizeSocialPlatform(account.identifier);
                const metadata = canonical ? PLATFORM_META[canonical as Platform] : undefined;
                const assigned = assignedUsers(account);
                const accountEngine = engineList.find((engine) => engine.id === account.engineId);
                const reconnectUrl = accountEngine?.uiUrl || uiUrl;
                const dupKey = `${canonical ?? account.identifier.toLowerCase()}:${account.name.trim().toLowerCase()}`;
                const hasCrossEngineDuplicate = isAdmin && duplicateKeys.has(dupKey);
                const duplicatePeers = hasCrossEngineDuplicate
                  ? accounts.filter((other) => other.id !== account.id
                    && (other.platform ?? normalizeSocialPlatform(other.identifier) ?? other.identifier.toLowerCase()) === (canonical ?? account.identifier.toLowerCase())
                    && other.name.trim().toLowerCase() === account.name.trim().toLowerCase()
                    && other.engineId !== account.engineId)
                  : [];
                return (
                  <li key={account.id} className={`accounts-directory-row ${isAdmin && !assigned.length ? "unassigned" : ""}`}>
                    <span className="accounts-platform-mark">{metadata?.short || account.identifier.slice(0, 2).toUpperCase() || "?"}</span>
                    <div className="accounts-directory-identity">
                      <strong>{account.name}</strong>
                      <span>
                        {metadata?.label || account.identifier}
                        {showEngineControls && account.engineLabel ? ` · ${account.engineLabel}` : ""}
                        {isAdmin && account.routingEnabled === false ? ` · ${translate("Backup route")}` : ""}
                        {isAdmin && account.accountGroupId ? ` · ${translate("Grouped")}` : ""}
                        {hasCrossEngineDuplicate && !account.accountGroupId ? ` · ${translate("Possible duplicate")}` : ""}
                      </span>
                    </div>
                    {isAdmin && (
                      <details className="account-owner-control">
                        <summary aria-label={`${translate("Assign account")}: ${account.name}`}>
                          {assigned.length
                            ? `${translate("Assigned to")}: ${assigned.map(user => user.name).join(", ")}`
                            : translate("Unassigned")}
                        </summary>
                        <div className="account-assignment-menu">
                          {membersError ? (
                            <span className="account-assignment-empty">{translate("The member list is unavailable. Assignment is paused.")}</span>
                          ) : (
                            <>
                              {members
                                .filter(member => !member.disabled || assignedIds(account).includes(member.id))
                                .map(member => (
                                  <label key={member.id} className="account-assignment-option">
                                    <input type="checkbox" checked={assignedIds(account).includes(member.id)}
                                      disabled={Boolean(assigningId)}
                                      onChange={() => toggleAssignment(account, member.id)} />
                                    <span>{member.displayName}{member.disabled ? ` (${translate("Disabled")})` : ""}</span>
                                  </label>
                                ))}
                              {!members.length && membersLoaded && <span className="account-assignment-empty">{translate("No members available")}</span>}
                            </>
                          )}
                        </div>
                      </details>
                    )}
                    {showEngineControls && (
                      <button
                        type="button"
                        className="text-button"
                        disabled={Boolean(assigningId)}
                        onClick={() => toggleRouting(account)}
                      >
                        {translate(account.routingEnabled === false ? "Enable route" : "Set as backup")}
                      </button>
                    )}
                    {isAdmin && account.accountGroupId && (
                      <button
                        type="button"
                        className="text-button"
                        disabled={Boolean(assigningId)}
                        onClick={() => void patchAccount(account.id, { accountGroupId: null })}
                      >
                        {translate("Ungroup")}
                      </button>
                    )}
                    {isAdmin && !account.accountGroupId && duplicatePeers.length > 0 && (
                      <button
                        type="button"
                        className="text-button"
                        disabled={Boolean(assigningId)}
                        onClick={() => void patchAccount(account.id, { peerIntegrationId: duplicatePeers[0].id })}
                      >
                        {translate("Group duplicate")}
                      </button>
                    )}
                    <span className={`account-state ${account.disabled ? "warn" : "ok"}`}>
                      {account.disabled ? <><AlertTriangle size={13} /> {translate("Needs reconnect")}</> : <><CheckCircle2 size={13} /> {translate("Ready")}</>}
                    </span>
                    {account.disabled && isAdmin && reconnectUrl && <a className="text-button" href={reconnectUrl} target="_blank" rel="noopener noreferrer">{translate("Reconnect in Postiz")} <ExternalLink size={13} /></a>}
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="accounts-empty">
              <span className="accounts-empty-mark"><Link2 size={24} /></span>
              <h3>{translate(error ? "Account list unavailable" : "Your first account starts here")}</h3>
              <p>{translate(error ? "Refresh to retry. Previously connected accounts have not been disconnected." : "Choose a platform and authorise it through Postiz. No social passwords are stored here.")}</p>
              {!error && !isAdmin && <p>{translate("Missing an account? Ask an administrator to assign it to you.")}</p>}
              {!error && <button type="button" className="secondary-button" onClick={onAddAccount}><Plus size={14} /> {translate("Add social account")}</button>}
            </div>
          )}
          <div className="accounts-list-footer">
            <span className={`accounts-service-dot ${error || !configured ? "unavailable" : ""}`} />
            <span>{translate(error ? "Postiz connection unavailable" : configured ? "Connected to Postiz" : "Postiz configuration required")}</span>
            {syncedAt && <span>{translate("Last refreshed")}: {new Date(syncedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>}
            {isAdmin && (showEngineControls ? (
              <span style={{ display: "inline-flex", gap: 10, flexWrap: "wrap" }}>
                {engineList.filter((engine) => Boolean(engine.uiUrl)).map((engine) => (
                  <a key={engine.id} className="text-button" href={engine.uiUrl!} target="_blank" rel="noopener noreferrer">
                    {engine.label} <ExternalLink size={13} />
                  </a>
                ))}
              </span>
            ) : (
              uiUrl && <a className="text-button" href={uiUrl} target="_blank" rel="noopener noreferrer">{translate("Open Postiz")} <ExternalLink size={13} /></a>
            ))}
          </div>
        </section>
      </div>
    </section>
  );
}
